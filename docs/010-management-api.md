# 010 Management API boundary

The management API is the HTTP surface under `/orchestrator/api/` that the web panel and the
host launcher (`scripts/dsh-superagent`, `superagent-instance`, `monitor.sh`) use on an
instance's loopback Web server. The plugin also serves the bootstrap route
`GET /orchestrator/capability`, from which the panel obtains its capability token.

## What admits a request

A per-instance capability token authenticates every `/orchestrator/api/*` request, regardless of
HTTP method, before route dispatch:

- At plugin init the plugin creates `<stateDir>/management-token` if it is absent: 32 random bytes
  as base64url, mode `0600`, inside the existing `0700` state directory. Creation uses
  `O_CREAT|O_EXCL` (atomic) and never overwrites an existing token on an ordinary startup.
- Every request reads the token (cached by its mtime/size) and requires
  `Authorization: Bearer <token>`. A missing or wrong token receives the same generic `401` body,
  without route details. The comparison checks the lengths first and then uses
  `timingSafeEqual`.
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
  `Cache-Control: no-store`. The panel keeps the token in memory only and sends it on every
  management call. The management routes remain `auth: 'anonymous'` at DSH's layer because they
  authenticate themselves with the token; DSH Peer authentication protects token delivery to the
  browser, not the capability token's use by non-browser callers.
- The token never appears in settings, prompts, health details, logs, worker environment, URLs,
  browser storage or ordinary responses. The capability response is the explicit delivery
  exception.
- `registerHttp` still refuses to mount unless the Web server is bound to `127.0.0.1`, and
  `sameOrigin` still requires the loopback `Host` header, `x-orchestrator-request: 1` and a
  matching `Origin` when present. These checks stay as defense in depth.

## What an unauthenticated local caller can and cannot do

After this change, an unauthenticated process on the host — including another local user that can
connect to the instance's loopback port but cannot read its `0700` state directory — cannot call any
`/orchestrator/api/*` route. It cannot read prompts, settings, threads, tickets or operational
state, cannot invoke state-changing operations (settings, prompts, policy, executor and ticket
controls), and cannot obtain the token from `/orchestrator/capability` without the panel's
DSH Browser Peer session. Forging the loopback `Host`, `Origin` and `x-orchestrator-request`
headers no longer reaches a management operation.

## Deployment gate

Unit tests assert the capability route's `auth: 'required'` registration and the token checks, but
they do not exercise a live DSH Browser Peer admission. Before relying on this boundary in
deployment, verify against a live DSH 0.3.0 Web Server that an unauthenticated peer cannot obtain
the token from `GET /orchestrator/capability`, that an authenticated panel Browser Peer can load
the panel and its management calls, and that `scripts/dsh-superagent status` reports the instance
ready. Keep this gate open until such an integration test or live smoke test is recorded.

## What is explicitly not protected

- A process running as the instance's own Unix account, including the instance's own Workers, can
  read the state directory and token file directly; no HTTP check changes that. Same-UID callers
  are out of scope, as are forged tokens read from the state directory.
- The Main Session's tool surface no longer includes shell, filesystem read, job, `agent-instructions`
  or filesystem skill discovery tools (B1 partial remediation), so a model-driven call has no
  available tool to read `<stateDir>/management-token`. This is not an OS boundary: any same-UID
  process - including a compromised main Session process or a same-UID Worker - can still read the
  state directory, token file, DSH credentials and reach the rootless Docker socket. U16/B1 remain
  open deployment blockers.
- `root` can read everything regardless.

The deployment is a single-operator host: one instance runs as one Unix account and its state
directory is `0700`. Remote operator identity and an audit trail of management actions are not
part of this token boundary ([006 Deployment](006-deployment.md)).
