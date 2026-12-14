# Agent guide

This is a [Khepri](https://github.com/theaisecurityarchitect/khepri) video project:
videos are written as code and rendered deterministically.

- Entry: `{{ENTRY}}`
- Skill: `.claude/skills/khepri/SKILL.md` (read it before editing the video)
- MCP server `khepri` (see `.mcp.json`): `khepri_frame` shows you a frame as
  an image, `khepri_check` finds layout problems, `khepri_render` renders,
  `khepri_blender` turns a Blender scene into a clip for `<Video>`.
  Three.js/WebGL needs `gl: "cpu"` on the render tools (off by default).

Loop: edit → look at key frames → check → render to `out/`.

```sh
npm run studio   # live preview for humans
npm run render   # → out/video.mp4
npm run check    # layout lint
```

Rules: everything derives from the current frame; no network (import
assets locally); embed fonts; no `Date.now()`/`Math.random()` for animation
(`random(seed)` from @khepri-video/core instead).
