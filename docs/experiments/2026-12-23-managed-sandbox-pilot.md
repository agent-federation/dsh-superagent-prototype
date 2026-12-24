# Managed sandbox pilot: Modal and E2B through Sandcovery

Status: **experimental, not production**. C-2 keeps the local rootless Docker Worker
backend as its default. This pilot measures managed sandbox readiness and compatibility on a
small synthetic corpus; it does not route real Worker traffic and stores no credentials in the
sandbox.

## 1. Scope

- One Sandcovery API key, read from `~/.config/sandcovery.key`; the key is never printed.
- One 2 vCPU / 4 GiB (`2x4`) sandbox per provider.
- `egress: deny_all` requested explicitly.
- TTL 300 s; sandbox destroyed after the run.
- Synthetic commands only: identity, toolchain, 16 MiB file I/O, egress probe.
- No broker, capability, repository, or git push.

Placement slugs:

- `e2b/2x4` — E2B, Firecracker-backed.
- `modal/2x4` — Modal route; the observed kernel shows gVisor, not the VM product.

## 2. Results

| Provider | Create | Ready | Toolchain observed | Egress | Cost (provider estimate) |
|---|---:|---:|---|---:|---:|
| **E2B** | 3 697 ms | 4 521 ms | Node 20.9.0, npm 10.1.0, git 2.39.5; **no pnpm** | denied (DNS timeout ~21 s) | 92 µUSD |
| **Modal route** | 10 154 ms | 10 906 ms | Python 3.14.10 only; **no node/npm/pnpm/git** | denied (~1.9 s) | 212 µUSD |
| **C-2 Docker baseline** | 397 ms | 397 ms | Node 26.15.1, pnpm 11.7.0, git 2.39.5 | deny via `--network none` | local |

The C-2 baseline used the pinned U15 image and no broker; it is a toolchain/latency reference,
not a managed-provider equivalence claim.

### E2B custom-template follow-up

The default E2B image is not Worker-compatible. A Dockerfile template was registered through
`POST /api/v1/templates` and started with `template_id`:

```dockerfile
FROM node:26-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends git python3 ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@11.7.0
WORKDIR /workspace
```

An initial attempt used `corepack` and failed during the E2B build with exit 127; the image
does not provide `corepack`, so `npm install -g pnpm` is the working path.

| Provider / template | Create | Ready | Toolchain observed | Egress | Cost |
|---|---:|---:|---|---:|---:|
| **E2B custom template** `e2b/2x4` | 5 042 ms | 5 042 ms | Node 26.15.1, pnpm 11.7.0, git 2.39.5, Python 3.11.2 | `deny_all` | 92 µUSD |

Observed kernel: `6.1.190+` (Firecracker), UID 1001. The custom template closes the toolchain
gap with C-2; the remaining gap is broker/capability and assignment mounts.

### Full corpus and C-2 comparison

A single E2B custom-template sandbox ran the full synthetic corpus; each command was executed in
a child process with a harness deadline, and the sandbox was destroyed in `finally`.

| Step | E2B custom template | C-2 Docker/U15 |
|---|---:|---:|
| create / ready | 4 081 / 4 404 ms | 284 / 284 ms |
| identity | 1 594 ms | 200 ms |
| toolchain | 3 072 ms | 948 ms |
| 16 MiB file I/O | 1 390 ms | 291 ms |
| local git init/commit/log | 1 783 ms | 236 ms |
| `pnpm install --offline` | 2 003 ms, **PNPM_OFFLINE_OK** | 810 ms, fails: `ERR_SQLITE_ERROR` (read-only store) |
| cancellation (`timeout 2 sleep 30`) | 3 324 ms, shell exits | 2 138 ms |
| raw TCP `1.1.1.1:80` under `deny_all` | **TCP_OK** | **TCP_DENIED** (`Network is unreachable`) |
| HTTPS `example.com` under `deny_all` | HTTPS_FAIL (DNS/HTTP blocked) | HTTPS_FAIL (python3 absent) |

**Egress finding:** E2B's echoed policy was `deny_all`, but raw TCP connections to
`1.1.1.1:80`, `1.1.1.1:443` and `8.8.8.8:53` succeeded; DNS/HTTP(S) were blocked. `deny_all` is
therefore not a complete network boundary for this provider path. C-2's `--network none`
denied the same TCP probe. A Worker deployment must not rely on the provider policy alone;
it needs a host-side egress proxy/firewall or a policy that blocks raw IP traffic.

The C-2 `pnpm_offline` failure is a baseline setup issue (read-only rootfs/store path), not
evidence that pnpm cannot run under C-2; it needs a writable store directory for a fair test.

### Isolation finding

The `modal/2x4` sandbox reported:

```text
uid=0(root) gid=0(root) groups=0(root)
Linux modal 4.19.0-gvisor #1 ... x86_64 GNU/Linux
```

This is the **gVisor** route, not Modal's hardware-VM Sandboxes. The provider board lists Modal
as "gVisor or VM"; the placement slug alone did not select the VM product. A managed pilot must
record the observed kernel and isolation class, not trust the provider name or marketing page.

E2B reported a normal Linux kernel (`6.1.190+`) and Firecracker-backed execution, with UID 1000.

## 3. What this shows

- Managed sandboxes can be created, exercised, and destroyed through Sandcovery with explicit
  `deny_all` and low cost.
- Default images are **not** C-2/U15-compatible:
  - E2B lacks pnpm and has Node 20, not Node 26;
  - Modal's gVisor route has no Node/git at all.
- A useful Worker pilot therefore needs a **pinned custom image** and an explicit isolation
  class, not just a provider slug.
- E2B's default is a real hardware-VM boundary; Modal's default route observed here is gVisor.
  Those are different security and compatibility levels.
- E2B custom templates work and can reproduce the U15 toolchain (Node 26/pnpm 11.7/git), at the
  cost of a template build and a provider-specific image path.
- E2B's `deny_all` did not block raw TCP in this run; this is a security-boundary gap, not just
  a compatibility difference.

## 4. Next steps

1. Treat the E2B raw-TCP result as a blocking security finding; reproduce it with the provider
   API directly (outside Sandcovery) and ask E2B/Sandcovery for the intended policy semantics.
2. Modal: verify the custom-image path and whether a VM Sandbox (not gVisor) can be requested
   through Sandcovery; record the observed kernel.
3. Re-run C-2 with a writable pnpm store for a fair offline-install comparison.
4. Only then consider broker/capability integration; keep credentials and authorization outside
   the sandbox.

## 5. Evidence

Local operator evidence (not committed):

- `/home/mint/managed-pilot/evidence/20261222T225000Z-bf8abc.json` — Modal route.
- `/home/mint/managed-pilot/evidence/20261222T225116Z-d3f03b.json` — E2B.
- `/home/mint/managed-pilot/evidence/e2b-template-min-20261222T232749Z.json` — E2B custom template.
- `/home/mint/managed-pilot/evidence/e2b-full-20261222T234740Z.json` — E2B full corpus.
- `/home/mint/managed-pilot/pilot.py` — reproducible pilot driver.

Evidence files are `0600`; they contain no API key, capability, or repository data.
