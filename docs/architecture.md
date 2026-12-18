# Architecture: malaysia-payroll-mcp

Status: design decided Oct 24, 2026, after an architecture review; partly built. This covers v1 (one resident employee, one month). Domain terms are defined in [CONTEXT.md](../CONTEXT.md). The decisions that are hard to undo or surprising have their own records in [adr/](adr/).

The goal is statutory payroll numbers an agent can rely on: correct, traceable to an official source, and tested. Where goals conflict, choose what someone can see and verify: tests, provenance and a citation behind every number.

**Built today:** `calculate_epf`, `calculate_socso_eis`, `calculate_mtd`, `calculate_net_pay`, the rate tables and their resources, the stdio entry point, the remote Worker entry point (ADR 0007), the two-layer agent eval (`evals/`), CI for lint, types, generated tables, tests and agent evals, and the tag-triggered publish workflow for npm and the MCP Registry. **Planned, not built:** everything marked "planned" below, including a custom domain for the hosted endpoint.

## Repository layout

This repo holds the code and every doc needed to work on it: this file, `CONTEXT.md`, `adr/`, `sources.md`, `golden-cases.md` and the rate tables in `data/`. The project plan and roadmap live in a separate, private planning repo, which keeps a clone of this one in an ignored folder rather than a submodule, because nothing there needs to pin an app commit.

## App structure

```
malaysia-payroll-mcp/
├── CONTEXT.md                 # domain glossary
├── docs/
│   ├── architecture.md
│   ├── adr/
│   ├── sources.md
│   ├── golden-cases.md        # rationale for each case; the data lives in test/golden/
│   └── data/                  # rate tables: the source of truth (ADR 0003)
│       ├── *.csv              # <kind>-<description>-from-<YYYY-MM-01>.csv
│       └── sources.json       # title, URL and retrieval date for each CSV
├── scripts/
│   └── gen-tables.ts          # CSV -> src/tables/generated/*.ts
├── src/
│   ├── core/                  # pure functions, no MCP imports
│   │   ├── money.ts           # integer sen and rounding helpers
│   │   ├── pay-period.ts      # parse, default to the current month in Malaysia time
│   │   ├── epf.ts
│   │   ├── socso-eis.ts
│   │   ├── mtd.ts
│   │   ├── net-pay.ts         # chains the three calculators into a payslip
│   │   └── citation.ts        # Citation type, builders, explanation text
│   ├── tables/
│   │   ├── loader.ts          # pick a table by effective date (country-neutral)
│   │   ├── types.ts           # row shapes of the generated tables, in sen
│   │   ├── index.ts           # epfTableFor, socsoTableFor, skbbkTableFor, eisTableFor, mtdTableFor
│   │   └── generated/*.ts     # committed; CI checks they match the CSVs
│   ├── mcp/
│   │   ├── server.ts          # registers tools and resources
│   │   ├── tools/*.ts         # zod schemas plus thin adapters into core
│   │   └── resources.ts       # tables exposed as resources
│   ├── http/
│   │   ├── handler.ts         # remote endpoint: /mcp and /mcp/auth routes, info page, health, rate limit, body-free logs
│   │   └── auth.ts            # consent page, GitHub sign-in, scope check (ADR 0008)
│   └── entry/
│       ├── stdio.ts           # bin entry for Claude Desktop and Claude Code
│       └── worker.ts          # Cloudflare Worker: open /mcp, OAuthProvider in front of /mcp/auth (ADR 0007, 0008, 0010)
├── test/
│   ├── golden/cases.json      # one file, IDs match golden-cases.md
│   └── *.test.ts
├── evals/
│   ├── cases.jsonl            # 35 prompts paired 1:1 with test/golden/cases.json
│   ├── grading.ts             # Layer 1 deterministic checks (incl. refusal retries) and judge JSON parser
│   ├── attribution.ts         # Reads RM amounts out of an answer and which party each belongs to
│   ├── scorecard.ts           # Aggregation, the CI gate and the Markdown scorecard
│   ├── controls.ts            # Seeded bad answers: zod schema and the "judge must catch" rule
│   ├── controls.json          # Six seeded bad answers the judge must catch on every live run
│   ├── providers.ts           # Anthropic, OpenAI and Ollama LLM client adapters
│   ├── runner.ts              # Agent tool loop, judge calls with one retry, and scorecard writer
│   ├── agents-sdk.ts          # Eval agent on the OpenAI Agents SDK, and its MCP server adapter (ADR 0006)
│   ├── comparison.ts          # Model comparison: repeated runs per model, one judge, one table
│   ├── compare.ts             # Entry point for `pnpm eval:compare`
│   └── run.ts                 # CLI entry point for running the eval suite
├── server.json                # MCP Registry manifest
└── .github/
    ├── dependabot.yml
    └── workflows/{ci,publish,deploy-worker}.yml
```

**`core/` never imports from `mcp/`.** The calculations stay plain functions that can be tested without a server, and the MCP layer is a thin adapter on top. That keeps 100% core coverage cheap and lets a later country server reuse the core. Keep `money.ts`, `citation.ts` and `tables/loader.ts` free of Malaysia-specific logic, so they can move into a shared package if a second country happens.

**Entry points are thin too.** `worker.ts` only hands each request to `src/http/handler.ts`, which wraps the SDK's web-standard `createMcpHandler`. Moving to AWS Lambda later means adding a `lambda.ts` next to it, not changing the server.

## Stack

| Concern | Choice |
| --- | --- |
| Language and runtime | TypeScript, ESM only, Node `>=24` (CI tests 24 and 26) |
| MCP SDK | `@modelcontextprotocol/server` `^2.4.0` (v2, stable since Jul 27, 2026; replaces `@modelcontextprotocol/sdk`) |
| Schemas | zod 4 (required by SDK v2), for every tool input and output |
| Package manager | pnpm |
| Build | plain `tsc`, no bundler. With TS 6 or later, add `"types": ["node"]` to tsconfig (the SDK's types reference `Buffer`). |
| Lint and format | Biome |
| Tests | Vitest with v8 coverage |
| Agent eval | `evals/run.ts` over `InMemoryTransport`. CI runs the agent and the judge on OpenAI `gpt-4o`. When OpenAI is unavailable (a probe fails with 401, 403, 429 or 5xx, or gets no connection), the whole run moves to Claude: `claude-sonnet-5-5` as agent and `claude-haiku-5-5` as judge (ADR 0009). Locally, the agent and judge can run on open-weight models through Ollama (ADR 0005) |
| Hosting | Cloudflare Workers Free, deployed with `wrangler` (ADR 0007). AWS Lambda may be tried later as a learning exercise. |

## Key design decisions

**Money is held as integers (sen), never floats.** Statutory tables round in specific ways, and floating-point drift would break golden tests in ways that are hard to see. Inputs are accepted in RM with at most 2 decimal places at the tool boundary and converted once.

**One monthly salary input (ADR 0001).** v1 uses the same monthly salary for every statute. Overtime, commission, bonuses and arrears aren't supported, and the tool descriptions say so.

**Tables are data, chosen by effective date (ADR 0003).** CSVs are canonical. Each generated table carries `effectiveFrom`, `source` (title, URL, retrieval date) and its rows. The loader picks the newest table in effect for the pay period. Adding Budget 2027 rates is a new CSV, not a code change.

**`payPeriod` is optional and always echoed.** It defaults to the current month in `Asia/Kuala_Lumpur`, and every result states the pay period it used. Tests and evals always pass it, so they don't depend on the clock. A pay period before the earliest table is a validation error.

**Band lookups match on upper bounds.** Every lookup is stored as `(above, upTo]` and matched with `above < x <= upTo`, so wages with cents never fall into a gap. EPF, SOCSO and EIS use the wage as is. **MTD is the exception (ADR 0002):** P keeps its cents, but the tax band and the RM400 rebate are picked on P floored to whole ringgit, as LHDN's online calculator does.

**Rounding rules live with each table.** EPF: whole ringgit, each share rounded up separately. MTD: truncate intermediate values to 2 decimal places, then round the result up to the next 5 sen. SOCSO and EIS: exact table amounts, no rounding.

**Inputs that can't be derived from anything else.** `skbbkStatus` (covered by default, can only be opted out with PERKESO's approval, locals only), `socsoContributedBefore55` (true by default; false puts an employee aged 55 to 59 in the second category) and `eisPayableBefore57`. None can be worked out from age or date of birth.

**Every result carries citations and an explanation.** Each number comes with a `Citation { rule, tableRow?, source, effectiveFrom }`, and each result has a short `explanation` rendered from those citations, so the explanation can never disagree with the number. There's no separate `explain_calculation` tool: it would make the agent send the whole result back for a second round trip, which is one more way to fail the eval.

**Stateless, no storage.** Nothing is kept between calls. Over stdio there is no auth; the hosted endpoint needs an OAuth token, and the only things it stores are OAuth clients, grants and tokens, hashed, in Workers KV (ADR 0008).

**Hosted endpoint: no bodies in logs.** Salary and age are personal data under PDPA even when nothing is stored. The Worker logs only the tool name, status and latency, never request or response bodies, and it rate-limits per signed-in user. The README has a short privacy note saying so.

**A disclaimer in every response.** Each tool result has a short field: not tax advice, not verified by KWSP, PERKESO or LHDN, fixed salaries only.

## Tool contract (sketch)

| Tool | Key inputs | Output |
| --- | --- | --- |
| `calculate_epf` | `monthlySalary`, `age`, `citizenship`, `registeredWithEpfBefore1Aug1998?`, `payPeriod?` | employee and employer shares, citations, explanation |
| `calculate_socso_eis` | `monthlySalary`, `age`, `citizenship`, `skbbkStatus?` (default `covered`), `socsoContributedBefore55?` (default true; only matters from 55 to 59), `eisPayableBefore57?` (required from 57 to 59), `payPeriod?` | SOCSO, SKBBK and EIS shares, band, citations, explanation |
| `calculate_mtd` | `monthlySalary`, `epfEmployee` (from `calculate_epf`), `taxResident?` (default true; false = flat 30%), `taxCategory` (LHDN's 1, 2 or 3; required for residents), `children?`, `tp1Reliefs?`, `yearToDate?` (required from February: totals, or `same_salary_all_year`), `payPeriod?` | MTD amount, the formula's working (K1, K2, P, band), citations, explanation |
| `calculate_net_pay` | the inputs above, except `epfEmployee` (taken from the EPF result); `taxResident` is required for non-Malaysians | deductions, net pay, employer contributions and cost, the rules each calculation used, every citation, explanation |

Inputs and outputs are zod schemas, registered with `outputSchema` and returned as `structuredContent`, so a bad input gives the agent a clear validation error it can fix.

Resources: `payroll://tables/{kind}/{effectiveFrom}`, for example `payroll://tables/epf/2025-10-01`.

## Testing and quality gates

| Layer | Tool | Runs | Gate |
| --- | --- | --- | --- |
| Lint, format and types | Biome, `tsc --noEmit` | every PR | required |
| Generated tables up to date | `pnpm gen:tables:check` (fails on any changed, missing or stale generated file) | every PR | required |
| Golden unit tests | Vitest | every PR, Node 24 and 26 | required, 100% coverage of `src/` (except `src/entry/`) and `evals/` (except the `evals/run.ts` and `evals/compare.ts` entry points; their logic, `runCli` and `runCompareCli`, is tested) |
| MCP contract | Vitest plus `InMemoryTransport` client | every PR | required |
| Worker wiring | `pnpm smoke:worker`: runs the Worker under `wrangler dev` and checks `/health`, `tools/list` and the CORS preflight on the open `/mcp`, the 401 on `/mcp/auth`, the OAuth metadata, the sign-in rate limit and the per-IP limit on `/mcp` | every PR, and before each deploy | required |
| Agent eval | `evals/run.ts`, agent and judge `gpt-4o` (`OPENAI_API_KEY`), temperature 0 (ADR 0004) | same-repo PRs touching `src/`, `evals/`, or dependencies (Dependabot PRs skipped), and manual `workflow_dispatch` runs | required: Layer 1 >= 32/34 standard cases, every refusal case passes, Layer 2 mean >= 4.0/5.0, 0 hallucinated citations, 0 judge errors, 0 agent errors, all 6 seeded controls caught |
| Manual | MCP Inspector, Claude Desktop, Claude Code, and a manual eval run (`workflow_dispatch`) | before each tag | checklist |

**Eval cost and key exposure.** Evals spend API credits, and fork PRs can't see secrets. So the eval job runs only on same-repo PRs (`pull_request` event, never `pull_request_target`) and on manual `workflow_dispatch` runs. Fork PRs and Dependabot PRs run unit tests only. It uses `OPENAI_API_KEY` (`gpt-4o` for the agent and the judge, chosen over `gpt-4o-mini`, see ADR 0004; each run costs more than the mini model did) at temperature 0, runs cases with bounded concurrency (5) and hard `max_tokens` limits, is skipped on PRs when `src/`, `evals/`, and dependency lockfiles are unchanged, and the API key has a monthly spend limit.

## Release and infrastructure

Releases are tagged on GitHub. `.github/workflows/publish.yml` publishes each version tag to npm and the MCP Registry.

- **Versioning.** A new rate table is a minor version. So is any fix that changes a number, with a "results changed" note in the release notes, never a quiet patch. A schema change that breaks callers is a major version. Patch versions cover everything else.
- **Publishing.** Pushing a version tag (a bare number such as `0.2.0`, no `v` prefix) runs `publish.yml`. A `check` job with no publishing rights checks the tag equals the version in `package.json` and `server.json` and runs `pnpm check`. Only then does the `publish` job, which holds `id-token: write`, build and publish to npm through trusted publishing (OIDC, provenance is automatic), then to the MCP Registry with `mcp-publisher login github-oidc` (the download is checked against a pinned SHA-256). Actions are pinned to commit SHAs; Dependabot updates them. No npm token is stored. The first npm publish (0.2.0) was manual, because trusted publishing can only be configured on a package that already exists; 0.3.0 and later publish from CI. Publish runs on Node 24.
- **Registry identity.** `server.json` `name` and `package.json` `mcpName` are both `io.github.davidyapcc/malaysia-payroll-mcp`. A release bumps the version in four places: `package.json`, `src/version.ts` and both `version` fields in `server.json`. `test/server-json.test.ts` and `test/version.test.ts` fail if they drift, and the publish workflow checks the tag against `package.json` before running them. The Registry is still in preview and may reset, so don't treat the listing as permanent.
- **Distribution.** v1.0 ships over stdio only (`npx -y malaysia-payroll-mcp`). No MCPB bundle. v1.1 adds the Cloudflare Workers endpoint (ADR 0007), which works as an authless custom connector in claude.ai (paid plans) until ADR 0008, which adds OAuth with GitHub sign-in. ADR 0010 opens `/mcp` again and moves sign-in to `/mcp/auth`.
- **Dependencies.** Dependabot, weekly, minor and patch updates grouped into one PR. CI alone decides whether it merges. Dependabot PRs skip the eval job, because they can't read repo secrets, and a skipped job reports as passing.

## Open decisions

None for v1. Revisit Lambda after v1.1 if it's still useful as a learning exercise.
