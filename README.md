# @yerminal/apps-mcp

An [MCP](https://modelcontextprotocol.io) server (name `yerminal-apps`) that lets an AI assistant
list and add apps in the app panel of the Yerminal desktop app.

It talks to the running Yerminal over its local bridge (a named pipe on Windows, a Unix socket on
Linux). Every add is shown to you in a Yerminal approval window; nothing is added until you approve
it, and nothing is ever launched.

## Requirements

- Yerminal running on the same machine, in a version that includes the local MCP bridge.
- Node.js 20 or newer (`npx` is used to run the server).
- `add_app` works on Windows only for now. On Linux, `list_apps` works and `add_app` reports that
  the platform is not supported yet.

## Install

Claude Code (user scope, so the tools are available in every folder):

```sh
claude mcp add -s user yerminal-apps -- npx -y @yerminal/apps-mcp
```

Codex:

```sh
codex mcp add yerminal-apps -- npx -y @yerminal/apps-mcp
```

Any other MCP client: run `npx -y @yerminal/apps-mcp` as a stdio server.

## Tools

### `list_apps`

Lists the apps in Yerminal's panel with their name, kind (`builtin`, `custom` for an executable,
`web`) and id.

### `add_app`

Asks Yerminal to add an app.

| Argument | Type | Meaning |
| --- | --- | --- |
| `kind` | `"exe"` or `"web"` | Executable or web app. |
| `name` | string | Display name. |
| `target` | string | `exe`: absolute path of an existing `.exe`. `web`: an `http` or `https` URL. |
| `args` | string array, optional | Command-line arguments, `exe` only. |

Yerminal opens a small approval window showing the kind, name, target, arguments and the name of
the AI client. Approve to save the entry; cancel, close the window, or wait 60 seconds to refuse.
Only one request can wait at a time.

Typical results the AI receives: `Added Notepad to Yerminal.`, or a clear error when you declined,
the request timed out, another request is waiting, the app is already in the panel, Yerminal is
not running, or Yerminal and this server need an update to match each other.

## Security

- Local only: the bridge is a per-user named pipe (remote clients are refused) or a `0600` Unix
  socket in your runtime directory. No network port is opened.
- You approve every add in Yerminal's own window. The AI cannot approve on your behalf.
- Adding an app only saves a panel entry. Nothing is started, installed or downloaded.
- Yerminal never exposes executable paths through `list_apps`, only file names.

## Development

```sh
npm install
npm test      # builds with tsc, then runs node:test against a fake bridge
```

## License

MIT, see [LICENSE](LICENSE).
