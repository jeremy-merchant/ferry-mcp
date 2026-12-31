<p align="center">
  <a href="https://ferry.pygmalion.page/?lang=ko">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/hero-dark.svg">
      <img alt="Ferry" src=".github/assets/hero-light.svg" width="100%">
    </picture>
  </a>
</p>

<p align="center">
  <strong>평소 쓰는 AI 채팅이 내 컴퓨터에서 일합니다.</strong><br>
  프로젝트를 읽고, 고치고, 테스트합니다. 앱은 내가 허락하고, 고친 것은 하나씩 되돌릴 수 있습니다.
</p>

<p align="center">
  <a href="LICENSE"><img alt="license: MIT" src="https://img.shields.io/badge/license-MIT-6AB0E2?style=flat-square&labelColor=14233F"></a>
  <a href="https://modelcontextprotocol.io"><img alt="MCP: server" src="https://img.shields.io/badge/MCP-server-6AB0E2?style=flat-square&labelColor=14233F&logo=modelcontextprotocol&logoColor=white"></a>
  <a href="https://nodejs.org"><img alt="node: 22.13+" src="https://img.shields.io/badge/node-22.13%2B-6AB0E2?style=flat-square&labelColor=14233F&logo=nodedotjs&logoColor=white"></a>
  <img alt="runs on: macOS | Linux | Windows" src="https://img.shields.io/badge/runs%20on-macOS%20%7C%20Linux%20%7C%20Windows-6AB0E2?style=flat-square&labelColor=14233F">
</p>

<p align="center">
  <a href="#시작하기">시작하기</a> ·
  <a href="#앱이-할-수-있는-일">안전</a> ·
  <a href="#되돌리기">되돌리기</a> ·
  <a href="#명령">명령</a> ·
  <a href="https://ferry.pygmalion.page/?lang=ko">Ferry 앱</a> ·
  <a href="README.md">English</a>
</p>

<br>

<p align="center">
  <img alt="채팅에서 쿠폰 금액이 틀린다고 하자 Ferry가 프로젝트를 열고, 테스트를 돌려 보고, src/cart.js 한 줄을 고치고, 테스트를 다시 돌려 통과합니다. 이어서 되돌려 달라고 하자 그 줄을 원래대로 돌려놓습니다." src=".github/assets/demo-ko.gif" width="760">
  <br>
  <sub>Codex와 실제로 한 작업을 줄인 것입니다. 다른 파일에 커밋하지 않고 둔 제 작업은 그대로 남았습니다.</sub>
</p>

Ferry는 ChatGPT, Claude, Codex, Cursor 같은 AI 앱에 붙이는 [MCP](https://modelcontextprotocol.io) 서버입니다. 내 컴퓨터에서 돌아갑니다. 가입할 계정도, 중간에 끼는 Ferry 서버도, 돈 내는 API 키도 없습니다. AI는 앱에 있는 것을 그대로 씁니다.

## 이렇게 시켜 보세요

| 내가 하는 말 | Ferry로 AI가 하는 일 |
|---|---|
| "쿠폰 금액이 틀려. 고쳐 줘." | 코드를 찾아 파일을 고치고 테스트를 돌립니다 |
| "가입 화면 괜찮아 보여?" | 뒤에서 브라우저로 열어 화면을 찍어 봅니다 |
| "다른 브랜치에서 해 봐." | 따로 만든 Git 작업 폴더에서 일합니다 |
| "커밋하고 푸시해 줘." | 바뀐 것을 보여 주고 커밋, 푸시합니다 |
| "아니야, 되돌려." | 딱 그 수정만 되돌립니다 |

## 시작하기

[Node.js](https://nodejs.org) 22.13 이상과 Git이 필요합니다.

```sh
git clone https://github.com/jeremy-merchant/ferry-mcp.git ferry
cd ferry
npm ci
npm run build
npm link        # "ferry" 명령을 만듭니다
```

이제 쓰는 앱에 연결하세요. 이 컴퓨터에 깔린 앱이라면 네트워크로는 아무것도 열리지 않습니다.

<details open>
<summary><b>Claude Code</b></summary>

```sh
claude mcp add ferry --scope user -- ferry serve --workspace ~/projects
```

</details>

<details>
<summary><b>Codex</b></summary>

```sh
codex mcp add ferry -- ferry serve --workspace ~/projects
```

</details>

<details>
<summary><b>Claude Desktop, Cursor와 그 밖의 앱</b></summary>

앱의 MCP 설정에 넣으세요.

```json
{
  "mcpServers": {
    "ferry": { "command": "ferry", "args": ["serve", "--workspace", "/내/프로젝트/폴더"] }
  }
}
```

</details>

<details>
<summary><b>웹에서 쓰는 ChatGPT와 Claude</b></summary>

내 컴퓨터를 찾아올 인터넷 주소가 필요합니다. [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)를 깔아 두면 Ferry가 주소를 만들어 줍니다.

```sh
ferry start --workspace ~/projects --tunnel
```

1. 처음 한 번만 보이는 소유자 토큰을 저장하세요. 내 컴퓨터의 열쇠입니다.
2. Ferry가 알려 준 주소(`/mcp`로 끝납니다)를 채팅 앱에 넣으세요. ChatGPT는 **Plugins → + → Add custom MCP server**, Claude는 **Settings → Connectors → Add custom connector**입니다. 어떤 요금제에서 되는지는 채팅 앱이 정합니다.
3. 채팅 앱이 Ferry 로그인 화면을 엽니다. 어떤 앱이 요청했는지 확인하고 소유자 토큰을 넣으세요.

새 주소는 열리기까지 10분 넘게 걸릴 때도 있습니다. 열리면 Ferry가 알려 줍니다. 이때 오가는 내용은 Cloudflare를 거칩니다. `--tunnel`로 만든 주소는 켤 때마다 바뀝니다. 같은 주소를 계속 쓰려면 내 Cloudflare 터널을 쓰세요. `CLOUDFLARED_TUNNEL_TOKEN`이나 `CLOUDFLARED_TUNNEL_NAME`을 설정하고 `ferry start --public-hostname ferry.example.com`으로 켭니다.

</details>

> [!TIP]
> [ripgrep](https://github.com/BurntSushi/ripgrep)이 있으면 검색이 빨라집니다. 브라우저 기능은 이미 깔려 있는 Chrome, Edge, Chromium을 씁니다. Ferry가 무엇을 찾았는지는 `ferry doctor`로 볼 수 있습니다.

## Ferry 앱

직접 빌드하거나 터널을 켜 두기 번거롭다면, 같은 제작자가 만든 [**Ferry 앱**](https://ferry.pygmalion.page/?lang=ko)이 있습니다. 맥, 윈도우, 리눅스, 안드로이드에 바로 설치합니다. 이 저장소와는 따로 운영하는 서비스이고, 무료로 시작할 수 있습니다.

| | 이 저장소 | [Ferry 앱](https://ferry.pygmalion.page/download?lang=ko) |
|---|---|---|
| 준비 | 직접 빌드 | 설치하고 로그인 |
| 웹 채팅용 주소 | Cloudflare 터널 | 늘 같은 주소 |
| 내 컴퓨터에서 | 파일, 명령, Git, 따로 띄운 브라우저 | 데스크톱 앱(맥, 윈도우)과 내 Chrome(맥)까지 |
| 안드로이드 폰 | 안 됨 | 됨 |
| 여러 AI가 같이 쓰는 메모리와 스킬 | 없음 | 있음 |
| 계정 | 필요 없음 | 필요함 |
| 중간에 거치는 Ferry 서버 | 없음 | Ferry Cloud |
| 소스 코드 | 공개, MIT | 비공개 |

## 앱이 할 수 있는 일

웹에서 온 앱은 내가 허락하기 전에는 아무것도 볼 수 없습니다. 허락한 뒤에는 AI가 프로젝트를 하나 고르고, 얼마나 필요한지 정합니다.

| 단계 | 읽기, 검색 | 프로젝트 테스트 실행 | 파일 수정, 커밋, 푸시 |
|---|:---:|:---:|:---:|
| `read-only` | ✅ | | |
| `tests-only` | ✅ | ✅ | |
| `full-write` | ✅ | ✅ | ✅ |

30분이 지나면 끝나고, AI가 프로젝트를 다시 골라야 합니다. 단계는 AI가 스스로 고릅니다. 그러니 앱을 허락한다는 것은 작업 폴더 안의 프로젝트를 그 앱에 맡긴다는 뜻입니다. 그 밖에는 이렇게 막습니다.

- **다른 파일:** 프로젝트 밖의 파일과, `.env`나 개인 키처럼 비밀이 들어 있을 만한 파일은 거절합니다.
- **비밀값:** 비밀번호나 키로 보이는 글자는 답에서 가립니다.
- **명령:** 네트워크를 쓰거나 무언가를 지우는 셸 명령은 거절합니다.
- **브라우저:** Ferry가 따로 띄우는 빈 브라우저입니다. 내 로그인 정보는 모릅니다.

> [!WARNING]
> 이런 제한은 실수를 막아 줄 뿐, 완전히 가두지는 못합니다. AI가 프로그램을 짜서 "테스트"로 돌리면 그 프로그램은 내가 할 수 있는 일을 다 할 수 있습니다. 웹에 열기 전에 [SECURITY.md](SECURITY.md)를 읽어 주세요.

**신뢰 모드.** `--trusted`로 켜면 허락한 앱이 나와 똑같은 자유를 얻습니다. 모든 파일과 모든 명령이 열리고, 읽은 파일의 비밀도 가리지 않습니다. 이 일에만 쓰는 컴퓨터나 가상 머신에 맞는 방식입니다.

## 되돌리기

AI가 파일을 바꾼 일은 하나하나 되돌릴 수 있습니다. `change_undo`는 딱 그 변경만 이전 내용으로 돌려놓고, 커밋하지 않은 다른 작업은 건드리지 않습니다. 그 뒤에 또 고친 파일이 있으면 아무것도 바꾸지 않습니다. AI가 실행한 명령이 바꾼 파일은 되돌리지 못하니, 그건 Git을 쓰세요.

내 컴퓨터에서 한 일은 `ferry log`로 볼 수 있습니다. 기록은 내 컴퓨터에 30일 동안 남습니다.

## 명령

| 명령 | 하는 일 |
|---|---|
| `ferry start` | 웹 채팅 앱용으로 Ferry 켜기 |
| `ferry serve` | MCP 서버만 켜기. 기본은 stdio, `--http`도 됩니다 |
| `ferry owner-token --new` | 소유자 토큰 새로 만들기. 모든 앱을 다시 허락해야 합니다 |
| `ferry doctor` | 깔린 것과 설정 보기 |
| `ferry log` | 연결된 앱이 한 일 보기 |

설정 변수는 [영어 문서](README.md#settings)에 있습니다.

## 지금 상태

아직 초기 버전입니다.

| 어디서 | 어디까지 됐나 |
|---|---|
| macOS, 리눅스 | ✅ 시험했습니다 |
| 윈도우 | ✅ 윈도우 서버에서 테스트를 모두 통과했습니다. 실제 PC에서는 아직 써 보지 못했습니다 |
| Codex | ✅ 위 데모의 작업을 해냈습니다 |
| Claude Code | ✅ 연결되고 도구가 모두 보입니다 |
| 인터넷을 거친 연결 | ✅ 공식 MCP 클라이언트로 Cloudflare 터널을 거쳐 로그인하고 작업했습니다 |
| 웹의 ChatGPT, Claude | 🚧 같은 방식이라 될 것으로 보지만, 이 버전으로는 아직 연결해 보지 못했습니다 |

윈도우나 웹 채팅에서 써 보셨다면 [어땠는지 알려 주세요](https://github.com/jeremy-merchant/ferry-mcp/issues). 코드로 돕고 싶다면 [CONTRIBUTING.md](CONTRIBUTING.md)를 봐 주세요.

[MIT](LICENSE) · [Glama의 Ferry](https://glama.ai/mcp/servers/jeremy-merchant/ferry-mcp)
