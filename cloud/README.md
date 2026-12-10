# Khepri on Kubernetes

`khepri cloud render` splits a composition into N contiguous frame ranges,
renders each range in its own short-lived pod and joins the segments locally
(stream copy, audio mixed once over the whole video). It uses only `kubectl`
with your existing credentials: no stored secrets, no shared storage, no
registry access beyond pulling the worker image.

```sh
npx --no-install khepri cloud render src/video.tsx --image <registry>/khepri-worker@sha256:… \
  --chunks 8 --namespace video -o out.mp4
```

## Security model

Every worker pod is created with:

- `runAsNonRoot` (uid 10001), `readOnlyRootFilesystem`, `allowPrivilegeEscalation: false`,
  all capabilities dropped, no service-account token, no host namespaces;
- a seccomp profile, [`seccomp-khepri.json`](seccomp-khepri.json): Docker's default
  profile plus exactly `clone`, `unshare` and `chroot`, which Chrome's sandbox needs
  to create an unprivileged user namespace (regenerate with `node cloud/make-seccomp.mjs`);
- a NetworkPolicy that denies all ingress and egress (rendering never needs the
  network; `kubectl exec` goes through the kubelet). Enforced if your CNI supports
  NetworkPolicy;
- an `activeDeadlineSeconds` so forgotten pods end by themselves; the CLI deletes
  them when it finishes or is interrupted.

**Chrome's sandbox always stays on.** That is why AWS Lambda and similar
platforms without user namespaces are not supported: they only run Chrome with
`--no-sandbox`, which Khepri refuses.

Everything a pod sends back is size-limited and validated; audio referenced by
a segment is only resolved inside your local bundle.

## Cluster setup (once)

1. **Worker image.** Build and push it to a registry your cluster can pull from;
   pin it by digest:
   ```sh
   cloud/build-image.sh --platform linux/amd64,linux/arm64 -t <registry>/khepri-worker:<version> --push
   ```
   The script only puts SHA-256-verified binaries into the image (engine from the
   release, Khepri's pinned FFmpeg); the engine verifies the pinned browser.
2. **seccomp profile** on every node at `/var/lib/kubelet/seccomp/khepri.json`
   (copy `seccomp-khepri.json`, or use the Security Profiles Operator). Pods refer to
   it as `--seccomp localhost/khepri.json` (the default).
3. **Only on nodes with Ubuntu 23.10+ kernels** (`kernel.apparmor_restrict_unprivileged_userns=1`):
   load [`apparmor-khepri`](apparmor-khepri) (`sudo apparmor_parser -r cloud/apparmor-khepri`)
   and pass `--apparmor localhost/khepri-worker`. It is containerd's default profile
   plus `userns`; the restriction stays on for everything else.
4. **RBAC** for the user running the CLI, in the target namespace: create/delete/get/list
   pods and networkpolicies, `pods/exec`, and list events.

## Options

| Option | Default | |
|---|---|---|
| `--image <ref>` | required | Worker image; pin with `@sha256:` |
| `--chunks <N>` | 4 | Pods (1–256) |
| `--namespace`, `--context` | `default`, current | Where to run |
| `--cpu`, `--memory`, `--disk` | `2`, `4Gi`, `4Gi` | Per-pod requests/limits |
| `--seccomp` | `localhost/khepri.json` | or `unconfined` (explicit opt-in, warns) |
| `--apparmor` | none | `localhost/khepri-worker` on Ubuntu 23.10+ nodes |
| `--timeout <s>` | 1800 | Pod deadline |
| `--no-network-policy` | | Skip the deny-all NetworkPolicy |
| `--props`, `--size`, `--crf`, `--seed`, `--motion-blur`, `--shutter`, `--frames`, `--loudness` | | As for `khepri render` |

## Local test cluster

```sh
kind create cluster --name khepri --config cloud/kind.yaml   # mounts the seccomp profile
cloud/build-image.sh -t khepri-worker:dev && kind load docker-image khepri-worker:dev --name khepri
npx --no-install khepri cloud render examples/react/video.tsx --image khepri-worker:dev --chunks 3 --disk 2Gi
```

CI runs this on every commit and compares the result with a local render. It
also runs the worker image directly with the AppArmor profile and the seccomp
profile while Ubuntu's user-namespace restriction is on. (kind itself cannot
enforce AppArmor profiles, because its containerd runs inside a container; on
real nodes `--apparmor localhost/khepri-worker` applies the profile.)
