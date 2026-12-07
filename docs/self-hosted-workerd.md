# Self-hosting on workerd (celld lineage)

This guide covers running `html-artifact-publisher` and `artifact-pages` on a self-hosted `workerd` cluster instead of Cloudflare's hosted Workers platform. For a Cloudflare-hosted deployment, see [self-hosting.md](self-hosting.md).

## Architecture mapping

| Component | Self-hosted equivalent | Notes |
|---|---|---|
| Signed-in app (`src/index.ts` + `public/`) | `workerd` service at `APP_ORIGIN` | Served behind TLS termination on its own hostname |
| Public snapshots (`src/public-site.ts`) | Separate `artifact-pages` service at `PUBLIC_ORIGIN` | Shares `BLOBS` only; no app secrets or Durable Object bindings |
| Durable Objects (`Repo`, `Registry`) | Cluster SQLite Durable Object storage | Each DO name is owned by one node at a time |
| Binary blobs (`BLOBS` binding) | S3-compatible bucket (Garage, MinIO, Ceph RGW, or R2) | Add a 1-day lifecycle expiry rule on `tmp/` |
| Comment and publish wakes | `dagnats` (NATS over TLS WebSocket) | Configured with `WAKE_SINK_KIND=nats` |
| Outbound sign-in email | Resend API or HTTPS webhook relay | Configured in `src/mail-transport.ts` |

Keep `APP_ORIGIN` and `PUBLIC_ORIGIN` on distinct HTTPS origins with no trailing slashes. Never route public snapshots through the signed-in origin.

## Build the Fossil engine

Build the WebAssembly engine before bundling for `workerd`:

```bash
npm ci
npm run build:wasm
npm run typecheck && npm run test:go
```

Use Go from `fossil/go.mod` and TinyGo 0.43.0 so `src/fossil.wasm` stays under the 800 KB gzipped budget.

## Configure the cluster

Start from [wrangler.workerd.jsonc](../wrangler.workerd.jsonc) for the signed-in worker (without Cloudflare's `send_email` binding), and deploy the isolated `artifact-pages` public snapshot worker from the standalone [wrangler.public.jsonc](../wrangler.public.jsonc) config so it shares only `BLOBS` and never inherits the signed-in `assets`, Durable Object migrations, or cron triggers.

Replace the placeholder values for your environment:

- `APP_ORIGIN`: exact HTTPS origin for the signed-in app, such as `https://artifacts.example.com`.
- `PUBLIC_ORIGIN`: separate exact HTTPS origin for `artifact-pages`, such as `https://pages.example.com`.
- `BLOBS`: point the cluster's S3-backed R2 adapter for both workers at the same bucket, and add a 24-hour expiration rule on `tmp/` so abandoned staged uploads do not accumulate.
- `EMAIL_FROM`: verified sender address for sign-in links and invitations.
- `WAKE_SINK_URL`: `wss://` endpoint for `dagnats`.

Provide these secrets through your cluster secret manager (never commit them):

- `BEARER_TOKEN`: instance owner API token (`openssl rand -hex 32`).
- `OWNER_EMAIL`: instance owner lowercase email address.
- `WAKE_SINK_SECRET`: NATS credential for `dagnats` (`<token>` or `<user>:<password>`).
- `RESEND_API_KEY` or `EMAIL_WEBHOOK_TOKEN`: credential for your chosen mail transport.

Leave `TEST_MAIL_TRANSPORT` and all `TEST_EXPIRATION_*` variables empty in every deployed environment.

## Outbound sign-in email

`src/mail-transport.ts` selects the first configured production transport in this order:

1. **Resend (`RESEND_API_KEY`)**: sends `POST https://api.resend.com/emails` with `Authorization: Bearer <RESEND_API_KEY>` and JSON `{ "from", "to": [recipient], "subject", "text" }`.
2. **Generic HTTPS webhook (`EMAIL_WEBHOOK_URL`)**: sends `POST` to your relay (for example, a small internal SMTP bridge) with JSON `{ "from", "to", "subject", "text" }`. When `EMAIL_WEBHOOK_TOKEN` is set, it adds `Authorization: Bearer <EMAIL_WEBHOOK_TOKEN>`. Remote URLs must use `https://`.
3. **Cloudflare `EMAIL` binding**: used only when neither of the above is set and the runtime provides an `EMAIL` binding.

HTTP mail transports enforce `redirect: 'manual'` (any 3xx response fails delivery) and a 10-second timeout. Provider error bodies and credentials are never surfaced to callers. If delivery fails, `sendLogin` discards the newly issued login token (`discardLogin`) and returns HTTP 503. If no valid transport is configured, `/api/auth/request` fails closed with HTTP 503 for known accounts while keeping unknown addresses generic.

## NATS wakes with dagnats

`src/wake.ts` publishes wake events over NATS WebSocket because Workers do not open raw TCP sockets to NATS.

1. Enable the TLS WebSocket listener on `dagnats` and issue a scoped publish credential for the publisher.
2. Set `WAKE_SINK_KIND=nats`, `WAKE_SINK_URL=wss://nats.internal.example.com:443`, and `WAKE_SINK_SECRET` (`auth_token`, or `user:password` when the value contains a colon).
3. Subscribers listen on `artifact.*.*` (or `artifact.<id>.<kind>` for `comment`, `reply`, `resolve`, or `publish`).

Each message body is JSON containing `{ "artifact", "checkin", "ticket", "author", "kind" }` with no URLs or credentials. Wake delivery runs best-effort with a 5-second timeout and never fails the write. Because core NATS carries no idempotency header, subscribers should deduplicate on `(artifact, checkin)`.

## Verify the deployment

1. Check health: `curl -fsS "$APP_ORIGIN/healthz"`.
2. Publish a test page using `scripts/publish-html.mjs` with `HTML_PUBLISHER_URL="$APP_ORIGIN"` and `HTML_PUBLISHER_TOKEN="$BEARER_TOKEN"`, then open the returned `viewerUrl`.
3. Open `$APP_ORIGIN` in a browser, request a sign-in link for `OWNER_EMAIL`, and confirm delivery through Resend or your webhook relay.
4. Publish a public snapshot from **Share -> Publish**, confirm it loads from `PUBLIC_ORIGIN` in a signed-out browser, and unpublish it to confirm 404.
5. Post a comment on the test artifact and confirm `dagnats` receives the event on `artifact.<id>.comment`.
