# Khepri HTML compositions

Any HTML page becomes a video when one element carries `data-khepri`:

```html
<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><link rel="stylesheet" href="style.css"></head>
<body>
  <div class="stage" data-khepri="promo" data-fps="30" data-duration="6s" data-size="16:9">
    <h1 class="title" data-prop="title">Hello</h1>
    <p data-start="1s" data-duration="3s">Visible from 1 s to 4 s</p>
    <video src="assets/clip.mp4" data-start="2s" data-volume="0.6"></video>
    <audio src="assets/music.m4a" data-fade-in="0.5s" data-fade-out="1.5s"></audio>
  </div>
  <script type="module" src="anim.ts"></script>
</body>
</html>
```

| Attribute | Meaning |
|---|---|
| `data-khepri="id"` | the composition root (lowercase-dashed id) |
| `data-fps`, `data-duration`, `data-size` | frame rate; length; `16:9`, `9:16`, `1:1`, `4:5` or `1920x1080` |
| `data-start`, `data-duration` | when an element is shown (it is hidden outside) |
| `data-prop="name"` | text content replaced by the prop `name` (`--props '{"name":"…"}'`) |
| `data-volume`, `data-fade-in`, `data-fade-out` | on `<video>`/`<audio>` |

Times: `"1.5s"`, `"1500ms"`, `"45f"` (frames) or a number (seconds).

## Animation

- **CSS animations/transitions** follow film time automatically. Use
  `animation-delay` for timing; `animation-fill-mode: both` avoids jumps.
  CSS animations start at film time 0 — `data-start` only hides the element
  before its start, so give the animation a matching `animation-delay`
  (e.g. `data-start="2s"` + `animation-delay: 2s`).
- **GSAP**: build timelines in a module script; the global timeline is
  driven by film time. Install it locally (`npm i gsap`) — CDNs are blocked.
  ```ts
  import gsap from 'gsap';
  gsap.from('.title', { y: 80, opacity: 0, duration: 0.8, ease: 'power3.out' });
  gsap.to('.title', { scale: 1.1, delay: 3, duration: 1 });
  ```
  Paused timelines pushed to `window.__khepriTimelines` are seeked too.
- **Web Animations API** (`el.animate(...)`) works the same way.

## Assets

Relative paths in `src`, `href`, `url(...)` are copied into the bundle.
Fonts: `@font-face { font-family: X; src: url(fonts/x.woff2); }` with a local file.
Absolute `http(s)://` URLs are blocked during rendering.
