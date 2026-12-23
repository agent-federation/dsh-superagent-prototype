# Management API

The panel, the launcher and the decision-export consumer talk to the deployment through a loopback management API. It separates **where the request came from**, **which credential it presented** and **what that credential may do**; the three checks must not be conflated.

**Status:** `Implemented` (code-level boundary). The canonical status is the [README capability table](../../README.md#what-it-does-today).

## The three checks

A request to `/orchestrator/api/*` passes them in order:

| Check | Question | Failure |
|---|---|---|
| Network origin | Did the request come from this loopback Web server's own origin? | `403` same-origin management request required |
| Authentication | Is the bearer credential an issued management credential? | `401` Unauthorized |
| Authorization | May that credential's principal kind and scopes use this route? | a read: `401`; a mutation: `403 operatorRequired` |

The origin check is defense in depth, not authentication. The bearer credential authenticates; its principal kind and scopes authorize.

## Principals and scopes

| Principal | Credential | Can do |
|---|---|---|
| **Service** (the instance) | `management-token-<43 base64url characters>`, the text of `<stateDir>/management-token` behind its prefix | Read-only inspection of the management routes (`inspection:read`): every management `GET` route. Never a mutation, and never the separately mounted diagnostics surface. |
| **Operator** (a named person or named automation) | `management-operator-<43 base64url characters>`, issued through the lifecycle with explicit scopes and a bounded lifetime | Reads within `inspection:read`, and the mutations whose `*:write` scope it holds. |

The rule is deny-by-default on principal kind: the instance token always means the service principal, so holding the token file never yields mutation authority. An operator presents its credential with `x-orchestrator-principal: operator`; without that claim it is not classified as an operator.

The separately mounted diagnostics surface is a **different authentication boundary**: it verifies its own opaque credential through the #35 M2 `DiagnosticsOperatorCredentialVerifier` and does not accept the instance management token. The credential it admits is a #35 M2 `management-operator-…`/`management-bootstrap-…` credential whose whole scope set is exactly `diagnostics:read`, presented with `x-orchestrator-principal: operator`; a wider credential is refused rather than narrowed. A `diagnostics:read` credential is rejected at every management route; the two boundaries are separate. See [Diagnostics](diagnostics.md).

Every route declares its access, and the route table refuses to mount if the declaration and the route disagree. Mutation scopes include `sources:write`, `threads:write`, `triggers:write`, `decisions:write`, `tickets:write`, `executor:write`, `settings:write`, `policy:write`, `setup:write`, `prompts:write` and `credentials:write`; the full table is in [010 Management API](../010-management-api.md).

## Operator credentials

An operator credential has an identity, an explicit scope set, a bounded lifetime and a revocation:

- `POST operator/credentials` issues a credential under a caller-chosen `credential_id`; the secret is returned once. Default lifetime is one hour, the maximum is 24 hours.
- `POST operator/credentials/:id/rotate` replaces it under a new `credential_id` and keeps the retired record as `rotated`.
- `POST operator/credentials/:id/revoke` refuses it on the next request.
- `GET operator/credentials` lists held and retired credentials without secrets; `GET audit` returns attributable records.

Delegation is bound to the issuer: an operator issues, rotates and revokes only for its own operator id and grants only scopes it holds. Credentials live in memory and are re-issued after a restart; the deployment provisions a bootstrap credential outside the HTTP lifecycle. The `:id` segment is a credential id, never a secret.

## Mutation guard

Every configuration and policy mutation path is enumerated in `MUTATION_INVENTORY` (`src/app/mutation-guard.ts`) and enforced by host code before the path runs ([015 Configuration mutation guard](../015-configuration-mutation-guard.md)):

- a management route needs an operator principal holding the path's scopes;
- the Main Session's `orchestrator_settings_save` and `orchestrator_prompts_save` run only in the main Session, only with the Trigger of a person's explicit request, and a capability-expanding or security-weakening change needs a recorded approval reason;
- an applied, refused or failed change leaves an audit record with the actor, path, target, digests and result.

The approval reason is a recorded reason, not a second approver. The guard is code-level until K-1/K-2 and K-13 exist; it does not stop same-UID code from writing the store directly.

## How to use it

The launcher exposes the state directory: `scripts/dsh-superagent state-dir --profile <profile>`. The service token lives at `<stateDir>/management-token` with owner-only permissions; send it as `Authorization: Bearer management-token-<token>`, plus `x-orchestrator-request: 1`, to a loopback URL. A mutation needs an operator credential and `x-orchestrator-principal: operator`. Never print the token in a transcript or commit it.

## Limits

- The API is loopback-only. A process running as the instance's own Unix account, including its Workers, can read the state directory and token; `root` can read everything. Same-UID callers are out of scope and are not a boundary the HTTP checks can create.
- The operator is a credential-asserted identity, not verified personhood or organizational identity. The audit is attributable at credential level.
- Issued credentials are not persisted; a restart loses them and the deployment re-issues them. Persistent custody is open work.
- The deployment gate is not exercised by unit tests: verify against a live DSH Web Server that an unauthenticated peer cannot obtain the token from `GET /orchestrator/capability`, that an authenticated panel can load, and that `status` reports ready.
- The panel holds only the read-only service credential; a browser operator flow is a follow-up slice.

## Evidence

- `src/app/http.ts`, `src/app/token.ts`, `src/app/mutation-guard.ts`, `src/app/audit.ts` — routes, credentials, guard and audit.
- `tests/http.spec.ts`, `tests/operator-lifecycle.spec.ts`, `tests/operator-attribution.spec.ts`, `tests/configuration-guard.spec.ts` — the boundary, lifecycle and mutation paths.
- [010 Management API](../010-management-api.md) and [015 Configuration mutation guard](../015-configuration-mutation-guard.md) — the design records.
