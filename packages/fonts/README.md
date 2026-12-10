# @khepri-video/fonts

Fonts shipped inside the render bundle so text looks identical on every
machine. System fonts differ between macOS, Linux and Windows, which breaks
reproducibility.

```ts
import { loadInter } from '@khepri-video/fonts';

mount(comp, {
  async setup({ root }) {
    await loadInter();
    root.style.fontFamily = 'Inter';
  },
  render() { /* … */ },
});
```

Bring your own font with `loadFont({ family, src })`, where `src` comes from
importing the file (`import url from './Brand.woff2'`).

## Bundled fonts

| Font | Version | License | SHA-256 |
|---|---|---|---|
| Inter Variable (roman) | 4.1 | SIL OFL 1.1 (`src/inter/OFL.txt`) | `693b77d4f32ee9b8bfc995589b5fad5e99adf2832738661f5402f9978429a8e3` |
| Inter Variable (italic) | 4.1 | SIL OFL 1.1 | `e564f652916db6c139570fefb9524a77c4d48f30c92928de9db19b6b5c7a262a` |

Source: https://github.com/rsms/inter/releases/tag/v4.1
