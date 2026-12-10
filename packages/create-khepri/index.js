#!/usr/bin/env node
// `npm create khepri@latest [dir] [-- --template react|html|vanilla|captions|promo|chart]`
// → runs `khepri init` from the matching @khepri-video/cli.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const pkgDir = dirname(require.resolve('@khepri-video/cli/package.json'));
const { bin } = require('@khepri-video/cli/package.json');
const r = spawnSync(process.execPath, [join(pkgDir, bin.khepri), 'init', ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(r.status ?? 1);
