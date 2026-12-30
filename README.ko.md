# Ferry

평소 쓰는 AI 채팅 앱이 내 컴퓨터에서 일하게 해 줍니다. 물론 내가 허락한 만큼만요. ChatGPT, Claude처럼 [MCP](https://modelcontextprotocol.io)를 지원하는 앱이라면 프로젝트 파일을 읽고 고치고, 코드를 찾고, 테스트를 돌리고, Git을 쓰고, 브라우저로 화면을 확인할 수 있습니다.

Ferry는 내 컴퓨터에서 돌아갑니다. 가입도, 중간 서버도, API 키도 필요 없습니다. AI는 채팅 앱에 있는 것을 그대로 씁니다.

[English](README.md)

## 시작하기

[Node.js](https://nodejs.org) 22.13 이상과 Git이 필요합니다. [ripgrep](https://github.com/BurntSushi/ripgrep)이 있으면 검색이 빨라집니다. 브라우저 기능은 이미 깔려 있는 Chrome, Edge, Chromium을 씁니다.

```sh
git clone https://github.com/jeremy-merchant/ferry-mcp.git ferry
cd ferry
npm ci
npm run build
npm link        # "ferry" 명령을 만듭니다
```

### 이 컴퓨터에 깔린 앱과 쓰기

Claude Code, Claude Desktop, Cursor 같은 앱은 Ferry를 알아서 실행합니다. 네트워크로는 아무것도 열리지 않습니다.

```json
{
  "mcpServers": {
    "ferry": { "command": "ferry", "args": ["serve", "--workspace", "/내/프로젝트/폴더"] }
  }
}
```

### 웹 채팅 앱과 쓰기

웹에서 쓰는 ChatGPT와 Claude가 내 컴퓨터를 찾아오려면 인터넷 주소가 필요합니다. [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)를 깔아 두면 Ferry가 주소를 만들어 줍니다.

```sh
ferry start --workspace ~/projects --tunnel
```

1. 처음 한 번만 보이는 소유자 토큰을 저장하세요. 내 컴퓨터의 열쇠입니다.
2. Ferry가 알려 준 주소(`/mcp`로 끝납니다)를 채팅 앱에 넣으세요. ChatGPT는 **Plugins → + → Add custom MCP server**, Claude는 **Settings → Connectors → Add custom connector**입니다. 어떤 요금제에서 되는지는 채팅 앱이 정합니다.
3. 채팅 앱이 Ferry 로그인 화면을 엽니다. 어떤 앱이 요청했는지 확인하고 소유자 토큰을 넣으세요.

`--tunnel`로 만든 주소는 켤 때마다 바뀝니다. 같은 주소를 계속 쓰려면 내 Cloudflare 터널을 쓰세요. `CLOUDFLARED_TUNNEL_TOKEN`이나 `CLOUDFLARED_TUNNEL_NAME`을 설정하고 `ferry start --public-hostname ferry.example.com`으로 켭니다.

## 앱이 할 수 있는 일

허락하기 전에는 아무것도 볼 수 없습니다. 허락한 뒤에는 AI가 프로젝트를 하나 고르고, 얼마나 필요한지 정합니다.

| | 읽기, 검색 | 프로젝트 테스트 실행 | 파일 수정, 커밋, 푸시 |
|---|---|---|---|
| `read-only` | 됨 | | |
| `tests-only` | 됨 | 됨 | |
| `full-write` | 됨 | 됨 | 됨 |

30분이 지나면 끝나고, AI가 프로젝트를 다시 골라야 합니다. 단계는 AI가 스스로 고릅니다. 그러니 앱을 허락한다는 것은 작업 폴더 안의 프로젝트를 그 앱에 맡긴다는 뜻입니다. 그 밖에는 이렇게 막습니다.

- 프로젝트 밖의 파일과, `.env`나 개인 키처럼 비밀이 들어 있을 만한 파일은 거절합니다.
- 비밀번호나 키로 보이는 글자는 답에서 가립니다.
- 네트워크를 쓰거나 무언가를 지우는 셸 명령은 거절합니다.
- 브라우저는 Ferry가 따로 띄우는 빈 브라우저입니다. 내 로그인 정보는 모릅니다.

이런 제한은 실수를 막아 줄 뿐, 완전히 가두지는 못합니다. AI가 프로그램을 짜서 "테스트"로 돌리면 그 프로그램은 내가 할 수 있는 일을 다 할 수 있습니다. 웹에 열기 전에 [SECURITY.md](SECURITY.md)를 읽어 주세요.

**신뢰 모드.** `--trusted`로 켜면 허락한 앱이 나와 똑같은 자유를 얻습니다. 모든 파일과 모든 명령이 열리고, 읽은 파일의 비밀도 가리지 않습니다. 이 일에만 쓰는 컴퓨터나 가상 머신에 맞는 방식입니다.

## 되돌리기

AI가 파일을 바꾼 일은 하나하나 되돌릴 수 있습니다. `change_undo`는 딱 그 변경만 이전 내용으로 돌려놓고, 커밋하지 않은 다른 작업은 건드리지 않습니다. 그 뒤에 또 고친 파일이 있으면 아무것도 바꾸지 않습니다. AI가 실행한 명령이 바꾼 파일은 되돌리지 못하니, 그건 Git을 쓰세요.

내 컴퓨터에서 한 일은 `ferry log`로 볼 수 있습니다. 기록은 내 컴퓨터에 30일 동안 남습니다.

## 명령

| | |
|---|---|
| `ferry start` | 채팅 앱용으로 Ferry 켜기 |
| `ferry serve` | MCP 서버만 켜기. 기본은 stdio, `--http`도 됩니다 |
| `ferry owner-token --new` | 소유자 토큰 새로 만들기. 모든 앱을 다시 허락해야 합니다 |
| `ferry doctor` | 깔린 것과 설정 보기 |
| `ferry log` | 연결된 앱이 한 일 보기 |

설정 변수는 [영어 문서](README.md#settings)에 있습니다.

## 지금 상태

아직 초기 버전입니다. macOS와 리눅스에서 확인했습니다. 윈도우용 코드는 있지만 이 버전으로는 아직 돌려 보지 못했습니다.

[MIT](LICENSE)
