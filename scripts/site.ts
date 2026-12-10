/**
 * Assembles the documentation website: copies site/ and renders the gallery
 * videos (MP4 + JPEG poster) with Khepri itself.
 *
 *   cargo build --release --manifest-path engine/Cargo.toml
 *   node scripts/site.ts --out _site            # then: python3 -m http.server -d _site
 *   node scripts/site.ts --out _site --no-media # pages only (fast)
 *
 * Every gallery entry must have a card in site/gallery.html and vice versa.
 */

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ensureFfmpeg } from '../packages/cli/src/engine.ts';

const ROOT = resolve(import.meta.dirname, '..');
const CLI = join(ROOT, 'packages/cli/src/main.ts');

interface Item {
  id: string;
  /** An example entry (path) or a template name (`template:<name>`). */
  source: string;
  size?: string;
  /** Poster frame, in seconds. */
  poster: number;
}

/** What the gallery shows. Templates are created fresh with `khepri init`. */
export const GALLERY: Item[] = [
  { id: 'promo', source: 'template:promo', poster: 7.5 },
  { id: 'promo-vertical', source: 'template:promo', size: '9:16', poster: 13.5 },
  { id: 'captions', source: 'template:captions', poster: 4.2 },
  { id: 'chart', source: 'template:chart', poster: 8.5 },
  { id: 'title', source: 'template:react', poster: 2 },
  { id: 'hello', source: 'examples/hello/video.ts', poster: 3 },
  { id: 'react', source: 'examples/react/video.tsx', poster: 2.5 },
  { id: 'html-gsap', source: 'examples/html-gsap/index.html', poster: 3 },
  { id: 'transitions', source: 'examples/captions/video.tsx', poster: 2.2 },
  { id: 'lower-third', source: 'examples/lower-third/video.ts', poster: 2.5 },
];

const { values } = parseArgs({ options: { out: { type: 'string', default: '_site' }, 'no-media': { type: 'boolean', default: false } } });
const out = resolve(values.out!);

// Every entry needs a card, every card an entry.
const gallery = readFileSync(join(ROOT, 'site/gallery.html'), 'utf8');
const cards = new Set([...gallery.matchAll(/gallery\/([a-z0-9-]+)\.mp4/g)].map((m) => m[1]));
for (const { id } of GALLERY) if (!cards.has(id)) throw new Error(`site/gallery.html has no card for "${id}"`);
for (const id of cards) if (!GALLERY.some((g) => g.id === id)) throw new Error(`site/gallery.html shows "${id}", which scripts/site.ts does not render`);

rmSync(out, { recursive: true, force: true });
cpSync(join(ROOT, 'site'), out, { recursive: true });
cpSync(join(ROOT, 'docs/media/hero.gif'), join(out, 'assets/hero.gif')); // the README hero, also made with Khepri
console.log(`✓ pages → ${out}`);
if (values['no-media']) process.exit(0);

await ensureFfmpeg();
const ffmpeg = process.env.KHEPRI_FFMPEG ?? 'ffmpeg';
const work = join(ROOT, '.site-build'); // inside the repo, so templates resolve the workspace packages
rmSync(work, { recursive: true, force: true });
mkdirSync(join(out, 'gallery'), { recursive: true });
const node = (args: string[]) => execFileSync(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] });

try {
  for (const item of GALLERY) {
    let entry = join(ROOT, item.source);
    if (item.source.startsWith('template:')) {
      const name = item.source.slice('template:'.length);
      const dir = join(work, name);
      if (!existsSync(dir)) node([CLI, 'init', dir, '--template', name, '--no-install']);
      entry = join(dir, name === 'html' ? 'index.html' : name === 'vanilla' ? 'src/video.ts' : 'src/video.tsx');
    }
    const mp4 = join(out, 'gallery', `${item.id}.mp4`);
    node([CLI, 'render', entry, '-o', mp4, '--crf', '28', ...(item.size ? ['--size', item.size] : [])]);
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-ss', String(item.poster), '-i', mp4, '-frames:v', '1', '-vf', "scale='if(gt(ih,iw),540,960)':-2", '-q:v', '4', join(out, 'gallery', `${item.id}.jpg`)]);
    console.log(`✓ ${item.id} (${(statSync(mp4).size / 1e6).toFixed(1)} MB)`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
