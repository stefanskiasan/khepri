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

**Everywhere in Claude Code:** `/plugin marketplace add theaisecurityarchitect/khepri`,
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
| `khepri_blender` | renders a `.blend` scene with the user's Blender into a lossless `.mov` clip for `<Video>` (`fps`, `frames`, `engine`, `device`, `force`); cached |
| `khepri_sequence` | packs a folder of numbered PNG/JPEG/WebP/TIFF/EXR frames into a lossless `.mov` clip |

`props` and `size` (e.g. `"9:16"`) work everywhere. `gl` (`"cpu"` or
`"gpu"`) turns on WebGL for Three.js scenes; it is off by default. A typical agent loop is
*edit code → `khepri_frame` → look → `khepri_check` → fix → `khepri_render`*.

**3D:** connect a Blender MCP server as well (Blender 5.1+ ships one as an
add-on). The agent builds and animates the scene there, saves it inside the
workspace, calls `khepri_blender` and places the clip with `<Video src>`.
Set the scene's frame rate to the composition's fps and enable
Film › Transparent for alpha.

## Security

- Every `entry` and `output` must be inside the workspace: the folder the
  server was started in, or `KHEPRI_MCP_ROOT`. Paths outside are refused as
  tool errors.
- Rendering runs in the engine's sandbox: the Chrome sandbox is on, the
  network is blocked, and only bundle files are served.
- WebGL is off unless the caller passes `gl`; Chrome's sandbox stays on in
  every mode.
- `khepri_blender` starts the user's Blender, which is **not** sandboxed by
  Khepri. Python auto-run and network access are switched off on its command
  line, the scene and clip must be inside the workspace, and the tool cannot
  be pointed at a different executable. Only render scenes you trust.
- Covered by `packages/cli/test/mcp.test.ts`.

## Workspace boundary

Every path an agent passes is resolved inside the folder the server was
started in (also after following symlinks), and compositions bundled for MCP
may only import files from that folder — plus `node_modules` folders above
it, where npm workspaces hoist dependencies. In a monorepo where a video
package imports *sibling workspace packages*, start the MCP server at the
repository root.

