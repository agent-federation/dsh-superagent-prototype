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

## 4. Next steps

1. Build and publish one image with the Worker toolchain (Node 26, pnpm 11.7, git) and pin its
   digest; do not bake credentials.
2. Modal: verify the custom-image path and whether a VM Sandbox (not gVisor) can be requested
   through Sandcovery; record the observed kernel.
3. E2B: determine whether the default image can be replaced by a pinned template; FER's earlier
   M2b finding was that E2B rejects custom images on the documented create path.
4. Re-run the same corpus with the pinned image and compare ready-to-exec, exec latency, egress
   behavior, cleanup, and cost against C-2.
5. Only then consider broker/capability integration; keep credentials and authorization outside
   the sandbox.

## 5. Evidence

Local operator evidence (not committed):

- `/home/mint/managed-pilot/evidence/20261222T225000Z-bf8abc.json` — Modal route.
- `/home/mint/managed-pilot/evidence/20261222T225116Z-d3f03b.json` — E2B.
- `/home/mint/managed-pilot/pilot.py` — reproducible pilot driver.

Evidence files are `0600`; they contain no API key, capability, or repository data.
