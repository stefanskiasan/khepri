// Generates cloud/seccomp-khepri.json: Docker's default seccomp profile
// (moby/profiles, Apache-2.0, pinned commit below, checked by SHA-256) plus
// exactly the syscalls Chrome's namespace sandbox needs when the container
// has no capabilities: clone and unshare (to create unprivileged user
// namespaces) and chroot (which Chrome calls inside its new namespace).
//
//   node cloud/make-seccomp.mjs
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const COMMIT = 'a0fa70805f742f7da15b367770d802ea2a86c68b';
const SHA256 = '3320527d4568265ac97a077609b1bfd4cfd0d789eeb9239b7e094b1526675406';
const url = `https://raw.githubusercontent.com/moby/profiles/${COMMIT}/seccomp/default.json`;

const res = await fetch(url);
if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
const text = await res.text();
const got = createHash('sha256').update(text).digest('hex');
if (got !== SHA256) throw new Error(`moby default.json changed: ${got}`);

const profile = JSON.parse(text);
profile.syscalls.push({
  names: ['clone', 'unshare', 'chroot'],
  action: 'SCMP_ACT_ALLOW',
  comment: "khepri: Chrome's namespace sandbox (unprivileged user namespaces, chroot inside them)",
});
writeFileSync(new URL('./seccomp-khepri.json', import.meta.url), JSON.stringify(profile, null, 2) + '\n');
console.log(`seccomp-khepri.json written (moby/profiles ${COMMIT.slice(0, 12)}, default.json sha256 ${got})`);
