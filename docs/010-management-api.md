# 010 Management API boundary

The management API is the HTTP surface under `/orchestrator/api/` that the web panel and the
host launcher (`scripts/dsh-superagent`, `superagent-instance`, `monitor.sh`) use on an
instance's loopback Web server.

## What admits a request

`registerHttp` refuses to mount unless the Web server is bound to `127.0.0.1`, and
`sameOrigin` admits a request only when all of these hold:

- the `Host` header is `127.0.0.1:<port>` or `localhost:<port>`;
- `x-orchestrator-request: 1` is present;
- when `Origin` is present, it is `http://<Host>`.

This is an origin boundary, **not authentication**. It stops a remote client and a page from
another origin, including DNS rebinding and cross-site requests. It says nothing about who
runs the process.

## What is explicitly not protected

- Another local user or process can connect to the loopback port and forge all three checks.
  It can read prompts, settings and threads, and invoke state-changing operations (settings,
  prompts, policy, executor and ticket controls).
- A process running as the instance's own Unix account can read the state directory
  directly; no HTTP check changes that.
- `root` can read everything regardless.

## Why this is accepted for now

The deployment is a single-operator host: one instance runs as one Unix account and its
state directory is `0700`. Protecting the API from other local processes needs a capability
token shared by the launcher and the panel. The launcher (health, status, restart) speaks
plain HTTP and cannot present a browser Peer, so that token is a separate design change, not
part of the DSH 0.3.0 compatibility work. Until it exists, the exposure above is the accepted
model for this prototype, and `tests/http.spec.ts` proves the origin boundary rejects
requests that do not meet it.

## Follow-up

A per-instance capability token: generated at startup, stored `0600` in the state directory,
read by the launcher, delivered to the panel over an authenticated route, and required by
every management route. Its tests must show that a request without the token cannot invoke a
management operation, while launcher health, status and restart keep working.
