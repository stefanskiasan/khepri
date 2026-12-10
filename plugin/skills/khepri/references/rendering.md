# Rendering, formats and tools

## CLI

```sh
npx khepri render <entry> -o out/video.mp4      # entry: .tsx/.ts/.html or a bundle dir
  --props '{"title":"Hi"}'      # validated by the schema
  --frames 0-89                 # partial render
  --size 9:16 | all             # pick one of the composition's sizes / all of them
  --format mp4|prores|webm|gif|png   # default from the extension (.mp4 .mov .webm .gif, dir → png)
  --transparent                 # alpha (prores .mov, webm, gif, png)
  --motion-blur 8 --shutter 180 # true motion blur (8 sub-frames)
  --crf 18                      # H.264 quality (lower = better)
  --loudness -14|-23|off        # audio normalisation (LUFS)
  -j 4                          # parallel pages; --chunks 4 = parallel browsers
  --cache .khepri-cache         # reuse identical segments
  --otio [cut.otio]             # + OpenTimelineIO timeline for editors (default <output>.otio)
npx khepri check  <entry> [--size 9:16] [--json] [--strict] [--min-font 24]
npx khepri verify <entry>       # determinism proof
npx khepri info   <entry>       # fps, duration, sizes as JSON
npx khepri studio <entry> --open
```

Formats: H.264 MP4 (BT.709, AAC) · ProRes 4444 `.mov` with alpha (for
editors) · VP9 `.webm` with alpha (for the web) · GIF · PNG sequence +
`audio.wav`. Output is bit-identical for any `-j`/`--chunks`.

## Editable timeline (OpenTimelineIO)

`--otio` writes `<output>.otio` next to the video (DaVinci Resolve, Premiere
via adapters, `otioview`): the rendered file on a video track, every audio
clip on audio tracks (source file, in-point, offset, duration; volume/fades in
`metadata.khepri`), named sequences as timeline markers and captions as
markers on the video clip. Audio sources are copied to `<file>.otio.media/`;
all paths are relative, so move the folder as a whole. Name what editors
should see:

```tsx
<Sequence name="Intro" durationInFrames={60}>…</Sequence>
<TransitionSeries.Sequence name="Scene 2" durationInFrames={70}>…</TransitionSeries.Sequence>
<Captions captions={captions} />            {/* exported automatically */}
```

HTML: `data-name="Intro"` on a timed element. Vanilla: `markSequence({ name,
from, durationInFrames })` and `markCaptions(captions, { offset })` from
`@khepri-video/core`. Not combinable with `--chunks`/`--segment`.

## MCP tools (server `khepri`, started by `npx khepri mcp`)

| Tool | Use |
|---|---|
| `khepri_info` | metadata |
| `khepri_frame` | one frame **as an image** — look at it |
| `khepri_check` | layout issues as JSON |
| `khepri_verify` | determinism |
| `khepri_render` | final file (`otio: true` or `otioOutput: "cut.otio"` adds an OTIO timeline) |

All take `entry` (path inside the workspace) and optional `props`, `size`.
Paths outside the project folder are refused.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `blocked N network request(s)` | asset from the internet — download it into the project and import it |
| `timer(s) created during setup are still pending` | a `setTimeout`/`setInterval` survived setup — derive animation from the frame |
| `hold "…" was not released` | something never loaded; check the path/import |
| text looks different on another machine | embed the font (`loadInter`/`loadFont`) |
| `verify` mismatch | state carried across frames, `Date`, unseeded randomness or locale-dependent formatting |
| `FFmpeg was not found` | only on platforms without a prebuilt FFmpeg: install ffmpeg or set `KHEPRI_FFMPEG` |
| video element is invisible | give its container a size |
