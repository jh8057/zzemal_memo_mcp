import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { type ApiKeys, hashApiKey } from './api-keys.js';
import type { OAuthStore } from './oauth-store.js';

const SCOPE = 'memo';
const MAX_BODY_BYTES = 16 * 1024;

/** The only addresses that can receive a code. Anyone may register, so this list is the protection. */
const APPS = [
  { name: 'Claude', redirectUri: /^https:\/\/claude\.ai\/api\/mcp\/auth_callback$/ },
  {
    name: 'ChatGPT',
    redirectUri: /^https:\/\/chatgpt\.com\/connector(_platform_oauth_redirect|\/oauth\/[\w-]{1,200})$/,
  },
];

const redirectUris = z.array(z.string()).min(1).max(5);

export interface OAuthHttp {
  /** Value of the WWW-Authenticate header that makes an app start signing in. */
  challenge: string;
  /** Answers the request and returns true when it is for one of the OAuth paths. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

/**
 * The OAuth 2.1 side of the server, for apps that cannot send an API key:
 *   /.well-known/*  tells the app where everything is
 *   /register       gives the app a client id (RFC 7591)
 *   /authorize      page where the user approves the app by entering an API key
 *   /token          gives the app its tokens
 */
export function createOAuthHttp(
  publicHost: string,
  oauth: OAuthStore,
  apiKeys: ApiKeys,
): OAuthHttp {
  const issuer = `https://${publicHost}`;
  const resource = `${issuer}/mcp`;
  const resourceMetadata = {
    resource,
    authorization_servers: [issuer],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
  };
  const serverMetadata = {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    scopes_supported: [SCOPE],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
  };

  async function register(req: IncomingMessage, res: ServerResponse) {
    const parsed = z.object({ redirect_uris: redirectUris }).safeParse(await readJson(req));
    if (!parsed.success || !parsed.data.redirect_uris.every(findApp)) {
      sendJson(res, 400, {
        error: 'invalid_redirect_uri',
        error_description: 'only Claude and ChatGPT can connect to this server',
      });
      return;
    }
    const { redirect_uris } = parsed.data;
    sendJson(res, 201, {
      client_id: toClientId(redirect_uris),
      redirect_uris,
      grant_types: serverMetadata.grant_types_supported,
      response_types: serverMetadata.response_types_supported,
      token_endpoint_auth_method: 'none',
      scope: SCOPE,
    });
  }

  /** GET shows the page. Its form posts back to the same address, so both check the same request. */
  async function authorize(req: IncomingMessage, res: ServerResponse, params: URLSearchParams) {
    const clientId = params.get('client_id') ?? '';
    const redirectUri = params.get('redirect_uri') ?? '';
    const app = findApp(redirectUri);
    if (!app || !redirectUrisOf(clientId).includes(redirectUri)) {
      // Never redirect to an address that is not known to be right.
      sendPage(res, 400, '<h1>연결할 수 없습니다</h1><p>Claude나 ChatGPT에서 연결을 다시 시작하세요.</p>');
      return;
    }
    const redirect = (answer: Record<string, string>) => {
      const url = new URL(redirectUri);
      const state = params.get('state');
      for (const [name, value] of Object.entries({ ...answer, iss: issuer })) {
        url.searchParams.set(name, value);
      }
      if (state !== null) url.searchParams.set('state', state);
      res.writeHead(303, { Location: url.href, 'Cache-Control': 'no-store' }).end();
    };

    const codeChallenge = params.get('code_challenge') ?? '';
    if (params.get('response_type') !== 'code') {
      redirect({ error: 'unsupported_response_type' });
    } else if (
      params.get('code_challenge_method') !== 'S256' ||
      !/^[\w-]{43}$/.test(codeChallenge)
    ) {
      redirect({ error: 'invalid_request', error_description: 'PKCE with S256 is required' });
    } else if (!isThisServer(params)) {
      redirect({ error: 'invalid_target' });
    } else if (req.method === 'GET') {
      sendPage(res, 200, approvalForm(app.name, redirectUri));
    } else {
      const apiKey = (await readForm(req)).get('api_key')?.trim() ?? '';
      const access = await apiKeys.check(apiKey);
      if (access.status === 'rate-limited') {
        res.setHeader('Retry-After', access.retryAfterSeconds);
        sendPage(res, 429, approvalForm(app.name, redirectUri, '요청이 너무 많습니다. 1분 뒤 다시 시도하세요.'));
      } else if (access.status === 'unknown-key') {
        sendPage(res, 403, approvalForm(app.name, redirectUri, 'API 키가 맞지 않습니다.'));
      } else if (access.permission === 'backup') {
        sendPage(res, 403, approvalForm(app.name, redirectUri, '백업용 키로는 연결할 수 없습니다.'));
      } else {
        const apiKeyHash = hashApiKey(apiKey);
        redirect({
          code: await oauth.createCode({ clientId, redirectUri, codeChallenge, apiKeyHash }),
        });
      }
    }
  }

  async function token(req: IncomingMessage, res: ServerResponse) {
    const params = await readForm(req);
    const grantType = params.get('grant_type');
    const clientId = params.get('client_id');
    const refuse = (error: string) => sendJson(res, 400, { error });
    if (!grantType || !clientId) return refuse('invalid_request');
    if (!isThisServer(params)) return refuse('invalid_target');

    let tokens;
    if (grantType === 'authorization_code') {
      const code = params.get('code');
      const codeVerifier = params.get('code_verifier');
      if (!code || !codeVerifier) return refuse('invalid_request');
      const redirectUri = params.get('redirect_uri') ?? undefined;
      tokens = await oauth.redeemCode(code, { clientId, redirectUri, codeVerifier });
    } else if (grantType === 'refresh_token') {
      const refreshToken = params.get('refresh_token');
      if (!refreshToken) return refuse('invalid_request');
      tokens = await oauth.refresh(refreshToken, clientId);
    } else {
      return refuse('unsupported_grant_type');
    }
    // Without the second check, an app whose API key was revoked would refresh forever instead of
    // asking the user to connect again.
    if (tokens === null || !(await apiKeys.exists(tokens.apiKeyHash))) return refuse('invalid_grant');
    sendJson(res, 200, {
      access_token: tokens.accessToken,
      token_type: 'Bearer',
      expires_in: tokens.expiresIn,
      refresh_token: tokens.refreshToken,
      scope: SCOPE,
    });
  }

  /** Tokens only ever work here, so refuse to make one for another server (RFC 8707). */
  function isThisServer(params: URLSearchParams): boolean {
    return params.getAll('resource').every((value) => {
      return URL.canParse(value) && new URL(value).href.replace(/\/$/, '') === resource;
    });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const [pathname = '', query] = (req.url ?? '').split('?');
    const routes: Record<string, Partial<Record<string, () => unknown>>> = {
      '/.well-known/oauth-protected-resource/mcp': { GET: () => sendJson(res, 200, resourceMetadata) },
      '/.well-known/oauth-protected-resource': { GET: () => sendJson(res, 200, resourceMetadata) },
      '/.well-known/oauth-authorization-server': { GET: () => sendJson(res, 200, serverMetadata) },
      '/register': { POST: () => register(req, res) },
      '/authorize': {
        GET: () => authorize(req, res, new URLSearchParams(query)),
        POST: () => authorize(req, res, new URLSearchParams(query)),
      },
      '/token': { POST: () => token(req, res) },
    };
    const route = Object.hasOwn(routes, pathname) ? routes[pathname]! : undefined;
    if (!route) return false;
    const answer = route[req.method ?? ''];
    if (!answer) {
      res.writeHead(405, { Allow: Object.keys(route).join(', ') }).end();
      return true;
    }
    try {
      await answer();
    } catch (error) {
      if (!(error instanceof BodyTooLarge)) throw error;
      // The rest of the body is not read, so this connection cannot be used again.
      res.writeHead(413, { Connection: 'close' }).end();
    }
    return true;
  }

  return {
    challenge: `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"`,
    handle,
  };
}

function findApp(redirectUri: string) {
  return APPS.find((app) => app.redirectUri.test(redirectUri));
}

/**
 * The client id is the registered addresses themselves, so that strangers who register write nothing
 * to Redis. It needs no signature: an invented one still cannot name an address outside APPS.
 */
function toClientId(uris: string[]): string {
  return Buffer.from(JSON.stringify(uris)).toString('base64url');
}

function redirectUrisOf(clientId: string): string[] {
  try {
    return redirectUris.parse(JSON.parse(Buffer.from(clientId, 'base64url').toString('utf8')));
  } catch {
    return [];
  }
}

class BodyTooLarge extends Error {}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) throw new BodyTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  return new URLSearchParams(await readBody(req));
}

/** Undefined when the body is not JSON. */
async function readJson(req: IncomingMessage): Promise<unknown> {
  const body = await readBody(req);
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res
    .writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    .end(JSON.stringify(value));
}

/** Only fixed text and addresses that match APPS go into the page, so nothing needs escaping. */
function approvalForm(app: string, redirectUri: string, problem?: string): string {
  return `<h1>${app}에 메모장을 연결할까요?</h1>
<p>${app}가 모든 메모, 프롬프트, 복습 카드를 읽고, 저장하고, 지울 수 있게 됩니다. 읽기 전용 키를 넣으면 읽기만 할 수 있습니다. 허용하면 <strong>${new URL(redirectUri).hostname}</strong>으로 돌아갑니다.</p>
<p>내가 방금 ${app}에서 연결을 시작한 것이 아니라면 이 창을 닫으세요.</p>
<form method="post">
<label for="api_key">API 키</label>
<input id="api_key" name="api_key" type="password" autocomplete="off" required autofocus>
${problem === undefined ? '' : `<p role="alert">${problem}</p>`}
<button>허용</button>
</form>`;
}

function sendPage(res: ServerResponse, status: number, body: string): void {
  res
    .writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      // No form-action here: browsers also apply it to the redirect back to the app.
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      // With no-referrer, browsers would send "Origin: null" with the form, which the server rejects.
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    })
    .end(`<!doctype html>
<html lang="ko">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>메모장 연결</title>
<style>
:root { color-scheme: light dark; }
body { font: 16px/1.6 system-ui, sans-serif; max-width: 26rem; margin: 10vh auto; padding: 0 1.25rem; word-break: keep-all; }
h1 { font-size: 1.4rem; line-height: 1.35; }
label { display: block; font-weight: 600; margin-top: 1.5rem; }
input, button { font: inherit; box-sizing: border-box; width: 100%; padding: .65rem .8rem; border-radius: .5rem; border: 1px solid #888; }
button { margin-top: 1rem; border: 0; background: #1f5fd0; color: #fff; font-weight: 600; cursor: pointer; }
[role=alert] { color: light-dark(#b3261e, #ff8a80); margin: .5rem 0 0; }
</style>
${body}
</html>
`);
}
