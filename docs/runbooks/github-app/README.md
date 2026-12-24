# GitHub App manifest flow

The wake-only webhook ingress in [`docs/018`](../../018-github-webhooks.md) needs a GitHub App
registered on the `agent-federation` organization. This directory holds the preconfigured
manifest, a local one-page flow, and the avatar for the App.

The App is **private**, reads only public-shaped repository metadata (issues, pull requests,
contents, metadata) and subscribes to the five events the ingress admits plus GitHub's automatic
ping. It does not receive a client secret or private key by default; the manifest flow returns
those once, and the runtime needs only the App ID, installation ID and webhook secret.

## Files

| File | Purpose |
|---|---|
| `manifest.json` | The exact App manifest: events, read-only permissions, webhook URL, private visibility, local redirect. |
| `index.html` | The page rendered by the local server; it loads the manifest for the URL you opened and posts it to GitHub. |
| `server.ts` | Bun server for the page, `/manifest.json`, `/avatar.*`, and the one-time `code` → credentials exchange. |
| `avatar.svg` / `avatar.png` | The App logo. GitHub asks for an image in App settings; upload the PNG (512×512). |

## Run the flow

From the repository root:

```bash
bun docs/runbooks/github-app/server.ts
```

Open <http://127.0.0.1:8765/> in a browser on the same host, sign in as an owner of
`agent-federation`, and click **Create the GitHub App**. GitHub shows its normal confirmation page;
the app is created under the organization and redirected to `/callback`, where the server exchanges
the one-time code for:

- `id` — set this as `webhooks.appId`;
- `slug` — the install URL and App settings link;
- `webhook_secret` — store it in the DSH credential store under `GITHUB_WEBHOOK_SECRET`;
- `pem`, `client_secret` — not needed for the wake-only runtime; copy them to your secret store or
  discard them after creation.

The page is a credential surface while it is open. The server binds to `127.0.0.1` by default and
does not write the callback response to disk. If your browser is on another machine, start it with
`GITHUB_APP_FLOW_HOST=0.0.0.0 bun …` and open the LAN address; the manifest redirect follows the
address you opened, so the callback still returns to the same server. Close the server after use.

The App is not installed by the manifest flow. Install it on `agent-federation` from
`https://github.com/apps/<slug>/installations/new`; choose the repositories the superagent is
allowed to watch. Record the installation ID from the installation's URL (or from the App settings
page). The App ID and installation ID are public identifiers; the webhook secret is not.

## Wire the fleet endpoint

GitHub must reach `https://fleet.zae.life/github/webhook`. The public 443 Caddy on the fleet host
currently serves `/fleet/status`; add a path that goes to the loopback ingress **before** the
existing auth handler:

```caddy
fleet.zae.life {
    handle /github/webhook {
        reverse_proxy 127.0.0.1:8137
    }

    handle {
        # existing /fleet/status and auth configuration
    }
}
```

The ingress binds `127.0.0.1:8137`; do not expose that port directly or change it to `0.0.0.0`.
The HMAC header is the only admission credential, and the plugin's settings still require
`webhooks.enabled` and the App/installation IDs.

## Enable the runtime

1. Put the `webhook_secret` into the DSH credential store as `GITHUB_WEBHOOK_SECRET` (never in this
   repository, an issue or a PR).
2. In the `superagent-agent-federation` GitHub Source settings, enable the block:

```yaml
webhooks:
  enabled: true
  port: 8137
  path: /github/webhook
  secretRef: GITHUB_WEBHOOK_SECRET
  appId: <app-id>
  installationId: <installation-id>
```

3. Enable the disabled plugin row in `cordis.patch.yml`:

```yaml
- id: dsh-superagent-github-webhook
  name: dsh-superagent/github-webhook
```

4. Restart **only** `superagent-agent-federation` with `superagent-instance restart` and verify the
   Webhook health entry says `ready: 127.0.0.1:8137`. A bind failure is fail-closed and must not
   stop polling; a bad secret stops the listener rather than admitting anything.
5. In the App settings, upload `avatar.png` and confirm the webhook URL is
   `https://fleet.zae.life/github/webhook`. GitHub sends a `ping`; the health counters should show
   `received: 1` and `woken: 0` (ping is recorded but does not wake).
6. Mention the bot in a test issue and confirm the next round starts immediately. Polling remains the
   fallback: a missed delivery or a stopped ingress cannot lose work, only delay it.

## Not covered here

The App creation and installation are browser actions because github.com has no public REST endpoint
for creating an App; `POST /admin/apps` is GitHub Enterprise Server only. This runbook does not apply
the Caddy route, install the App, or write the secret: those are owner operations. After they are
done, the runtime-side enablement is configuration only.
