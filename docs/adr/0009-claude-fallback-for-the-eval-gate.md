# The eval gate falls back to Claude, a whole run at a time

Status: accepted, 2026-12-09.

The CI gate (ADR 0004) runs the agent and the judge on OpenAI `gpt-4o`. On 2026-12-09 the OpenAI project hit its spend limit, every call returned 429, and the required "Agent eval" check failed on a pull request that changed no agent behaviour. The repository now also holds an Anthropic key, so Claude backs OpenAI up.

## Decision

OpenAI stays the primary provider. `EVAL_FALLBACK_PROVIDER=anthropic` names the fallback, and `EVAL_FALLBACK_AGENT_MODEL` / `EVAL_FALLBACK_JUDGE_MODEL` pick its models (`claude-haiku-5-5` for both in CI).

The fallback replaces the whole run, never single calls:

1. **Probe.** Before the suite, one tiny request goes to each primary model. If it fails with 401, 403, 429 or 5xx, the suite runs on the fallback, agent and judge together.
2. **Mid-run outage.** If the primary passes the probe but the run ends with agent or judge errors and at least one call failed with one of those statuses, the suite runs again from the start on the fallback.
3. **Anything else stays a failure.** A low score on a healthy provider is not retried elsewhere, so the fallback can't be used to shop for a model that passes. A probe error with another status (a wrong model name, say) is a configuration bug and stops the run.

The scorecard's **Note** line says when a run used the fallback and why. A missing fallback key means the run has no fallback; it does not fail the run.

## Why whole runs

The gate compares one run's numbers with fixed thresholds. A run where some answers come from `gpt-4o` and others from Haiku, or where one model grades the other's answers, produces numbers that describe no model. Switching the whole run keeps every scorecard about one agent model and one judge model.

## Claude 5-family settings

- Haiku 5.5 rejects non-default `temperature`, so the Anthropic adapter sends none. Runs on Claude are less repeatable than on OpenAI at temperature 0.
- Adaptive thinking is on by default and counts against `max_tokens`. The adapter sends `output_config.effort` (`low` by default, `EVAL_ANTHROPIC_EFFORT` to change it, `off` for models without effort) and adds 4,096 tokens of headroom so thinking can't cut the answer short. Only generated tokens are billed.
- The default Anthropic model moves from `claude-haiku-4-5` to `claude-haiku-5-5`.

## Consequences

- Haiku 5.5 has not been through this eval yet. The thresholds were tuned on `gpt-4o`. If Haiku misses a seeded control as judge, the judge moves to `claude-sonnet-5-5` (about 20 times the price per token); if it fails the agent checks, that is a finding about the model, recorded here, and the thresholds stay.
- While the OpenAI spend limit is reached, every run uses Claude. The Anthropic key should have its own spend limit in the Claude Console.
- `EVAL_AGENT_IMPL=agents-sdk` has no Anthropic model, so the fallback applies to the default loop agent only.
