/// <reference path="./assets.d.ts" />
/**
 * @khepri-video/fonts — fonts embedded in the bundle, so text renders identically
 * on every machine (system fonts differ between macOS, Linux and Windows).
 *
 * Bundled: Inter 4.1 (variable, 100–900, roman + italic), SIL OFL 1.1.
 */

import { withHold } from '@khepri-video/core';
import interRoman from './inter/InterVariable.woff2';
import interItalic from './inter/InterVariable-Italic.woff2';

export interface FontSource {
  /** CSS family name to register. */
  family: string;
  /** URL of the font file (import it to get one: `import url from './x.woff2'`). */
  src: string;
  /** e.g. "400" or a variable range "100 900". */
  weight?: string;
  style?: 'normal' | 'italic';
  /** Unicode range, e.g. "U+0000-00FF". */
  unicodeRange?: string;
}

/**
 * Loads a font from the bundle and registers it. Rendering waits for it
 * (via a hold) and fails loudly if it cannot be loaded.
 */
export function loadFont(font: FontSource): Promise<FontFace> {
  return withHold(`font "${font.family}" ${font.style ?? 'normal'} ${font.weight ?? ''}`.trim(), async () => {
    const descriptors: FontFaceDescriptors = { style: font.style ?? 'normal', weight: font.weight ?? 'normal' };
    if (font.unicodeRange) descriptors.unicodeRange = font.unicodeRange;
    const face = new FontFace(font.family, `url(${JSON.stringify(font.src)})`, descriptors);
    try {
      await face.load();
    } catch (cause) {
      throw new Error(`could not load font "${font.family}" from ${font.src}`, { cause });
    }
    document.fonts.add(face);
    return face;
  });
}

/** Inter (variable, 100–900), roman and italic. Family name: "Inter". */
export async function loadInter(family = 'Inter'): Promise<void> {
  await Promise.all([
    loadFont({ family, src: interRoman, weight: '100 900', style: 'normal' }),
    loadFont({ family, src: interItalic, weight: '100 900', style: 'italic' }),
  ]);
}

export const fonts = {
  inter: { roman: interRoman, italic: interItalic },
} as const;
