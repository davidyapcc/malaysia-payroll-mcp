import { describe, expect, it, vi } from "vitest";
import {
  describeProvider,
  probeProvider,
  resolveFallbackProvider,
  trackAvailability,
  trackProvider,
} from "../../evals/fallback.js";
import {
  DEFAULT_ANTHROPIC_MODEL,
  type LlmClient,
  type MessagesCreateParams,
  ProviderHttpError,
  type ResolvedProvider,
} from "../../evals/providers.js";

const PARAMS: MessagesCreateParams = {
  model: "m",
  max_tokens: 8,
  temperature: 0,
  system: "s",
  messages: [{ role: "user", content: "hi" }],
};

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

describe("trackAvailability", () => {
  it("passes answers through and records nothing when calls succeed", async () => {
    const tracked = trackAvailability(clientThat());
    await expect(tracked.messages.create(PARAMS)).resolves.toEqual(OK);
    expect(tracked.unavailableError()).toBeUndefined();
  });

  it("records the first unavailable error and rethrows every error", async () => {
    let call = 0;
    const errors = [
      new ProviderHttpError("OpenAI", 429, "spend limit"),
      new ProviderHttpError("OpenAI", 503, "down"),
    ];
    const tracked = trackAvailability({
      messages: { create: async () => Promise.reject(errors[call++]) },
    });
    await expect(tracked.messages.create(PARAMS)).rejects.toThrow("spend limit");
    await expect(tracked.messages.create(PARAMS)).rejects.toThrow("down");
    expect(tracked.unavailableError()).toBe("OpenAI API error (429): spend limit");
  });

  it("ignores errors that don't mean the provider is unavailable", async () => {
    const tracked = trackAvailability(clientThat(new ProviderHttpError("OpenAI", 400, "bad")));
    await expect(tracked.messages.create(PARAMS)).rejects.toThrow("bad");
    const untyped = trackAvailability(clientThat(new Error("parse failure")));
    await expect(untyped.messages.create(PARAMS)).rejects.toThrow("parse failure");
    expect(tracked.unavailableError()).toBeUndefined();
    expect(untyped.unavailableError()).toBeUndefined();
  });

  it("describes a non-Error rejection with an HTTP status", async () => {
    const tracked = trackAvailability(clientThat({ status: 401 }));
    await expect(tracked.messages.create(PARAMS)).rejects.toEqual({ status: 401 });
    expect(tracked.unavailableError()).toBe("[object Object]");
  });
});

describe("trackProvider", () => {
  it("shares one tracker when the agent and judge share a client", async () => {
    const tracked = trackProvider(provider({ client: clientThat({ status: 429 }) }));
    expect(tracked.provider.judgeClient).toBe(tracked.provider.client);
    await expect(tracked.provider.client.messages.create(PARAMS)).rejects.toBeDefined();
    expect(tracked.unavailableError()).toBe("[object Object]");
  });

  it("tracks a separate judge client too", async () => {
    const judgeClient = clientThat(new ProviderHttpError("Anthropic", 529, "overloaded"));
    const tracked = trackProvider(provider({ judgeClient }));
    expect(tracked.provider.judgeClient).not.toBe(tracked.provider.client);
    await tracked.provider.client.messages.create(PARAMS);
    expect(tracked.unavailableError()).toBeUndefined();
    await expect(tracked.provider.judgeClient.messages.create(PARAMS)).rejects.toThrow();
    expect(tracked.unavailableError()).toBe("Anthropic API error (529): overloaded");
  });
});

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
