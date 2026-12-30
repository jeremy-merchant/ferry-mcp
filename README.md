# Ferry

Ferry lets the AI chat app you already use work on your own computer, with your permission. ChatGPT, Claude or any other app that speaks [MCP](https://modelcontextprotocol.io) can read and change the files of a project, search it, run its tests, use Git and look at a page in a browser.

It runs on your computer. There is no account and no server in between, and it needs no API key: the chat app brings the model.

[한국어](README.ko.md)

## Start

You need [Node.js](https://nodejs.org) 22.13 or later and Git. [ripgrep](https://github.com/BurntSushi/ripgrep) makes searching faster. The browser tools use the Chrome, Edge or Chromium that is installed.

```sh
git clone https://github.com/jeremy-merchant/ferry-mcp.git ferry
cd ferry
npm ci
npm run build
npm link        # makes the "ferry" command
```

### With an app on this computer

Claude Code, Claude Desktop, Cursor and others start Ferry themselves. Nothing is opened to the network.

```json
{
  "mcpServers": {
    "ferry": { "command": "ferry", "args": ["serve", "--workspace", "/path/to/your/projects"] }
  }
}
```

### With a chat app on the web

ChatGPT and Claude on the web need an address that they can reach. Ferry can open one with [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/):

```sh
ferry start --workspace ~/projects --tunnel
```

1. Save the owner token that Ferry shows once. It is the key to your computer.
2. Add the address that Ferry prints (it ends with `/mcp`) in the chat app. In ChatGPT: **Plugins → + → Add custom MCP server**. In Claude: **Settings → Connectors → Add custom connector**. Which plans may do this is up to the chat app.
3. The chat app opens Ferry's sign-in page. Check which app asks, and enter the owner token.

The address of `--tunnel` changes at every start. To keep one, use a Cloudflare tunnel of your own: `ferry start --public-hostname ferry.example.com`, with `CLOUDFLARED_TUNNEL_TOKEN` or `CLOUDFLARED_TUNNEL_NAME` set.

## What an app may do

An app sees nothing before you approve it. Then the AI selects one project, and says how much it needs:

| | read and search | run the project's tests | change files, commit, push |
|---|---|---|---|
| `read-only` | yes | | |
| `tests-only` | yes | yes | |
| `full-write` | yes | yes | yes |

This ends after 30 minutes, and the AI has to select the project again. The AI chooses the level itself, so an approval means that you trust the app with the projects in your workspace folder. Beyond that:

- Files outside the project, and files that usually hold secrets such as `.env` and private keys, are refused.
- Text that looks like a password or key is masked in answers.
- Shell commands that use the network or destroy something are refused.
- The browser is Ferry's own, with an empty profile. It knows none of your sign-ins.

These limits stop accidents. They are not a sandbox: a program that the AI writes and then runs as a "test" can do what you can do. Read [SECURITY.md](SECURITY.md) before you open Ferry to the web.

**Trusted mode.** With `--trusted` every app you approve has the same freedom as you: any file, any command, no masking of files it reads. It is meant for a computer or virtual machine that you keep for this.

## Undo

Every change an AI makes to a file can be undone, and exactly that change: `change_undo` puts back what the files held before, and leaves other uncommitted work alone. If a file was edited again since, nothing is changed. Changes made by a command that the AI ran are not covered. Use Git for those.

`ferry log` shows what was done on your computer. The log stays there, for 30 days.

## Commands

| | |
|---|---|
| `ferry start` | run Ferry for a chat app |
| `ferry serve` | run the MCP server alone, on stdio or with `--http` |
| `ferry owner-token --new` | make a new owner token. Every app has to be approved again |
| `ferry doctor` | show what is installed and configured |
| `ferry log` | show what connected apps did |

## Settings

| Variable | |
|---|---|
| `FERRY_WORKSPACE` | the folder with your projects |
| `FERRY_STATE_DIR` | where Ferry keeps its data (`~/.local/share/ferry-mcp`) |
| `FERRY_REMOTE_POLICY=trusted-owner` | the same as `--trusted` |
| `FERRY_ALLOWED_REDIRECT_HOSTS` | further chat apps that may sign in, by the host they return to, separated by commas. `*` allows every HTTPS site. You still approve each app |
| `FERRY_SCAN_DEPTH` | how many folder levels to search for projects (2) |
| `FERRY_CHROME_EXECUTABLE` | the browser to use |
| `FERRY_CHROME_NO_SANDBOX=1` | start the browser without its sandbox, which containers often need |

## State of the project

This is an early version. It is tested on macOS and on Debian Linux. There is code for Windows, but this version has not been tried there yet. See [CONTRIBUTING.md](CONTRIBUTING.md) if you want to help.

[MIT](LICENSE)
