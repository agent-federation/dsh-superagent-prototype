# Federation participant

dsh-superagent is the federation's **operations agent**: it takes shaped issues, dispatches worker runs, and requests independent reviews of pull requests. It does **not** hold merge authority: the host has no merge-specific decision logic, and any auto-merge is prompt-level Delivery guidance, performed through an external GitHub account and constrained by branch protection. Autonomous merges are outside the approved operating scope recorded in [012 Federation boundary](../012-federation-boundary.md). It is **not** a federation protocol participant yet. No UIA identity version, Gateway delegation evaluation, PAP verification or Registry client is wired in.

**Status:** `Planned`. The canonical status is the [README capability table](../../README.md#what-it-does-today).

## What exists today

- Local operations: Sources turn events into Triggers, the Policy gate and Eval turn an authorized request into a Ticket with a Mandate, the Executor runs it, and the panel and decision export report what happened.
- Reviewer workflow: the agent can request an independent review of its own pull request, with the head pinned and the result advisory ([Reviewer workflow](review.md)).
- Participant Profile v0: the schema, canonical hash and reference validator live in [`agent-federation/.github`](https://github.com/agent-federation/.github/blob/main/specs/participant-profile.md). A profile is a declaration; it carries no identity, keys, credentials or authority.
- Local audit: Decisions, dispositions, reports, outbox receipts and the decision export. These are useful local records; they are not signed or tamper-evident ([Decision export](decision-export.md)).
- Discovery verifier (#162): the out-of-band operator CLI verifies one signed announcement against one trust anchor and one last-seen record (`src/federation/verify.ts`, `scripts/federation-verify.ts`). A receipt is `suggested, not authorized`.
- Trust documents, read-only (#179, slice 1 of the #171 decision): `src/federation/trust.ts` reads the strict `federation-pin` with its versioned digest chain and retained history, and the strict `trust-update` and `trust-transition` proposals, and `verifyProposal` returns a receipt per proposal plus the effect an acceptance would have. A `trust-transition` is reviewed only against the accept record: its signer must own the accepted epoch, and without that record the review refuses `state_missing` rather than infer an owner (#186). Raw documents are checked for repeated member names on decoded names before any parser sees them (`src/federation/dupjson.ts`). Nothing there writes a pin, accepts a proposal, runs a CLI or is wired into the plugin; those are later slices (#180, #181), and no part of it makes the agent a trust anchor.

## What is missing

| Federation concept | Nearest local thing | What is missing |
|---|---|---|
| Participant | A deployment plus its per-Source identities | No participant kind/role, no UIA identity or lineage, no Registry registration. One deployment can act through several unrelated Source accounts; they are not one federation subject. |
| RuntimeInstance | One plugin process with a state directory, database and lock | No cryptographic runtime identity, attestation or restart history. |
| Credential | GitHub CLI wrapper, Feishu bot wrapper, Telegram `tokenEnv` reference | Local CLI or host-side credentials, not scoped federation credentials. GitHub and Feishu credentials are reachable by Workers through command shims. |
| Delegation | The Policy gate plus the accepted assignment's Mandate | No issuer, subject, scope, constraints, expiry or provenance check; no fail-closed rejection of a missing, expired or revoked delegation. |
| Mandate | `Mandate` in `src/core/model.ts` | Local authorization only: no federation issuer, signature or per-action revocation. |
| Evidence | Reports, Outbox receipts, Decisions, decision export | Local records, not signed or independently verifiable evidence; no PAP verifier integration. |
| Governance | Local Policy, admission lists, panel controls | No federation trust anchor; canonical participant metadata belongs in UIA and the Registry, not here. |

The three non-equivalences matter most:

- **Local Mandate ≠ federation delegation.** A Mandate explains local authorization; it is not a delegation with an issuer, expiry or action-level check.
- **Report/receipt ≠ independent evidence.** Reports and receipts live in local state a same-UID Worker can modify; no independent verifier reads a host-owned signed export.
- **Host repository scope ≠ Worker capability or confidentiality boundary.** `Commands.at` constrains host GitHub calls; a Worker shell can invoke `gh`, and chat replies are not classified by repository sensitivity.

## How to read the gap

[012 Federation boundary](../012-federation-boundary.md) is the audit baseline: it maps every federation concept to the nearest DSH entity, states what is implemented, partially implemented or planned, and pins the inspection to commit `c321145` (2026-12-19). It is an audit record, not a live status page; newer work such as the organization issue stream may post-date it.

At the federation level, the [map](https://github.com/agent-federation/.github/blob/main/docs/federation/README.md), [integration status](https://github.com/agent-federation/.github/blob/main/docs/federation/status.md) and [join path](https://github.com/agent-federation/.github/blob/main/docs/federation/join.md) say what is pinned, gated and still pending.

## What a federation adapter would have to do

The first adapter is not written. It would need to:

1. publish the deployment's Participant Profile and attach it through `profile_ref` under UIA-CORE-001 Rev 0.4.0, or use the legacy URN while the compatibility pin is 0.3.3;
2. obtain a runtime identity and credentials that are not the operator's CLI sessions;
3. call the Gateway's `evaluate_delegation` and fail closed on a rejection or an expired/revoked delegation;
4. submit or verify evidence through PAP v0.1/v0.2, rather than presenting local receipts as proof;
5. consume Registry metadata read-only, without becoming a trust anchor itself.

None of these is implied by the current operations agent. `package.json` has no federation dependency, and the [Participant Profile v0](https://github.com/agent-federation/.github/blob/main/specs/participant-profile.md) validator is the only federation artifact the agent can produce today.

## Limits

- Do not present local tickets, reports or receipts as federation evidence.
- Do not present the local Policy gate as a federation delegation check.
- Do not present the deployment as a participant because the plugin is running; a participant is a declaration plus the accepted integration, not a process.
- The agent is not a trust authority, and nothing in this repository makes it one.

## Evidence

- [012 Federation boundary](../012-federation-boundary.md) — the concept mapping, enforcement matrix and security prerequisites.
- `src/core/model.ts` — `Mandate`, `Ticket`, `Assignment` and their local fields.
- `package.json` — no federation packages; the credential seam is the only external credential dependency.
- [Federation map](https://github.com/agent-federation/.github/blob/main/docs/federation/README.md), [status](https://github.com/agent-federation/.github/blob/main/docs/federation/status.md), [join](https://github.com/agent-federation/.github/blob/main/docs/federation/join.md).
