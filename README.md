# zzemal_memo_mcp

Claude, ChatGPT, Gemini, Claude Code가 같은 기억을 쓰는 개인용 공용 메모장 MCP 서버입니다.
할 일과 설계 원칙은 [BACKLOG.md](BACKLOG.md)에 있습니다.

> 아직 본문 암호화(2번)와 인증(4번)이 없습니다. 그래서 서버는 이 컴퓨터(`127.0.0.1`)에서만 접속을 받습니다.
> 두 항목이 끝나기 전에는 민감한 메모를 저장하거나 외부에 공개하지 마세요.

## 개발

Node.js 22.12 이상과 Redis가 필요합니다.

```sh
npm ci
docker run --rm -d -p 127.0.0.1:6379:6379 redis:7-alpine
npm run dev        # http://127.0.0.1:3000/mcp
npm run typecheck
npm test           # 실제 Redis에 임의의 키 접두사로 쓰고, 끝나면 그 키만 지웁니다
```

| 환경 변수 | 기본값 |
| --- | --- |
| `REDIS_URL` | `redis://127.0.0.1:6379` |
| `PORT` | `3000` |

## 도구

| 도구 | 하는 일 |
| --- | --- |
| `memo_save` | 새 메모를 저장하고 id를 돌려준다 |
| `memo_read` | id로 메모 전체를 읽는다 |
| `memo_list` | 메모 id와 미리보기 목록을 돌려준다 |
| `memo_delete` | id로 메모를 지운다 |
