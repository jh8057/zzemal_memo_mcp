# zzemal_memo_mcp

Claude, ChatGPT, Gemini, Claude Code가 같은 기억을 쓰는 개인용 공용 메모장 MCP 서버입니다.
할 일과 설계 원칙은 [BACKLOG.md](BACKLOG.md)에 있습니다.

> 아직 배포 설정(7번)이 없습니다. 그래서 서버는 이 컴퓨터(`127.0.0.1`)에서만 접속을 받습니다.

## 개발

Node.js 22.12 이상과 Redis가 필요합니다.

```sh
npm ci
docker run --rm -d -p 127.0.0.1:6379:6379 redis:7-alpine
export MEMO_ENCRYPTION_KEY="1:$(openssl rand -base64 32)"   # 처음 한 번만 만들고 비밀 저장소에 보관합니다
npm run api-key -- create my-laptop   # 접속에 쓸 API 키를 만듭니다
npm run dev        # http://127.0.0.1:3000/mcp
npm run typecheck
npm test           # 실제 Redis에 임의의 키 접두사로 쓰고, 끝나면 그 키만 지웁니다
```

| 환경 변수 | 기본값 |
| --- | --- |
| `REDIS_URL` | `redis://127.0.0.1:6379` |
| `PORT` | `3000` |
| `MEMO_ENCRYPTION_KEY` | 없음(필수). `<키 버전>:<32바이트 키의 base64>` |
| `RATE_LIMIT_PER_MINUTE` | `120`. API 키마다 1분에 받는 HTTP 요청 수 |

## API 키

모든 요청에 `Authorization: Bearer <API 키>` 헤더가 필요합니다. AI마다 키를 따로 만들면 하나만 골라 폐기할 수 있습니다.

```sh
npm run api-key -- create claude-code   # 키를 한 번만 보여 줍니다
npm run api-key -- list                 # 이름과 만든 시각
npm run api-key -- revoke claude-code   # 다음 요청부터 막힙니다
```

이 명령은 `REDIS_URL`의 Redis에 바로 연결합니다. Redis에는 키의 SHA-256 해시만 저장하므로 잃어버린 키는 다시 볼 수 없습니다.
키가 없거나 틀리면 401, 1분 요청 수를 넘기면 429와 `Retry-After`를 돌려줍니다.
MCP 클라이언트는 도구를 한 번 부를 때 HTTP 요청을 여러 번 보낼 수 있습니다.

## 암호화

메모 본문과 태그는 AES-256-GCM으로 암호화해 저장하고, 어떤 키로 암호화했는지 키 버전을 함께 남깁니다.
키를 잃어버리면 메모를 되살릴 수 없습니다. 키 교체(6번)가 생기기 전에는 키와 버전을 바꾸지 마세요.
태그 검색에는 암호화 키에서 파생한 키로 만든 HMAC-SHA256 해시를 씁니다. 대소문자까지 정확히 같은 태그만 찾습니다.
메모 id, 저장 시각, 키 버전, 태그 해시는 암호화하지 않습니다.

## 백업과 복원

`GET /backup`은 모든 메모를 암호문 그대로 내보냅니다. MCP와 같은 API 키를 씁니다.
백업에는 암호화 키와 API 키가 들어 있지 않습니다. 복원하려면 `MEMO_ENCRYPTION_KEY`가 꼭 필요하니 백업과 다른 곳에 따로 보관하세요.

### 맥미니에서 매일 백업하기

1. 저장소를 받은 폴더에서 `npm ci && npm run build`를 실행합니다.
2. 백업용 API 키를 만들고(`npm run api-key -- create mac-mini-backup`), 같은 폴더에 `.env.backup` 파일을 만들어 `chmod 600 .env.backup`으로 잠급니다.

   ```sh
   MEMO_SERVER_URL=   # 서버 주소. 이 컴퓨터가 아니면 https여야 합니다
   MEMO_API_KEY=
   ```

3. 한 번 직접 실행해 봅니다.

   ```sh
   node --env-file=.env.backup dist/commands/backup.js ~/memo-backups
   ```

4. [scripts/com.zzemal.memo-backup.plist](scripts/com.zzemal.memo-backup.plist)를 `~/Library/LaunchAgents/`에 복사하고, `/Users/YOU`와 node 경로(`which node`)를 고친 뒤 등록합니다. 매일 04:30에 실행되고, 그때 잠자고 있었으면 깨어난 뒤 실행됩니다.

   ```sh
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.zzemal.memo-backup.plist
   launchctl kickstart gui/$(id -u)/com.zzemal.memo-backup   # 지금 한 번 실행
   ```

실행할 때마다 `memos-<UTC 시각>.ndjson` 파일이 새로 생기고, 끝까지 받은 백업만 저장합니다. 오래된 파일은 자동으로 지우지 않습니다.
결과는 `~/Library/Logs/memo-backup.log`에 남습니다.

### 복원하기

```sh
# REDIS_URL과, 백업할 때 쓰던 MEMO_ENCRYPTION_KEY를 설정한 뒤 실행합니다
npm run restore -- ~/memo-backups/memos-20260101T000000000Z.ndjson
```

파일이 온전한지, 지금 키로 모든 메모를 풀 수 있는지 먼저 확인하고 하나라도 문제가 있으면 아무것도 쓰지 않습니다.
이미 있는 메모는 건너뛰므로 다시 실행해도 됩니다. 백업한 뒤에 지운 메모는 다시 살아납니다. API 키는 새로 만들어야 합니다.

## 도구

| 도구 | 하는 일 |
| --- | --- |
| `memo_save` | 새 메모를 태그(선택)와 함께 저장하고 id를 돌려준다 |
| `memo_read` | id로 메모 전체와 태그를 읽는다 |
| `memo_list` | 메모 id, 태그, 미리보기를 최신순으로 돌려준다. `tag`를 주면 그 태그가 붙은 메모만 찾는다 |
| `memo_delete` | id로 메모를 지운다 |
