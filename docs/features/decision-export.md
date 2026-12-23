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

## Limits

- The export is a local database report. It is not signed, not hash-chained and not an independent verifier input; a same-UID process can modify the local store before or after the export ([012 Federation boundary](../012-federation-boundary.md)).
- The aggregate is descriptive. It does not judge whether a Decision was right.
- The export does not classify content by repository sensitivity or redact private material; that is a separate, unimplemented confidentiality rule.
- The consumer needs the instance token and a loopback URL; it is not a remote API.

## Evidence

- `src/app/store-read.ts` — the export queries.
- `src/app/http.ts` — the export and aggregate routes, the token boundary and streaming.
- `scripts/decision-export-consumer.ts` — the consumer CLI.
- `tests/decision-export-consumer.spec.ts` — record validation, streaming, lookup and failure behavior.
- [013 Decision export contract](../013-decision-export-contract.md) — the contract and versioning.
