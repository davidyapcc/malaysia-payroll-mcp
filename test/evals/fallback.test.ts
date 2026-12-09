import { describe, expect, it, vi } from "vitest";
import { describeProvider, probeProvider, resolveFallbackProvider } from "../../evals/fallback.js";
import {
  DEFAULT_ANTHROPIC_MODEL,
  type LlmClient,
  ProviderHttpError,
  type ResolvedProvider,
} from "../../evals/providers.js";

const OK = { stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] };

/** A client that answers OK, or throws `error` on every call. */
function clientThat(error?: unknown, calls: string[] = []): LlmClient {
  return {
    messages: {
      create: async (params) => {
        calls.push(params.model);
        if (error !== undefined) throw error;
        return OK;
      },
    },
  };
}

function provider(overrides: Partial<ResolvedProvider> = {}): ResolvedProvider {
  const client = overrides.client ?? clientThat();
  return {
    client,
    judgeClient: client,
    agentProvider: "openai",
    judgeProvider: "openai",
    agentModel: "gpt-4o",
    judgeModel: "gpt-4o",
    ...overrides,
  };
}

describe("probeProvider", () => {
  it("probes the shared model once and reports nothing when it answers", async () => {
    const calls: string[] = [];
    await expect(probeProvider(provider({ client: clientThat(undefined, calls) }))).resolves.toBe(
      undefined,
    );
    expect(calls).toEqual(["gpt-4o"]);
  });

  it("probes the judge model too when it differs", async () => {
    const calls: string[] = [];
    const client = clientThat(undefined, calls);
    await probeProvider(provider({ client, judgeClient: client, judgeModel: "gpt-4o-mini" }));
    expect(calls).toEqual(["gpt-4o", "gpt-4o-mini"]);
  });

  it("probes a separate judge client on the same model", async () => {
    const calls: string[] = [];
    const judgeClient = clientThat(new ProviderHttpError("OpenAI", 401, "bad key"), calls);
    await expect(probeProvider(provider({ judgeClient }))).resolves.toBe(
      "gpt-4o: OpenAI API error (401): bad key",
    );
    expect(calls).toEqual(["gpt-4o"]);
  });

  it("reports why the provider is unavailable", async () => {
    await expect(probeProvider(provider({ client: clientThat({ status: 429 }) }))).resolves.toBe(
      "gpt-4o: [object Object]",
    );
  });

  it("treats a failed connection as unavailable", async () => {
    const refused = new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") });
    await expect(probeProvider(provider({ client: clientThat(refused) }))).resolves.toBe(
      "gpt-4o: fetch failed",
    );
  });

  it("throws a TypeError that isn't a failed connection", async () => {
    const bug = new TypeError("x is not a function");
    await expect(probeProvider(provider({ client: clientThat(bug) }))).rejects.toThrow(bug);
  });

  it("throws errors that point at a configuration bug instead of an outage", async () => {
    const client = clientThat(new ProviderHttpError("OpenAI", 404, "model not found"));
    await expect(probeProvider(provider({ client }))).rejects.toThrow("model not found");
  });
});

describe("resolveFallbackProvider", () => {
  it("returns undefined when no fallback is set", () => {
    expect(resolveFallbackProvider({ OPENAI_API_KEY: "sk" })).toBeUndefined();
    expect(resolveFallbackProvider({ EVAL_FALLBACK_PROVIDER: " " })).toBeUndefined();
  });

  it("rejects an unknown fallback provider", () => {
    expect(() => resolveFallbackProvider({ EVAL_FALLBACK_PROVIDER: "gemini" })).toThrow(
      'Invalid EVAL_FALLBACK_PROVIDER "gemini"',
    );
  });

  it("runs agent and judge on the fallback provider, ignoring the primary's models", () => {
    const fallback = resolveFallbackProvider({
      EVAL_PROVIDER: "openai",
      EVAL_JUDGE_PROVIDER: "openai",
      EVAL_AGENT_MODEL: "gpt-4o",
      EVAL_JUDGE_MODEL: "gpt-4o",
      OPENAI_API_KEY: "sk",
      ANTHROPIC_API_KEY: "sk-ant",
      EVAL_FALLBACK_PROVIDER: "anthropic",
    });
    expect(fallback?.agentProvider).toBe("anthropic");
    expect(fallback?.judgeProvider).toBe("anthropic");
    expect(fallback?.agentModel).toBe(DEFAULT_ANTHROPIC_MODEL);
    expect(fallback?.judgeModel).toBe(DEFAULT_ANTHROPIC_MODEL);
  });

  it("uses the fallback's own models when they are set", () => {
    const fallback = resolveFallbackProvider({
      ANTHROPIC_API_KEY: "sk-ant",
      EVAL_FALLBACK_PROVIDER: "anthropic",
      EVAL_FALLBACK_AGENT_MODEL: "claude-haiku-5-5",
      EVAL_FALLBACK_JUDGE_MODEL: "claude-sonnet-5-5",
    });
    expect(fallback?.agentModel).toBe("claude-haiku-5-5");
    expect(fallback?.judgeModel).toBe("claude-sonnet-5-5");
  });

  it("warns and goes on without a fallback when its key is missing", () => {
    const warn = vi.fn();
    expect(
      resolveFallbackProvider({ EVAL_FALLBACK_PROVIDER: "anthropic" }, fetch, warn),
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      'Fallback provider "anthropic" is not available, so this run has no fallback: Provider "anthropic" is selected, but ANTHROPIC_API_KEY is not set.',
    );
  });

  it("warns with a non-Error failure as text", () => {
    const warn = vi.fn();
    const env = new Proxy(
      { EVAL_FALLBACK_PROVIDER: "openai" },
      {
        ownKeys: () => {
          throw "env unreadable";
        },
      },
    );
    expect(resolveFallbackProvider(env, fetch, warn)).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      'Fallback provider "openai" is not available, so this run has no fallback: env unreadable',
    );
  });
});

describe("describeProvider", () => {
  it("names one provider/model when agent and judge match", () => {
    expect(describeProvider(provider())).toBe("openai/gpt-4o");
  });

  it("names the judge separately when it differs", () => {
    expect(describeProvider(provider({ judgeProvider: "anthropic", judgeModel: "x" }))).toBe(
      "openai/gpt-4o (judge anthropic/x)",
    );
  });
});
