# An open /mcp, with OAuth on /mcp/auth

Status: accepted, 2026-12-17. Amends [ADR 0008](0008-oauth-on-the-remote-endpoint.md), which put the whole endpoint behind OAuth.

ADR 0008 required a GitHub sign-in for every call to `/mcp`. The Registry lists `/mcp` as this server's remote, so anything that reads the Registry and connects on its own stops at the `401`. That includes directories and crawlers that check servers on a schedule, such as Wellknown, whose checks never got past the sign-in step and so never saw the tools. People who'd try it as a claude.ai or ChatGPT connector also need a GitHub account first, and most payroll and HR people don't have one.

Sign-in protects nothing secret here. The tools are a calculator over public rate tables. The Worker calls no paid API and holds no key but the GitHub OAuth App's. On the Free plan, abuse can't bill anyone: the Worker stops answering for the day instead. ADR 0008 added OAuth for a per-user limit and to implement the full MCP authorization flow, and both are still worth keeping.

## Decisions

- **`/mcp` is open.** It serves the same server with no token, rate-limited per IP by its own binding (`IP_RATE_LIMITER`, 600 requests a minute, as ADR 0007 sized it for a shared vendor address). The Worker answers it before `OAuthProvider`, so no `401` is ever sent there and no client starts a sign-in. `OAuthProvider` was also what added CORS headers, so the open path adds its own, for any origin as in ADR 0007.
- **`/mcp/auth` keeps ADR 0008 unchanged:** the same server, behind OAuth 2.1 with GitHub sign-in, the `payroll:calculate` scope and a per-user limit of 60 a minute. Its protected-resource metadata is at `/.well-known/oauth-protected-resource/mcp/auth`, and tokens are bound to `/mcp/auth`.
- **The Registry lists only `/mcp`.** Listing `/mcp/auth` as a second remote would send crawlers back to a sign-in.
- **Not chosen: an open `initialize` and `tools/list` with sign-in only for `tools/call`.** Many clients handle authorization only when they connect, so a `401` in the middle of a session would show up as a failed tool call, not as a sign-in.
- **Not chosen: removing OAuth.** It would undo the per-user limit and the working authorization flow, which are what ADR 0008 was for.

## Consequences

- Same code on both paths, and the logs still hold no bodies. Each log line's `path` says which one was called.
- The open path's limit is per IP and counted per Cloudflare location, so it stops a runaway loop, not determined abuse. The Free plan's 100,000 requests a day is the real ceiling, shared by both paths. A flood on `/mcp` can take `/mcp/auth` down for the day too.
- The open path makes no KV writes, so the KV quota risk in ADR 0008 applies only to sign-ins.
- Anyone who connected to `/mcp` with a token keeps working: a token sent to the open path is ignored. To keep using sign-in, they reconnect to `/mcp/auth`.
- `pnpm smoke:worker` checks that `tools/list` answers on `/mcp` without a token and that `/mcp/auth` still answers `401`.
