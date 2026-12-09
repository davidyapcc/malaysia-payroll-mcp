# A stateless remote endpoint on Cloudflare Workers

Status: accepted Dec 9, 2026. Builds the hosted endpoint `docs/architecture.md` planned for v1.1. [ADR 0008](0008-oauth-on-the-remote-endpoint.md) adds OAuth and moves the rate limit from per IP to per user.

Over stdio the server only reaches people who can run Node and edit a client config. Web and mobile clients, such as claude.ai and ChatGPT custom connectors, need a remote MCP endpoint over HTTP.

So `src/entry/worker.ts` serves the same `createServer` factory from a Cloudflare Worker, at `/mcp`. All of its logic is in `src/http/handler.ts`, which is plain web-standard `Request` and `Response` code, so it is tested in Node like the rest of `src/` and the entry stays a one-line wiring.

## Decisions

- **Stateless, one server instance per request.** The handler is the SDK's `createMcpHandler`. It serves the 2026-07-28 revision (no session handshake: `server/discover`, then each request carries its protocol version in `_meta`) and 2025-era clients through the SDK's stateless fallback (`initialize` is answered, sessions aren't kept, and `GET` and `DELETE` get `405`). The server holds no state between calls, so nothing needs Durable Objects or KV.
- **Cloudflare Workers Free.** Building and serving cost nothing: no LLM runs inside the server, each call is a table lookup, and the Free plan has no card to charge. Past its daily request cap, requests fail; they are never billed. That cap is the outer limit on abuse.
- **Rate limit per IP** with Cloudflare's rate-limit binding (`RATE_LIMITER`, 600 requests a minute on `/mcp`, counted per Cloudflare location). It's keyed on `CF-Connecting-IP` because the endpoint has no users yet. The limit is sized for a shared address, not one person: connectors such as claude.ai and ChatGPT call from the vendor's servers, so one IP is many users, and a tighter limit would refuse them first. It stops a runaway loop, not abuse: a refused request still counts against the Free plan's daily cap. Once OAuth lands, the key becomes the user and the limit can drop. The limiter runs before the body is read, and the body is read for the log only up to 64 KiB. The binding is optional: without it, nothing is limited, which is how the tests and `wrangler dev` mostly run.
- **No bodies in logs.** Salary and age are personal data under PDPA even though nothing is stored. Each request logs one JSON line: path, HTTP method, JSON-RPC method, the tool name or resource URI, status, latency, and whether it was rate-limited. Arguments and results are never logged, and a test checks that a call's arguments don't appear in the log.
- **CORS open to any origin** on `/mcp`, so browser-based clients such as MCP Inspector can connect. It's safe because nothing is authenticated by cookie; bearer tokens, once OAuth lands, are sent by the client explicitly.
- **No auth yet.** The tools are a public calculator over public rate tables. OAuth is the next step, to learn the pattern and to rate-limit per user rather than per IP.

## Consequences

- CI bundles the Worker on every PR (`pnpm build:worker`, `wrangler deploy --dry-run`), so a change that breaks the Workers runtime build fails before release. `.github/workflows/deploy-worker.yml` deploys on each version tag, the same trigger as the npm publish, and on demand. A merge to `main` doesn't deploy, so the hosted server never returns numbers the reported version doesn't have. It runs `pnpm check` first, gives the Cloudflare secrets only to the deploy step, and it skips itself until the repository has the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets. `pnpm deploy:worker` after `wrangler login` deploys by hand.
- The npm package is unchanged for stdio users: `src/entry/worker.ts` and `src/http/` are left out of `dist/`, and `wrangler` is a dev dependency.
- `server.json` gets a `remotes` entry, and the README a connector URL, only once the endpoint is deployed.
