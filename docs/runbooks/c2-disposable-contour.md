# Disposable contour for C-2 acceptance and FER MVP evidence

**Status:** design and operator runbook. Nothing here is provisioned by this document. The C-2
acceptance rows live in `docs/acceptance/issue-35-c2-acceptance-harness.md`; the FER MVP contract is
`agent-federation/fer-poc` `docs/mvp-readiness-assessment.md` (revision 2).

Two different experiments need two different contours. Do not merge them.

| Profile | What it proves | Host constraint |
| --- | --- | --- |
| **A. C-2 acceptance** | The Worker plane confines a real rootless container on the fleet host and the broker respects `BROKER_FS`, scopes and mounts | Fleet host (`zaebian`), uid 1003, rootless Docker, **may** have DSH state — C-2 is designed to isolate the Worker from it |
| **B. FER MVP evidence** | FER executes a bounded remote sandbox and returns evidence that DSH can independently validate | **No DSH instance, state or credentials on the host**; separate UID or disposable VM. M0–M1 need no local Docker (fake provider); M2b talks to Sandcovery over HTTPS |

## 1. Host facts (measured 2026-12-22)

| Fact | Fleet host `zaebian` | Live box `mint-1` |
| --- | --- | --- |
| Virtualisation | guest (`systemd-detect-virt=kvm`), **no `/dev/kvm`** | bare metal, `/dev/kvm` present (10,232) |
| systemd / cgroup | systemd 257.13, `cgroup2fs`, user linger for `agent` | systemd user session available |
| Rootless Docker | present under uid 1003 (rootlesskit `--propagation=rslave`) | not installed |
| Disk | 8.0 GiB free on `/` | ~11 GiB free on `/cow` |
| RAM | 7.6 GiB total, ~4.1 GiB available | 15 GiB total, ~10 GiB available |
| `BROKER_FS` | production one at `/home/agent/.dsh-superagent-contract-builder/state/broker-fs` (1.5 GiB usable) | none |
| Tools | `unshare`; no qemu/libvirt/lxd | `unshare`, `bwrap`; no qemu/libvirt/lxd |

Consequences:

- A nested KVM VM on `zaebian` is not available (no `/dev/kvm`); the disposable contour must use
  namespaces, a separate UID or the host itself.
- `mint-1` can host a KVM VM if qemu/libvirt are installed, but for FER M0–M1 a separate UID is
  enough and much cheaper.
- A second 1.6 GiB `BROKER_FS` on `zaebian` fits (8.0 GiB free → ~6.3 GiB after), but three
  profile-sized files still do not; this contour is for **one** test instance.

## 2. Profile A — C-2 acceptance instance on the fleet host

### 2.1 Topology

| Item | Value |
| --- | --- |
| Instance | `superagent-c2-acceptance` (separate from `superagent-agent-federation`) |
| State directory | `/home/agent/.dsh-superagent-c2-acceptance/state` |
| Service / panel ports | `3085` / `8446` (unused in the current registry) |
| Broker FS | `<stateDir>/broker-fs` — 1.5 GiB usable, backing image 1664 MiB ext4 `-m 0`, non-sparse, uid/gid `1003:1003`, mode `0700` |
| Worker image | U15, digest-pinned in the test config |
| Repositories | a synthetic fixture repo only; no production tickets, organisations or acceptance store |

### 2.2 Provisioning order (operator, root where needed)

1. **Create the test state directory** owned by `agent`, mode `0700`.
2. **Create and persist the second `BROKER_FS`** with the same procedure as the production one:
   `fallocate` 1664 MiB (non-sparse), `mkfs.ext4 -m 0`, mount `loop,noatime,nodev,nosuid`, chown
   `1003:1003`, chmod `0700`, fstab entry plus a tmpfiles rule as the permission backstop.
3. **Verify before any container:** `statfs` total (`blocks * bsize`), `bavail * bsize`, device
   identity vs the parent directory, write/read/unlink probe as uid 1003, and a sentinel visible
   through a rootless Docker bind mount while absent on the underlying path (AC-52).
4. **Register the test instance** with its own state directory and ports; do not copy the production
   `orchestrator.sqlite`, management token or acceptance records.
5. **Build/pin U15** (Node 26.15.1, pnpm 11.7.0, git, broker clients) and record the digest and disk
   before/after.
6. **Start the test instance only after** the broker FS checks and the image pin are recorded.
7. Run the acceptance manifest with `--run-id c2-<date>-<n>`; evidence stays outside the production
   state directory.

### 2.3 Running the acceptance rows

On the fleet host, as uid 1003 (`agent`), from the repository checkout:

```sh
export DSH_C2_BROKER_FS=/home/agent/.dsh-superagent-c2-acceptance/state/broker-fs
export DSH_C2_U15_IMAGE='dsh-superagent-worker@sha256:<64 hex digest>'
export DSH_C2_DOCKER_HOST=unix:///run/user/1003/docker.sock
scripts/acceptance/run-c2.sh --run-id c2-$(date -u +%F)-1 --evidence-dir /home/agent/.dsh-superagent-c2-acceptance/evidence
```

- `--only AC-46,AC-48,AC-49,AC-50,AC-51,AC-52` selects rows; without `--only` every manifest row
  runs. Exit codes: `0` all selected rows PASS, `1` any FAIL, `2` any BLOCKED and none FAIL, `3`
  harness error.
- AC-52 uses `DSH_C2_BROKER_FS`, `DSH_C2_U15_IMAGE` and `DSH_C2_DOCKER_HOST`; without them (or
  without rootless Docker) it reports `BLOCKED (prerequisite-missing)` and performs only the
  host-side `BROKER_FS` controls. `DSH_C2_U15_IMAGE` must be digest-pinned
  (`<image>@sha256:<64 hex>`); a mutable tag is refused with a row FAIL, and the resolved image id
  and repository digests are recorded in `AC-52.json`.
- Evidence is written under `<evidence-dir>/<run-id>/` (`<AC>.stdout.log`,
  `<AC>.stderr.log`, `<AC>.json`, `summary.json`) with mode `0600`, and the run directory is made
  read-only (`0400`/`0500`) after completion. This is a convenience guard, not tamper-proof
  immutability (the owner can `chmod` it back). `--run-id` must be one safe path component
  (`[A-Za-z0-9._-]`, not `.`/`..`) and the resolved path must stay inside `<evidence-dir>`. A rerun
  needs a new `--run-id`.
- Rows AC-36, AC-43, AC-44, AC-45, AC-47, AC-53 and AC-54 are still `BLOCKED (not-implemented)`.
- Do not run the acceptance on the production instance: use the separate state directory,
  the separate `BROKER_FS` and the ports from section 2.1.
- A green run is runtime evidence for the C-2/G3 gate only. It does not authorize Worker run,
  rollout or deployment, does not close the U16 main-process residual and does not close #35.
- For starting a demo instance that runs the Worker sandbox after the acceptance rows, see
  [c2-demo-instance.md](c2-demo-instance.md).

### 2.4 Safety rules

- No production `stateDir`, no live acceptance store, no operator token, no outbound deployment.
- The test instance writes only to its own state directory, its own `BROKER_FS` and the evidence
  directory.
- The production `BROKER_FS` is never used by the test instance.
- Worker run/rollout/deployment of the production instance remain unauthorized; this contour only
  produces evidence.

### 2.5 Teardown

Stop the test instance, unmount and remove the test `BROKER_FS` (keep its image/evidence if a row
must be replayed), remove the test state directory, and record the commands in the evidence
`summary.json`. Do not remove the production `BROKER_FS`.

## 3. Profile B — FER disposable host (no DSH state)

### 3.1 Option B1 — separate UID on the live box (recommended for M0–M1)

M0–M1 use the fake provider and the stdio harness; no local Docker and no live Sandcovery key are
needed. A separate Unix user on `mint-1` gives a clean trust domain for the harness/FER processes:

1. Create a dedicated user (for example `c2fer`) with a home outside `/home/mint`, no sudo, no
   access to the DSH state, DSH credentials, SSH agent or the operator's home.
2. Give the user a working copy of `fer-poc` and a writable evidence directory, both `0700`; inputs
   live in a dedicated `input/` root, `0600` files, no symlinks outside it.
3. Run the harness and FER as that user, with a scrubbed environment. The harness must not be able
   to read `/home/mint/.dsh*`, `~/.config`, the credential store or `/proc/<dsh-pid>/environ`.
4. Evidence files are `0600`, directories `0700`; no secret in argv, logs or receipts. The
   Sandcovery key (M2b only) is injected as a `0400` file or an inherited FD by the operator, never
   exported into the harness's environment.

What this proves: same-UID host process risk is removed for the DSH host user; a harness compromise
does not automatically reach DSH state. What it does not prove: kernel isolation, network isolation
or provider isolation; those stay scope limitations in the FER document.

### 3.2 Option B2 — KVM VM on the live box (stronger, later)

Use only if a reviewer requires a separate kernel or the FER M2b experiment needs a clean network:

1. Install `qemu-system-x86_64`, `libvirt-daemon-system`, `virtinst` and a minimal cloud image
   (operator action; ~0.5–1 GiB).
2. Define a VM with 2 vCPU, 2 GiB RAM, 8 GiB disk, user-mode or host-only network; no shared
   folders, no DSH disk.
3. Provision Bun/Node, `fer-poc` and the evidence directory inside the VM; inject the Sandcovery key
   only for M2b, as a file readable by the FER user.
4. Snapshot nothing; destroy the VM after evidence collection.

What this adds: kernel and network separation from the live box. What it does not add: provider
attestation, Sandcovery honesty or DSH acceptance; the FER limitations still apply.

## 4. Pre-run checklist (both profiles)

- [ ] `hostname`, `uname -r`, `stat -fc %T /sys/fs/cgroup`, Docker/rootless version recorded.
- [ ] Evidence root is `0700`; result files will be `0600`; no secret is printed.
- [ ] `BROKER_FS` (Profile A) is a separate mount, uid 1003, mode 0700, `statfs` recorded, sentinel
      visible in a container, absent underneath.
- [ ] U15 image digest (Profile A) is pinned and recorded.
- [ ] No production state directory, management token or acceptance store is reachable.
- [ ] For Profile B: the FER user cannot read the DSH home/state; a negative probe is recorded.
- [ ] The manifest revision and `run-id` are recorded before the first row.

## 5. What a green contour does not authorize

A passing C-2 harness does not close #35, authorize Worker run, rollout or deployment, or close the
U16 main-process residual. A passing FER MVP run is not a DSH integration, not a conformance claim
to FER v0.2.3.3.11 and not evidence of provider isolation. Both remain separate decisions.
