# 013 Decision export contract

This document is the consumer-facing contract for the management API's streamed decision export,
`GET /orchestrator/api/decisions/export`, and for the independent consumer at
[`scripts/decision-export-consumer.ts`](../scripts/decision-export-consumer.ts). It builds on the
management API boundary in [010 Management API](010-management-api.md), the endpoint description
in [006 Deployment](006-deployment.md), and the architecture in [007 Architecture](007-architecture.md).

The export is a local audit trail of stored Decisions and Trigger dispositions. It is not a
tamper-evident log, a trust score, or a measure of whether a decision was correct. One window of it
can be packed into a PAP v0.1 package and put to the pinned external `pap` verifier, which produces a
per-check receipt (docs/020, the PAP adapter); that fixes what was read and says
whether the package is intact, and still says nothing about whether the local records were truthful. A companion
endpoint, `GET /orchestrator/api/decisions/aggregate`, exports the descriptive per-admission-rule
aggregation of Tickets and regret facts plus disposition-independent Worker capability-denial
counters; it is a separate aggregate with its own `schemaVersion: 2`, not an additional record type
in this stream (see the companion per-rule aggregate section below).

## Endpoint and access boundary

Request:

```http
GET /orchestrator/api/decisions/export?since=<ISO 8601>&until=<ISO 8601>
Authorization: Bearer <management token>
x-orchestrator-request: 1
```

`since` and `until` are optional and inclusive bounds on a record's `at`. The server parses each
bound with `Date.parse` and normalizes it to canonical UTC (`Date#toISOString`) before comparing
timestamps. An invalid bound returns HTTP `400` with `{"error": "..."}` before any record is read.
An empty or inverted range returns HTTP `200` with an empty body.

A successful response is `application/x-ndjson; charset=utf-8` and `Cache-Control: no-store`. It is
streamed incrementally; the client must not assume a `Content-Length`, and there is no pagination.
The consumer uses the same per-instance capability boundary as the launcher and panel: it reads
`<stateDir>/management-token` (checking owner-only permissions and token shape), sends it as the
bearer token with `x-orchestrator-request: 1` to a loopback URL, and has no parallel authentication.
A missing, malformed, or insecure token fails closed.

### Companion per-rule aggregate endpoint

Request:

```http
GET /orchestrator/api/decisions/aggregate
Authorization: Bearer <management token>
x-orchestrator-request: 1
```

The same loopback, same-origin and capability-token boundary protects this route. It returns HTTP
`200` with `application/json; charset=utf-8`, `Cache-Control: no-store`, and one aggregate document:

```json
{
  "schemaVersion": 2,
  "rules": [
    { "ruleId": "copy", "ruleName": "Copy fixes", "accepted": 2, "regrets": 1 },
    { "ruleId": "visual", "ruleName": "Visual fixes", "accepted": 1, "regrets": 0 }
  ],
  "capabilityDenied": {
    "total": 3,
    "tools": [{ "tool": "read", "count": 2 }, { "tool": "web_search", "count": 1 }],
    "tickets": [
      { "ticketId": "t1", "total": 3, "updatedAt": "2026-09-10T00:00:03.000Z",
        "tools": [
          { "tool": "read", "count": 2, "reasons": { "outsideTicket": 2 }, "lastAt": "2026-09-10T00:00:02.000Z" },
          { "tool": "web_search", "count": 1, "reasons": { "toolNotAllowed": 1 }, "lastAt": "2026-09-10T00:00:03.000Z" }
        ] }
    ]
  }
}
```

`rules` lists every configured Policy rule in configuration order, followed by any rule id still
recorded on a Ticket's Mandate but no longer configured, in ascending `ruleId` order with
`ruleName` equal to the id. `accepted` counts all Tickets whose `mandate.basis.rules` names the
rule; a Ticket matching several rules counts under each of them once. `regrets` counts those
Tickets whose disposition carries a `regret` fact. Tickets with no matched rule, such as explicit
requests routed by the main Session, appear under no rule. The counts are descriptive only and are
not a trust score or a measure of correctness.

`capabilityDenied` counts Worker capability-guard refusals independently of Decisions and
dispositions. Its `total` sums every refusal; `tools` lists each named tool's count across
Tickets, sorted by tool name; and `tickets` carries each Ticket's bounded counter, newest update
first. A Ticket counter keeps only the tool name and a fixed refusal class (`toolDenied`,
`toolNotAllowed`, `noTicketDirectory`, `invalidPath`, `invalidPattern`, `outsideTicket`,
`invalidResource`, `resourceDenied` or `depthLimit`), never the denied path, pattern, resource or
other arguments. Each Ticket retains at most 32 distinct tool entries; further distinct tool names
increment an `overflow` tally (`count`, `reasons`, `lastAt`) instead of growing the record, and
repeated refusals only increment counters, so no per-call history is kept. Because of `overflow`,
`total` can exceed the sum of the named tool counts. The frequently polled `GET state` route
exposes only this compact `total` and aggregate `tools` from a separate bounded aggregate record,
not the per-Ticket counters; `GET tickets/:id` and this aggregate retain the per-Ticket detail.
The aggregate record accounts for every denial independently of the per-Ticket tool bound: it keeps
up to 128 distinct normalized tool names and counts further names in `other`, so its `total` equals
the sum of its tool counts plus `other`.

## Transport and ordering

- The response is UTF-8 JSON Lines: one JSON object per line, terminated by LF (`\n`). The final
  record's LF is optional for consumers; a blank line is malformed.
- Records are emitted oldest first, ordered by ascending `at`; for equal `at`, `decision` comes
  before `disposition`; for equal `at` and type, by record id ascending (Decision `id`, disposition
  `triggerId`). The consumer preserves the source order and does not re-sort.
- The export contains only Decisions and Trigger dispositions whose `at` is inside the requested
  inclusive range. Nothing is aggregated or deduplicated, and no record is silently skipped. The
  current endpoint emits `schemaVersion: 2` records; dispositions in v2 may carry a `regret` fact.
- Timestamps are canonical ISO 8601 UTC strings in `Date#toISOString` form
  (`YYYY-MM-DDTHH:mm:ss.sssZ`). Because all timestamps are in this one form, they compare
  lexicographically. This rule applies to every timestamp field in v1, including a trigger
  reference's `at` and `handbacks[].at`: the host normalizes Trigger times on intake and migration
  (`isoTime`) and writes Decisions, dispositions and hand-backs with `new Date().toISOString()`, so
  a non-canonical or unparseable timestamp is a contract violation. It is not guessed at or
  silently accepted as a legacy variant.

Every line carries the versioned contract fields below. Unknown fields at the record's
`schemaVersion` are a contract violation rather than a hint of a newer shape; a field change that
cannot be validated by this contract requires a new `schemaVersion`. The current endpoint emits
`schemaVersion: 2`; the consumer also accepts `schemaVersion: 1` records, which are identical
except that a v1 disposition cannot carry `regret`. The two deliberate open sub-objects are `audit`
(assessor-supplied JSON, opaque to this contract) and `mandate.basis` (it must be an object with a
string `via`, and may carry source-specific admission fields).

## Record identity and related identifiers

A Decision's own stable id is `id`; a disposition's own stable id is its `triggerId`. Records also
carry identifiers of related objects when those objects or fields are present:

- Decision: `evalId`, `thread`, `triggerIds`, each `triggers[].id` and `triggers[].threads`,
  `ticketId` when present, actor ids (`source:id` and the bare `id` when non-empty), and
  `mandate.actor`.
- Disposition: `evalId`, `decisionId`, trigger references `trigger.id` and `trigger.threads`, ticket
  ids in `fanout`, `context`, `acked`, `handbacks[].ticketId` and `regret.ticketId`,
  `regret.repository` and `regret.sha`, and actor ids where present.

The contract does not invent missing provenance or infer authority from any identifier or outcome.

## Common fields

| Field | Presence | Type | Meaning |
| --- | --- | --- | --- |
| `schemaVersion` | required | integer `2` (current; consumer also accepts `1`) | Export record contract version |
| `type` | required | `"decision"` or `"disposition"` | Discriminator |
| `at` | required | canonical ISO 8601 UTC string | Record time used for range filtering and ordering |

### Decision record

| Field | Presence | Type | Meaning |
| --- | --- | --- | --- |
| `id` | required | non-empty string | Decision id |
| `evalId` | required | non-empty string | Eval that produced the Decision |
| `thread` | required | non-empty string | Thread key |
| `kind` | required | `"ignore"`, `"accept"`, `"reopen"`, `"stop"`, `"unavailable"` | Decision kind |
| `outcome` | required | above kinds or `"wouldAccept"` | `wouldAccept` reports an observe-mode ignore that would have accepted; it is not an accept |
| `strength` | required | `"explicit"` or `"inferred"` | Admission strength recorded on the Decision |
| `policyVersion` | required | non-empty string | Policy version in force |
| `actor` | required | `{source: string, id: string}` | Actor attributed by the Decision |
| `triggerIds` | required | string array | Triggers the Decision concerns, in order; it may be empty when `triggers` is also empty, as in legacy records with no retained trigger batch |
| `triggers` | required | array of trigger references | Same length and order as `triggerIds` (`triggerIds[i] === triggers[i].id`); each has required `id` and optional `source`, `at`, `actor`, `human`, `text`, `url`, `threads` when the Trigger record is present |
| `reason` | required | array of `{code, values?, triggerId?}` | Structured reason codes; `code` is a non-empty string, `values` a string map |
| `ticketId` | optional | non-empty string | Ticket started or affected by the Decision |
| `mandate` | optional | `{strength, policyVersion, basis, actor, scope}` | Immutable local authorization; `basis.via` is a required non-empty string and additional basis keys are allowed |
| `audit` | optional | JSON object | Opaque assessor-supplied audit data |
| `dismissed` | optional | `true` | A person dismissed the problem this Decision shows |

A trigger reference with only `{id}` is valid: it means the Trigger record was not available when
the export was produced. That is absent optional linked data, not a malformed record.

### Disposition record

| Field | Presence | Type | Meaning |
| --- | --- | --- | --- |
| `triggerId` | required | non-empty string | Disposition record id, equal to the Trigger id |
| `fanout` | required | string array | Tickets the Trigger reached; may be empty |
| `filtered` | optional | `{code, values?, triggerId?}` | Reason the Source filter rejected the Trigger |
| `evalId` | optional | non-empty string | Eval linked to the Trigger |
| `decisionId` | optional | non-empty string | Decision linked to the Trigger |
| `context` | optional | string array | Tickets that followed the Trigger for context only |
| `requeued` | optional | `true` | A person or the main Session sent it to Eval again |
| `handbacks` | optional | array of `{ticketId, reason, at}` | Worker hand-backs of the Trigger |
| `acked` | optional | string array | Tickets that acknowledged or answered the Trigger |
| `actor` | optional | `{source: string, id: string}` | Trigger actor, present only when the Trigger record exists |
| `trigger` | optional | trigger reference | Trigger projection, present only when the Trigger record exists |
| `outcome` | optional group | Decision outcomes or `"filtered"` | Linked Decision's outcome, or `"filtered"` for a filtered disposition |
| `strength` | optional group | `"explicit"` or `"inferred"` | Linked Decision's strength |
| `policyVersion` | optional group | non-empty string | Linked Decision's policy version |
| `regret` | optional (v2 only) | `{at, ticketId, repository, pr, sha, url?, message}` | Revert commit observed for the Ticket's pull request: canonical ISO commit time `at`, the Ticket id, the pull request's `repository` and positive integer `pr`, the revert commit `sha`, its optional web `url`, and its `message`. Purely observational: no Ticket, Decision or message results |

A `regret` object is allowed only at `schemaVersion: 2`; carrying it in a `schemaVersion: 1` record
is a contract violation. Each disposition has at most one regret, the earliest revert the watcher
observed for that Ticket.

`outcome`, `strength` and `policyVersion` form one coherent linked-decision group: for a linked
Decision either all three are present (`outcome` is a Decision outcome) or all three are absent.
Partial groups are contract violations, including `outcome: "filtered"` with `strength` or
`policyVersion`. The filtered case is separate and consistent: `filtered` requires
`outcome: "filtered"` and no linked-decision metadata, while `outcome: "filtered"` requires
`filtered`.

Optional linked data is validated distinctly from malformed records: a disposition with no
`actor`/`trigger` (Trigger absent) or no `outcome`/`strength`/`policyVersion` (no linked Decision and
not filtered) is valid, as is a disposition whose linked Decision is absent from the export range.
The consumer reports a disposition without `outcome` under the neutral summary bucket `unlinked`.

## Validation and failure behavior

The consumer validates schemaVersion first, then the record type, then the strict schema for that
type. It fails immediately, with a non-zero exit status and a record-numbered error on stderr, on:

- malformed JSON, a blank line, invalid UTF-8, or a non-object record;
- an unsupported record type (`type` not `decision` or `disposition`);
- a missing, non-integer, or unsupported `schemaVersion` (this consumer supports `1` and `2`);
- any contract violation: missing required field, wrong type, invalid enum, unknown field (outside
  the open `audit`/`mandate.basis` objects), invalid timestamp, `triggerIds`/`triggers` length or
  position mismatch, a partial or inconsistent linked-decision group, or an oversized line (default
  4 MiB of characters, bounding the single-line buffer);
- an HTTP non-2xx/redirect response or a response whose media type is not
  `application/x-ndjson`.

The consumer never discards a bad record and never prints a summary for a failed run. In lookup
mode earlier matching lines may already have been written to stdout before a later line fails,
because the export is processed incrementally.

The consumer keeps only the current line buffer, parser state, counters, and the lookup filter in
memory; it processes each incoming chunk incrementally, retains only the unfinished line (never more
than the configured line limit), and never buffers the complete export or a whole chunk as a line.

## Summary

The default output is a compact summary on stdout. Counts are descriptive only and must not be
read as a trust score or a measure of decision correctness:

```text
Decision export summary (schemaVersion 2)
Records: 4 total (decision 2, disposition 2)
Decision outcomes: accept 1, wouldAccept 1
Disposition outcomes: accept 1, filtered 1
```

`Decision outcomes` counts each Decision's `outcome`; `Disposition outcomes` counts each
disposition's `outcome`, with `unlinked` when no outcome field is present. Only observed buckets
are shown, in a fixed order. The summary reports the `schemaVersion` of the records consumed, or
the current contract version (`2`) for an empty stream.

## Consumer CLI

```sh
# Summary for a date range, using the profile's state directory and webserver port.
node scripts/decision-export-consumer.ts --profile superagent \
  --since 2026-09-01T00:00:00.000Z --until 2026-10-01T00:00:00.000Z

# Lookup by the record's own id (Decision id or disposition triggerId).
node scripts/decision-export-consumer.ts --record-id d-mid

# Lookup by a related identifier (trigger, ticket, thread, decision, eval, or actor id).
node scripts/decision-export-consumer.ts --related-id t1

# Explicit loopback endpoint and state directory (for example in a test or custom profile).
node scripts/decision-export-consumer.ts --url http://127.0.0.1:3082 --state-dir /path/to/state
```

Options:

- `--profile <name>` defaults to `$DSH_SUPERAGENT_PROFILE` or `superagent`. Missing `--state-dir`
  and `--url` are resolved with the existing `scripts/dsh-superagent state-dir` and
  `scripts/dsh-superagent profile-port` profile resolver.
- `--url <origin>` defaults to `$DSH_SUPERAGENT_URL` or the profile port; it must be `http://` on
  `127.0.0.1` or `localhost`, with no credentials or path.
- `--state-dir <dir>` holds `management-token`; it must be an absolute path without `..` segments, and its own
  permissions are checked as the launcher does. Profile names use the launcher's `[A-Za-z0-9_][A-Za-z0-9_.-]*` form.
- `--since` and `--until` are forwarded unchanged to the endpoint; the endpoint owns boundary
  semantics.
- `--record-id <id>` matches a record's own id; `--related-id <id>` matches any identifier present
  in the record, including its own id and related identifiers. Both are repeatable, and different
  option kinds combine as AND while repeated values within one option are alternatives.
  (`--related-id` includes the record's own id so querying a Decision id finds both the Decision and
  dispositions linked to it, and querying a Trigger id finds its disposition and Decisions.)

In lookup mode, matching records are written to stdout as the exact source JSONL lines, in source
order, and the matched count plus summary are written to stderr. Without lookups, the summary is
written to stdout. Exit status is `0` only for a fully validated export; any HTTP, token, contract,
or transport failure exits `1` with a clear stderr message that never includes the token.

## Versioning

The export contract version is `2` in both the endpoint (`DECISION_EXPORT_SCHEMA_VERSION` in
`src/app/views/threads.ts`) and the consumer (`EXPORT_SCHEMA_VERSION` in
`scripts/decision-export-consumer.ts`). Schema version 2 adds the optional `regret` fact to
disposition records; the consumer also validates version 1 exports for older records. Adding,
removing, or changing the meaning or requiredness of any field (other than content inside `audit`
or extra keys inside `mandate.basis`) requires incrementing `schemaVersion` and adding a new record
schema in the consumer; consumers that do not support a version must fail clearly instead of
guessing. The companion per-rule aggregate has its own `schemaVersion: 2`
(`src/app/views/regret.ts`); changing its shape increments that schemaVersion independently.

## Independent verification of a window

The export is the input of the PAP adapter of docs/020. The adapter does not
re-shape a record and does not validate the stream itself: it reads the endpoint through the same
management credential, media-type check and record validation as the consumer above, keeps each
record as its exact source line, and packs those lines as the package's PAP input with an LF
normalization, so PAP's input digest is taken over exactly these bytes. The window's own digest is
`H("io.dsh-superagent.decision-window:v1", JCS({since, until, records}))` over the same lines, and the
package refuses a window whose records are not JSON Lines of this contract, mix `policyVersion`
values, or leave the ordering rule of [Transport and ordering](#transport-and-ordering). A receipt's
`decisionWindow.digest` is that digest; it ties the PAP package identity back to one window of this
export. The adapter adds no field to this contract and changes no record shape.

## Out of scope

This contract and consumer do not add dashboards, trust scoring, reputation ranking, policy
approval, a federation gateway adapter, or any change to decision-making or admission behavior.
Local records are not tamper-evident evidence, and an exported Decision is a system-reported
decision, not independently verified truth; a PAP `PASS` over a window of them says the package is
intact, not that the decisions are right (docs/020).
