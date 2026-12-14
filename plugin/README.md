# Khepri plugin for Claude Code

```
/plugin marketplace add theaisecurityarchitect/khepri
/plugin install khepri@khepri
```

Adds the **khepri** skill (how to write great Khepri videos) and the
**khepri** MCP server (`khepri_frame` shows Claude a rendered frame,
`khepri_check` lints the layout, `khepri_render` renders the file). The MCP
server only touches files inside the project folder Claude Code runs in.

Requirements: Node ≥ 22.18. The engine, the headless browser and FFmpeg
download and verify themselves on first use (macOS, Linux and Windows x64 — no WSL needed).

On Windows, if Claude Code reports that the `khepri` MCP server failed to
start, register it through `cmd.exe` once:
`claude mcp add khepri -- cmd /c npx -y @khepri-video/cli@latest mcp`.
Projects created with `npm create khepri` already do this in their `.mcp.json`.

Then just ask: *"Make a 15-second vertical promo video for my app with the
title 'Ship faster'."* — Claude creates the project (`npm create khepri`), writes
the composition, looks at key frames, fixes layout issues and renders it.
