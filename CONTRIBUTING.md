# Contributing

```sh
npm ci
npm run typecheck
npm test
npm run dev -- serve --workspace ~/projects   # runs from the source
```

The tests start real processes, Git repositories and, if one is installed, a real browser. They never use your own Ferry data.

Before a larger change, please open an issue first. For any change:

- Add a test that fails without it.
- Keep a tool's answer small. Every byte costs the reader's context.
- A tool that changes something says so in its annotations, checks the lease, and writes to the audit log.
- Write descriptions for a model that has never seen Ferry.

By contributing you agree that your work is published under the [MIT license](LICENSE).

## Where things are

| | |
|---|---|
| `src/cli.ts`, `src/start.ts` | the command, and the tunnel |
| `src/server` | HTTP, MCP, and the tools in `tools/` |
| `src/auth` | sign-in |
| `src/workspace`, `src/policy` | projects, permissions, paths and secrets |
| `src/code`, `src/git`, `src/exec`, `src/host` | files, Git, commands, browser |
| `src/state` | the database, the audit log and undo |
