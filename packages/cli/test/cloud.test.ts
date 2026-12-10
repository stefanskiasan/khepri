import assert from 'node:assert/strict';
import { test } from 'node:test';
import { manifests, parseCloudArgs, podName, split } from '../src/cloud.ts';

const base = ['video.tsx', '--image', 'ghcr.io/x/khepri-worker@sha256:' + 'a'.repeat(64)];

test('frame ranges match the engine split and cover everything', () => {
  assert.deepEqual(split(0, 150, 4), [[0, 37], [37, 75], [75, 112], [112, 150]]);
  assert.deepEqual(split(10, 13, 8), [[10, 11], [11, 12], [12, 13]]);
});

test('worker pods are hardened', () => {
  const o = parseCloudArgs([...base, '--chunks', '2']);
  const list = manifests(o, 'abc123') as { items: any[] };
  const pods = list.items.filter((i) => i.kind === 'Pod');
  assert.equal(pods.length, 2);
  assert.equal(pods[0].metadata.name, podName('abc123', 0));
  for (const p of pods) {
    const s = p.spec;
    assert.equal(s.automountServiceAccountToken, false);
    assert.equal(s.hostNetwork, false);
    assert.equal(s.securityContext.runAsNonRoot, true);
    assert.deepEqual(s.securityContext.seccompProfile, { type: 'Localhost', localhostProfile: 'khepri.json' });
    assert.ok(s.activeDeadlineSeconds > 0);
    const c = s.containers[0].securityContext;
    assert.equal(c.allowPrivilegeEscalation, false);
    assert.equal(c.readOnlyRootFilesystem, true);
    assert.equal(c.privileged, false);
    assert.deepEqual(c.capabilities.drop, ['ALL']);
    assert.ok(!JSON.stringify(p).includes('no-sandbox'));
  }
  const np = list.items.find((i) => i.kind === 'NetworkPolicy');
  assert.deepEqual(np.spec.policyTypes, ['Ingress', 'Egress']);
  assert.equal(np.spec.ingress, undefined);
  assert.equal(np.spec.egress, undefined);
});

test('arguments are validated (no option or shell injection into kubectl)', () => {
  assert.throws(() => parseCloudArgs(['v.tsx']), /--image is required/);
  assert.throws(() => parseCloudArgs([...base, '--namespace', 'Bad_NS']), /namespace/);
  assert.throws(() => parseCloudArgs([...base, '--namespace', '--all-namespaces']), /needs a value/);
  assert.throws(() => parseCloudArgs([...base, '--context', '-x']), /context/);
  assert.throws(() => parseCloudArgs(['v.tsx', '--image', 'img;rm -rf /']), /image/);
  assert.throws(() => parseCloudArgs([...base, '--seccomp', 'localhost/../../etc/x.json']), /seccomp/);
  assert.throws(() => parseCloudArgs([...base, '--chunks', '0']), /chunks/);
  assert.throws(() => parseCloudArgs([...base, '--apparmor', 'unconfined']), /apparmor/);
  const aa = manifests(parseCloudArgs([...base, '--apparmor', 'localhost/khepri-worker']), 'r') as { items: any[] };
  assert.deepEqual(aa.items[0].spec.securityContext.appArmorProfile, { type: 'Localhost', localhostProfile: 'khepri-worker' });
  assert.throws(() => parseCloudArgs([...base, '--no-sandbox']), /unknown option/);
  assert.throws(() => parseCloudArgs([...base, '-o', 'out.gif']), /mp4/);
  const o = parseCloudArgs([...base, '--props', '{"title":"x"}', '--crf', '20', '--loudness', '-23']);
  assert.deepEqual(o.forwarded, ['--props', '{"title":"x"}', '--crf', '20']);
  assert.deepEqual(o.concat, ['--loudness', '-23']);
});
