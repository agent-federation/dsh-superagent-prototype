# 010 Management API boundary

The management API is the HTTP surface under `/orchestrator/api/` that the web panel and the
host launcher (`scripts/dsh-superagent`, the decision-export consumer) use on an instance's
loopback Web server. The plugin also serves the bootstrap route `GET /orchestrator/capability`,
from which the panel obtains the instance token.

## Three separate checks, in this order

A management request passes three independent checks before route dispatch. They answer different
questions and must not be conflated:

| Check | Question | Failure answer |
| --- | --- | --- |
| Network origin | Did the request come from this loopback Web server's own origin? | `403` "Same-origin management request required" |
| Authentication | Is the presented bearer credential an issued management credential? | `401` `{ "error": "Unauthorized" }` |
| Authorization | May that credential's **principal kind and scopes** use this route? | a read: the same `401` body; a mutation: `403` `{ "error": "Operator credential required", "code": "operatorRequired" }` |

The origin check is **not** authentication: a forged `Host`, `Origin` or `x-orchestrator-request`
header from a local process is rejected, but the checks alone never say who the caller is. The
bearer credential is what authenticates, and its principal kind and scopes are what authorize.
The management routes are `auth: 'anonymous'` at DSH's layer because the launcher, the export
consumer and the panel's bootstrap authenticate themselves; DSH Peer authentication protects
token delivery to the browser, not the use of the management API.

## Principals

Two principal kinds reach the management API. A request is classified by its credential before the
route's required scope is checked:

| Principal | Credential | Holds | May do |
| --- | --- | --- | --- |
| **Service** (the instance) | `management-token-<43 base64url characters>`, the text of `<stateDir>/management-token` behind its prefix | `inspection:read` | Read-only inspection of the management routes: every management `GET` route. **Never** a mutation, and never the separately mounted diagnostics surface. |
| **Operator** (a named person or named automation) | `management-operator-<43 base64url characters>`, issued in memory through the lifecycle (`POST operator/credentials`, or `ManagementPrincipals.issueOperator` in code) with an explicit scope set and a bounded lifetime | The scopes its operator was issued with | Reads within `inspection:read`, and the mutations whose `*:write` scope it holds |

The rule is **deny-by-default on principal kind**. The instance token always means the service
principal, whatever headers accompany it, so holding the token file never yields mutation
authority. The service principal can never change instance state through the management API.

The service principal's read-scope declaration also names `diagnostics:read`, but that declaration
is not a grant on the separately mounted diagnostics surface (`docs/014`). That surface admits only
a #35 M2 `management-operator-…` or `management-bootstrap-…` credential whose whole scope set is
exactly `diagnostics:read`, presented with `x-orchestrator-principal: operator`; the instance
management token is refused. A `diagnostics:read` operator credential is rejected at every
management route, so the two boundaries stay separate.

Only the full prefixed form is a credential. The bare text of `<stateDir>/management-token` is the
secret but not a credential, so a caller that presents the file's text unchanged — or malformed
text — fails closed instead of being admitted as the service principal. The panel, the launcher
and the decision-export consumer all present `management-token-<text>`.

## Scopes

Every route declares its access, and the route table refuses to mount if a route and its
declaration disagree:

| Scope | Kind | Routes |
| --- | --- | --- |
| `inspection:read` | read | `GET state`, `GET capacity` (read-only per-instance capacity, `docs/023`), `GET overview`, `GET search`, `GET sources`, `GET settings`, `GET threads`, `GET threads/:key`, `GET decisions`, `GET decisions/export`, `GET decisions/aggregate`, `GET tickets`, `GET tickets/:id`, `GET policy/history`, `GET models`, `GET prompts`, `GET audit`, `GET operator/credentials` |
| `diagnostics:read` | read | the separately mounted diagnostics surface (`docs/014`); never a panel route and never the instance management token |
| `sources:write` | mutation, operator only | `POST sources/:id/labels` |
| `threads:write` | mutation, operator only | `POST threads/:key/unsubscribe` |
| `triggers:write` | mutation, operator only | `POST triggers/:id/requeue` |
| `decisions:write` | mutation, operator only | `POST decisions/:id/dismiss` |
| `tickets:write` | mutation, operator only | `POST tickets/:id/retry`, `POST tickets/:id/continue`, `POST tickets/:id/stop` |
| `executor:write` | mutation, operator only | `POST executor/pause` |
| `settings:write` | mutation, operator only | `PUT settings/:block` |
| `policy:write` | mutation, operator only | `POST policy-sync/:id` |
| `setup:write` | mutation, operator only | `POST setup/check` |
| `prompts:write` | mutation, operator only | `PUT prompts` |
| `credentials:write` | mutation, operator only | `POST operator/credentials`, `POST operator/credentials/:id/rotate`, `POST operator/credentials/:id/revoke` |

`POST prompts/preview` is a **read**: it composes the prompt of a candidate config and persists nothing, so it needs `inspection:read` like any other read even though it is sent with `POST`.

An operator presents its credential with `Authorization: Bearer management-operator-…` and the
header `x-orchestrator-principal: operator`; a credential without that claim is not classified as
an operator.

A mutation refused for want of authority — the service principal, or an operator credential
without the route's `*:write` scope — is **not** a credential failure: the credential is admitted,
so it answers `403` with `code: "operatorRequired"` rather than the generic `401`. That answer
names no route and grants nothing; it tells a caller holding a valid credential which operation it
cannot perform, and the panel uses it to gate its mutation controls instead of retrying.

## The panel's credentials

The web panel reads with the instance token from `GET /orchestrator/capability`, presented as the
service credential, so a freshly opened panel can read every management view and cannot mutate. It is
mutable only with an operator credential, which its operator pastes into the panel:

- The panel holds the credential for the tab's lifetime, in memory only. It is never written to
  storage, never appears in a URL and is never logged.
- It is presented with its `x-orchestrator-principal: operator` claim on the reads that prove it and
  on every mutation, so the principal the host admits — the operator's name and scopes — is what
  `GET state` reports back and what the panel shows.
- A credential the host refuses (`401`) is cleared and reported in the panel instead of leaving it
  silently read-only; a credential without the issued form is never sent at all.
- `/orchestrator/capability` still mints no operator authority: holding the service token yields
  reads only.

The panel learns which principal it holds from `GET state`, which reports the admitted principal's
`kind`, `scopes` and, for an operator, `operatorId`. Without a credential, or with one admitted
without a mutation scope, every mutation control is unavailable with the localized reason, and reads
are unaffected: nothing looks operational until a click fails. Before the first answer the panel
shows its loading state, a state view without a principal keeps it gated, and an `operatorRequired`
refusal raises the same gate. A mutation refused that way is never shown as successful.

A widening save — the Policy, the accept mode, an enabled Source's configuration, and the executor's
directory, prepare command and blocked list — is admitted and then refused `approvalRequired` until
its operator records why (#342). The panel asks for the reason and resends the same save with it; the
reason is stored in the block's origin, the history shows it, and the audit keeps its digest.

## What admits a request

The service credential authenticates the instance; its token file is still the per-instance
capability token:

- At plugin init the plugin creates `<stateDir>/management-token` if it is absent: 32 random bytes
  as base64url, mode `0600`, inside the existing `0700` state directory. Creation uses
  `O_CREAT|O_EXCL` (atomic) and never overwrites an existing token on an ordinary startup.
- Every request reads the token (cached by its mtime/size) and requires
  `Authorization: Bearer management-token-<token>`. A missing, malformed, unknown, expired,
  revoked or wrongly scoped credential receives the same generic `401` body as an absent one,
  without route details, so a caller cannot learn which check failed or which principal kinds the
  instance issues (a mutation refused for authority alone answers `operatorRequired`, above). The
  comparison checks the lengths first and then uses `timingSafeEqual`.
- The state directory must be a private directory owned by the process user. An existing
  directory with group or other permission bits (for example `0755` or `0770`) is not repaired
  or trusted: it fails startup and requests.
- Unreadable, malformed or insecurely permissioned token state (`mode & 0o077 != 0`, owner not the
  process user) is a startup or request failure. The plugin never falls back to the
  origin-only admission model.
- The service token is rotated by delete-and-restart, not by a route: delete
  `<stateDir>/management-token` and restart the instance; the plugin creates a new token, and the
  launcher, panel and other host callers read it again. Operator credentials are rotated and revoked
  through the lifecycle above, without a restart.
- `GET /orchestrator/capability` is registered with DSH `auth: 'required'`, so the DSH Browser
  Peer (cookie) authenticates the panel before the route returns `{ "token": … }` with
  `Cache-Control: no-store`. The panel keeps the token in memory only and presents it as the
  service credential (`management-token-<token>`) on every management call. The management routes
  remain `auth: 'anonymous'` at DSH's layer because they authenticate themselves with the
  credential; DSH Peer authentication protects token delivery to the browser, not the
  credential's use by non-browser callers.
- The token never appears in settings, prompts, health details, logs, worker environment, URLs,
  browser storage or ordinary responses. The capability response is the explicit delivery
  exception.
- `registerHttp` still refuses to mount unless the Web server is bound to `127.0.0.1`, and
  `sameOrigin` still requires the loopback `Host` header, `x-orchestrator-request: 1` and a
  matching `Origin` when present. These checks stay as defense in depth and answer `403` before any
  credential is looked at. Unknown routes are answered with the same `401` as a refused credential,
  only after authentication, so an unauthenticated probe cannot map the route table.

## What an unauthenticated local caller can and cannot do

After this change, an unauthenticated process on the host — including another local user that can
connect to the instance's loopback port but cannot read its `0700` state directory — cannot call any
`/orchestrator/api/*` route. It cannot read prompts, settings, threads, tickets or operational
state, cannot invoke state-changing operations (settings, prompts, policy, executor and ticket
controls), and cannot obtain the token from `/orchestrator/capability` without the panel's
DSH Browser Peer session. Forging the loopback `Host`, `Origin` and `x-orchestrator-request`
headers no longer reaches a management operation.

A same-UID process that can read `<stateDir>/management-token` — including the instance's own
Workers in M-same-uid — obtains the service principal: full read-only inspection of the
management API and every mutation refused. It does not obtain operator mutation authority.

## Operator credential lifecycle (C-3a.2)

An operator credential has an **identity**, an explicit **scope set**, a **bounded lifetime** and a
**revocation**, and its issue, rotation and revocation take effect on the caller's next request,
without a restart of the host.

| Route | Needs | Does |
| --- | --- | --- |
| `POST operator/credentials` | operator + `credentials:write` | issues a credential under the caller-chosen `credential_id` with `scopes` and an optional `ttl_ms`; `operator_id` must be the caller's own, so this is self-issuance only. Answers the secret **once** and its state |
| `GET operator/credentials` | `inspection:read` | lists every held and retired credential's id, operator, scopes, lifetime and state; never a secret or a digest |
| `POST operator/credentials/:id/rotate` | operator + `credentials:write` | replaces the credential named by the `:id` segment with a new secret under a new `credential_id` and keeps the retired record as `rotated` |
| `POST operator/credentials/:id/revoke` | operator + `credentials:write` | revokes the credential the segment names; it is refused on the next request |
| `GET audit` | `inspection:read` | the attributable audit records, newest first, paged by `after` and `limit` |

The `:id` segment of rotation and revocation is the **credential id** a caller chose at issuance,
never a secret: no request path, access log, proxy line or tracing span in this API carries a bearer
credential. A lifecycle call names its target operator in the body (`operator_id`), and the audit
names its **actor**, which is the caller, so rotating or revoking somebody else's credential records
the caller. Rotation and revocation therefore need no possession of the secret being retired or
revoked; only the credential's id, which the issuance response and `GET operator/credentials` give.

The one place a secret appears is the one-time `credential` field of the issue and rotate responses.

- **Lifetime.** A credential expires at its `expiresAt` instant. When the caller states no lifetime,
  the default is one hour; the longest lifetime is 24 hours, and a non-positive lifetime is refused
  rather than issued already expired. An expired credential is refused from its expiry instant, and
  `GET operator/credentials` reports it as `expired`.
- **Rotation.** The previous secret stops being accepted on the very next request and the new secret
  works on the next request, both without a restart. The previous credential is ended only after both
  of the rotation's records are durable, so a trail that fails mid-rotation leaves the old credential
  working rather than an operator holding neither; a replacement whose records could not be written is
  withdrawn, so no undisclosed credential stays live. Lifecycle changes are serialized: a second one
  arriving while another runs is refused with `409` and may be retried. The retired credential keeps its record as
  `rotated`, naming the id that superseded it, so the audit can follow the history of one operator.
  Rotating a credential that is not active, or into an id another credential holds, is refused.
- **Revocation.** A revoked credential is refused on the next request with the same generic `401`
  as an absent credential. Revoking a credential that is no longer active changes nothing and is
  refused as an invalid request (`400`) instead of being recorded twice.
- **Delegation is bound to the issuer.** A caller issues only **for its own operator id**
  (`operator_id` must equal the caller's own name), rotates or revokes only **its own
  credentials**, and grants only **scopes it holds itself**; any difference is refused with `403`.
  One operator therefore cannot end or replace a more privileged operator's credential. `credentials:write` is therefore a credential administrator
  over its own identity and authority: it cannot mint a wider credential than the one that administers
  it, and it cannot obtain a credential under another operator's name, so the operator an audit
  record names is always the operator that holds and used the credential. Reassigning a scope an
  operator should lose is that operator's own issuance, or a revocation of its credential. The
  deployment provisions the **bootstrap credential** from its own configuration (below): that is the
  trusted provisioning step outside the HTTP lifecycle, named as the `deployment` actor in the
  trail.
- **Credential-asserted identity, not verified identity.** `operator_id` and the audit `actor` name
  the operator a credential was issued for and used as; they are **asserted by that credential and
  bound at issuance** to the operator that issued it, but the management API verifies possession of a
  credential, not that a particular person or organization holds the name. Nothing here establishes
  personhood or organizational identity, and the audit must not be read as proof of either: per-operator
  traceability is credential-level. Binding a name to a verified human or organization is a
  possibility for the trusted operator path and for K-3.b/K-13 custody, not something this slice
  provides.
- **Fail closed.** An unknown, malformed, expired, rotated or revoked credential, and a service
  credential presented as an operator, are all refused: the instance never falls back to admitting a
  request because a lifecycle route was unavailable. A lifecycle route that the host does not mount
  answers `404` after admission.
- **The service principal stays read-only.** The instance token reaches no lifecycle route: every
  issuance, rotation and revocation is an operator mutation, and the service credential is refused
  with the same `403 operatorRequired` as any other mutation. Holding the token file still yields
  reads only, and there is no service-write exception for credentials.

### The bootstrap credential

A fresh instance has no operator, and the service principal cannot issue one, so the deployment
provisions exactly one: the `bootstrap` setting of the plugin configuration names the operator and its
scopes, and points at a file holding the credential's secret.

```yaml
bootstrap:
  operator: zaebee                      # the bootstrap operator's name
  scopes: [inspection:read, credentials:write]   # what it may delegate, and nothing beyond
  credentialFile: /home/agent/.dsh/state/superagent/bootstrap-credential   # 43 base64url characters
```

- The secret is **the deployment's**, never one this process mints and forgets: the file is read at
  startup with the service token's discipline — a regular file owned by the same user, `0600`, never
  a symlink — and presented as `management-bootstrap-<secret>`. A missing, insecure or malformed
  file, or an incomplete setting, fails startup instead of running without an administrator. Neither
  the secret nor the file is logged, audited or returned by any route.
- The credential is **adopted into the in-memory principal store** and is an operator like any other:
  it reads, it issues and rotates its own short-lived credentials, and it can be revoked with `POST
  operator/credentials/bootstrap-<operator>/revoke`. It is bounded by the same maximum lifetime, so it
  ends on its own and the deployment provisions it again (or the operator re-issues) at the next start.
  Adopting it writes one attributable record with the `deployment` actor.
- It is **never handed to the browser by any route**: no route returns it, and the panel never
  receives it from the host. An operator who pastes the file's secret into the panel's operator field
  is presenting it themselves, exactly as a caller of `GET /settings` does above; the panel keeps it
  in the tab's memory, and a shorter-lived `management-operator-…` credential works there too.
- **Without the setting** no operator exists: the lifecycle routes are closed (every mutation is
  refused for want of an operator credential) and the instance is read-only through the service
  principal until the deployment provisions one.

### Custody is code-level, not K-3.b

Issued operator credentials are held **in process memory** by the running instance; the audit trail is
the only lifecycle artifact written to disk, at `<stateDir>/management-audit.jsonl` with mode `0600`
inside the existing private state directory. Nothing else is written next to the service token, so
**token custody is unchanged** and K-3.b (a same-UID process can read the service token file) is not
addressed by this slice. The lifecycle is a code-level credential store the instance enforces, not an
OS boundary: it does not separate the operator from the instance's own Unix account, and it does not
survive a restart.

### Attributable audit

Every lifecycle call and every operator mutation produces records with the same shape:

| Field | Meaning |
| --- | --- |
| `seq`, `at` | The record's number in this instance's trail and its timestamp |
| `action` | `credential.issue`, `credential.rotate`, `credential.revoke`, the same with `.refused`, or `mutation` |
| `actor` | The operator the request was admitted as (`service`/`deployment` where code acted) and, for a person, `actorDigest` of its name |
| `via` | The credential the caller presented: its id and its digest |
| `scope` | The lifecycle scope, or the route's `*:write` scope for a mutation |
| `target` | The concrete object: `{ kind: "credential" \| "ticket" \| "decision" \| "thread" \| "settings" \| … , id }`, or, for a mutation refused for want of authority, `{ kind: "route", id: "POST tickets/t9/stop" }` |
| `previousDigest`, `newDigest` | Hex SHA-256 of the target's state before and after, or a stated marker (below) |
| `result` | `intent` (a lifecycle change about to be made), `applied`, `appliedWithErrors` (the state changed and a follow-up delivery failed), or `refused` with a bounded `error` that names no credential |
| `authorization` | How a mutation was authorized: `principal` (`operator`, `main-session` or `deployment`), `scope` (the scopes the path required, or `main-session` for a tool call), and, for a main-Session save, the `trigger`, `thread` and `sender` of the explicit request it cited; for an approved save, `approval`, the digest of the reason (never its text) |
| `prevHash`, `hash` | The record's place in the trail's SHA-256 chain: the digest of the record before it (`0…0` for the first, and for the first after a declared legacy prefix) and its own digest over its canonical bytes. See [Tamper-evident trail](#tamper-evident-trail-c-3d1) |

**Mutation attribution (K-4).** A mutation's record names the object its path acted on — two tickets
stopped by the same route are two targets with two pairs of digests — and the digests are SHA-256 of a
JSON projection of that object's state, read around the route: a Ticket's stage and whether it ended,
a settings block and its value, whether the executor is paused, a Thread's subscription count, a
Decision's dismissal, and how many Tickets subscribe to a Thread. A projection leaves out timestamps
that only a pass advances, so a mutation that changes nothing keeps its digest. Three markers are
stated, never an omitted digest:

- `not-applicable` — the route has no store state to digest. It is listed in `NOT_DIGESTED`
  (`src/app/attribution.ts`) with its reason: fetching a Source's member labels, which come from
  the remote and are not stored (`POST sources/:id/labels`), requeueing a Trigger for the next pass
  (`POST triggers/:id/requeue`), and the setup check, which reports rather than stores (`POST
  setup/check`).
- `absent` — the object did not exist before the mutation that created it.
- `revoked` — as the `newDigest` of a revocation, which leaves no object for a later reader.

The issue, rotate and revoke routes are audited by the lifecycle alone once it has seen the request:
the generic mutation recorder skips those routes so one lifecycle action never produces a second,
less concrete record beside the lifecycle's own intent and outcome records. A request the lifecycle
never saw — a body that could not be read, was not JSON, or did not have the lifecycle request
shape — is refused before the lifecycle runs, so the route records that refusal itself as a
`mutation` record with a `refused` result and the body problem as its error. Every refused request
to a lifecycle route is therefore attributable, exactly once.

Every other operator-only route is projected, and `registerHttp` projects each one when it mounts, so
a new mutation that ships without deciding what its record digests fails startup. The lifecycle
records a credential's digests as the keyed digests the lifecycle issued it under, so those digests
can be checked against `GET operator/credentials` and the trail.

**Intent and outcome.** A lifecycle change is recorded as two events, never one. A durable
`result: "intent"` record is written before the store is touched, and a separate `applied` record
(or, when the change did not happen, a `refused` one) follows it. An intent therefore never reads as a
completed action: a duplicate credential id, an unknown or already-ended credential, or a failed
principal call leaves a refusal and no applied record. A management mutation whose state change
committed and whose follow-up delivery then failed is recorded `appliedWithErrors` with the error,
not `refused`: the trail never claims a change did not happen when it did, and the answer carries
the committed effect with a `deliveryError`.

**Durability boundary.** The contract is the **append plus the synchronization**, not the write alone:
a lifecycle record is written and then `fdatasync`-ed, and a trail this instance created also
`fsync`-es its directory entry on that first durable append. The record returns — and the change
in that direction proceeds — only once the call returned, so the record survives a process crash and
has been handed to the storage device. A failed write **or a failed sync** refuses the change
(`UndurableAuditError`, answered `500`) and marks the in-memory record
`error: "not-durably-recorded"`; no credential comes into existence, is rotated or is revoked on a
record that is only in the page cache. What this boundary does not cover, and does not claim: a
storage device that acknowledges the sync and loses it, a filesystem that ignores sync hints, and the
tamper evidence of a host-owned store — those are K-13 and remain out of scope here; the hash chain
and its operator-signed checkpoints ([Tamper-evident trail](#tamper-evident-trail-c-3d1)) make changes
to the trail detectable, and they are not that store either. Ordinary management
mutations are recorded durably too, before their answer goes out: a mutate that changed state is not
reported as succeeded until its record is on storage, and if that record cannot be written the answer
carries `audit: "degraded"`, which states plainly that the state changed and the trail did not. Routine
non-lifecycle, non-mutation records remain best effort, and a trail that cannot be written is reported
by `ManagementAudit.problem`.

**Restart and crash.** Records are numbered by a sequence that continues across a restart: a
reopened trail is read when the instance starts and the next record is numbered above every complete
record it holds, so numbers are strictly increasing and unique across instances rather than
restarting from one. A crash can leave a torn final line, and the trail is repaired before anything
is appended to it: the fragment is cut off at the end of the last complete record, the cut is
synchronized, and only then is the next line written, so every record stays its own valid JSONL
line and no fragment is glued to the record after it. A lifecycle change
writes its durable `intent`, makes the change, and then writes a durable terminal record — `applied`
or `refused` — that is synchronized before the caller hears back. A crash between the change and its
terminal record therefore leaves an `intent` with no terminal record, and that state means **pending
/ indeterminate**: a reader must not infer either success or refusal from it, and reconciliation
reads the credential state (`GET operator/credentials`) rather than the trail alone. The trail is
never written to make an `intent` look complete, and nothing durable is rewritten after a crash.

Digests are keyed SHA-256 for credentials and actors — the key is generated per instance and never
written, so a record identifies a credential without containing it and cannot be replayed — and plain
SHA-256 for state, so a state digest can be recomputed from the same projection. Records are kept in
memory for `GET audit` (the newest 1000) and appended as JSON Lines to
`<stateDir>/management-audit.jsonl`, which keeps the whole trail across a restart.

What the audit does **not** claim: it is written by the same process and Unix account it describes,
it is not the host-owned append-only store of K-13, its chain detects tampering only after a signed
checkpoint, and a record does not make the action atomic with it (a crash between a change and its
`applied` record can leave the change applied with that record missing, which the preceding `intent`
record names).

### Tamper-evident trail (C-3d.1)

The trail is append-only **and** hash-chained from this slice on (decision D3 in #121). Every record
gains two fields and changes in no other way: `prevHash`, the `hash` of the record before it, and
`hash`, SHA-256 over the record's **canonical bytes** (RFC 8785 JCS, the canonicalizer
`src/packs/jcs.ts` already provides) without its own `hash`, under the domain tag
`dsh-management-audit-chain:v1`. A record that was changed, dropped, duplicated or moved breaks
every digest after it, because the next record names it.

- **Genesis.** The first record of a trail names `0…0` (`GENESIS_HASH`). An instance appends one
  chain across restarts: a reopened trail is read when the instance starts, and the first record it
  writes names the `hash` of the last chained record it found, so the chain is not one per process.
- **A pre-existing legacy trail** — records written before this slice, with no `hash` — is never
  treated as chained. On the first chained record the instance writes
  `<stateDir>/management-audit.chain-start.json` (`{ "firstSeq": <n>, "prevHash": "0…0" }`, `0600`,
  written whole and renamed into place before the record is appended), which declares that the chain
  begins at sequence `n` above an unchained prefix. A verifier that reads that declaration reports the
  records before `n` as a **legacy prefix** — verified only indirectly, through the chain the checkpoint
  covers, and never reported as chained — while a verifier that does not read it reports them as an
  **unchained trail**. Records are never rewritten to add hashes.
- **The chain holds each record once, in order.** Every record after the first of the chain must
  name the digest of the one before it, recompute to its own digest, and carry the sequence that
  follows: a repeated, skipped or missing `seq` is a break, because a checkpoint names its head by
  sequence and a second record under that number would pass for the one the operator attested.
- **The bytes written are the bytes hashed.** A record is canonicalized and measured **before** it takes
  a sequence number. One whose line would exceed 64 KiB is refused with `AuditRecordTooLargeError`
  (`400`) rather than shortened to fit, and one RFC 8785 cannot encode — a lone surrogate in a name, say
  — with `AuditUnencodableError` (`400`): either way nothing is numbered or written, so a refused request
  never leaves a gap in the trail's numbering. The lifecycle request bounds `operator_id`,
  `credential_id` and scope names at 256 characters and 64 scopes, and refuses a name that is not
  UTF-8 encodable.
- **Fail closed.** An instance that finds a complete chained record that is not the last complete
  line, an unchained record after a chained one, a chain field that does not verify, or a link or
  sequence that does not follow — the same rule the offline verifier applies — does not append to that
  trail at all: `ManagementAudit.problem` says
  why, `recordDurably`/`durable` refuse the change with `UndurableAuditError` (`500`), and routine
  records stay in memory so `GET audit` keeps working. A durable append that cannot be synchronized
  closes the trail the same way, so the record after it never names a head that may not be on
  storage.
- **Checkpoints.** The service holds no signing key. An operator signs **checkpoints** out of band
  with an Ed25519 key — one JSON object per line:

  ```json
  { "schemaVersion": 1, "revision": 7, "seq": 1024, "headHash": "<hash of record 1024>",
    "at": "2026-12-24T01:00:00.000Z", "previousCheckpoint": "<digest of revision 6>", "keyId": "ops-2026-12",
    "signature": "<base64url Ed25519 over the canonical body without signature>" }
  ```

  `previousCheckpoint` is `0…0` for the first checkpoint and otherwise the domain-separated SHA-256 of
  the previous checkpoint's body, and `revision` strictly increases, so a replayed or reordered
  checkpoint fails. A checkpoint attests that its record `seq` is where the chain **ends**: a copy of
  the trail that grew past it, or stopped short of it, does not verify against it. Every checkpoint
  stands on its own: a later one does not supersede what an earlier one signed, so the verifier checks
  each verified checkpoint's `seq`/`headHash` against the trail, and the signer refuses a trail that no
  longer holds what an earlier checkpoint named. The checkpoint file lives beside the trail the operator is told to keep — not in
  the state directory the instance writes — and its custody and cadence are the operator's.

  **Signing.** `signNextCheckpoint` (`src/app/audit-chain.ts`) builds that body so the recipe is not got
  wrong by hand: it takes the trail, the checkpoints so far, the operator's key id and Ed25519 private
  key and the instant, verifies the trail's chain and the checkpoint set first, and returns the signed
  checkpoint or a refusal (`missing_key`, `unusable_key`, `empty_chain`, `broken_chain`,
  `broken_checkpoints`, `not_advanced`, `invalid_instant`). It refuses a head at or below the previous
  checkpoint's sequence, so a truncated copy of the trail cannot be signed as the attested one, and it
  refuses an instant that is not an ISO-8601 UTC timestamp. The private key is used once inside it and is never stored, logged or returned.
  A tool that reads the trail, keeps the checkpoint file, calls it on the operator's cadence and hands
  the result back to the operator is deployment-specific and out of this slice; the helper and the
  format above are the stable procedure.
- **Offline verifier.** `scripts/audit-verify.ts` recomputes the chain, every checkpoint signature,
  the checkpoint continuity and the coverage of the latest checkpoint over a **copy** of the trail.
  It reads files, writes nothing, opens no socket and takes no management credential:

  ```sh
  node scripts/audit-verify.ts management-audit.jsonl \
    --checkpoints checkpoints.jsonl --trust trust.json [--json]
  ```

  `trust.json` is `{ "keys": { "<keyId>": "<PEM or base64url Ed25519 public key>" } }`, delivered out
  of band. Exit status is `0` (verified), `1` (the trail or the checkpoints do not verify) or `2`
  (unreadable input or bad invocation); `--json` prints the same verdict as a machine-readable report
  with the stable failure codes `chain:*`, `trail:*` and `checkpoint:*`. The verifier refuses a trail
  with no checkpoint (`checkpoint:missing`), a record changed after a checkpoint, a truncated trail
  (`trail:truncated_before_checkpoint`), a trail that grew past the latest checkpoint
  (`trail:records_after_checkpoint`), a reordered or dropped record and a foreign or rolled-back
  checkpoint set.

**What the chain proves, and what it does not.** Together the chain and the checkpoints detect
modification, truncation and reordering of the records **after the latest signed checkpoint**, for
anyone holding the checkpoint file and the operator's public key. They do not prove anything about
records before the first checkpoint or after the last one, they do not survive a compromise of the
operator's signing key (whoever holds it can sign a different trail), and there is no external
transparency log or trusted timestamp, so a host that replaces the trail, its checkpoints and its key
wholesale is not detectable by this verifier alone. The chain is written by the same process and Unix
account that writes the records; it makes quiet tampering visible to the operator, and it is not the
host-owned append-only store of K-13.

### What this slice does not do

- no browser/panel operator flow: the panel still holds only the read-only service credential, and a
  trusted operator path (host-side authenticated operator context and a narrow action capability) is
  a separate follow-up slice;
- no persistent credential custody, so issued credentials are gone on restart and a deployment
  re-issues them: how a deployment hands an operator its credential is the open K-3.b/K-8.b design;
- no OS/UID separation (K-1/K-2) and no approval path for capability-expanding changes (K-5);
- no change to the service token, the production state directory, connector credentials or the
  broker: this is a code-level check that reduces accidental misuse and is not an OS boundary
  (ADR §6.2.3).

## Configuration and policy mutations (C-3b.1)

Every configured mutation path is enumerated in `MUTATION_INVENTORY` (`src/app/mutation-guard.ts`) and
enforced by host code before the path runs; `docs/015-configuration-mutation-guard.md` states the
inventory, the operator and main-Session checks, the approval reason and the record. Three points
belong beside the routes above:

- **Authority comes from the inventory.** `PUT settings/:block` declares `settings:write` and requires
  `sources:write` as well for a Source's block, because a Source is connector configuration. An operator
  holding one of the two is admitted and refused with `403` `{ "code": "scopesRequired", "scopes": [...] }`;
  an operator holding neither is told it needs an operator credential, so a scope it does not hold is
  never named to it. The route table refuses to mount if it and the inventory disagree about which
  routes are operator-only.
- **A capability-expanding or security-weakening settings save needs a reason.** `PUT settings/:block`
  accepts `approval` (at most 500 characters) and refuses a change of the Policy, the eval block, an
  enabled Source or the executor's paths and commands without one, answered
  `400` `{ "code": "approvalRequired", "block": … }`. A value carrying its own `approval` field is
  refused: the reason belongs to the request, never to the configuration. The saved revision's
  `origin` records `approval:<reason>`, and the audit records the reason's digest.
- **The reason is the whole control on the executor's paths and commands.** A save that moves
  `executor.directory`, `executor.prepare` or `executor.blockedCommands` needs the approval reason, and
  a save that cites one is admitted for those fields: the save stores the reason in its origin and the
  audit keeps its digest, so the human's word is what authorizes the change, not which request shape
  carried it. A save without the reason is refused `approvalRequired`; a save through the service
  principal or a main-Session tool never reaches this route and cannot move these fields at all. Task
  routing (`executor.routing`) needs no reason and stays the panel save's alone, refused
  `panelOnlyRouting` for any other origin.
- **A record says how the change was authorized.** A management record's `authorization` names the
  principal (`operator`), the scopes the path required and, for an approved save, the reason's digest; a
  main-Session tool's record names `main-session`, the Trigger of the explicit request it cited, that
  Trigger's thread, the sender and the approval's digest.

The panel remains read-only: it holds only the service credential and cannot mutate anything, so no
operator credential reaches the browser. The guard is code-level until K-1/K-2 and K-13 exist, and it
does not stop same-UID code from writing the store directly.

## Deployment gate

Unit tests assert the capability route's `auth: 'required'` registration and the token checks, but
they do not exercise a live DSH Browser Peer admission. Before relying on this boundary in
deployment, verify against a live DSH 0.3.0 Web Server that an unauthenticated peer cannot obtain
the token from `GET /orchestrator/capability`, that an authenticated panel Browser Peer can load
the panel and its management calls, and that `scripts/dsh-superagent status` reports the instance
ready. Keep this gate open until such an integration test or live smoke test is recorded.

## What is explicitly not protected

- A process running as the instance's own Unix account, including the instance's own Workers, can
  read the state directory and token file directly; no HTTP check changes that. Reading it yields
  the service principal (reads only), but the same-UID process runs anyway as the account that
  could write the state directory directly, so this is not a boundary. Same-UID callers are out of
  scope, as are forged tokens read from the state directory.
- The Main Session's tool surface no longer includes shell, filesystem read, job, `agent-instructions`
  or filesystem skill discovery tools (B1 partial remediation), so a model-driven call has no
  available tool to read `<stateDir>/management-token`. This is not an OS boundary: any same-UID
  process - including a compromised main Session process or a same-UID Worker - can still read the
  state directory, token file, DSH credentials and reach the rootless Docker socket. U16/B1 remain
  open deployment blockers.
- `root` can read everything regardless.

The deployment is a single-operator host: one instance runs as one Unix account and its state
directory is `0700`. The operator principal above is a code-level distinction, not remote
identity, and an audit trail of management actions is not part of this boundary
([006 Deployment](006-deployment.md)).
