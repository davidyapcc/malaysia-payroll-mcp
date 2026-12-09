// Run-level provider fallback for the agent eval: when the primary provider can't serve the run
// (spend limit, bad key, outage), the whole run moves to the fallback provider, agent and judge
// together, so a scorecard never mixes two models' answers or has one model grade another.
import {
  httpStatusOf,
  isUnavailableStatus,
  type LlmClient,
  type MessagesCreateParams,
  type MessagesResponseLike,
  type ProviderName,
  parseProviderName,
  type ResolvedProvider,
  resolveProvider,
} from "./providers.ts";

/** A client that remembers whether any call failed because its provider was unavailable. */
export interface TrackedClient extends LlmClient {
  readonly unavailableError: () => string | undefined;
}

export function trackAvailability(client: LlmClient): TrackedClient {
  let unavailableError: string | undefined;
  return {
    unavailableError: () => unavailableError,
    messages: {
      async create(params: MessagesCreateParams): Promise<MessagesResponseLike> {
        try {
          return await client.messages.create(params);
        } catch (error: unknown) {
          if (isUnavailableStatus(httpStatusOf(error))) {
            unavailableError ??= error instanceof Error ? error.message : String(error);
          }
          throw error;
        }
      },
    },
  };
}

/** Wraps both clients of a provider, sharing one tracker when agent and judge share a client. */
export function trackProvider(provider: ResolvedProvider): {
  readonly provider: ResolvedProvider;
  readonly unavailableError: () => string | undefined;
} {
  const client = trackAvailability(provider.client);
  const judgeClient =
    provider.judgeClient === provider.client ? client : trackAvailability(provider.judgeClient);
  return {
    provider: { ...provider, client, judgeClient },
    unavailableError: () => client.unavailableError() ?? judgeClient.unavailableError(),
  };
}

const PROBE_MAX_TOKENS = 16;

/**
 * Sends one tiny request to each of the provider's models. Returns why the provider is unavailable,
 * or undefined when both answered. Any other error (a bad model name, say) is a configuration bug,
 * so it is thrown rather than hidden behind the fallback.
 */
export async function probeProvider(provider: ResolvedProvider): Promise<string | undefined> {
  const targets: readonly { readonly client: LlmClient; readonly model: string }[] = [
    { client: provider.client, model: provider.agentModel },
    ...(provider.judgeClient !== provider.client || provider.judgeModel !== provider.agentModel
      ? [{ client: provider.judgeClient, model: provider.judgeModel }]
      : []),
  ];
  for (const { client, model } of targets) {
    try {
      await client.messages.create({
        model,
        max_tokens: PROBE_MAX_TOKENS,
        temperature: 0,
        system: "Reply with OK.",
        messages: [{ role: "user", content: "ping" }],
      });
    } catch (error: unknown) {
      if (!isUnavailableStatus(httpStatusOf(error))) throw error;
      return `${model}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return undefined;
}

/**
 * The fallback provider from EVAL_FALLBACK_PROVIDER, with EVAL_FALLBACK_AGENT_MODEL and
 * EVAL_FALLBACK_JUDGE_MODEL (each defaults to the provider's default model). Undefined when no
 * fallback is set, or when its API key is missing: the run then goes ahead without one.
 */
export function resolveFallbackProvider(
  env: NodeJS.ProcessEnv,
  fetchFn: typeof fetch = fetch,
  warn: (message: string) => void = console.warn,
): ResolvedProvider | undefined {
  const name: ProviderName | undefined = parseProviderName(
    env.EVAL_FALLBACK_PROVIDER,
    "EVAL_FALLBACK_PROVIDER",
  );
  if (name === undefined) return undefined;
  try {
    return resolveProvider(
      {
        ...env,
        EVAL_PROVIDER: name,
        EVAL_JUDGE_PROVIDER: name,
        EVAL_AGENT_MODEL: env.EVAL_FALLBACK_AGENT_MODEL ?? "",
        EVAL_JUDGE_MODEL: env.EVAL_FALLBACK_JUDGE_MODEL ?? "",
      },
      fetchFn,
    );
  } catch (error: unknown) {
    warn(
      `Fallback provider "${name}" is not available, so this run has no fallback: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

/** "provider/model", or "provider/agent-model + judge provider/judge-model" when they differ. */
export function describeProvider(provider: ResolvedProvider): string {
  const agent = `${provider.agentProvider}/${provider.agentModel}`;
  const judge = `${provider.judgeProvider}/${provider.judgeModel}`;
  return agent === judge ? agent : `${agent} (judge ${judge})`;
}
