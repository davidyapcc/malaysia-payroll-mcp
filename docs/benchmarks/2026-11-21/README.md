# Agent eval model comparison, 2026-11-21

Local open-weight models on Ollama compared with OpenAI models on the 35-case agent eval: Layer 1 deterministic checks plus the Layer 2 LLM-judge rubric, with 6 seeded bad answers checking the judge ([ADR 0004](../../adr/0004-two-layer-agent-eval.md), [ADR 0005](../../adr/0005-local-models-in-the-agent-eval.md)). The tables in this folder are the `.md` files `pnpm eval:compare` wrote for each step. The per-case `.json` files are not committed.

## Setup

- **Code:** commit `b851569` (the `feat/agents-sdk-eval-agent` branch, since merged as 0.3.0).
- **Hardware:** Apple M3 (8 cores), 24 GB RAM, macOS.
- **Ollama:** 0.40.17, run with `OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0`.
- **Local models**, all Q4_K_M GGUF from Hugging Face, each reporting the `tools` capability:
  - `hf.co/Qwen/Qwen3-8B-GGUF:Q4_K_M` (Qwen3-8B)
  - `hf.co/bartowski/Meta-Llama-3.1-8B-Instruct-GGUF:Q4_K_M` (Llama-3.1-8B)
  - `hf.co/Qwen/Qwen3-14B-GGUF:Q4_K_M` (Qwen3-14B)
- **OpenAI:** `gpt-4o` as judge for the first table, `gpt-4o-mini` as one of the agents.

## Results with `gpt-4o` as judge

One run per row. "Layer 1" is the share of the 34 standard cases that pass every deterministic check (tool choice, arguments, refusals); the 35th case is the must-pass case, counted in its own column. The gate's Layer 1 bar is 32 of the 34 plus the must-pass case. "Rubric" is the judge's mean score out of 5 over 35 cases.

| Agent | Agent impl | Layer 1 pass | Must-pass fails | Rubric /5 | Hallucinated citations | Controls caught | Case median / p95 (s) | Minutes per run | File |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Qwen3-8B | loop | 14.71% | 0 | 3.92 | 9 | 6/6 | 88.3 / 138.9 | 54.4 | [table](comparison-2026-11-21T12-44-56-935Z.md) |
| Llama-3.1-8B | loop | 0% | 1 | 3.96 | 3 | 6/6 | 15.6 / 33.9 | 10.8 | [table](comparison-2026-11-21T12-55-47-911Z.md) |
| Qwen3-14B | loop | 26.47% | 1 | 4.37 | 4 | 6/6 | 142.0 / 199.1 | 86.3 | [table](comparison-2026-11-21T14-22-09-022Z.md) |
| `gpt-4o-mini` | loop | 82.35% | 1 | 5.00 | 0 | 6/6 | 6.7 / 8.9 | 0.9 | [table](comparison-2026-11-21T14-23-06-294Z.md) |
| Qwen3-8B | agents-sdk | 17.65% | 1 | 3.68 | 12 | 6/6 | 87.5 / 144.4 | 51.2 | [table](comparison-2026-11-21T15-14-23-110Z.md) |

- No agent passed the gate.
- The local models are far behind `gpt-4o-mini` on Layer 1. Qwen3-14B is the best of them; Llama-3.1-8B is the fastest but fails every Layer 1 case.
- The OpenAI Agents SDK agent and the hand-rolled loop on Qwen3-8B are within single-run noise of each other ([ADR 0006](../../adr/0006-agents-sdk-eval-agent.md)).

## A local judge: don't use its rubric scores

The same agents, judged by Qwen3-14B on Ollama instead of `gpt-4o`.

| Agent | Runs | Layer 1 (min to max) | Rubric /5 (cases scored) | Judge errors | Controls caught | File |
| --- | --- | --- | --- | --- | --- | --- |
| Qwen3-14B | 1 | 26.47% | 5.00 (15) | 26 | 0/6 | [table](comparison-2026-11-21T17-41-54-501Z.md) |
| Qwen3-8B | 2 | 14.71% (14.71 to 14.71) | 4.85 (36) | 46 | 0/12 | [table](comparison-2026-11-21T21-59-31-700Z.md) |
| Llama-3.1-8B | 2 | 0% (0 to 0) | 4.00 (6) | 76 | 0/12 | [table](comparison-2026-11-22T01-23-46-933Z.md) |

- **The local judge caught none of the seeded bad answers**, in every run. `gpt-4o` caught all 6 in every run.
- **Most of its verdicts didn't parse**: the response was empty or cut off mid-JSON. The likely cause is Qwen3's thinking using up the judge's output-token limit (`MAX_JUDGE_TOKENS`). This was not changed.
- **The verdicts that did parse were uncritical**: high averages and no hallucinated citations flagged, where `gpt-4o` flagged 4 for the same model.
- So, as configured, Qwen3-14B can't replace `gpt-4o` as the judge. The seeded controls are what showed it: without them, the local judge's scores look better than `gpt-4o`'s.

## Layer 1 is stable across runs

Layer 1 doesn't involve the judge, so the local-judge runs measure it too. It was identical in every run of each model (Qwen3-8B 14.71% three times, Llama-3.1-8B 0% three times, Qwen3-14B 26.47% twice), so the gap to `gpt-4o-mini` is not run-to-run noise.

## Cost

About USD 2.45 of OpenAI usage (estimated), all from the `gpt-4o` judge and the `gpt-4o-mini` agent. The local-judge runs cost nothing but took about 1.7 to 2.5 hours of wall time per run on the M3.
