# Khepri for AI agents (MCP)

`khepri mcp` is a [Model Context Protocol](https://modelcontextprotocol.io)
server over stdio. Any MCP client can use it: Claude Code, BrowserOS,
Cursor and others.

## Setup

**Projects created with `khepri init`** already contain this `.mcp.json`
(it uses the project's own CLI; `--no-install` makes sure npx never fetches
the unrelated `khepri` package from npm):

```json
{
  "mcpServers": {
    "khepri": { "command": "npx", "args": ["--no-install", "khepri", "mcp"] }
  }
}
```

On Windows, `npx` is a `.cmd` script that MCP clients start through cmd.exe,
so `npm create khepri` writes `"command": "cmd", "args": ["/c", "npx", "--no-install", "khepri", "mcp"]` instead.

**Everywhere in Claude Code:** `/plugin marketplace add stefanskiasan/khepri`,
then `/plugin install khepri@khepri` (skill + MCP server).

**Other MCP clients:** run `npx -y @khepri-video/cli mcp` in the project folder.

**Inside this repository:** `"command": "node", "args": ["packages/cli/src/main.ts", "mcp"]`.

## Tools

| Tool | What it does |
|---|---|
| `khepri_info` | fps, duration, size and all offered sizes |
| `khepri_frame` | renders one frame and returns it **as an image**, so the agent can see its work |
| `khepri_check` | layout lint as JSON: offscreen and clipped text, tiny text, 9:16 safe areas |
| `khepri_verify` | proves determinism: two fresh browsers, opposite orders, pixel hashes |
| `khepri_render` | renders a file: mp4, mov (ProRes alpha), webm (alpha), gif, or a PNG directory; `otio: true` (or `otioOutput`, a `.otio` path inside the workspace) also writes an OpenTimelineIO timeline |

`props` and `size` (e.g. `"9:16"`) work everywhere. A typical agent loop is
*edit code → `khepri_frame` → look → `khepri_check` → fix → `khepri_render`*.

## Security

- Every `entry` and `output` must be inside the workspace: the folder the
  server was started in, or `KHEPRI_MCP_ROOT`. Paths outside are refused as
  tool errors.
- Rendering runs in the engine's sandbox: the Chrome sandbox is on, the
  network is blocked, and only bundle files are served.
- Covered by `packages/cli/test/mcp.test.ts`.

## Workspace boundary

Every path an agent passes is resolved inside the folder the server was
started in (also after following symlinks), and compositions bundled for MCP
may only import files from that folder — plus `node_modules` folders above
it, where npm workspaces hoist dependencies. In a monorepo where a video
package imports *sibling workspace packages*, start the MCP server at the
repository root.

