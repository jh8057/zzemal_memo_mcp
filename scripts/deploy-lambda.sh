#!/usr/bin/env bash
# Deploys the server to AWS Lambda Web Functions. See "AWS Lambda에 배포" in README.md.
# Run it again to deploy a change. The address stays the same.
set -euo pipefail
cd "$(dirname "$0")/.."

NAME="${MEMO_LAMBDA_NAME:-zzemal-memo}"
# Upstash should be in the same region. Not every region has Web Functions.
REGION="${MEMO_LAMBDA_REGION:-ap-northeast-1}"
ENDPOINT=main

die() { echo "$1" >&2; exit 1; }
# The AWS CLI prints whatever it is asked for, so ask only for what is needed: the answers of these
# commands also hold the environment variables, with the encryption key.
endpoint_domain() {
  aws lambda-web get-web-function-endpoint --region "$REGION" --no-cli-pager \
    --function-name "$NAME" --endpoint-name "$ENDPOINT" --query domainName --output text
}
deploy() {
  aws lambda-web deploy --name "$NAME" --endpoint-name "$ENDPOINT" --region "$REGION" \
    --no-cli-pager "$@" >/dev/null
}

command -v aws >/dev/null || die 'AWS CLI가 없습니다. brew install awscli 로 설치하세요.'
aws lambda-web deploy help >/dev/null 2>&1 ||
  die 'AWS CLI가 오래되어 lambda-web 명령이 없습니다. brew upgrade awscli 로 올리세요.'
aws sts get-caller-identity --region "$REGION" --no-cli-pager >/dev/null ||
  die 'AWS에 로그인되어 있지 않습니다. aws login 을 먼저 실행하세요.'
[ -f .env ] || die '.env 파일이 없습니다. README의 "Upstash 준비"를 먼저 하세요.'

# Lets Node read .env the same way as the server does. A value set in the shell wins, as in npm run.
env_value() { node --env-file=.env -p 'process.env[process.argv[1]] ?? ""' "$1"; }
REDIS_URL="$(env_value REDIS_URL)"
MEMO_ENCRYPTION_KEY="$(env_value MEMO_ENCRYPTION_KEY)"
MEMO_PREVIOUS_ENCRYPTION_KEY="$(env_value MEMO_PREVIOUS_ENCRYPTION_KEY)"
RATE_LIMIT_PER_MINUTE="$(env_value RATE_LIMIT_PER_MINUTE)"
[[ "$REDIS_URL" == rediss://* ]] || die '.env의 REDIS_URL이 rediss://로 시작하지 않습니다.'
[ -n "$MEMO_ENCRYPTION_KEY" ] || die '.env에 MEMO_ENCRYPTION_KEY가 없습니다.'
# The server would refuse to start with it, after the deploy.
[[ "$RATE_LIMIT_PER_MINUTE" =~ ^([1-9][0-9]{0,8})?$ ]] ||
  die '.env의 RATE_LIMIT_PER_MINUTE는 1부터 999999999까지의 정수여야 합니다.'

# Only what the server needs to run: no .env, tests or development packages.
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
echo '빌드하는 중...'
npm ci --loglevel=error --no-audit --no-fund >/dev/null
# Finds a wrong address or password now, instead of after the deploy.
api_keys="$(npm run --silent api-key -- list)" || die 'Redis에 연결하지 못했습니다. .env의 REDIS_URL을 확인하세요.'
# The server would refuse to start with a wrong key, after the deploy replaced the working one.
npm run --silent check-keys || die '.env의 암호화 키로는 서버가 켜지지 않아 배포하지 않았습니다. 위의 이유를 확인하세요.'
npm run --silent build -- --outDir "$stage/dist"
cp package.json package-lock.json "$stage/"
(cd "$stage" && npm ci --loglevel=error --no-audit --no-fund --omit=dev --ignore-scripts >/dev/null)

settings=(
  --env AWS_LAMBDA_NODEJS_ENTRYPOINT=dist/index.js
  # Enough for a large backup. The default is 30.
  --timeout-seconds 120
  --env "REDIS_URL=$REDIS_URL"
  --env "MEMO_ENCRYPTION_KEY=$MEMO_ENCRYPTION_KEY"
)
if [ -n "$MEMO_PREVIOUS_ENCRYPTION_KEY" ]; then
  settings+=(--env "MEMO_PREVIOUS_ENCRYPTION_KEY=$MEMO_PREVIOUS_ENCRYPTION_KEY")
fi
if [ -n "$RATE_LIMIT_PER_MINUTE" ]; then
  settings+=(--env "RATE_LIMIT_PER_MINUTE=$RATE_LIMIT_PER_MINUTE")
fi

echo "AWS Lambda($REGION)에 올리는 중..."
if domain="$(endpoint_domain 2>/dev/null)"; then
  # Left out, these would stay from an earlier deploy, such as during a key change. The AWS CLI
  # refuses --unset-env when it creates the function.
  [ -n "$MEMO_PREVIOUS_ENCRYPTION_KEY" ] || settings+=(--unset-env MEMO_PREVIOUS_ENCRYPTION_KEY)
  [ -n "$RATE_LIMIT_PER_MINUTE" ] || settings+=(--unset-env RATE_LIMIT_PER_MINUTE)
  deploy --code "$stage" "${settings[@]}" --env "PUBLIC_HOST=$domain"
else
  # A mistake must not become expensive: two copies of the server are the lowest limit there is.
  deploy --code "$stage" "${settings[@]}" --runtime nodejs24.x --max-environments 2 --create
  # The address is known only now, and OAuth needs it.
  domain="$(endpoint_domain)"
  deploy --env "PUBLIC_HOST=$domain"
fi

# Lambda does not check that the server starts, and a new version takes a moment to get requests.
echo '서버가 켜지는지 확인하는 중...'
for _ in $(seq 1 20); do
  if [ "$(curl --silent --max-time 30 "https://$domain/healthz" || true)" = ok ]; then
    # Claude and ChatGPT find the sign-in page through this header.
    if ! curl --silent --max-time 30 --include "https://$domain/mcp" |
      grep -i '^www-authenticate:.*resource_metadata' >/dev/null; then
      echo '주의: 로그인 안내 헤더가 오지 않습니다. Claude 앱과 ChatGPT 연결이 안 될 수 있습니다.' >&2
    fi
    [ -n "$api_keys" ] || echo '아직 API 키가 없습니다. npm run api-key -- create <이름> 으로 만드세요.'
    echo "완료. AI에 넣을 주소: https://$domain/mcp"
    exit 0
  fi
  sleep 3
done
die "배포했지만 https://$domain/healthz 가 응답하지 않습니다. AWS 콘솔의 Lambda > Web Functions에서 로그를 확인하세요."
