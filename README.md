<p align="center">
  <a href="https://ferry.pygmalion.page/?lang=en">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/hero-dark.svg">
      <img alt="Ferry" src=".github/assets/hero-light.svg" width="100%">
    </picture>
  </a>
</p>

<p align="center">
  <strong>Let the AI chat you already use work on your own computer.</strong><br>
  It reads, fixes and tests your projects. You approve each app, and can undo each edit.
</p>

<p align="center">
  <a href="LICENSE"><img alt="license: MIT" src="https://img.shields.io/badge/license-MIT-6AB0E2?style=flat-square&labelColor=14233F"></a>
  <a href="https://modelcontextprotocol.io"><img alt="MCP: server" src="https://img.shields.io/badge/MCP-server-6AB0E2?style=flat-square&labelColor=14233F&logo=modelcontextprotocol&logoColor=white"></a>
  <a href="https://nodejs.org"><img alt="node: 22.13+" src="https://img.shields.io/badge/node-22.13%2B-6AB0E2?style=flat-square&labelColor=14233F&logo=nodedotjs&logoColor=white"></a>
  <img alt="runs on: macOS | Linux | Windows" src="https://img.shields.io/badge/runs%20on-macOS%20%7C%20Linux%20%7C%20Windows-6AB0E2?style=flat-square&labelColor=14233F">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#what-an-app-may-do">Safety</a> ·
  <a href="#undo">Undo</a> ·
  <a href="#settings">Settings</a> ·
  <a href="https://ferry.pygmalion.page/?lang=en">Ferry app</a> ·
  <a href="README.ko.md">한국어</a>
</p>

<br>

<p align="center">
  <img alt="A chat asks Ferry to fix a wrong coupon total. Ferry opens the project, searches it, changes one line of src/cart.js and runs the tests, which pass. Then the chat asks to undo the change, and Ferry puts the line back." src=".github/assets/demo.gif" width="760">
  <br>
  <sub>A real session with Codex, shortened. My own uncommitted work in another file stayed as it was.</sub>
</p>

Ferry is an [MCP](https://modelcontextprotocol.io) server for ChatGPT, Claude, Codex, Cursor and other AI apps. It runs on your computer. There is no account to make, no Ferry server in between, and no API key to pay for: the app brings the model.

## What you can ask

| You say | Ferry lets the AI |
|---|---|
| "The coupon total is wrong. Fix it." | search the code, change the file, run your tests |
| "Does the sign-up page look right?" | open it in a background browser and look at a screenshot |
| "Try it on a separate branch." | work in a Git worktree of its own |
| "Commit this and push it." | show what changed, commit and push |
| "No, undo that." | put back exactly that edit, and nothing else |

## Quick start

You need [Node.js](https://nodejs.org) 22.13 or later and Git.

```sh
git clone https://github.com/jeremy-merchant/ferry-mcp.git ferry
cd ferry
npm ci
npm run build
npm link        # makes the "ferry" command
```

Then connect the app you use. For an app on this computer, nothing is opened to the network.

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
<summary><b>Claude Desktop, Cursor and others</b></summary>

Add this to the app's MCP settings:

```json
{
  "mcpServers": {
    "ferry": { "command": "ferry", "args": ["serve", "--workspace", "/path/to/your/projects"] }
  }
}
```

</details>

<details>
<summary><b>ChatGPT and Claude on the web</b></summary>

They need an address that they can reach. Ferry can open one with [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/):

```sh
ferry start --workspace ~/projects --tunnel
```

1. Save the owner token that Ferry shows once. It is the key to your computer.
2. Add the address that Ferry prints (it ends with `/mcp`) in the chat app. In ChatGPT: **Plugins → + → Add custom MCP server**. In Claude: **Settings → Connectors → Add custom connector**. Which plans may do this is up to the chat app.
3. The chat app opens Ferry's sign-in page. Check which app asks, and enter the owner token.

It can take 10 minutes or more until a new address works; Ferry says when it does. The traffic then passes through Cloudflare. The address of `--tunnel` changes at every start. To keep one, use a Cloudflare tunnel of your own: `ferry start --public-hostname ferry.example.com`, with `CLOUDFLARED_TUNNEL_TOKEN` or `CLOUDFLARED_TUNNEL_NAME` set.

</details>

> [!TIP]
> [ripgrep](https://github.com/BurntSushi/ripgrep) makes searching faster. The browser tools use the Chrome, Edge or Chromium that is installed. `ferry doctor` shows what Ferry found.

## The Ferry app

Would you rather not build it or keep a tunnel open? The [**Ferry app**](https://ferry.pygmalion.page/?lang=en) comes from the same maker, ready to install on Mac, Windows, Linux and Android. It is a hosted service of its own, and free to start.

| | This repository | [Ferry app](https://ferry.pygmalion.page/download?lang=en) |
|---|---|---|
| Setup | build it yourself | install and sign in |
| Address for chats on the web | a Cloudflare tunnel | one that stays the same |
| On your computer | files, commands, Git, a separate browser | also desktop apps (Mac, Windows) and your own Chrome (Mac) |
| Your Android phone | no | yes |
| Memory and skills for all your AIs | no | yes |
| Account | none | needed |
| Ferry server in between | none | Ferry Cloud |
| Source code | open, MIT | not open |

## What an app may do

An app on the web sees nothing before you approve it. Then the AI selects one project, and says how much it needs:

| Level | read and search | run the project's tests | change files, commit, push |
|---|:---:|:---:|:---:|
| `read-only` | ✅ | | |
| `tests-only` | ✅ | ✅ | |
| `full-write` | ✅ | ✅ | ✅ |

This ends after 30 minutes, and the AI has to select the project again. The AI chooses the level itself, so an approval means that you trust the app with the projects in your workspace folder. Beyond that:

- **Other files:** files outside the project, and files that usually hold secrets such as `.env` and private keys, are refused.
- **Secrets:** text that looks like a password or key is masked in answers.
- **Commands:** shell commands that use the network or destroy something are refused.
- **Browser:** it is Ferry's own, with an empty profile. It knows none of your sign-ins.

> [!WARNING]
> These limits stop accidents. They are not a sandbox: a program that the AI writes and then runs as a "test" can do what you can do. Read [SECURITY.md](SECURITY.md) before you open Ferry to the web.

**Trusted mode.** With `--trusted` every app you approve has the same freedom as you: any file, any command, no masking of files it reads. It is meant for a computer or virtual machine that you keep for this.

## Undo

Every change an AI makes to a file can be undone, and exactly that change: `change_undo` puts back what the files held before, and leaves other uncommitted work alone. If a file was edited again since, nothing is changed. Changes made by a command that the AI ran are not covered. Use Git for those.

`ferry log` shows what was done on your computer. The log stays there, for 30 days.

## Commands

| Command | What it does |
|---|---|
| `ferry start` | run Ferry for a chat app on the web |
| `ferry serve` | run the MCP server alone, on stdio or with `--http` |
| `ferry owner-token --new` | make a new owner token. Every app has to be approved again |
| `ferry doctor` | show what is installed and configured |
| `ferry log` | show what connected apps did |

## Settings

<details>
<summary>Environment variables</summary>

| Variable | What it sets |
|---|---|
| `FERRY_WORKSPACE` | the folder with your projects |
| `FERRY_STATE_DIR` | where Ferry keeps its data (`~/.local/share/ferry-mcp`) |
| `FERRY_REMOTE_POLICY=trusted-owner` | the same as `--trusted` |
| `FERRY_ALLOWED_REDIRECT_HOSTS` | further chat apps that may sign in, by the host they return to, separated by commas. `*` allows every HTTPS site. You still approve each app |
| `FERRY_SCAN_DEPTH` | how many folder levels to search for projects (2) |
| `FERRY_CHROME_EXECUTABLE` | the browser to use |
| `FERRY_CHROME_NO_SANDBOX=1` | start the browser without its sandbox, which containers often need |

</details>

## State of the project

This is an early version.

| Where | How far it is |
|---|---|
| macOS, Linux | ✅ tested |
| Windows | ✅ all tests pass on a Windows server, but nobody has used it on a real PC yet |
| Codex | ✅ did the work in the demo above |
| Claude Code | ✅ connects and sees all tools |
| Over the internet | ✅ signed in and worked through a Cloudflare tunnel, with the official MCP client |
| ChatGPT and Claude on the web | 🚧 should work the same way, but this version has not been tried with them yet |

If you try it on Windows or with a chat on the web, please [tell us how it went](https://github.com/jeremy-merchant/ferry-mcp/issues). [CONTRIBUTING.md](CONTRIBUTING.md) says how to help with the code.

[MIT](LICENSE) · [Ferry on Glama](https://glama.ai/mcp/servers/jeremy-merchant/ferry-mcp)
