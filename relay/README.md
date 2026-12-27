# getharbor.app: Harbor's GitHub sign-in relay

A Cloudflare Worker that finishes GitHub sign-ins for self-hosted Harbors (decision 226 in `docs/DECISIONS.md`).
The logic is `src/github/relay-handler.ts`, shared with Harbor's tests; `src/worker.ts` here adds storage (one Durable
Object per sign-in, deleted after 15 minutes).

## GitHub App settings

| Setting | Value |
| --- | --- |
| Redirect URI | `https://getharbor.app/github/callback` |
| Setup URL | `https://getharbor.app/success` |
| Redirect on update | on |
| Request user authorization (OAuth) during installation | off (it would skip the Setup URL) |
| Enable Device Flow | on (the fallback) |

## Deploy

```sh
cd relay
npx wrangler deploy
npx wrangler secret put GITHUB_CLIENT_SECRET   # once; never in the repository
```

`wrangler.toml` also sets how many sign-ins one address may start in a minute (`[[ratelimits]]`, wrangler 4.36 or later).
Harbors of every age use this Worker: a request from an old Harbor must keep working.

## Pages

- `/github/callback`: GitHub returns here; the person compares the code with the one in their Harbor and confirms, then goes back to their Harbor.
- `/success`: after installing the app or choosing repositories; goes back to the same Harbor.
- `/v1/sessions`: Harbor opens a session and collects the sealed result once.
