# Khepri for AI agents (MCP)

`khepri mcp` is a [Model Context Protocol](https://modelcontextprotocol.io)
server over stdio. Any MCP client can use it: Claude Code, BrowserOS,
Cursor and others.

## Setup

Claude Code (`.mcp.json` in your project):

```json
{
  "mcpServers": {
    "khepri": { "command": "node", "args": ["packages/cli/src/main.ts", "mcp"] }
  }
}
```

With a published CLI, this becomes `"command": "npx", "args": ["khepri", "mcp"]`.

## Tools

| Tool | What it does |
|---|---|
| `khepri_info` | fps, duration, size and all offered sizes |
| `khepri_frame` | renders one frame and returns it **as an image**, so the agent can see its work |
| `khepri_check` | layout lint as JSON: offscreen and clipped text, tiny text, 9:16 safe areas |
| `khepri_verify` | proves determinism: two fresh browsers, opposite orders, pixel hashes |
| `khepri_render` | renders a file: mp4, mov (ProRes alpha), webm (alpha), gif, or a PNG directory |

`props` and `size` (e.g. `"9:16"`) work everywhere. A typical agent loop is
*edit code → `khepri_frame` → look → `khepri_check` → fix → `khepri_render`*.

## Security

- Every `entry` and `output` must be inside the workspace: the folder the
  server was started in, or `KHEPRI_MCP_ROOT`. Paths outside are refused as
  tool errors.
- Rendering runs in the engine's sandbox: the Chrome sandbox is on, the
  network is blocked, and only bundle files are served.
- Covered by `packages/cli/test/mcp.test.ts`.
