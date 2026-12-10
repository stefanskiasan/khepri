# Khepri plugin for Claude Code

```
/plugin marketplace add stefanskiasan/khepri
/plugin install khepri@khepri
```

Adds the **khepri** skill (how to write great Khepri videos) and the
**khepri** MCP server (`khepri_frame` shows Claude a rendered frame,
`khepri_check` lints the layout, `khepri_render` renders the file). The MCP
server only touches files inside the project folder Claude Code runs in.

Requirements: Node ≥ 22.18 and FFmpeg. The engine and the headless browser
download and verify themselves on first use (macOS and Linux; Windows via WSL 2).

Then just ask: *"Make a 15-second vertical promo video for my app with the
title 'Ship faster'."* — Claude creates the project (`npm create khepri`), writes
the composition, looks at key frames, fixes layout issues and renders it.
