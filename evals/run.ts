// CLI entry point for running the two-layer agent eval suite (`pnpm eval`).
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAgentImplementation, resolveEvalAgent } from "./agents-sdk.ts";
import type { SeededControl } from "./controls.ts";
import { describeProvider, probeProvider, resolveFallbackProvider } from "./fallback.ts";
import type { EvalCase } from "./grading.ts";
import { type ResolvedProvider, resolveProvider } from "./providers.ts";
import {
  concurrencyFor,
  defaultServerModuleSpecifier,
  type EvalAgent,
  loadEvalCases,
  runEvalSuite,
  writeScorecardFiles,
} from "./runner.ts";
import { type GateThresholds, renderScorecardMarkdown, type Scorecard } from "./scorecard.ts";

/** How much of the provider's error the scorecard note keeps. */
const MAX_REASON_CHARS = 300;

export interface RunCliOptions {
  readonly evalCases?: readonly EvalCase[];
  readonly controls?: readonly SeededControl[];
  readonly fetchFn?: typeof fetch;
  readonly serverModuleSpecifier?: string;
  readonly outDir?: string;
  readonly thresholds?: GateThresholds;
}

export async function runCli(
  env: NodeJS.ProcessEnv = process.env,
  options: RunCliOptions = {},
): Promise<number> {
  const primary = resolveProvider(env, options.fetchFn);
  const fallback = resolveFallbackProvider(env, options.fetchFn);
  const agentImpl = parseAgentImplementation(env.EVAL_AGENT_IMPL);

  const runOn = (provider: ResolvedProvider, note?: string): Promise<Scorecard> =>
    runEvalSuite({
      evalCases: options.evalCases ?? loadEvalCases(),
      ...(options.controls !== undefined ? { controls: options.controls } : {}),
      llm: provider.client,
      judgeLlm: provider.judgeClient,
      ...withAgent(resolveEvalAgent(agentImpl, provider, env, options.fetchFn)),
      agentModel: provider.agentModel,
      judgeModel: provider.judgeModel,
      concurrency: concurrencyFor(env.EVAL_CONCURRENCY, provider),
      serverModuleSpecifier: options.serverModuleSpecifier ?? defaultServerModuleSpecifier(),
      ...(options.thresholds !== undefined ? { thresholds: options.thresholds } : {}),
      ...(note !== undefined ? { note } : {}),
    });

  const { ran, scorecard } = await runWithFallback(primary, fallback, runOn);

  const { jsonPath, markdownPath } = writeScorecardFiles(
    scorecard,
    options.outDir,
    env.GITHUB_STEP_SUMMARY,
  );

  console.log(`Agent: ${ran.agentProvider}/${ran.agentModel} (${agentImpl})`);
  console.log(`Judge: ${ran.judgeProvider}/${ran.judgeModel}`);
  console.log(renderScorecardMarkdown(scorecard));
  console.log(`Scorecard written to ${jsonPath} and ${markdownPath}`);
  // Printed on a passing run too: the gate allows a few Layer 1 misses, and those answers are wanted.
  for (const line of failedAnswerLines(scorecard)) console.log(line);

  if (!scorecard.isGatePassed) {
    console.error("Eval gate failed:");
    for (const reason of scorecard.gateFailures) {
      console.error(`  - ${reason}`);
    }
    return 1;
  }
  return 0;
}

/**
 * The final answer of every case that failed Layer 1, in a collapsed group of the Actions log. The
 * scorecard artifact has them too, but the log is easier to reach, and a grader fix needs the exact
 * wording as a test fixture. Eval prompts are synthetic, so the answers hold no personal data.
 */
export function failedAnswerLines(scorecard: Scorecard): string[] {
  const failed = scorecard.cases.filter((c) => !c.layer1.isPassed && c.agentError === null);
  if (failed.length === 0) return [];
  return [
    "::group::Final answers of the cases that failed Layer 1",
    ...failed.flatMap((c) => [`----- ${c.id} -----`, c.finalAnswer]),
    "::endgroup::",
  ];
}

function withAgent(agent: EvalAgent | undefined): { readonly agent?: EvalAgent } {
  return agent !== undefined ? { agent } : {};
}

/**
 * Runs the suite on the primary, or on the fallback when the primary is unavailable: before the
 * run, or after a run that ended with agent or judge errors. Only a failed probe moves the run. A
 * weak score, or errors on a primary that still answers its probe, stays a failure, so the fallback
 * can't be used to shop for a model that passes.
 */
async function runWithFallback(
  primary: ResolvedProvider,
  fallback: ResolvedProvider | undefined,
  runOn: (provider: ResolvedProvider, note?: string) => Promise<Scorecard>,
): Promise<{ readonly ran: ResolvedProvider; readonly scorecard: Scorecard }> {
  if (fallback === undefined) return { ran: primary, scorecard: await runOn(primary) };
  const onFallback = async (reason: string) => ({
    ran: fallback,
    scorecard: await runOn(fallback, fallbackNote(primary, fallback, reason)),
  });

  const unavailable = await probeProvider(primary);
  if (unavailable !== undefined) return onFallback(unavailable);

  const scorecard = await runOn(primary);
  const hadErrors = scorecard.agentErrors + scorecard.judgeErrors > 0;
  const failedMidRun = hadErrors ? await probeProvider(primary) : undefined;
  if (failedMidRun === undefined) return { ran: primary, scorecard };
  console.error(`Primary provider failed mid-run, rerunning on the fallback: ${failedMidRun}`);
  return onFallback(failedMidRun);
}

function fallbackNote(
  primary: ResolvedProvider,
  fallback: ResolvedProvider,
  reason: string,
): string {
  const oneLine = reason.replaceAll(/\s+/g, " ").slice(0, MAX_REASON_CHARS);
  return `Ran on the fallback ${describeProvider(fallback)} because the primary ${describeProvider(primary)} was unavailable: ${oneLine}`;
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const exitCode = await runCli();
  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
}
