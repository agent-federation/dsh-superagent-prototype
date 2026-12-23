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
| **Service** (the instance) | `management-token-<43 base64url characters>`, the text of `<stateDir>/management-token` behind its prefix | `inspection:read`, `diagnostics:read` | Read-only inspection: every `GET` route. **Never** a mutation. |
| **Operator** (a named person or named automation) | `management-operator-<43 base64url characters>`, issued in memory by the deployment through `ManagementPrincipals.issueOperator` | The scopes its operator was issued with | Reads within `inspection:read`, and the mutations whose `*:write` scope it holds |

The rule is **deny-by-default on principal kind**. The instance token always means the service
principal, whatever headers accompany it, so holding the token file never yields mutation
authority. The service principal can never change instance state through the management API.

Only the full prefixed form is a credential. The bare text of `<stateDir>/management-token` is the
secret but not a credential, so a caller that presents the file's text unchanged — or malformed
text — fails closed instead of being admitted as the service principal. The panel, the launcher
and the decision-export consumer all present `management-token-<text>`.

## Scopes

Every route declares its access, and the route table refuses to mount if a route and its
declaration disagree:

| Scope | Kind | Routes |
| --- | --- | --- |
| `inspection:read` | read | `GET state`, `GET overview`, `GET search`, `GET sources`, `GET settings`, `GET threads`, `GET threads/:key`, `GET decisions`, `GET decisions/export`, `GET decisions/aggregate`, `GET tickets`, `GET tickets/:id`, `GET policy/history`, `GET models`, `GET prompts` |
| `diagnostics:read` | read | the separately mounted diagnostics surface (`docs/014`); never a panel route |
| `sources:write` | mutation, operator only | `POST sources/:id/labels` |
| `threads:write` | mutation, operator only | `POST threads/:key/unsubscribe` |
| `triggers:write` | mutation, operator only | `POST triggers/:id/requeue` |
| `decisions:write` | mutation, operator only | `POST decisions/:id/dismiss` |
| `tickets:write` | mutation, operator only | `POST tickets/:id/retry`, `POST tickets/:id/stop` |
| `executor:write` | mutation, operator only | `POST executor/pause` |
| `settings:write` | mutation, operator only | `PUT settings/:block` |
| `policy:write` | mutation, operator only | `POST policy-sync/:id` |
| `setup:write` | mutation, operator only | `POST setup/check` |
| `prompts:write` | mutation, operator only | `PUT prompts` |

`POST prompts/preview` is a **read**: it composes the prompt of a candidate config and persists nothing, so it needs `inspection:read` like any other read even though it is sent with `POST`.

An operator presents its credential with `Authorization: Bearer management-operator-…` and the
header `x-orchestrator-principal: operator`; a credential without that claim is not classified as
an operator.

A mutation refused for want of authority — the service principal, or an operator credential
without the route's `*:write` scope — is **not** a credential failure: the credential is admitted,
so it answers `403` with `code: "operatorRequired"` rather than the generic `401`. That answer
names no route and grants nothing; it tells a caller holding a valid credential which operation it
cannot perform, and the panel uses it to gate its mutation controls instead of retrying.

## The panel's read-only credential

The web panel obtains the instance token from `GET /orchestrator/capability` and presents it as the
service credential, so by construction it can read every management view and cannot mutate. No
operator credential reaches the browser in this version: a trusted operator path for the panel is a
follow-up slice (host-side authenticated operator context and a narrow action capability rather
than a long-lived bearer in browser code), and `/orchestrator/capability` will not mint operator
authority for merely presenting the service token.

The panel learns which principal it holds from `GET state`, which reports the admitted
principal's `kind` and `scopes`, so it gates every mutation control from its first data render
rather than looking operational until a click fails: the controls are unavailable with the
localized reason, and reads are unaffected. Before that first answer the panel shows its loading
state, a state view without a principal keeps it gated, and an `operatorRequired` refusal raises
the same gate for the rest of the session. A mutation refused that way is never shown as
successful. Deployment note: a release
that makes mutations operator-only is therefore released together with this panel behaviour, so no
deployed panel appears to work while its existing mutations are refused.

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
- Rotation is delete-and-restart in v1: delete `<stateDir>/management-token` and restart the
  instance; the plugin creates a new token, and the launcher, panel and other host callers read
  it again.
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

## Operator credential lifecycle, and what this slice does not do

Operator credentials are issued by the deployment through `ManagementPrincipals.issueOperator`
(`src/app/token.ts`) with a name, an explicit non-empty scope list and an optional `expiresAt`;
an issued credential can be withdrawn with `ManagementPrincipals.revoke` and an expired one is
refused from its expiry instant. Credentials are held in process memory only and are gone on
restart: nothing is written next to the service token, so **token custody is unchanged** and the
K-3.b gap (a same-UID process can still read the service token file) is not addressed here.

What this slice deliberately does **not** provide, and does not claim:

- no issuance or revocation **endpoint** on the management API, and no persistent credential
  store: how a deployment hands an operator its credential and survives restarts is the open
  K-3.c/K-8.b design;
- no default TTL: an operator credential expires only when the issuer sets `expiresAt`;
- no attributable audit trail of operator actions (K-4);
- no approval path for capability-expanding changes (K-5);
- no OS/UID separation (K-1/K-2) and no claim that the checks survive a compromised instance
  process: code-level checks reduce accidental misuse and are not an OS boundary (ADR §6.2.3).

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
