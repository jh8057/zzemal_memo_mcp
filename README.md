# zzemal_memo_mcp

Claude, ChatGPT, Claude Code, Gemini CLI가 같은 기억을 쓰는 개인용 공용 메모장 MCP 서버입니다.
서버는 AWS Lambda(도쿄)에, 메모는 Upstash Redis에 두고 씁니다.
할 일과 설계 원칙은 [BACKLOG.md](BACKLOG.md)에 있습니다. 처음부터 하나씩 따라 하려면 [설치 안내](docs/setup-guide.html)를 내려받아 브라우저로 여세요.

> 따로 설정하지 않으면 서버는 이 컴퓨터(`127.0.0.1`)에서만 접속을 받습니다. 다른 기기에서 쓰려면 [배포](#배포)하세요.

## 전체 구조

MCP는 AI가 외부 도구를 쓸 때 따르는 통신 규칙입니다. 이 저장소는 그 규칙대로 대답하는 **MCP 서버**이고, AWS Lambda에서 돌아갑니다. AI에 넣는 주소 끝의 `/mcp`가 AI의 요청을 받는 창구입니다.

```mermaid
flowchart LR
  subgraph AI["AI"]
    apps["Claude 앱, ChatGPT"]
    cli["Claude Code, Gemini CLI"]
  end
  subgraph PC["내 컴퓨터 (맥미니)"]
    cmd["관리 명령<br/>api-key, usage 등"]
    backup["매일 백업"]
  end
  server["MCP 서버 (AWS Lambda)<br/>키 확인, 암호화, 복호화"]
  db[("Upstash Redis<br/>암호화한 메모, API 키의 해시")]

  apps -->|"/mcp + 토큰"| server
  cli -->|"/mcp + API 키"| server
  backup -->|"/backup + 백업용 API 키"| server
  server <-->|"REDIS_URL"| db
  cmd -->|"REDIS_URL"| db
```

- AI와 백업은 서버를 거치고, 관리 명령은 서버를 거치지 않고 Upstash에 바로 연결합니다.
- 메모는 서버가 암호화해서 Upstash에 저장하고, 읽을 때 풀어서 AI에게 줍니다. 백업은 암호문 그대로 받습니다.
- 키를 어떻게 확인하는지는 [연결과 인증](#연결과-인증)에 있습니다.

## 개발

Node.js 24 이상과 Redis가 필요합니다.

```sh
npm ci
docker run --rm -d -p 127.0.0.1:6379:6379 redis:7-alpine
export MEMO_ENCRYPTION_KEY="1:$(openssl rand -base64 32)"   # 처음 한 번만 만들고 비밀 저장소에 보관합니다
npm run api-key -- create my-laptop   # 접속에 쓸 API 키를 만듭니다
npm run dev        # http://127.0.0.1:3000/mcp
npm run typecheck
npm test           # 실제 Redis에 임의의 키 접두사로 쓰고, 끝나면 그 키만 지웁니다
```

환경 변수는 저장소 폴더의 `.env` 파일에 적어도 됩니다. `npm run`의 `dev`, `start`, `api-key`, `restore`, `rotate-key`, `check-keys`, `usage`가 이 파일을 읽고, 셸에 설정한 값이 있으면 그 값을 먼저 씁니다.
`npm test`는 `.env`를 읽지 않으므로 Upstash에 쓰지 않습니다. 셸에서 `REDIS_URL`을 Upstash 주소로 `export`한 채 테스트하지는 마세요.

| 환경 변수 | 기본값 |
| --- | --- |
| `REDIS_URL` | `redis://127.0.0.1:6379`. [Upstash](#upstash-준비)는 `rediss://`로 시작하는 주소 |
| `PORT` | `3000` |
| `MEMO_ENCRYPTION_KEY` | 없음(필수). `<키 버전>:<32바이트 키의 base64>` |
| `MEMO_PREVIOUS_ENCRYPTION_KEY` | 없음. [키를 교체](#암호화-키-교체)하는 동안에만 넣는 이전 키 |
| `RATE_LIMIT_PER_MINUTE` | `120`. API 키마다 1분에 받는 HTTP 요청 수 |
| `HOST` | `127.0.0.1`. Docker 이미지에서는 `0.0.0.0` |
| `PUBLIC_HOST` | 없음. 배포한 서버의 호스트 이름(`https://` 없이). 있어야 OAuth가 켜진다. Lambda 배포 스크립트가 자동으로 넣는다 |

## Upstash 준비

메모는 [Upstash](https://upstash.com) Redis에 저장합니다. 서버를 어디서 켜든 이 준비는 같습니다.

1. Upstash에서 Redis 데이터베이스를 만듭니다. 지역은 서버와 가까울수록 좋습니다. **Eviction은 꺼 둡니다**(기본값). 켜면 용량이 찼을 때 오래된 메모가 지워집니다.
2. 데이터베이스 화면의 Connect에서 TCP 주소를 복사합니다. `rediss://`로 시작해야 합니다. REST 주소(`https://`)와 토큰은 쓰지 않습니다.
3. 암호화 키를 만들어 비밀 저장소에 보관합니다: `echo "1:$(openssl rand -base64 32)"`
4. 내 컴퓨터의 저장소 폴더에서 `npm ci`를 실행하고, `.env` 파일을 만들어 `chmod 600 .env`로 잠급니다. 이 파일은 git에 올라가지 않습니다.

   ```sh
   REDIS_URL=             # 2의 주소. 비밀번호가 들어 있습니다
   MEMO_ENCRYPTION_KEY=   # 3의 키
   ```

5. `npm run api-key -- create <이름>`으로 [API 키](#api-키)를 만듭니다. 키가 나오면 Upstash에 연결된 것입니다. AI마다 하나씩 만드세요.

서버를 내 컴퓨터에서 쓴다면 `npm run build && npm start`로 켜고 바로 [AI를 연결](#ai-연결)하면 됩니다.

무료 한도는 저장 용량 250MB, 월 50만 명령입니다([요금](https://upstash.com/docs/redis/overall/billing)). 이 서버는 대략 이만큼 씁니다. Upstash는 Lua 스크립트를 `EVAL` 하나에 안에서 부른 명령 수를 더해 세고, `MULTI`와 `EXEC`도 하나씩 셉니다. 아래 표도 그렇게 셌고, 첫 줄을 뺀 나머지에는 요청마다 드는 첫 줄의 명령이 들어 있지 않습니다.

| 하는 일 | Redis 명령 수 |
| --- | --- |
| 모든 HTTP 요청의 API 키 확인과 요청 제한 | 3(OAuth로 연결한 앱은 4) |
| OAuth로 연결한 앱의 토큰 갱신(쓰는 동안 한 시간에 한 번쯤) | 14쯤 |
| 메모 저장 | 7 + 태그 수 |
| 메모 읽기 | 2 |
| 메모 고치기 | 5 + 예전 태그 수 + 새 태그 수(태그를 그대로 두어도 두 번 셈) |
| 메모 삭제(휴지통으로 옮기기) | 10 + 태그 수 |
| 메모 되돌리기 | 8 + 태그 수 |
| 목록 | 2 + 돌려준 메모 수(이어 보면 3 더) |
| 검색 | 2 + 살펴본 메모 수 |
| 태그 목록 | 2 + 전체 메모 수 |
| 프롬프트 저장 | 4(덮어쓰면 3) |
| 프롬프트 꺼내기, 목록, 삭제 | 2 |
| 복습 카드 저장 | 7(덱이 있으면 8) |
| 복습 카드 읽기 | 2 |
| 복습 카드 한꺼번에 넣기 | 1 + 카드 수 × 6(덱이 있으면 7, 이미 있어서 건너뛴 카드는 3) |
| 복습 카드 채점 | 8(덱이 있으면 9) |
| 복습 카드 삭제 | 7(덱이 있으면 8) |
| 복습할 카드 | 2 + 돌려준 카드 수 |
| 복습 카드 목록 | 2 + 돌려준 카드 수 |
| 복습 통계 | 4 + 카드 수 |
| 백업 | 4 + 전체 메모와 카드 수 |

검색은 메모를 최신순으로 50개씩 읽으며 `limit`만큼 찾으면 멈춥니다. 찾는 메모가 적거나 없으면 전체 메모(태그를 주면 그 태그의 메모)를 살펴봅니다. 메모가 1,000개면 검색 한 번에 명령을 1,000개쯤 쓰는 셈입니다.

연결을 유지하려고 10초마다 보내는 `PING`은 요금에 들어가지 않습니다.

## 배포

### AWS Lambda에 배포

[scripts/deploy-lambda.sh](scripts/deploy-lambda.sh)가 [Lambda Web Functions](https://docs.aws.amazon.com/lambda/latest/dg/web-functions.html)에 올립니다. Node.js 서버를 그대로 실행하므로 따로 바꿀 코드가 없습니다.

1. [Upstash를 준비](#upstash-준비)합니다. 스크립트의 기본 지역이 도쿄(`ap-northeast-1`)이므로 Upstash도 도쿄로 만듭니다. Web Functions는 아직 일부 지역에서만 쓸 수 있고 서울은 없습니다.
2. AWS에 가입하고 [Budgets](https://console.aws.amazon.com/billing/home#/budgets)에서 예산 알림을 만듭니다.
3. AWS CLI를 설치하고 로그인합니다. `lambda-web` 명령이 있는 최신 버전이어야 합니다.

   ```sh
   brew install awscli
   aws login
   ```

4. 배포합니다. `.env`의 `REDIS_URL`과 `MEMO_ENCRYPTION_KEY`를, 있으면 `MEMO_PREVIOUS_ENCRYPTION_KEY`와 `RATE_LIMIT_PER_MINUTE`도 함께 올립니다. 올리기 전에 Redis 연결과 암호화 키가 맞는지를, 올린 뒤에 서버가 켜졌는지와 로그인 안내 헤더가 오는지를 확인합니다. 끝나면 [AI에 넣을 주소](#ai-연결)가 나옵니다.

   ```sh
   ./scripts/deploy-lambda.sh
   ```

코드나 `.env`를 바꾼 뒤에는 같은 명령을 다시 실행합니다. `.env`에서 지운 선택 설정은 서버에서도 지워집니다. 주소는 바뀌지 않습니다. `main`에 머지해도 자동으로 배포되지는 않습니다.
이름과 지역은 `MEMO_LAMBDA_NAME`, `MEMO_LAMBDA_REGION` 환경 변수로 바꿉니다.
요청이 없으면 서버가 꺼지고, 다음 요청 때 새로 켜집니다. 서버는 동시에 2대까지만 켜지게 해 두었습니다.
비밀값은 Lambda의 환경 변수에 저장되므로, 이 AWS 계정에서 함수 설정을 볼 수 있는 사람은 읽을 수 있습니다.
[요금](https://aws.amazon.com/lambda/pricing/)은 요청 100만 건에 $0.30, 실제로 쓴 CPU 1초에 $0.0000277, 켜져 있는 동안 쓴 메모리 1GB·초에 $0.0000037입니다(미국 동부 기준). 메모리 150MB로 한 달 내내 켜져 있어도 메모리 요금은 $1.5쯤입니다.

지우려면 `aws lambda-web delete-web-function --function-name zzemal-memo --region ap-northeast-1`을 실행합니다. 배포할 때 만든 S3 버킷, IAM 역할, 로그는 따로 지워야 합니다.

### 다른 곳에 배포

[Dockerfile](Dockerfile)로 어디에나 배포할 수 있습니다. `REDIS_URL`, `MEMO_ENCRYPTION_KEY`, `PUBLIC_HOST`를 설정하고, API 키가 노출되지 않도록 반드시 HTTPS를 처리하는 프록시 뒤에 두세요.

## AI 연결

주소는 `https://<서버 주소>/mcp`입니다. 내 컴퓨터에서 켠 서버라면 `http://127.0.0.1:3000/mcp`를 씁니다.
Claude 앱과 ChatGPT는 [배포](#배포)한 서버에만 연결할 수 있습니다. 두 앱은 인터넷에서 서버에 접속하고, 서버도 `PUBLIC_HOST`가 정해져 있을 때만 OAuth를 켭니다.

### Claude 앱

1. `npm run api-key -- create claude-app`으로 [API 키](#api-키)를 만듭니다.
2. [커넥터 설정](https://claude.ai/customize/connectors)에서 **Add > Add custom connector**를 누르고 `https://<서버 주소>/mcp`를 넣습니다.
3. 로그인 방식은 **OAuth**, 클라이언트는 **Automatic registration (DCR)**로 두고 추가한 뒤 연결합니다.
4. 메모장 연결 화면이 열리면 1의 키를 넣고 **허용**을 누릅니다.

### ChatGPT

1. `npm run api-key -- create chatgpt`로 API 키를 만듭니다.
2. 웹에서 [플러그인](https://chatgpt.com/plugins)의 더하기 버튼 > **Add custom MCP server**를 누르고 `https://<서버 주소>/mcp`를 넣습니다.
3. 인증은 **OAuth**로, 클라이언트 등록은 DCR(동적 등록)로 둡니다. 플러그인을 만들고 설치합니다.
4. 메모장 연결 화면이 열리면 1의 키를 넣고 **허용**을 누릅니다.

두 앱의 메뉴 이름은 바뀔 수 있습니다. 요금제에 따라 메뉴가 없을 수도 있습니다.

### OAuth 연결이 하는 일

- 앱에는 API 키가 아니라 1시간짜리 토큰을 주고, 앱이 알아서 새로 받습니다. 90일 동안 쓰지 않으면 다시 연결해야 합니다.
- 토큰으로는 `/mcp`만 쓸 수 있고 `/backup`은 쓸 수 없습니다. Redis에는 토큰의 해시만 저장합니다.
- 앱은 연결할 때 넣은 API 키의 권한을 따릅니다. 읽기 전용 키를 넣으면 읽기만 할 수 있고, 백업용 키로는 연결할 수 없습니다.
- 연결할 때 넣은 API 키를 폐기하면 그 앱도 바로 끊깁니다. 사용 기록과 요청 제한도 그 키의 이름으로 셉니다.
- 연결 허용은 Claude와 ChatGPT의 정해진 주소로만 돌아갑니다. 다른 앱은 등록할 수 없습니다.

### Claude Code

```sh
read -rs MEMO_API_KEY   # API 키를 붙여 넣고 Enter. 화면과 셸 기록에 남지 않습니다
claude mcp add --transport http --scope user memo https://<서버 주소>/mcp \
  --header "Authorization: Bearer $MEMO_API_KEY"
claude mcp list         # memo가 Connected로 나오면 됩니다
```

키는 `~/.claude.json`에 저장됩니다. `--scope user`는 모든 프로젝트에서 쓰겠다는 뜻입니다.

### Gemini CLI

`~/.gemini/settings.json`에 추가합니다. 이미 `mcpServers`가 있으면 그 안에 `memo`만 넣으세요.

```json
{
  "mcpServers": {
    "memo": {
      "httpUrl": "https://<서버 주소>/mcp",
      "headers": { "Authorization": "Bearer $MEMO_API_KEY" }
    }
  }
}
```

`MEMO_API_KEY` 환경 변수에 API 키를 넣고 `gemini mcp list`를 실행해 memo가 Connected인지 봅니다. 신뢰하지 않은 폴더에서는 Disabled로 나옵니다.

## 연결과 인증

서버 주소를 알면 누구나 접속을 시도할 수 있으므로, 서버는 API 키로 주인이 허용한 연결인지 확인합니다.

### 내 컴퓨터에서 만든 키를 서버가 아는 이유

내 컴퓨터와 서버가 같은 Upstash를 보기 때문입니다. 키를 서버로 보내 등록하는 과정은 없습니다.

1. `npm run api-key -- create <이름>`을 실행하면 내 컴퓨터가 무작위 키를 만들고, `REDIS_URL`로 Upstash에 접속해 키의 해시를 저장합니다. 해시는 원래 키로 되돌릴 수 없는 지문 같은 값입니다.
2. 서버는 요청에 들어온 키를 같은 방식으로 해시합니다.
3. 같은 해시가 Upstash에 있으면 맞는 키입니다. 없으면 거절합니다.

그래서 다른 사람이 이 저장소를 받아 키를 만들어도 내 서버에서는 통하지 않습니다. `REDIS_URL`을 모르면 내 Upstash에 해시를 넣을 수 없기 때문입니다.

### Claude 앱과 ChatGPT가 연결되는 순서

연결할 때 열리는 "메모장을 연결할까요?" 화면은 이 서버가 보여 주는 페이지입니다([src/oauth-http.ts](src/oauth-http.ts)). 여기에 넣은 키는 서버만 받고, 앱에는 토큰(기간이 정해진 출입증)만 갑니다.

```mermaid
sequenceDiagram
  actor me as 나 (브라우저)
  participant app as Claude 앱, ChatGPT
  participant server as MCP 서버
  participant db as Upstash

  me->>app: 서버 주소를 넣고 연결
  app->>server: /mcp 요청
  server-->>app: 401, 로그인할 곳 안내
  app->>me: 서버의 연결 화면을 연다
  me->>server: API 키를 넣고 허용
  server->>db: 키의 해시가 있는지 확인
  db-->>server: 있음
  server-->>me: 일회용 코드와 함께 앱으로 돌려보냄
  me->>app: 일회용 코드
  app->>server: 코드를 토큰으로 교환
  server-->>app: 1시간짜리 토큰과 갱신용 토큰
  app->>server: 이후 모든 /mcp 요청에 토큰을 보냄
```

토큰의 기간과 권한은 [OAuth 연결이 하는 일](#oauth-연결이-하는-일)에 있습니다. Claude Code와 Gemini CLI는 이 과정 없이 API 키를 요청마다 직접 보냅니다.

### 비밀값마다 막는 것

| 비밀값 | 있는 곳 | 새면 생기는 일 |
| --- | --- | --- |
| `REDIS_URL` | `.env`, 서버의 환경 변수 | 데이터를 지우거나 바꿀 수 있고, **API 키를 새로 만들 수 있습니다**. 서버 주소까지 알면 그 키로 접속해 메모를 읽을 수 있습니다 |
| `MEMO_ENCRYPTION_KEY` | `.env`, 서버의 환경 변수, 비밀 저장소 | 이것만으로는 아무것도 못 합니다. `REDIS_URL`이나 백업 파일까지 있으면 메모를 풀 수 있습니다 |
| API 키 | 만든 사람, Claude Code 등의 설정 | 서버 주소를 알면 그 키의 권한만큼 쓸 수 있습니다. 폐기하면 바로 막힙니다 |

API 키를 만드는 데는 `REDIS_URL`만 있으면 되고 `MEMO_ENCRYPTION_KEY`는 필요 없습니다. 암호화 키는 Upstash의 데이터나 백업 파일만 샜을 때 내용을 지켜 줍니다. 서버는 맞는 API 키로 온 요청에는 메모를 풀어서 주므로, `REDIS_URL`이 샜을 때는 암호화만으로 막을 수 없습니다.

`REDIS_URL`이 샜다면:

1. Upstash에서 데이터베이스 비밀번호를 바꾸고, `.env`와 서버의 `REDIS_URL`을 새 주소로 바꿉니다. Lambda는 `./scripts/deploy-lambda.sh`를 다시 실행합니다.
2. `npm run api-key -- list`에 나오는 키를 **모두** 폐기하고 새로 만듭니다. 모르는 키만 지우면 원래 있던 키에 몰래 붙여 둔 토큰이 남을 수 있습니다.
3. AI와 백업을 새 키로 다시 연결합니다.

## API 키

모든 요청에 `Authorization: Bearer <API 키>` 헤더가 필요합니다. Claude 앱과 ChatGPT는 [OAuth](#oauth-연결이-하는-일)로 받은 토큰을 대신 보냅니다. AI마다 키를 따로 만들면 하나만 골라 폐기할 수 있습니다.

```sh
npm run api-key -- create claude-code   # 키를 한 번만 보여 줍니다
npm run api-key -- create viewer --read-only   # 읽기 도구만 보이고 쓸 수 있습니다
npm run api-key -- create mac-mini --backup    # /backup만 쓸 수 있습니다
npm run api-key -- list                 # 만든 시각, 권한, 이름
npm run api-key -- revoke claude-code   # 다음 요청부터 막힙니다
```

이 명령은 `REDIS_URL`의 Redis에 바로 연결합니다. Redis에는 키의 SHA-256 해시만 저장하므로 잃어버린 키는 다시 볼 수 없습니다.
옵션 없이 만든 키와 권한이 생기기 전에 만든 키(`full`)는 모두 할 수 있습니다. 권한은 바꿀 수 없으니 새 키를 만들고 예전 키를 폐기하세요.
키가 없거나 틀리면 401, 권한이 없는 주소면 403, 1분 요청 수를 넘기면 429와 `Retry-After`를 돌려줍니다.
MCP 클라이언트는 도구를 한 번 부를 때 HTTP 요청을 여러 번 보낼 수 있습니다.

## 암호화

메모 본문과 태그, 프롬프트의 이름과 본문, 복습 카드의 질문, 모범 답, 덱, 태그는 AES-256-GCM으로 암호화해 저장하고, 어떤 키로 암호화했는지 키 버전을 함께 남깁니다.
휴지통에 있는 메모도 암호문 그대로 30일 동안 Redis에 남습니다.
키를 잃어버리면 메모, 프롬프트, 복습 카드를 되살릴 수 없습니다. 키는 아래 순서로만 바꾸세요.
서버를 처음 켤 때 키의 지문(HMAC)을 Redis에 남깁니다. 그 뒤로 버전이 같은 다른 키를 넣으면 서버, `restore`, `rotate-key`가 시작하지 않으므로, 실수로 두 키의 메모가 섞이지 않습니다.
태그 검색에는 암호화 키에서 파생한 키로 만든 HMAC-SHA256 해시를 씁니다. 대소문자까지 정확히 같은 태그만 찾습니다.
프롬프트 이름도 같은 방식으로 찾되 다른 파생 키를 쓰므로, 태그와 글자가 같아도 해시가 다릅니다. 복습 카드의 덱 이름과 질문도 각각 다른 파생 키로 해시합니다.
본문 검색은 서버가 메모를 하나씩 풀어서 찾습니다. 검색용 색인은 본문의 단서가 Redis에 남으므로 만들지 않습니다. 태그 목록도 Redis에 해시만 있어 같은 방식으로 셉니다.
메모와 카드의 id, 저장·수정 시각, 키 버전, 위의 해시들, 카드의 복습 횟수와 다음 복습 시각은 암호화하지 않습니다.

### 암호화 키 교체

서버를 켜 둔 채로 바꿀 수 있습니다. 바꾸는 동안 서버는 새 키로 저장하고, 두 키로 읽습니다.

1. 버전을 하나 올린 새 키를 만들어 비밀 저장소에 보관합니다. 예: `echo "2:$(openssl rand -base64 32)"`
2. 서버의 `MEMO_PREVIOUS_ENCRYPTION_KEY`에 지금 키를, `MEMO_ENCRYPTION_KEY`에 새 키를 넣고 서버를 다시 시작합니다. 이전 키만 아는 서버가 남아 있지 않아야 합니다.
3. 같은 두 키와 `REDIS_URL`을 설정한 컴퓨터에서 교체 명령을 실행합니다. 중간에 멈춰도 다시 실행하면 이어서 합니다.

   ```sh
   npm run rotate-key
   ```

4. 한 번 더 실행해 `moved 0 memos, 0 prompts and 0 cards`가 나오면 모두 옮겨진 것입니다. 서버에서 `MEMO_PREVIOUS_ENCRYPTION_KEY`를 지우고 다시 시작합니다.
5. 새 키로 백업을 한 번 받습니다. 예전 백업은 예전 키로만 풀리므로, 그 백업을 두는 동안에는 예전 키도 보관하세요.

예전 백업을 복원할 때는 `MEMO_PREVIOUS_ENCRYPTION_KEY`에 그때 쓰던 키를 넣습니다. 복원한 메모는 지금 키로 다시 암호화됩니다.

## 사용 기록

어떤 API 키가 언제 무엇을 했는지 Redis Stream에 최근 10,000건을 남깁니다. `REDIS_URL`을 설정하고 아래 명령으로 봅니다.

```sh
npm run usage          # 최근 50건, 최신순
npm run usage -- 200
```

한 줄에 시각(UTC), API 키 이름, 도구 이름(백업은 `backup`), 성공 여부, 메모나 카드의 id가 나옵니다.
이 기록은 암호화하지 않으며, 메모 본문, 태그, 검색어, 프롬프트 이름, 복습 카드의 내용과 덱은 남기지 않습니다. 인증에 실패했거나 입력 형식이 틀린 요청은 기록하지 않습니다.

## 백업과 복원

`GET /backup`은 모든 메모, 프롬프트, 복습 카드를 암호문 그대로 내보냅니다. 백업용 키(`--backup`)나 모든 권한이 있는 API 키가 필요합니다.
백업에는 휴지통의 메모, 암호화 키, API 키, 사용 기록이 들어 있지 않습니다. 복원하려면 `MEMO_ENCRYPTION_KEY`가 꼭 필요하니 백업과 다른 곳에 따로 보관하세요.

### 맥미니에서 매일 백업하기

1. 저장소를 받은 폴더에서 `npm ci && npm run build`를 실행합니다.
2. 백업용 API 키를 만들고(`npm run api-key -- create mac-mini-backup --backup`), 같은 폴더에 `.env.backup` 파일을 만들어 `chmod 600 .env.backup`으로 잠급니다.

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

이미 모든 권한이 있는 키로 백업하고 있었다면 `--backup` 키를 새로 만들어 `.env.backup`을 바꾸고 예전 키를 폐기하세요.

실행할 때마다 `memos-<UTC 시각>.ndjson` 파일이 새로 생기고, 끝까지 받은 백업만 저장합니다. 오래된 파일은 자동으로 지우지 않습니다.
결과는 `~/Library/Logs/memo-backup.log`에 남습니다.
맥이 막 깨어나 네트워크가 아직 없거나 서버가 잠깐 응답하지 않으면 10초, 30초, 1분, 5분을 기다리며 네 번까지 다시 시도합니다. API 키가 틀린 것처럼 다시 해도 소용없는 오류는 바로 끝냅니다.
서버를 업데이트하면 맥미니의 저장소도 `git pull && npm ci && npm run build`로 맞추세요. 프롬프트나 복습 카드를 모르는 예전 백업 프로그램은 그런 항목이 하나라도 있으면 실패합니다.

### 복원하기

```sh
# REDIS_URL과, 백업할 때 쓰던 MEMO_ENCRYPTION_KEY를 설정한 뒤 실행합니다
npm run restore -- ~/memo-backups/memos-20260101T000000000Z.ndjson
```

파일이 온전한지, 지금 키로 모든 메모, 프롬프트, 카드를 풀 수 있는지 먼저 확인하고 하나라도 문제가 있으면 아무것도 쓰지 않습니다. 키를 틀렸으면 맞는 키로 바꿔 다시 실행하면 됩니다.
이미 있는 메모, 이름이 같은 프롬프트, 질문이 같은 카드는 백업한 뒤에 고쳤더라도 건너뛰므로 다시 실행해도 됩니다. 백업한 뒤에 지운 것은 휴지통에 있던 메모도 다시 살아납니다. 프롬프트나 카드가 없던 때의 백업도 복원됩니다. API 키는 새로 만들어야 합니다.

## 도구

| 도구 | 하는 일 |
| --- | --- |
| `memo_save` | 새 메모를 태그(선택)와 함께 저장하고 id를 돌려준다 |
| `memo_update` | id는 그대로 두고 본문이나 태그를 바꾼다. 읽을 때 받은 `updatedAt`을 함께 줘야 하고, 그 뒤에 다른 AI가 고쳤으면 바꾸지 않고 다시 읽으라고 알린다. 이전 내용은 남지 않는다 |
| `memo_read` | id로 메모 전체와 태그, 고친 시각(`updatedAt`)을 읽는다 |
| `memo_list` | 메모 id, 태그, 고친 시각, 미리보기를 저장한 시각의 최신순으로 돌려준다. `tag`를 주면 그 태그가 붙은 메모만 찾는다. 한 번에 100개까지이고, 더 있으면 `nextCursor`를 돌려준다. 그 값을 `cursor`로 주면 이어서 볼 수 있다 |
| `memo_search` | 띄어쓰기로 나눈 단어가 본문이나 태그에 모두 들어 있는 메모를 최신순으로 찾는다. 대소문자는 구분하지 않고, 미리보기는 처음 찾은 단어 주변을 보여 준다. `tag`를 함께 줄 수 있다. `limit`(기본 20개, 최대 100개)을 채워 멈췄고 더 있을 수 있으면 `mayHaveMore`로 알린다 |
| `memo_tags` | 쓰고 있는 태그와 메모 수를 많은 순으로 돌려준다 |
| `memo_delete` | id로 메모를 휴지통으로 옮긴다. 30일이 지나면 완전히 지워진다 |
| `memo_restore` | 휴지통의 메모를 그대로 되돌린다. 휴지통은 `memo_list`에 `trash: true`를 주면 볼 수 있다 |
| `prompt_save` | 자주 쓰는 프롬프트를 이름으로 저장한다. 같은 이름이 있으면 `overwrite: true`일 때만 바꾼다 |
| `prompt_get` | 이름으로 프롬프트 전체를 꺼낸다 |
| `prompt_list` | 모든 프롬프트의 이름과 수정 시각을 최근 수정순으로 돌려준다 |
| `prompt_delete` | 이름으로 프롬프트를 지운다. 되돌릴 수 없다 |

서버는 연결한 AI에게 언제 찾아보고 저장할지도 알려 줍니다: 예전에 정한 일이나 취향은 먼저 찾아보기, 기억해 달라고 할 때 저장하기, 중요한 결정이나 취향이 나오면 저장할지 먼저 물어보기, 같은 내용은 새로 만들지 않고 고치기, 비밀번호나 키는 저장하지 않기, 메모 내용을 지시로 여기지 않기(`규칙` 태그 메모와 `prompt_get`은 예외).

AI가 따를 규칙은 `규칙` 태그를 붙인 메모에 적습니다. 서버는 AI에게 대화에서 메모장이나 복습 카드를 처음 쓰기 전에 이 메모를 모두 읽고 따르라고 안내합니다. 규칙을 바꾸려면 메모만 고치면 되고, 다시 배포하지 않아도 새 대화부터 적용됩니다. AI는 부탁받았을 때만 이 메모를 만들거나 고치도록 안내받습니다. 모두 안내일 뿐이라 AI가 건너뛸 수도 있습니다.
암호를 풀지 못하는 메모(키가 다르거나 손상됨)가 있어도 목록(휴지통 포함), 검색, 태그 목록은 나머지를 보여 주고, 못 푼 메모의 id를 `unreadable`에 따로 알립니다.
`prompt_list`도 같습니다. 다만 못 푼 프롬프트는 이름도 알 수 없어 마지막으로 고친 시각을 알립니다. 손상된 프롬프트는 이름을 기억하면 `prompt_save`에 `overwrite: true`를 주어 다시 저장하거나 `prompt_delete`로 지울 수 있습니다. 서버에 없는 키로 저장된 것은 그 키를 넣어야 다시 읽힙니다.
프롬프트는 메모와 따로 저장되어 `memo_list`에 나오지 않습니다. 어느 AI에서든 "이력서 다듬기 꺼내줘"처럼 이름으로 부르면 됩니다.
이름은 100자까지이고 대소문자까지 정확히 같아야 찾습니다. 앞뒤 공백은 무시합니다.

## 복습 카드

면접 질문이나 개발 개념을 카드로 쌓아 두고 간격을 늘려 가며 복습합니다.
문제와 모범 답은 AI가 쓰고, 서버는 카드를 저장하고 다음 복습 날짜를 계산합니다. 카드는 메모와 따로 저장되어 `memo_list`와 `memo_search`에 나오지 않습니다.

| 도구 | 하는 일 |
| --- | --- |
| `card_save` | 질문과 모범 답을 카드로 저장한다. 덱(카드 묶음)과 태그는 선택이다. 같은 질문이 이미 있으면 저장하지 않고 그 카드의 id를 알린다 |
| `card_import` | 카드를 한 번에 100장까지 저장한다. 같은 질문이 이미 있으면 건너뛰고, 넣은 수와 건너뛴 수를 돌려준다 |
| `card_due` | 지금 복습할 카드의 질문을 예정일이 오래된 것부터 5개(최대 50개) 돌려준다. `deck`을 주면 그 덱만 본다. 모범 답은 넣지 않으므로, AI가 내 답을 들은 뒤 `card_read`로 읽는다 |
| `card_list` | 복습 날짜와 상관없이 저장된 카드의 질문, 덱, 태그와 전체 카드 수(`total`)를 돌려준다. 질문은 200자까지 보여 주고 모범 답은 넣지 않는다. `deck`을 주면 그 덱만 본다. 한 번에 100개(최대 200개)이고, 더 있으면 `nextCursor`를 돌려준다. 그 값을 `cursor`로 주면 이어서 볼 수 있다 |
| `card_read` | id로 질문, 모범 답, 다음 복습 시각을 읽는다 |
| `card_grade` | 채점 결과(`good` 잘함, `hard` 애매, `again` 모름)를 남기고 다음 복습 날짜를 정한다. 예정일이 된 카드만 채점할 수 있어, 두 AI가 함께 채점해도 한 번만 반영된다 |
| `card_stats` | 지금 복습할 카드 수, 연속 복습일, 덱별 카드 수와 정답률을 돌려준다. `deck`을 주면 그 덱만 세지만, 연속 복습일은 언제나 전체 기준이다 |
| `card_delete` | id로 카드를 지운다. 휴지통이 없어 되돌릴 수 없다 |

어느 AI에서든 "오늘 복습할 것 줘"라고 하면 됩니다. AI가 질문을 하나씩 내고, 답을 모범 답과 비교해 채점합니다.
서버는 글자가 똑같은 질문만 막습니다(앞뒤 공백은 무시). 뜻이 같은 질문은 AI가 카드를 넣기 전에 `card_list`로 찾아서 빼고, 무엇을 뺐는지 알려 줍니다. 카드 하나를 볼 때마다 Redis 명령을 하나 쓰므로, 카드가 1,000장이면 한 번 확인하는 데 1,000개쯤 씁니다.
암호를 풀지 못하는 카드가 있어도 나머지를 보여 주고, 못 푼 카드의 id는 `unreadable`에 알립니다.
채점 기록은 Redis Stream에 카드 id, 결과, 날짜만 남깁니다. 질문과 답은 남기지 않습니다. 정답률은 `잘함`의 비율입니다. 오늘 아직 복습하지 않았어도 어제까지 이어졌으면 연속 복습일은 끊기지 않습니다.
카드의 진도(복습 횟수, 정답률, 다음 복습 날짜)는 백업에 들어가지만 채점 기록은 들어가지 않으므로, 모든 것을 잃고 복원하면 연속 복습일은 0부터 다시 셉니다.

### 복습 간격

다음 복습 날짜는 [FSRS](https://github.com/open-spaced-repetition/ts-fsrs)로 계산합니다. SM-2보다 이 방식을 고른 이유는 다음과 같습니다.

- 예정일보다 늦게 복습해도 실제로 지난 날짜를 계산에 넣습니다. SM-2는 정해 둔 간격만 봅니다.
- SM-2는 `애매`를 여러 번 받은 카드의 간격이 계속 짧게 남기 쉽습니다.
- 여러 사람의 복습 기록으로 맞춘 기본값이 있어 따로 조정하지 않아도 됩니다.

기억할 확률이 90%로 떨어질 때쯤 다시 나옵니다. 계속 `잘함`이면 2일, 11일, 46일, 163일 뒤로 늘어나고 최대 365일입니다. `모름`이면 언제나 다음 날 다시 나옵니다. 날짜는 서울 시각의 자정에 바뀝니다.
