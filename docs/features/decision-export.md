# Decision export

The deployment can export its Decisions and dispositions as JSON Lines, and a per-rule aggregate, so a consumer can read what the agent decided without opening the SQLite store. The export is a report; it is **not** a tamper-evident evidence store.

**Status:** `Implemented`. The canonical status is the [README capability table](../../README.md#what-it-does-today).

## Endpoints

```http
GET /orchestrator/api/decisions/export?since=<ISO 8601>&until=<ISO 8601>
Authorization: Bearer <management token>
x-orchestrator-request: 1
```

`since` and `until` are optional inclusive bounds on a record's `at`; an invalid bound returns `400` before any record is read, and an empty or inverted range returns `200` with an empty body. A successful response is `application/x-ndjson` with `Cache-Control: no-store`, streamed without `Content-Length` and without pagination.

```http
GET /orchestrator/api/decisions/aggregate
Authorization: Bearer <management token>
x-orchestrator-request: 1
```

The aggregate returns one JSON document with `rules` (accepted and regret counts per configured rule, followed by rules still named on a Ticket but no longer configured) and `capabilityDenied` (Worker capability-guard refusals by tool and Ticket). The counts are descriptive; they are not a trust score or a measure of correctness.

Both routes use the same loopback, same-origin and capability-token boundary as the panel. A missing, malformed or insecure token fails closed. The consumer reads `<stateDir>/management-token`, checks owner-only permissions and the token shape, and sends it as the bearer token; there is no parallel authentication.

## Consumer CLI

```sh
# Summary for a date range, using the profile's state directory and webserver port.
node scripts/decision-export-consumer.ts --profile superagent \
  --since 2026-09-01T00:00:00.000Z --until 2026-10-01T00:00:00.000Z

# Lookup by the record's own id (Decision id or disposition triggerId).
node scripts/decision-export-consumer.ts --record-id d-mid

# Lookup by any related identifier (trigger, ticket, thread, decision, eval or actor id).
node scripts/decision-export-consumer.ts --related-id t1

# Explicit loopback endpoint and state directory.
node scripts/decision-export-consumer.ts --url http://127.0.0.1:3082 --state-dir /path/to/state
```

`--profile` defaults to `$DSH_SUPERAGENT_PROFILE` or `superagent`; `--url` must be `http://` on `127.0.0.1` or `localhost`, with no credentials or path. In lookup mode matching records go to stdout as the exact source JSONL lines, in source order, and the matched count plus summary go to stderr. Exit status is `0` only for a fully validated export; any HTTP, token, contract or transport failure exits `1` with a message that never includes the token.

## Record shape

A Decision record carries its id, the related trigger/thread/eval/ticket identifiers where they exist, the source and actor, the reason and matched rules, and the time. A disposition record carries the Trigger it settled and the outcome. The full field list, validation rules and versioning are in [013 Decision export contract](../013-decision-export-contract.md).

## PAP decision-window receipt

One window of the export can be packed into a **PAP v0.1** package and put to the **pinned external `pap` verifier**, which reads it offline and produces a receipt. This is a CLI and a receipt; there is no panel, no automatic posting and no trust decision. The design, the package shape and the exact limits are in [020 PAP adapter and independent-verifier receipt](../020-pap-decision-window.md).

```sh
export PAP_VERIFIER=/opt/pap-verifier/package/dist/node-entry.js   # absolute path to the pinned v0.1.0 artifact
node scripts/pap-decision-window.ts --state-dir /srv/dsh-superagent/state \
  --checkpoints /ops/audit/checkpoints.jsonl --release /srv/dsh-superagent/dsh-runtime-release.json \
  --since 2026-12-01T00:00:00.000Z --until 2027-01-01T00:00:00.000Z \
  --work-dir /srv/dsh-superagent/pap/packages --receipts /srv/dsh-superagent/pap/receipts \
  --pin-artifact <sha256 of PAP_VERIFIER>
```

The receipt lists one entry per check the package declares (`pap.check.digest-integrity/1`), the package identity, the verifier's build and artifact digests, this host's decision-window digest, and the coverage and dimension statuses. A **`PASS` proves** that the pinned verifier recomputed every declared digest of the packed evidence, the export lines and the audit checkpoint and found each one equal to its declaration. It does **not** prove that the decisions were right, that anyone may act on them, that this deployment authored the package, that the checkpoint's signature is valid, or that the local store is tamper-evident. Every receipt ends with that statement.

A missing, unpinned or mismatched verifier, a missing checkpoint or release manifest, a malformed window and a verifier run without a report are **closed refusals**: no receipt, and nothing printed as a verdict. A skipped real-verifier test is not the independent check; CI runs it with the pinned artifact.

## Limits

- The export is a local database report. It is not signed and not hash-chained; a same-UID process can modify the local store before or after the export ([012 Federation boundary](../012-federation-boundary.md)). The PAP adapter of [020](../020-pap-decision-window.md) fixes what one window was read as and has the pinned verifier check that the package is intact; it does not make the store tamper-evident.
- The aggregate is descriptive. It does not judge whether a Decision was right.
- The export does not classify content by repository sensitivity or redact private material; that is a separate, unimplemented confidentiality rule.
- The consumer needs the instance token and a loopback URL; it is not a remote API.

## Evidence

- `src/app/store-read.ts` — the export queries.
- `src/app/http.ts` — the export and aggregate routes, the token boundary and streaming.
- `scripts/decision-export-consumer.ts` — the consumer CLI.
- `tests/decision-export-consumer.spec.ts` — record validation, streaming, lookup and failure behavior.
- `src/pap/` and `scripts/pap-decision-window.ts` — the PAP v0.1 adapter and receipt ([020](../020-pap-decision-window.md)); `tests/pap-adapter.spec.ts`, `tests/pap-real-verifier.spec.ts` and `tests/pap-window-cli.spec.ts`.
- [013 Decision export contract](../013-decision-export-contract.md) — the contract and versioning.
