# 018 GitHub webhook ingress

**Type:** Design record. **Status:** `Partially implemented` — Slice 1 (wake-only ingress) is in the code and tested; public exposure, the Funnel and the GitHub App installation are operator decisions that remain open.

The GitHub Source polls `gh api` and is the only component that reads GitHub, builds Triggers and reconciles pull-request lifecycles ([009](009-organization-scope.md)). This document defines an optional **wake-only webhook ingress**: a separate, disposable plugin that authenticates GitHub App deliveries and wakes the existing poll loop, so a mention is acted on within seconds instead of at the next `pollSeconds` boundary. It is disabled by default and Slice 1 opens no public endpoint.

## 1. Scope of this slice

- A separate plugin row, `dsh-superagent-github-webhook` / `dsh-superagent/github-webhook`, exported as `./github-webhook`, inserted `disabled: true` in [`cordis.patch.yml`](../cordis.patch.yml).
- `src/sources/github-webhook.ts`: admission, two-slot HMAC, the atomic delivery claim, the wake hint, retention.
- `src/sources/github-webhook-ingress.ts`: the plugin entry, the settings form, the loopback `http.Server` and its health.
- The `webhooks` block of the GitHub Source settings and the poller's consumption of the wake hint.

Out of scope, unchanged and not authorized by this record: a public endpoint, Tailscale Funnel, TLS termination or a reverse proxy, firewall changes, installing the GitHub App, real webhook secrets in this repository, real network deliveries in tests, CI events, an organization-wide App installation, and any change to how polling reads GitHub.

## 2. The boundary: wake-only

| Step | Ingress (new code) | Poller (existing code) |
|---|---|---|
| Authenticate | HMAC-SHA256 over the raw body, timing-safe, two slots (§4) | — |
| Admit | content type, size, event, installation context and scope (§3) | — |
| Deduplicate | the atomic delivery claim (§5) | — |
| Record | one delivery record, `in_flight` then `done` (§5) | — |
| Signal | the wake hint (§6) | `watch()` sees it and starts its next round now |
| Translate | **nothing** | `pollNotifications`, `pollRepository`, `pollTicketPulls`, `pollReverts`, `pollThreads` build every Trigger with the existing builders |
| Lifecycle | **nothing** | `observePull`, `claimPull`, `closePull` stay where they are |
| Answer | `202` after the claim is `done` and the wake is written | — |

The invariant the tests assert: neither ingress module imports `github-trigger.ts` or the Trigger builders, calls `ctx.receive`, calls `observePull`/`readPull`, or uses `ctx.commands`. No handler path can create a Trigger, and no delivery can advance a polling cursor.

**Consequence, stated plainly:** the first round after a wake is a *full* round. A `pull_request` close is reconciled by the poller's normal read, not by the ingress. The wake only decides when the round starts, never what it finds.

## 3. Admission order

A delivery is checked in this order, and each step fails closed:

1. **The switch.** `webhooks.enabled` must be on (§7). While it is off nothing binds.
2. **The secret slots.** The current secret's reference must resolve through DSH's credential store. An unresolved reference is a setup problem that stops the listener, not a delivery error.
3. **Rate.** 120 deliveries per minute per process; later ones answer `429` and are counted, never stored.
4. **Content type.** `application/json`, otherwise `415`.
5. **Size.** At most 1 MiB of body; larger deliveries answer `413`.
6. **Signature.** `X-Hub-Signature-256` must be `sha256=` and 64 lowercase hex characters of HMAC-SHA256 over the raw bytes, matching either configured slot (§4).
7. **Delivery id.** `X-GitHub-Delivery` must match `^[A-Za-z0-9-]{8,128}$`.
8. **Event.** Only `issues`, `issue_comment`, `pull_request`, `pull_request_review`, `pull_request_review_comment` and `ping` are admitted; anything else is `400`.
9. **Installation context.** GitHub's App deliveries use `X-GitHub-Hook-Installation-Target-Type: integration` (some compatible hooks say `app`), and `X-GitHub-Hook-Installation-Target-ID` is the App id; both the type and the id must match. The body's `installation.id` must equal `webhooks.installationId`, and when the body carries `installation.app_id` it must equal `webhooks.appId`. A `ping` may carry no installation object; a signed ping is recorded as ignored, and a ping that does carry one is checked like any other delivery. HMAC authenticates the payload against the configured secret; it does not prove the delivery belongs to *this* installation, so the installation id is checked.
10. **Scope.** In repository mode the body's `repository.full_name` must equal the Source's `repository`; in organization mode its owner must equal the Source's `organization` and the repository must pass the same `repositories`/`excludedRepositories` admission the poller applies. An unset scope admits nothing.
11. **Capacity.** At 4096 stored records the ingress refuses with `429` (§8).

A refused delivery writes **no delivery record**; it only increments a counter and records the last refusal, so a junk delivery cannot hold a delivery id or grow storage. Every refusal's status and reason code (`badSignature`, `badContentType`, `tooLarge`, `unknownEvent`, `malformed`, `wrongInstallation`, `wrongScope`, `rateLimited`, `secretUnset`, `atCapacity`) is published on the Webhook health entry. No refusal reason names a clock: replay defense is the claim, never payload age.

## 4. Secrets and rotation

The settings store **credential references only**:

| Key | Meaning |
|---|---|
| `secretRef` | Reference of the current webhook secret (default `GITHUB_WEBHOOK_SECRET`). |
| `secretPreviousRef` | Reference of the previous secret while a rotation overlaps; empty when none. |
| `secretPreviousUntil` | The instant the overlap ends, set by the save that moved the old secret into the previous slot. |
| `dropOverlap` | The explicit acknowledgement that clears the previous slot before its grace ends. |

The rotation is four steps ([#15](https://github.com/agent-federation/dsh-superagent-prototype/issues/15)):

1. Save the new secret's reference as `secretRef`. The save moves the previous `secretRef` into `secretPreviousRef` and sets `secretPreviousUntil` 24 hours ahead; both slots verify deliveries immediately.
2. Switch the GitHub App's webhook secret to the new value.
3. Keep both slots for the 24-hour overlap.
4. After the overlap, the operator clears `secretPreviousRef`. Clearing it inside the grace without `dropOverlap: true` is refused, naming the grace end.

Verification does not consult the clock: the grace is an operator signal, not a rejection rule, so a slow App switch never starts failing deliveries. A malformed header, another algorithm, or a secret in neither slot is refused; there is no fallback from another algorithm.

## 5. Delivery state: `in_flight → wake → done`

The delivery record is a dedupe and claim marker, not a work queue. Its key is the **full SHA-256 of `X-GitHub-Delivery`**; the validated GUID and the body's full SHA-256 are stored inside the record for audit only and never used for lookup.

1. **Claim.** One serialized transaction reads the record and writes `in_flight` with `claimedAt` and a claim expiry of 60 seconds, unless a record is already `done` (a duplicate) or `in_flight` and unexpired (a concurrent duplicate).
2. **Wake.** The wake hint (§6) is written.
3. **Done.** The record becomes `done`, with the wake hint it wrote.
4. **`202`.** Only after step 3. A `202` therefore means claimed, woken and completed.

| Crash after | State on disk | What follows |
|---|---|---|
| validation, before claim | nothing | GitHub retries; nothing to recover, no record was written. |
| claim, before wake | `in_flight`, no wake | The claim expires after 60 s and the same delivery is re-claimed and completes. Polling is unaffected either way: the wake path never advances a cursor, so the worst case is a lost wake, not lost work. |
| wake, before done | `in_flight`, wake written | The next round (the poller's round, or the round a restart runs) consumes the hint and reads; the record expires and a retried delivery re-claims it. |
| done, before `202` | `done` | GitHub retries; the claim answers `202 { duplicate: true }` and no second wake is written. |
| `202`, round later crashes | `done` | Poll cursors did not advance past the crash, so the next round re-reads. |

A duplicate of a live claim answers `202 { duplicate: true, pending: true }` without waking. Two requests with the same delivery id cannot both process: the claim is one store transaction.

## 6. The wake hint

A delivery that wakes writes `{ repository, families, at }`. `families` is a scheduling hint only: it names which poll families could gain work from the event, and the next round runs those first and every other step after them. It never decides which Triggers exist, and it is never read by a handler.

| Event / action | Families |
|---|---|
| `issues/*` | `notifications`, `repository` |
| `issue_comment/*` | `notifications`, `repository` |
| `pull_request/closed` | `threads`, `repository` |
| `pull_request/*` (other actions, `reopened` included) | `notifications`, `threads` |
| `pull_request_review/*`, `pull_request_review_comment/*` | `notifications`, `threads` |
| `ping`, `issues/closed`, `issues/deleted`, `*/deleted` | no wake; the delivery is recorded as ignored |

The poller consumes the hint atomically with its read, so two rounds cannot both consume one hint, and a hint older than the claim lease degrades to a full round: it still answers for the wake it names, but its families no longer order the round. An unknown event or a hint that names nothing is a full round: a wake can only bring reads forward, never skip one.

### What a wake that finds nothing does

A dispatch comment is written right after a merge or a CI event — exactly what wakes the Source — so the poll that follows a wake can run before GitHub has created the notification for the new comment. Two things answer that, and a third records it (#369):

- **The wake retries.** The round a wake starts reads its families first and reports what its notification and repository reads found. If every countable family of the wake — `notifications` and `repository` — found nothing, the loop runs that round again after `WAKE_RETRY_MS`: 3 s, then 6 s, then 12 s, a few rounds within the first minute. A retry that finds work ends the wake, a round that failed is a failure (reported on the Source's health), never a wake that found nothing, and a wake that points at no countable family runs one round. `threads` reports no count yet, so a `pull_request` wake is judged by the families beside its threads; a wake that points at threads alone is not judged, and the periodic round covers it (`pollTicketBranches` reads every open Ticket's branch on it).
- **A periodic round always runs.** Polling never depended on webhooks: the loop's sleep is its `pollSeconds` interval whatever woke it. A wake only shortens one sleep; a lost or late delivery leaves work until the next interval, never until an unrelated wake.
- **The absence is recorded.** A wake that found nothing after its retries writes a line to the wake trail (`github-wakes`, the newest 100): `wake received <at>, looked <at>, retried <at>, …, found nothing`. The wake's own health report carries the trail, and every later round's `github` entry ends with it, so an absence is a gap in a series rather than a silence in the log.

The filter is unchanged by any of this: a retry is an ordinary round, so what becomes a Trigger is decided by the same notification, comment and admission reads as a periodic round.

`issues/edited` and `issue_comment/edited` keep the poller's existing semantics. An Issue Trigger's ID is computed from the repository and number, so an edit re-read by the poller produces the same Trigger ID and `Intake.receive` answers `duplicate`: editing a mention into an old Issue body does not create new work, exactly as today. A comment Trigger's ID includes `updated_at`, so a comment edit is a new Trigger for the edited message and a no-op edit is a duplicate — again exactly as the poller computes it, because the wake never computes a Trigger ID at all.

## 7. The two switches, the port, and what never enables the ingress

| Control | Where | When off |
|---|---|---|
| Plugin activation | `cordis.patch.yml`, `disabled: true` by default | The ingress module is not loaded: no socket, no health entry, no handler. |
| Runtime switch | `webhooks.enabled` in the GitHub Source settings, `false` by default | The plugin is loaded but binds nothing and reports `Off`. |

Both are required, and they are an AND: a settings save that turns `webhooks.enabled` on while the row is disabled changes nothing observable, and a loaded row with the setting off never opens a port. Nothing observable enables the ingress: not an App installation appearing, not a credential resolving, not a valid delivery. Only an operator enabling the row and saving the setting does.

- **Port.** `webhooks.port` is a fixed loopback port (1024–65535; `docs/006` suggests `8137`); `0` is refused by the settings schema and is used only by tests that bind a listener directly. The listener binds `127.0.0.1` only and never falls back to another port or to `0.0.0.0`.
- **Restart.** The `webhooks` block is read at startup, and saving it restarts dsh-superagent, so the operator sees `restarting: true` instead of a silent port change.
- **Bind conflict.** `EADDRINUSE` or any other bind failure is fail-closed and visible: the Webhook health entry reports `error` with `webhookBindFailed`, the port and the error code, `scripts/dsh-superagent status` exits 2 for it, and **polling is unaffected** — the failure of the ingress must never take down the Source.

## 8. Storage and retention

- One record per claimed delivery, keyed by the full digest of its id.
- **Retention: 24 hours.** A record past its retention is dropped by the expiry cleanup, which the poller runs at most once a minute and at startup, and by the ingress whenever its family approaches the cap. A dropped delivery id can only be re-claimed and re-wake, which is idempotent because a wake only brings the next round forward.
- **Cap: 4096 records.** At the cap the ingress **fails closed**: a delivery is refused with `429`, no record is written, the Webhook health entry reports `webhookAtCapacity` with the cap and the instant after which a retry can succeed, and **no unexpired record is ever evicted** to make room. The refusal is retryable by GitHub's own redelivery and by the operator.
- The ingress keeps a bounded listing of its claimed digests so each admission and each cleanup stays cheap; the expiry sweep also finds a record a crash left untracked.
- Rejected deliveries write no record at all (§3), so a flood cannot grow storage.

## 9. Health

The Webhook health entry reports:

| State | Meaning |
|---|---|
| `paused` / `Off` | The plugin is loaded and `webhooks.enabled` is off. |
| `starting` | The listener is being bound. |
| `ready` | The listener serves; the detail names `127.0.0.1:<port>`. |
| `error` / `webhookSecretUnset` | The secret reference did not resolve; nothing is bound. |
| `error` / `webhookBindFailed` | The port could not be bound; the detail carries the port and the error code. |
| `error` / `webhookAtCapacity` | The delivery family holds its cap; the detail names the instant a retry can succeed. |
| `absent` / `sourceAbsent` | No `dsh-superagent-github-webhook` row is loaded here, so nothing binds and nothing polls a socket. The GitHub Source reports this, not the ingress, and it is not a fault (see below). |

The GitHub Source declares the entry and reports `absent` with the row's name after every poll round while the ingress plugin does not own it; while the row is loaded the Source reports nothing there, so the ingress's `starting` → `ready`/`error` never competes with a stale pass. The entry is therefore never a `starting` claim that no plugin will resolve, which is what a profile without the row used to report forever (#333). `absent` is a state of every health entry (`src/sources/host.ts`): `error` is the only fault, `paused` is a part stopped but not broken, and `absent` is a part this deployment deliberately does not run -- the panel neither lists it as a problem nor waits for it, the fleet capacity route reports it as `off`, and a summariser that treats every state other than `ready` as a fault should read `absent` as not applicable.

The delivery counters (`received`, `woken`, `ignored`, `duplicates`, `rejected` by reason, the last refusal, retention size and oldest record) are stored beside the records so retention is visible rather than silent.

## 10. Verification

`tests/github-webhook.spec.ts` covers: valid and invalid signatures, malformed algorithms, content type, size, unknown events and ids; installation, App and scope refusals that write no record; the claim → wake → done order and each crash window, a concurrent duplicate, a re-claim after expiry, and the stale-hint fallback; retention and the cap; the rotation grace and the early-clear refusal; both switches, the loopback binding, a bind conflict that leaves polling running, and the health states; and the boundary that no handler path imports a Trigger builder, reaches `receive` or reads GitHub.

## 11. Open questions (operator decisions)

These are unchanged and are not solved by Slice 1:

1. Public exposure: is a public endpoint acceptable at all? (gate for a later slice)
2. Who installs the GitHub App, and does it stay limited to the watched repository?
3. Secret custody: the operator sets `GITHUB_WEBHOOK_SECRET` in the DSH credential store; who creates and rotates it?
4. The fixed port number (`8137` is the documented proposal).
5. Whether `issues/edited` should ever be able to wake an old Issue (today: no, preserved).
6. Funnel, TLS and network exposure are separate decisions with their own record.

Rejected alternatives that stay rejected: a direct `ctx.receive()` path from the ingress (Trigger equivalence and a second writer of state), a reservation read of `pull_request/closed` (banned by the wake-only boundary), and evicting the oldest delivery record at the cap (it would lose an accepted delivery's dedupe).
