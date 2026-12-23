# zzemal_memo_mcp

Claude, ChatGPT, Gemini, Claude Code가 같은 기억을 쓰는 개인용 공용 메모장 MCP 서버입니다.
할 일과 설계 원칙은 [BACKLOG.md](BACKLOG.md)에 있습니다.

> 아직 인증(4번)이 없습니다. 그래서 서버는 이 컴퓨터(`127.0.0.1`)에서만 접속을 받습니다.
> 이 항목이 끝나기 전에는 외부에 공개하지 마세요.

## 개발

Node.js 22.12 이상과 Redis가 필요합니다.

```sh
npm ci
docker run --rm -d -p 127.0.0.1:6379:6379 redis:7-alpine
export MEMO_ENCRYPTION_KEY="1:$(openssl rand -base64 32)"   # 처음 한 번만 만들고 비밀 저장소에 보관합니다
npm run dev        # http://127.0.0.1:3000/mcp
npm run typecheck
npm test           # 실제 Redis에 임의의 키 접두사로 쓰고, 끝나면 그 키만 지웁니다
```

| 환경 변수 | 기본값 |
| --- | --- |
| `REDIS_URL` | `redis://127.0.0.1:6379` |
| `PORT` | `3000` |
| `MEMO_ENCRYPTION_KEY` | 없음(필수). `<키 버전>:<32바이트 키의 base64>` |

## 암호화

메모 본문과 태그는 AES-256-GCM으로 암호화해 저장하고, 어떤 키로 암호화했는지 키 버전을 함께 남깁니다.
키를 잃어버리면 메모를 되살릴 수 없습니다. 키 교체(6번)가 생기기 전에는 키와 버전을 바꾸지 마세요.
태그 검색에는 암호화 키에서 파생한 키로 만든 HMAC-SHA256 해시를 씁니다. 대소문자까지 정확히 같은 태그만 찾습니다.
메모 id, 저장 시각, 키 버전, 태그 해시는 암호화하지 않습니다.

## 도구

| 도구 | 하는 일 |
| --- | --- |
| `memo_save` | 새 메모를 태그(선택)와 함께 저장하고 id를 돌려준다 |
| `memo_read` | id로 메모 전체와 태그를 읽는다 |
| `memo_list` | 메모 id, 태그, 미리보기를 최신순으로 돌려준다. `tag`를 주면 그 태그가 붙은 메모만 찾는다 |
| `memo_delete` | id로 메모를 지운다 |
