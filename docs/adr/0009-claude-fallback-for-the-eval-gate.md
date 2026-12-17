# The eval gate falls back to Claude, a whole run at a time

Status: accepted, 2026-12-09. Updated 2026-12-17: the fallback agent moved to `claude-sonnet-5-5` (see the last section).

The CI gate (ADR 0004) runs the agent and the judge on OpenAI `gpt-4o`. On 2026-12-09 the OpenAI project hit its spend limit, every call returned 429, and the required "Agent eval" check failed on a pull request that changed no agent behaviour. The repository now also holds an Anthropic key, so Claude backs OpenAI up.

## Decision

OpenAI stays the primary provider. `EVAL_FALLBACK_PROVIDER=anthropic` names the fallback, and `EVAL_FALLBACK_AGENT_MODEL` / `EVAL_FALLBACK_JUDGE_MODEL` pick its models (in CI, `claude-sonnet-5-5` for the agent since 2026-12-17 and `claude-haiku-5-5` for the judge).

The fallback replaces the whole run, never single calls:

1. **Probe.** Before the suite, one tiny request goes to each primary model. If it fails with 401, 403, 429 or 5xx, or gets no connection at all, the suite runs on the fallback, agent and judge together.
2. **Mid-run outage.** If the primary passes the probe but the run ends with agent or judge errors, the probe runs again. Only if that second probe fails does the suite run again from the start on the fallback. Errors on a primary that still answers stay a failure. So does a short outage that is over by the end of the run: re-run the job.
3. **Anything else stays a failure.** A low score on a healthy provider is not retried elsewhere, so the fallback can't be used to shop for a model that passes. A probe error with another status (a wrong model name, say) is a configuration bug and stops the run.

The scorecard's **Note** line says when a run used the fallback and why. A missing fallback key means the run has no fallback; it does not fail the run.

## Why whole runs

The gate compares one run's numbers with fixed thresholds. A run where some answers come from `gpt-4o` and others from Haiku, or where one model grades the other's answers, produces numbers that describe no model. Switching the whole run keeps every scorecard about one agent model and one judge model.

## Claude 5-family settings

- Haiku 5.5 rejects non-default `temperature`, so the Anthropic adapter sends none. Runs on Claude are less repeatable than on OpenAI at temperature 0.
- Adaptive thinking is on by default and counts against `max_tokens`. The adapter sends `output_config.effort` (`low` by default, `EVAL_ANTHROPIC_EFFORT` to change it, `off` for models without effort) and adds 4,096 tokens of headroom so thinking can't cut the answer short. Only generated tokens are billed.
- The default Anthropic model moves from `claude-haiku-4-5` to `claude-haiku-5-5`.

## First live run (2026-12-09, Haiku 5.5 agent and judge, low effort)

The run went to the fallback because OpenAI returned 429. Results: Layer 1 30/34, rubric mean 4.62, 0 hallucinated citations, 0 agent or judge errors, all 6 seeded controls caught. As judge, Haiku 5.5 is good enough. The gate failed for two reasons, and neither one called for lowering a threshold:

- **Four correct answers failed Layer 1 (SOC-06, NP-02, NP-03, NP-04) because of the grader.** Haiku put the figures in Markdown tables with Employee and Employer columns. The party-attribution check read each line on its own, so a row like `| EPF | RM 550.00 | RM 650.00 |` named no party. The check now reads a table's party columns. A table with its columns swapped still fails. These answers are kept as test fixtures.
- **SOC-05 failed because Haiku answered from its own knowledge.** It knew foreign workers can't opt out of SKBBK, so it called the tool with `covered` instead of passing the user's `opted_out`. The explanation it gave was right, but the refusal came from the model, not the tool, and a model's own idea of a statutory rule is exactly what this eval guards against. The first fix told the agent, in the eval's system prompt, to pass the user's stated inputs as given. That was the wrong place (see "After review" below). The case stays strict.

## Second live run (same settings, with both fixes)

Layer 1 34/34 standard cases, rubric mean 4.58, all 6 controls caught, 0 errors. Two failures were left:

- **SOC-05 failed because of the grader.** Haiku now sent the opt-out, got the tool's refusal and explained it ("PERKESO doesn't allow foreign workers to opt out"). The judge scored it 5/5/5. The deterministic refusal check didn't know "doesn't allow" or "does not permit", so it now accepts them.
- **LHDN-EX2 failed because of the model, and that failure stands.** Haiku said Category 3 includes relief for a working spouse, and the tool says it doesn't. The judge flagged it as a hallucinated citation, which is what the gate is for.

## Third live run (same settings, with the refusal phrases)

The gate passed: Layer 1 34/34, the must-pass case passed, rubric mean 4.69, 0 hallucinated citations, all 6 controls caught, 0 errors.

**This pass is partly luck.** The only change since the second run was the refusal phrases, yet the LHDN-EX2 hallucination did not come back. Haiku 5.5 takes no fixed `temperature`, so the same code can fail one run and pass the next. A red run on the fallback must be read, not re-run until it turns green: re-running is the same model shopping the fallback rules forbid. If the flips keep happening, the option to try is a stronger fallback agent (`claude-sonnet-5-5`). That has not been tested.

## After review: the SOC-05 hint moved from the eval prompt to the server

The prompt line from the first run is gone. ADR 0004 says a high score should come from the server's tool descriptions and results, not from the eval telling the agent what the grader checks, and real clients never see the eval's prompt. The cause was in the server: the `skbbkStatus` field said foreign workers can't opt out, which told a careful model to send `covered`. The field now says to pass `opted_out` when the user says so, without judging whether the opt-out is allowed, because the tool checks that and returns an error. Every client gets this text. The run that checks it is the CI run on the commit that made the change, on whichever provider is up.

## Fourth live run (release PR #38, 2026-12-09)

Layer 1 31/34, rubric mean 4.71, 0 hallucinated citations, all 6 controls caught. Of the four failures, two came from grader gaps, now fixed:

- **EIS-01 and EIS-04:** the answers said "RM 5.90 from the employee and RM 5.90 from the employer". The nearest party word to the second amount was "employee", so the employer's share counted as missing. A clause now splits at "and" when each half has its own amount and its own party word, so each amount takes the party named in its half. A sentence like "both employee and employer pay RM 5.90" stays whole. So does "RM 14.75 and RM 22.15 are deducted from the employee": the first version of this fix split it and left RM 14.75 with no party, which failed a correct answer.
- **SOC-05:** "The opt-out is only available to local employees" now counts as explaining the refusal.

One failure was a real miss, and it stands. NP-05 never states the RM 161.90 employer contributions total; it gives only the RM 5,161.90 employer cost.

## Fallback agent moves to Sonnet (2026-12-17)

The OpenAI project hit its spend limit again, so every run on PRs #46 to #48 used the fallback. Across four runs, Haiku 5.5 as agent kept failing in a different way each time:

- Twice, a real hallucination failed the gate. On LHDN-EX2 it added "RM 6,000 relief for three children", which isn't in the tool output. On LHDN-EX3 it said Category 3 includes a working-spouse relief, which the tool output contradicts. That's the same error the second run above found, so it isn't a one-off.
- Layer 1 misses that turned out to be grader gaps ("unavailable", "not covered") were fixed in #47 and #48. The CI log now prints each failed answer so the next one can become a fixture.
- One miss was a real omission: NP-04/NP-05 left out the employer-contribution total.

So the passes above were luck, as "Third live run" warned. The user decided to move the fallback agent to `claude-sonnet-5-5`. The judge stays on Haiku 5.5: it caught every seeded control in every run, and the judge runs on every case and control, so it's the more expensive seat. Effort stays `low`. Thresholds don't change.

The first Sonnet run (PR #49) had 0 hallucinated citations and caught all 6 controls, but Layer 1 scored 29/34. All five misses were correct answers the grader misread. Four net-pay answers used one table per party, titled "| Employee deductions | RM |", and the grader only knew tables with Employee and Employer columns. One disclaimer said "isn't tax or legal advice". Both are fixed, and the answers are fixtures.

Sonnet did not end the random failures. PR #49 ran the eval six times on Sonnet: two runs passed, two failed on grader gaps (the first run above, and SOC-05's "Only local employees can opt out", now fixed), and two failed on a hallucination flag. On EPF-04 it explained that the employer pays 12%, "not 13%", above RM 5,000. On LHDN-EX2 it said the three children are claimed at RM 2,000 each, which is the same child relief Haiku added. Both statements are true, but no tool returns them, so the judge was right to flag them. The fix is for the tools to state these rules, not to loosen the gate.

A fallback run's agent now costs several times what it did. The fallback should still be rare: the OpenAI spend limit is what keeps sending runs to it.

## Consequences

- The thresholds were tuned on `gpt-4o`. If a later Haiku run misses a seeded control as judge, the judge moves to `claude-sonnet-5-5` (about 20 times the price per token). If Haiku fails the agent checks, that is a finding about the model, recorded here, and the thresholds stay. That's what happened, and the agent moved to Sonnet (see above).
- The new `skbbkStatus` description has not run on `gpt-4o` yet: the OpenAI project is at its spend limit.
- While the OpenAI spend limit is reached, every run uses Claude. The Anthropic key should have its own spend limit in the Claude Console.
- `EVAL_AGENT_IMPL=agents-sdk` has no Anthropic model, so the fallback applies to the default loop agent only.
