// CLI entry point for running the two-layer agent eval suite (`pnpm eval`).
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAgentImplementation, resolveEvalAgent } from "./agents-sdk.ts";
import type { SeededControl } from "./controls.ts";
import {
  describeProvider,
  probeProvider,
  resolveFallbackProvider,
  trackProvider,
} from "./fallback.ts";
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

  let ran = primary;
  let scorecard: Scorecard;
  const unavailable = fallback === undefined ? undefined : await probeProvider(primary);
  if (fallback !== undefined && unavailable !== undefined) {
    ran = fallback;
    scorecard = await runOn(fallback, fallbackNote(primary, fallback, unavailable));
  } else {
    const tracked = trackProvider(primary);
    scorecard = await runOn(tracked.provider);
    const failedMidRun = tracked.unavailableError();
    const hadErrors = scorecard.agentErrors + scorecard.judgeErrors > 0;
    // Only an outage reruns the suite. A weak score on a healthy provider stays a failure, so the
    // fallback can't be used to shop for a model that passes.
    if (fallback !== undefined && hadErrors && failedMidRun !== undefined) {
      console.error(`Primary provider failed mid-run, rerunning on the fallback: ${failedMidRun}`);
      ran = fallback;
      scorecard = await runOn(fallback, fallbackNote(primary, fallback, failedMidRun));
    }
  }

  const { jsonPath, markdownPath } = writeScorecardFiles(
    scorecard,
    options.outDir,
    env.GITHUB_STEP_SUMMARY,
  );

  console.log(`Agent: ${ran.agentProvider}/${ran.agentModel} (${agentImpl})`);
  console.log(`Judge: ${ran.judgeProvider}/${ran.judgeModel}`);
  console.log(renderScorecardMarkdown(scorecard));
  console.log(`Scorecard written to ${jsonPath} and ${markdownPath}`);

  if (!scorecard.isGatePassed) {
    console.error("Eval gate failed:");
    for (const reason of scorecard.gateFailures) {
      console.error(`  - ${reason}`);
    }
    return 1;
  }
  return 0;
}

function withAgent(agent: EvalAgent | undefined): { readonly agent?: EvalAgent } {
  return agent !== undefined ? { agent } : {};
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
