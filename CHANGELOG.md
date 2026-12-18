# Changelog

Versioning rules are in [docs/architecture.md](docs/architecture.md#release-and-infrastructure).

## 0.4.2 (2026-12-18)

No tool results changed: every number the server returns is the same as in 0.4.1. The npm package changes only in the rule text of `calculate_epf` and `calculate_mtd` (below); the rest of this release is the hosted endpoint and the agent eval.

### Changed

- The remote endpoint's `/mcp` needs no sign-in again. It's rate-limited per IP, so directories that check the Registry's remote, and people without a GitHub account, can use it ([ADR 0010](docs/adr/0010-open-mcp-with-oauth-on-a-second-path.md)).
- GitHub sign-in moved to `/mcp/auth`: the same server behind OAuth 2.1, with a per-user limit (ADR 0008). If you connected to `/mcp` with sign-in, reconnect to `/mcp/auth` to keep using it, or carry on with `/mcp` without it.
- `calculate_epf` and `calculate_mtd` explain more, with no change to any number. EPF's rule now names the rates behind the band amounts (11% employee; employer 13% up to RM5,000, 12% above, for Part A; Parts C and E likewise) and which one the salary gets. A test checks them against every row of every schedule, and no rate is named for a salary of RM10 or less, where nothing is paid. MTD's rule lists the reliefs subtracted from P: individual, spouse, RM2,000 per child and TP1. Agents explaining the result can now cite these instead of stating them from memory.
- Agent eval: in CI, the Claude fallback runs the agent on `claude-sonnet-5-5` instead of Haiku 5.5, which kept inventing a Category 3 spouse relief. The judge stays on Haiku 5.5 (ADR 0009).
- Agent eval: a table whose first header cell alone names a party ("| Employee deductions | RM |", "| Deductions from the employee | RM |") counts its amounts as that party's, and "isn't tax or legal advice" counts as the disclaimer. Both came from correct Sonnet 5.5 answers.
- Agent eval: only a table's first row can title it. In a titled table, a row that starts with a party ("Employer EPF") is that party's, and a header that names both parties titles nothing.
- Agent eval: "Only local employees can opt out" no longer counts as affirming the opt-out for a foreign worker. "Only if PERKESO approves you can opt out" still does.
- Agent eval: a curly apostrophe ("isn’t allowed to opt out", "can’t opt out") reads the same as a straight one in the refusal and disclaimer checks.
- Agent eval: a PR that changes `.github/workflows/ci.yml` runs the eval too, since that file holds the eval's models and settings.
- Agent eval: a refusal that says the opt-out is "unavailable" or "not open to" someone, or that someone is "ineligible" to opt out, now counts as explaining it. Claude Haiku words it the first way on the fallback run. "Aren't" and the plural "opt-outs" count too.
- Agent eval: "isn't allowed to opt out" and "aren't permitted to opt out" no longer count as saying the opt-out is allowed. Only "not" was read as a negation before.
- Agent eval: a table cell under the Employee or Employer column that says only "not covered", "not applicable" or "not payable" counts as a zero share, so a table that marks EIS "not covered" for a foreign worker passes. The same words in a sentence do not count.
- Agent eval: the CI log prints the final answer of each case that failed Layer 1, in a collapsed group, so a grader fix can use the exact wording as a test fixture. It does this on a passing run too, since the gate allows two misses.

## 0.4.1 (2026-12-10)

No tool results changed, and the npm package's code is the same as in 0.4.0. This release only adds registry metadata.

### Added

- `server.json` lists a website (the README) and an icon (`assets/icon.png`, from `assets/icon.svg`), so MCP Registry listings and directories that mirror it can show them.

## 0.4.0 (2026-12-09)

**Results changed** for foreign workers, which is why this is a minor version (see [versioning](docs/architecture.md#release-and-infrastructure)).

### Fixed

- **SOCSO for foreign workers.** A foreign worker under 60 is now in the first category: the employer pays the first-category amount and the employee pays the invalidity share. They used to be put in the second category, with no employee share. Foreign workers joined the invalidity scheme on 1 July 2024 ([PERKESO](https://www.perkeso.gov.my/en/our-services/protection/foreign-worker.html)). At RM3,000 the result changes from employer RM36.90 / employee RM0.00 to employer RM51.65 / employee RM14.75; `calculate_net_pay` changes by the same amounts. Golden cases SOC-07, NP-04 and NP-05 are corrected.
- A negative amount now prints with one leading minus sign (`−RM105,172.80`). A net pay below zero, which happens when MTD catches up on tax not deducted earlier in the year, used to print as `RM-105,172.-80`.

### Added

- `socsoContributedBefore55` on `calculate_socso_eis` and `calculate_net_pay`: pass `false` for an employee aged 55 to 59 who first joined SOCSO at 55 or older, which puts them in the second category. It defaults to `true`, and the SOCSO rule text says so when it relied on the default.
- The MTD rule text now says when no schedule is loaded for the pay period's year (from January 2027 it uses the 2026 schedule), and the SKBBK rule text says when PERKESO's rate has risen past the loaded table (June 2028, June 2031).
- `pnpm smoke:worker` runs the Worker under `wrangler dev` and checks its wiring. CI runs it on every PR and before each deploy.

### Changed

- Publishing: lint and tests run in a job that can't ask for the npm publishing token, actions are pinned to commit SHAs, and the `mcp-publisher` download is checked against a pinned SHA-256.
- Internal: the eval's prose attribution moved to `evals/attribution.ts`, the unused `stop_reason` field is gone, and a few duplicated helpers are merged.

## 0.3.1 (2026-12-09)

No tool results changed: every number the server returns is the same as in 0.3.0. The npm package changes only in the `skbbkStatus` field description (below); the rest of this release is the hosted endpoint, CI and docs.

### Added

- A remote endpoint: the same server as a stateless Cloudflare Worker at `/mcp`, for the 2026-07-28 protocol revision and 2025-era clients, with a rate limit and logs that never hold request or response bodies ([ADR 0007](docs/adr/0007-remote-endpoint-on-cloudflare-workers.md)). `pnpm dev:worker` runs it locally and `pnpm deploy:worker` deploys it. CI bundles the Worker on every PR and deploys it on each version tag once Cloudflare secrets are set. Nothing changes for stdio users.
- OAuth 2.1 on the remote endpoint ([ADR 0008](docs/adr/0008-oauth-on-the-remote-endpoint.md)): the Worker is its own authorization server (`@cloudflare/workers-oauth-provider`), with Client ID Metadata Documents and dynamic registration, PKCE, audience-bound tokens, a consent page and GitHub sign-in. `/mcp` needs a token with the `payroll:calculate` scope, and the rate limit counts per user. The server keeps a user's GitHub ID and login, never their GitHub token.
- Agent eval: a run-level provider fallback (`EVAL_FALLBACK_PROVIDER`). CI falls back from OpenAI to Claude when OpenAI is unavailable, for the whole run (ADR 0009).
- Agent eval: the default Anthropic model is now `claude-haiku-5-5`, sent with `low` effort and thinking headroom (`EVAL_ANTHROPIC_EFFORT`).
- The remote endpoint is live at `https://malaysia-payroll-mcp.davidyapcc.workers.dev/mcp`, listed as a `remotes` entry in `server.json` for the MCP Registry.

### Changed

- The `skbbkStatus` field description now tells the agent to pass `opted_out` when the user says so and let the tool decide whether the opt-out is allowed. It used to state the rule, which led a model to send `covered` and answer from its own knowledge (ADR 0009).

## 0.3.0 (2026-11-22)

No tool results changed: every number the server returns is the same as in 0.2.0.

### Added

- A two-layer agent eval (`pnpm eval`, [ADR 0004](docs/adr/0004-two-layer-agent-eval.md)). Layer 1 checks tool choice, arguments and refusals with fixed rules. Layer 2 has an LLM judge score each answer, and 6 seeded bad answers check the judge every run. It gates pull requests that touch the server or the eval.
- Agent eval on local open-weight models through Ollama (`EVAL_PROVIDER=ollama`, `pnpm eval:local`), with no API key or cost ([ADR 0005](docs/adr/0005-local-models-in-the-agent-eval.md)).
- `EVAL_JUDGE_PROVIDER` to run the judge on a different provider from the agent, and `OPENAI_BASE_URL` for OpenAI-compatible endpoints.
- `pnpm eval:compare`: a model comparison, with repeated runs per model graded by one fixed judge and the hardware they ran on.
- A second eval agent built on the OpenAI Agents SDK (`EVAL_AGENT_IMPL=agents-sdk`), graded by the same checks and judge as the hand-rolled loop ([ADR 0006](docs/adr/0006-agents-sdk-eval-agent.md)).
- Publishing: each version tag publishes to npm with provenance through trusted publishing (no stored token) and lists the server on the [MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.davidyapcc/malaysia-payroll-mcp` (`server.json`).

### Changed

- Every tool description now asks the agent to include the result's disclaimer in its answer.
- The error for a foreign worker's SKBBK opt-out now tells the agent what to do next: tell the user the opt-out isn't available, and label any figures it gives as `skbbkStatus: covered`.
- Dependency and GitHub Actions updates. The new SDK packages are dev dependencies only, so installing the server pulls in nothing new.

## 0.2.0 (2026-11-01)

### Added

- `calculate_mtd`: MTD (PCB) income tax deduction with LHDN's formula and the working shown. Residents get standard reliefs only (individual, spouse, children, EPF, plus a TP1 total). Set `taxResident: false` for the flat 30% non-resident rate.
- `calculate_net_pay`: combines EPF, SOCSO, SKBBK, EIS and MTD into a payslip breakdown.
- LHDN's 2026 tax schedule as a rate table and a read-only resource (`payroll://tables/mtd/2026-01-01`).
- Install and usage instructions in the README, including client config.

### Changed

- `calculate_mtd` and `calculate_net_pay` now reject inputs that can't be true, with an error the caller can act on:
  - `epfEmployee` above `monthlySalary`
  - `yearToDate.epf` or `yearToDate.mtd` above `yearToDate.remuneration`
  - non-zero `yearToDate` figures in January
- Node 24 or later is now required.
- The docs now mark unbuilt work as planned.

## 0.1.0

First tagged version: `calculate_epf`, `calculate_socso_eis`, and the EPF, SOCSO, SKBBK and EIS rate tables as read-only resources. Results carry citations, an explanation and a disclaimer.
