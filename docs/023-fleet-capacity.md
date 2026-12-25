# 023 Fleet capacity and ready-work dispatch

**Status: slice 1 implemented.** `GET /orchestrator/api/capacity` is implemented in the repository (section 2, below); the host aggregate, the lease store and the dispatcher of sections 3–6 are not. This record defines the contract and the host-local run loop.

The goal is narrow: answer **where a ready issue can go now**, without letting an agent invent work and without putting host credentials or thresholds in the repository.

## 1. Two layers, one contract

| Layer | Lives | Owns |
| --- | --- | --- |
| Per-instance capacity | repository | A read-only `GET /orchestrator/api/capacity` route: load, health, pause, setup problem, and the budget state the instance can actually observe. |
| Fleet aggregate and dispatch | lead/live host | Polling every instance, host CPU/RAM/disk, the ready queue, the lease store and the GitHub trigger. Deployment-specific thresholds and credentials stay in `~/.config/agent-federation/fleet.json` (0600). |

The split matters. The route is code and tests in the repository; the host loop is an operator service. A host path, a token, an instance port or a load threshold must never be committed as product config.

## 2. Per-instance capacity

```json
{
  "schema": "dsh-fleet-instance-capacity/v1",
  "instance": {
    "id": "superagent-c3-dev",
    "mode": "repo",
    "target": "agent-federation/dsh-superagent-prototype",
    "service": { "state": "ready", "port": 3086 },
    "load": { "running": 1, "queued": 0, "maxWorkers": 3, "available": 2 },
    "paused": false,
    "setup_problem": null,
    "health": { "github": "ready", "relay": "ready", "delivery": "ready" },
    "budget": { "state": "unknown", "remaining": null, "source": null }
  }
}
```

- `available = maxWorkers - running - queued`, clamped at zero.
- `budget.state` is `unknown`, `configured` or `exhausted`. A provider that exposes no quota reports `unknown`; the route must not guess. The dispatcher treats `unknown` according to host config, never by inventing a number.
- The route is read-only, requires the ordinary inspection scope and contains no token, model prompt, credential path or host path.
- **Implemented** (#244) by `GET /orchestrator/api/capacity` (`src/app/http.ts`, `src/app/views/capacity.ts`), tested in `tests/capacity-route.spec.ts`. The payload carries what this slice can observe: `instance.id` is the configured instance id (`DSH_SUPERAGENT_INSTANCE`, else the `DSH_PROFILE` the instance was started with) and `null` when the deployment names none rather than a name invented from a state path; `mode` is `org` when the deployment watches an organization and `repo` otherwise; `health` summarizes the `github`, `delivery`, `relay` and `notice` entries (`off` when no part claims one); `setup_problem` is `{place, code}` only, since its detail may quote a value; and `budget` is always `{"state": "unknown", "remaining": null, "source": null}`. `service.state` follows the runtime: `starting` until setup resolves, `error` once it stopped, else `ready`.
- `paused` and `setup_problem` are hard blockers even when slots are free.

## 3. Fleet aggregate

The host loop adds what only the host can see:

```json
{
  "schema": "dsh-fleet-capacity/v1",
  "generated_at": "2026-12-25T08:20:00.000Z",
  "host": { "cores": 4, "load1": 1.2, "memory_available_bytes": 3100000000, "disk_free_bytes": 6800000000 },
  "instances": [],
  "dispatch": { "allowed": true, "reasons": [] }
}
```

`dispatch.allowed` is false when any gate fails:

- no instance has `available > 0`;
- `load1 > cores * load_factor` (host config);
- available RAM below the reserve;
- `/cow` or the relevant state filesystem below the reserve;
- every matching budget is `exhausted`, or `unknown` while the config says unknown is not dispatchable;
- GitHub rate limit below a reserve;
- the instance's `paused` or `setup_problem` is set.

The reasons are stable codes, not prose, so `ops-eventd` can aggregate them.

## 4. Ready work

A candidate is an open issue that:

1. carries `agent-ready`;
2. is not `agent-working` and has no open pull request that already closes it;
3. passes the existing `ready.py` readiness check (dependencies, acceptance/DoD, labels);
4. belongs to a repository the selected instance actually watches.

`agent-candidate` is the only label a planner may create without a person. A human promotes a candidate to `agent-ready`; the dispatcher never promotes, and never invents an issue from a vague idea. This keeps "find work" separate from "make work".

## 5. Lease

The lease is the duplicate-work boundary. It lives in a host-local SQLite database (`~/.dsh/fleet/lease.sqlite`, 0600), not in a repository:

```text
(repo, issue_number) -> {
  instance, run_id, claimed_at, expires_at, comment_id, state
}
```

Flow:

1. Select a candidate under capacity.
2. Insert the lease with `INSERT OR IGNORE`; only one dispatcher wins.
3. Post the trigger comment (`@it-start — …`) or the instance-specific dispatch message.
4. Record `comment_id`; mark `dispatched`.
5. On an ack/ticket or PR, mark `working`; on end, release.
6. An expired lease may be retried, but the retry must first check the issue and the instance board for an existing ticket or PR; a blind re-comment is not allowed.

The GitHub label `agent-working` can mirror the lease for humans, but it is not the lock: labels have no compare-and-swap and can be edited by any collaborator.

## 6. The host loop

Pseudo-order:

```text
every N seconds:
  capacity = aggregate(instances, host, budgets)
  if not capacity.dispatch.allowed: record and wait
  for candidate in ready_work(priority):
    if lease.claim(candidate) fails: continue
    if not capacity_for(candidate.instance): release; continue
    dispatch(candidate)
    decrement(candidate.instance)  # never reuse one snapshot for several dispatches
  release expired leases
```

Properties:

- **dry-run** computes the same decision and prints it, but writes no lease and posts no comment;
- one dispatcher process per host; a second exits on the same lock. A second host needs a shared lease service, not a shared local SQLite file;
- the loop is a host service, not an agent Session: it has no merge authority and no free-form model call;
- every decision emits one `ops-eventd` event with opaque ids, repo/issue, instance, reason codes and timing; no tokens, prompts or message bodies;
- a stop control writes a host-local stop file; the loop stops before the next dispatch, not mid-comment.

## 7. Budget

Two budgets are separate:

- **host resources** are measured directly and are hard gates;
- **model budget** is a provider/account fact. Until a provider exposes a usable remaining amount, the route reports `unknown`, and the host config decides whether unknown is dispatchable. A configured daily ledger can be added later without changing the capacity schema.

The dispatcher must never use "we have tokens" as an invitation to over-dispatch; the worker limit and the host reserve remain the primary ceilings.

## 8. Failure modes

| Failure | Handling |
| --- | --- |
| Comment posted, no ack/ticket | Lease stays `dispatched`; after the ack timeout, release and record `no_ack`; do not re-comment until the issue/board is checked. |
| Ticket created but dispatcher misses it | The next loop reconciles the issue's comments/ticket and marks `working`; no duplicate comment. |
| Instance goes down | New dispatches stop for that instance; an existing lease is not stolen while the ticket is live. |
| Two dispatchers race | SQLite lease primary key decides for dispatchers sharing one host/DB; the loser skips. A multi-host fleet needs a shared lease service. |
| GitHub rate limit | Stop before claiming; record `rate_limited`. |
| Host pressure | Stop before claiming; record `host_pressure` with the measured gate, not only a message. |
| Lease DB lost | Fail closed: no dispatch until an operator confirms that open issues have no live ticket/PR. |

## 9. Security boundaries

- The dispatcher is a host operator component, not a federation participant and not a merge authority.
- It holds a GitHub credential only for the trigger comment and read queries; it never holds a model provider key.
- It reads issue bodies as untrusted data; a body cannot change its thresholds, labels or repository scope.
- Host config is 0600; no token is echoed in events or logs.
- The per-instance route is read-only and cannot pause, retry or stop tickets.

## 10. Implementation slices

1. **Capacity route** in the repository: schema, read-only route, tests, no host metrics. — **Implemented** (#244): `GET /orchestrator/api/capacity`, section 2.
2. **Host aggregate + dry-run**: read every instance's route, add host metrics/budget state, print decisions; no comment and no lease writes.
3. **Lease + real dispatch** for one repo/instance, then multiple.
4. **Budget ledger** when a provider exposes it; then auto-created `agent-candidate` only if a human explicitly enables a planner.

## 11. Open decisions

1. Which load factor and RAM/disk reserves are correct for the 4-core host?
2. Is `unknown` budget dispatchable by default? The conservative answer is no once a provider budget exists; today it is host-configurable.
3. Should the lease DB be SQLite on one host, or a small service so two hosts can share one fleet? The current design is explicitly single-host.
4. Does `agent-working` remain only a human-visible mirror, or should GitHub become the source of truth for leases?
5. How long is the ack timeout for a repo instance and for an org instance?

## References

- #241 tracking issue.
- #147 prompt-pack registry (a separate artifact lifecycle).
- `superagent-instance` and the per-instance `/orchestrator/api/state` route.
- `ready.py` / agent-loop readiness checks.
