# malaysia-payroll-mcp

[![npm](https://img.shields.io/npm/v/malaysia-payroll-mcp)](https://www.npmjs.com/package/malaysia-payroll-mcp) [![CI](https://github.com/davidyapcc/malaysia-payroll-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/davidyapcc/malaysia-payroll-mcp/actions/workflows/ci.yml)

An MCP server that works out Malaysian statutory payroll deductions (EPF, SOCSO, SKBBK, EIS and MTD/PCB) for one employee's monthly salary, and cites the official rate table or rule behind every number.

**Status: released.** EPF, SOCSO, SKBBK, EIS, MTD, net pay and the 35-case two-layer agent eval are in. Each release is published to [npm](https://www.npmjs.com/package/malaysia-payroll-mcp) (with build provenance since 0.3.0) and listed on the [MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.davidyapcc/malaysia-payroll-mcp`. Changes are in the [changelog](CHANGELOG.md).

## Tools

| Tool | What it works out |
| --- | --- |
| `calculate_epf` | EPF employee and employer contributions, from the Third Schedule in effect |
| `calculate_socso_eis` | SOCSO, SKBBK (Lindung 24 Jam) and EIS contributions, from the PERKESO tables in effect |
| `calculate_mtd` | MTD (PCB) income tax deduction: LHDN's formula with the working shown for a tax resident, or the flat 30% for a non-resident (`taxResident: false`). Standard reliefs only (individual, spouse, children, EPF, plus a TP1 total) |
| `calculate_net_pay` | One month's payslip: every deduction above, net pay, and the employer's contributions and total cost. Runs the three calculators in one call and feeds the employee EPF into MTD |

Every result echoes the pay period it used (the current month in Malaysia if you don't pass one), and carries citations, an explanation rendered from them, and a disclaimer.

## Resources

Every rate table the tools read is also a read-only resource, as JSON with amounts in sen: `payroll://tables/{kind}/{effectiveFrom}`, where `kind` is `epf`, `socso`, `skbbk`, `eis` or `mtd` (LHDN's tax schedule). For example, `payroll://tables/epf/2025-10-01` is the EPF Third Schedule from 1 Oct 2025. `resources/list` shows them all, and the template completes both parts.

> Not tax advice, and not verified by KWSP, PERKESO or LHDN. Fixed monthly salaries only: overtime, commission, bonuses and arrears aren't supported, and neither is zakat.

## Install and use

The server runs locally over stdio. You need Node 24 or later; `npx` fetches the package from npm, so there is nothing to clone or build.

**Claude Code:**

```sh
claude mcp add malaysia-payroll -- npx -y malaysia-payroll-mcp
```

**Claude Desktop**, in `claude_desktop_config.json` (other MCP clients take the same command and arguments):

```json
{
  "mcpServers": {
    "malaysia-payroll": {
      "command": "npx",
      "args": ["-y", "malaysia-payroll-mcp"]
    }
  }
}
```

From 0.3.0 on, each version carries an npm [provenance attestation](https://docs.npmjs.com/generating-provenance-statements) (SLSA v1), shown on its npm page: it was built and published by this repository's `publish.yml` workflow, not from someone's machine. 0.2.0 was published by hand and has none.

**From source**, for development: clone the repository, run `pnpm install && pnpm build`, and point your client at `node /absolute/path/to/malaysia-payroll-mcp/dist/entry/stdio.js`.

### Example

Calling `calculate_epf` with these arguments:

```json
{ "monthlySalary": 5000, "age": 34, "citizenship": "malaysian", "payPeriod": "2026-10" }
```

returns the following (amounts in RM, output from a real run):

```json
{
  "payPeriod": "2026-10",
  "monthlySalary": 5000,
  "part": "A",
  "employee": 550,
  "employer": 650,
  "total": 1200,
  "citations": [
    {
      "item": "EPF",
      "employee": 550,
      "employer": 650,
      "rule": "Part A applies to Malaysians, permanent residents and non-Malaysians registered before 1 Aug 1998, under 60. Up to RM20,000 the schedule's band amounts apply: 11% employee, and 13% employer up to RM5,000 or 12% above it (this salary: 13%), each applied to the top of the band and rounded up to the next ringgit. Up to RM10, nothing is paid.",
      "tableRow": "Part A, RM4,980.01 to RM5,000.00",
      "source": {
        "title": "EPF Act 1991, Third Schedule (from 1 October 2025)",
        "url": "https://www.kwsp.gov.my/documents/d/guest/third_schedule_from_-1-october-2025",
        "retrieved": "2026-10-23"
      },
      "effectiveFrom": "2025-10-01"
    }
  ],
  "explanation": "EPF: employee RM550.00, employer RM650.00. Part A applies to Malaysians, permanent residents and non-Malaysians registered before 1 Aug 1998, under 60. Up to RM20,000 the schedule's band amounts apply: 11% employee, and 13% employer up to RM5,000 or 12% above it (this salary: 13%), each applied to the top of the band and rounded up to the next ringgit. Up to RM10, nothing is paid. Table row: Part A, RM4,980.01 to RM5,000.00. Source: EPF Act 1991, Third Schedule (from 1 October 2025), in effect from 2025-10-01.",
  "disclaimer": "Not tax or legal advice, and not verified by KWSP, PERKESO or LHDN. Fixed monthly salaries only: overtime, commission, bonuses and arrears are not supported. Check results against the cited source."
}
```

## Agent eval results

The eval checks whether a real model uses the tools correctly: picks the right one, passes the right arguments, asks when information is missing, refuses what isn't supported, and doesn't invent figures or citations ([ADR 0004](docs/adr/0004-two-layer-agent-eval.md)). CI runs it on `gpt-4o` for pull requests that change the server or the eval.

A [model comparison from 2026-11-21](docs/benchmarks/2026-11-21/README.md), with `gpt-4o` as judge:

| Agent | Layer 1 pass | Rubric /5 | Seeded bad answers caught by the judge |
| --- | --- | --- | --- |
| `gpt-4o-mini` | 82.35% | 5.00 | 6/6 |
| Qwen3-14B (local, Ollama) | 26.47% | 4.37 | 6/6 |
| Qwen3-8B (local, Ollama) | 14.71% | 3.92 | 6/6 |
| Llama-3.1-8B (local, Ollama) | 0% | 3.96 | 6/6 |

"Layer 1 pass" is the share of the 34 standard cases that pass every deterministic check. The CI gate's Layer 1 bar is 32 of those 34 plus the one must-pass case, and none of these agents passed the gate.

Swapping the judge for a local Qwen3-14B caught 0 of the 6 seeded bad answers, while its scores looked better than `gpt-4o`'s. That's why the judge is checked on every run.

## Docs

- [Architecture](docs/architecture.md): structure, stack and key decisions
- [Glossary](CONTEXT.md): the domain terms used in code and docs
- [Decision records](docs/adr/)
- [Official sources](docs/sources.md), with effective and retrieval dates
- [Golden test cases](docs/golden-cases.md), worked by hand from those sources
- [Agent eval model comparisons](docs/benchmarks/)
- [Rate tables](docs/data/) as CSV, the source of truth for every lookup

## Remote endpoint

The server also runs as a remote MCP endpoint on a Cloudflare Worker, for clients that can't start a local process, such as custom connectors in claude.ai or ChatGPT ([ADR 0007](docs/adr/0007-remote-endpoint-on-cloudflare-workers.md)). It serves `/mcp` over stateless HTTP to clients on the 2026-07-28 protocol revision and to 2025-era clients.

**Live:** `https://malaysia-payroll-mcp.davidyapcc.workers.dev/mcp`, free, with no sign-in.

- **claude.ai:** Settings, then Connectors, then **Add custom connector**, with that URL.
- **Claude Code:** `claude mcp add --transport http malaysia-payroll https://malaysia-payroll-mcp.davidyapcc.workers.dev/mcp`

`/mcp` is rate-limited per IP. It runs on Cloudflare's Free plan, so the whole Worker stops answering for the day after 100,000 requests. For heavy use, install the npm package instead.

**With sign-in:** `https://malaysia-payroll-mcp.davidyapcc.workers.dev/mcp/auth` is the same server behind OAuth 2.1 ([ADR 0008](docs/adr/0008-oauth-on-the-remote-endpoint.md), [ADR 0010](docs/adr/0010-open-mcp-with-oauth-on-a-second-path.md)). Your MCP client finds the authorization server from the `401` it gets, registers itself (a Client ID Metadata Document, or dynamic registration), and opens a consent page; you sign in with GitHub. The token is bound to `/mcp/auth`, and each user gets their own rate limit instead of sharing one per IP. In Claude Code, add that URL the same way, then run `/mcp` to sign in.

**Privacy:** nothing you send is stored, request and response bodies are never logged (only the tool name, status and latency), and if you sign in on `/mcp/auth`, the server keeps your GitHub user ID and login, never your GitHub token.

To run your own:

1. For `/mcp/auth`, create a GitHub OAuth App (github.com/settings/developers) with the callback URL `<your Worker URL>/callback`, and set its ID and secret as the Worker secrets `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`. Without them, `/mcp` still works and `/mcp/auth` accepts no one.
2. Deploy: `pnpm exec wrangler login`, then `pnpm deploy:worker`. Wrangler creates the KV namespace for OAuth on the first deploy.

Locally, copy `.dev.vars.example` to `.dev.vars` with a second OAuth App whose callback is `http://localhost:8787/callback`, and run `pnpm dev:worker`.

Each version tag deploys it from CI (`.github/workflows/deploy-worker.yml`), so the hosted server and the npm package serve the same code, once the repository has the secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, plus `OAUTH_GITHUB_CLIENT_ID` and `OAUTH_GITHUB_CLIENT_SECRET` for sign-in.

## Development

Needs Node 24 or later and pnpm (the version is pinned in `package.json`).

```sh
pnpm install
pnpm check          # generated tables, Biome lint and format check, tsc, Vitest
pnpm gen:tables     # regenerate src/tables/generated/ after editing docs/data/
pnpm test:coverage  # tests with v8 coverage
pnpm eval           # run 35-case two-layer agent eval (requires ANTHROPIC_API_KEY or OPENAI_API_KEY)
pnpm eval:local     # same eval on a local model through Ollama, free (needs Ollama running)
pnpm eval:compare   # model comparison: several models over repeated runs (see below)
pnpm build          # compile to dist/
```

To change a rate, edit or add a CSV in `docs/data/` (with its entry in `docs/data/sources.json`), run `pnpm gen:tables` and commit both. Never edit `src/tables/generated/` by hand: CI rejects it ([ADR 0003](docs/adr/0003-csv-rate-tables-are-canonical.md)).

`pnpm eval` loads `.env` automatically if present and writes `evals/results/scorecard.json` and `evals/results/scorecard.md`:
- Set `ANTHROPIC_API_KEY` to run with Claude (`claude-haiku-5-5` by default, at `low` effort; set `EVAL_ANTHROPIC_EFFORT` to change it).
- Or set `OPENAI_API_KEY` to run with OpenAI (`gpt-4o-mini` by default; override provider with `EVAL_PROVIDER=openai|anthropic|ollama` and models with `EVAL_AGENT_MODEL` / `EVAL_JUDGE_MODEL`).
- Or set `EVAL_PROVIDER=ollama` to run on a local open-weight model with [Ollama](https://ollama.com), with no key and no cost (`qwen3:8b` by default; `OLLAMA_BASE_URL` defaults to `http://localhost:11434/v1`). Pull the model first, for example `ollama pull qwen3:8b`.
- With Ollama, `<think>...</think>` reasoning that some models write into their answer is removed before grading.
- `EVAL_JUDGE_PROVIDER` runs the judge on a different provider from the agent, for example a local agent graded by `gpt-4o` ([ADR 0005](docs/adr/0005-local-models-in-the-agent-eval.md)).
- `EVAL_FALLBACK_PROVIDER` (with `EVAL_FALLBACK_AGENT_MODEL` and `EVAL_FALLBACK_JUDGE_MODEL`) names a provider that takes over the whole run when the primary is unavailable: a spend or rate limit, a bad key or an outage. CI runs on OpenAI `gpt-4o` and falls back to Claude `claude-haiku-5-5`. The scorecard says when a run used the fallback ([ADR 0009](docs/adr/0009-claude-fallback-for-the-eval-gate.md)).

### Agent implementations

`EVAL_AGENT_IMPL` picks the agent under test: `loop` (default) is the hand-rolled tool loop in `evals/runner.ts`; `agents-sdk` is the same agent built on the [OpenAI Agents SDK](https://openai.github.io/openai-agents-js/), which discovers and calls this server's tools through its MCP support. It runs on `openai` or `ollama`, and is graded by the same checks and judge ([ADR 0006](docs/adr/0006-agents-sdk-eval-agent.md)).

```sh
EVAL_PROVIDER=ollama EVAL_AGENT_IMPL=agents-sdk pnpm eval
```

### Comparing models

`pnpm eval:compare` runs the whole suite `EVAL_COMPARE_RUNS` times (default 3) for each model in `EVAL_COMPARE_MODELS`, grades every model with the one judge named by `EVAL_JUDGE_MODEL` (required, so rows are comparable), and writes `evals/results/comparison-<time>.md` and `.json`: gate passes, Layer 1 pass rate (mean, min and max across runs), must-pass failures, rubric mean over the cases the judge scored, hallucinated citations, agent and judge errors, seeded controls caught, case latency, minutes per run, and the machine's hardware. It reports and never fails on the gate.

```sh
# Local agents graded by gpt-4o
EVAL_PROVIDER=ollama EVAL_JUDGE_PROVIDER=openai EVAL_JUDGE_MODEL=gpt-4o \
  EVAL_COMPARE_MODELS="qwen3:8b,llama3.1:8b,qwen3:14b" pnpm eval:compare
# Everything local and free
EVAL_PROVIDER=ollama EVAL_JUDGE_MODEL=qwen3:14b EVAL_COMPARE_MODELS="qwen3:8b,llama3.1:8b" pnpm eval:compare
# The Agents SDK agent in place of the hand-rolled loop
EVAL_PROVIDER=ollama EVAL_AGENT_IMPL=agents-sdk EVAL_JUDGE_MODEL=qwen3:14b EVAL_COMPARE_MODELS="qwen3:8b" pnpm eval:compare
```

## Releasing

Bump `version` in `package.json`, `server.json` (both places) and `src/version.ts`, update the changelog, merge, then push a tag with the bare version number (for example `git tag 0.3.0 && git push origin 0.3.0`). `.github/workflows/publish.yml` checks the versions match, runs `pnpm check`, publishes to npm through [trusted publishing](https://docs.npmjs.com/trusted-publishers) (with provenance, no stored token) and lists the version on the [MCP Registry](https://registry.modelcontextprotocol.io) under `io.github.davidyapcc/malaysia-payroll-mcp`. Then create a GitHub release for the tag from its changelog entry; if any number changed, the release notes say "results changed" (see [Versioning](docs/architecture.md)).

## Licence

[MIT](LICENSE)
