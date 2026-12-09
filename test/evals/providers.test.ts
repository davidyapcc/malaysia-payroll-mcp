import { describe, expect, it } from "vitest";
import {
  ANTHROPIC_THINKING_HEADROOM_TOKENS,
  createAnthropicClient,
  createOllamaClient,
  createOpenAiClient,
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_OLLAMA_BASE_URL,
  DEFAULT_OLLAMA_MODEL,
  DEFAULT_OPENAI_MODEL,
  httpStatusOf,
  isUnavailableStatus,
  ProviderHttpError,
  parseAnthropicEffort,
  resolveProvider,
  stripReasoning,
} from "../../evals/providers.js";

function captureFetch(reply: unknown): {
  readonly fetchFn: typeof fetch;
  readonly calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[];
} {
  const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] =
    [];
  const fetchFn: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return new Response(JSON.stringify(reply), { status: 200 });
  };
  return { fetchFn, calls };
}

const TEXT_REPLY = { choices: [{ finish_reason: "stop", message: { content: "ok" } }] };
const BASIC_PARAMS = {
  model: "m",
  max_tokens: 64,
  temperature: 0,
  system: "s",
  messages: [{ role: "user" as const, content: "hi" }],
};

import { parseConcurrency } from "../../evals/runner.js";

describe("Providers and concurrency validation", () => {
  it("validates EVAL_PROVIDER, API keys and EVAL_CONCURRENCY strictly", () => {
    expect(() => resolveProvider({ EVAL_PROVIDER: "typo" })).toThrow(
      'Invalid EVAL_PROVIDER "typo": expected "anthropic", "openai", "ollama".',
    );
    expect(() => resolveProvider({ EVAL_PROVIDER: "ollama", EVAL_JUDGE_PROVIDER: "x" })).toThrow(
      'Invalid EVAL_JUDGE_PROVIDER "x"',
    );
    expect(() => resolveProvider({})).toThrow(
      'Missing API key: set ANTHROPIC_API_KEY or OPENAI_API_KEY, or set EVAL_PROVIDER="ollama".',
    );
    expect(() => resolveProvider({ EVAL_PROVIDER: "anthropic" })).toThrow(
      'Provider "anthropic" is selected, but ANTHROPIC_API_KEY is not set.',
    );
    expect(() => resolveProvider({ EVAL_PROVIDER: "openai" })).toThrow(
      'Provider "openai" is selected, but OPENAI_API_KEY is not set.',
    );
    expect(() =>
      resolveProvider({ EVAL_PROVIDER: "ollama", EVAL_JUDGE_PROVIDER: "openai" }),
    ).toThrow('Provider "openai" is selected, but OPENAI_API_KEY is not set.');

    const anthropicProvider = resolveProvider({ ANTHROPIC_API_KEY: "sk-ant-test" });
    expect(anthropicProvider.agentModel).toBe(DEFAULT_ANTHROPIC_MODEL);

    const openAiProvider = resolveProvider({ OPENAI_API_KEY: "sk-proj-test" });
    expect(openAiProvider.agentModel).toBe(DEFAULT_OPENAI_MODEL);

    const explicitOpenAi = resolveProvider({
      EVAL_PROVIDER: "openai",
      ANTHROPIC_API_KEY: "sk-ant-test",
      OPENAI_API_KEY: "sk-proj-test",
      EVAL_AGENT_MODEL: "gpt-4o",
      EVAL_JUDGE_MODEL: "gpt-4o",
    });
    expect(explicitOpenAi.agentModel).toBe("gpt-4o");
    expect(explicitOpenAi.judgeModel).toBe("gpt-4o");

    expect(parseConcurrency(undefined)).toBe(5);
    expect(parseConcurrency(" ", 1)).toBe(1);
    expect(parseConcurrency("2", 1)).toBe(2);
    expect(parseConcurrency("3")).toBe(3);
    expect(() => parseConcurrency("abc")).toThrow('Invalid EVAL_CONCURRENCY "abc"');
    expect(() => parseConcurrency("0")).toThrow('Invalid EVAL_CONCURRENCY "0"');
    expect(() => createOpenAiClient("   ")).toThrow("OPENAI_API_KEY must be a non-empty string.");
  });

  it("dispatches tool-use request and maps OpenAI tool_calls response", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const mockFetch: typeof fetch = async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                content: "Calling tool...",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: {
                      name: "calculate_epf",
                      arguments: JSON.stringify({
                        monthlySalary: 3000,
                        age: 30,
                        citizenship: "malaysian",
                        payPeriod: "2026-11",
                      }),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    };

    const client = createOpenAiClient("sk-test-openai", mockFetch);
    const first = await client.messages.create({
      model: "gpt-4o-mini",
      max_tokens: 512,
      temperature: 0,
      system: "sys",
      tools: [
        {
          name: "calculate_epf",
          description: "desc",
          input_schema: { type: "object", properties: {} },
        },
      ],
      messages: [{ role: "user", content: "hi" }],
    });

    expect(first.stop_reason).toBe("tool_use");
    expect(first.content[1]).toMatchObject({
      type: "tool_use",
      id: "call_1",
      name: "calculate_epf",
      input: { monthlySalary: 3000, age: 30, citizenship: "malaysian", payPeriod: "2026-11" },
    });
    expect(capturedBody?.model).toBe("gpt-4o-mini");
    expect(capturedBody?.parallel_tool_calls).toBe(false);
  });

  it("serializes multi-turn assistant messages and tool results to OpenAI format", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const mockFetch: typeof fetch = async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: "Employee RM330.00, Employer RM390.00, Total RM720.00.",
              },
            },
          ],
        }),
        { status: 200 },
      );
    };

    const client = createOpenAiClient("sk-test-openai", mockFetch);
    const second = await client.messages.create({
      model: "gpt-4o-mini",
      max_tokens: 512,
      temperature: 0,
      system: "sys",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Thinking..." },
            { type: "tool_use", id: "call_1", name: "calculate_epf" },
          ] as never,
        },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "call_2", name: "calculate_epf" }] as never,
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Just text" }] as never,
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "call_1", content: "{}" }],
        },
      ],
    });

    expect(second.stop_reason).toBe("end_turn");
    expect(second.content[0]).toEqual({
      type: "text",
      text: "Employee RM330.00, Employer RM390.00, Total RM720.00.",
    });
    expect(capturedBody?.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "Thinking...",
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "calculate_epf", arguments: "{}" } },
        ],
      },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_2", type: "function", function: { name: "calculate_epf", arguments: "{}" } },
        ],
      },
      { role: "assistant", content: "Just text" },
      { role: "tool", tool_call_id: "call_1", content: "{}" },
    ]);
  });

  it("surfaces OpenAI API HTTP errors", async () => {
    const errorClient = createOpenAiClient(
      "sk-test",
      async () => new Response("bad key", { status: 401 }),
    );
    await expect(
      errorClient.messages.create({
        model: "gpt-4o-mini",
        max_tokens: 10,
        temperature: 0,
        system: "s",
        messages: [{ role: "user", content: "hi" }],
      }),
    ).rejects.toThrow("OpenAI API error (401): bad key");
  });

  it("surfaces invalid OpenAI response shape errors", async () => {
    const badShapeClient = createOpenAiClient(
      "sk-test",
      async () => new Response(JSON.stringify({ choices: [] }), { status: 200 }),
    );
    await expect(
      badShapeClient.messages.create({
        model: "gpt-4o-mini",
        max_tokens: 10,
        temperature: 0,
        system: "s",
        messages: [{ role: "user", content: "hi" }],
      }),
    ).rejects.toThrow("Invalid OpenAI response shape");
  });

  it("surfaces malformed tool arguments JSON errors", async () => {
    const badArgsClient = createOpenAiClient(
      "sk-test",
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  tool_calls: [
                    { id: "c1", function: { name: "calculate_epf", arguments: "{not-json" } },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        ),
    );
    await expect(
      badArgsClient.messages.create({
        model: "gpt-4o-mini",
        max_tokens: 10,
        temperature: 0,
        system: "s",
        messages: [{ role: "user", content: "hi" }],
      }),
    ).rejects.toThrow(SyntaxError);
  });

  it("creates an Anthropic client adapter instance with default fetch", () => {
    const client = createAnthropicClient("sk-ant-test");
    expect(client.messages).toBeDefined();
    expect(typeof client.messages.create).toBe("function");
  });

  it("creates an Anthropic client adapter and dispatches messages.create", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          id: "msg_123",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "Anthropic response" }],
          model: "claude-haiku-5-5",
          stop_reason: "end_turn",
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    const client = createAnthropicClient("sk-ant-test", mockFetch);
    expect(client.messages).toBeDefined();
    const result = await client.messages.create({
      model: "claude-haiku-5-5",
      max_tokens: 10,
      temperature: 0,
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(result.stop_reason).toBe("end_turn");
    expect(result.content).toEqual([{ type: "text", text: "Anthropic response" }]);
  });

  it("marks the system prompt and the request for prompt caching", async () => {
    const { fetchFn, calls } = captureFetch({
      id: "msg_1",
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      model: "claude-haiku-5-5",
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    const client = createAnthropicClient("sk-ant-test", fetchFn);
    await client.messages.create({
      model: "claude-haiku-5-5",
      max_tokens: 10,
      temperature: 0,
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(calls[0]?.body.cache_control).toEqual({ type: "ephemeral" });
    expect(calls[0]?.body.system).toEqual([
      { type: "text", text: "sys", cache_control: { type: "ephemeral" } },
    ]);
  });

  it("resolves a free local Ollama provider without any API key", async () => {
    const { fetchFn, calls } = captureFetch(TEXT_REPLY);
    const provider = resolveProvider({ EVAL_PROVIDER: "Ollama" }, fetchFn);
    expect(provider.agentProvider).toBe("ollama");
    expect(provider.judgeProvider).toBe("ollama");
    expect(provider.agentModel).toBe(DEFAULT_OLLAMA_MODEL);
    expect(provider.judgeModel).toBe(DEFAULT_OLLAMA_MODEL);
    expect(provider.judgeClient).toBe(provider.client);

    await provider.client.messages.create(BASIC_PARAMS);
    expect(calls[0]?.url).toBe(`${DEFAULT_OLLAMA_BASE_URL}/chat/completions`);
    expect(calls[0]?.headers).not.toHaveProperty("Authorization");
    expect(calls[0]?.body.max_tokens).toBe(64);
    expect(calls[0]?.body).not.toHaveProperty("max_completion_tokens");
  });

  it("honours OLLAMA_BASE_URL and OPENAI_BASE_URL overrides", async () => {
    const { fetchFn, calls } = captureFetch(TEXT_REPLY);
    const ollama = resolveProvider(
      { EVAL_PROVIDER: "ollama", OLLAMA_BASE_URL: "http://gpu-box:11434/v1/" },
      fetchFn,
    );
    await ollama.client.messages.create(BASIC_PARAMS);
    const openai = resolveProvider(
      { OPENAI_API_KEY: "sk-test", OPENAI_BASE_URL: "https://proxy.example/v1" },
      fetchFn,
    );
    await openai.client.messages.create(BASIC_PARAMS);
    const openaiDefault = resolveProvider({ OPENAI_API_KEY: "sk-test" }, fetchFn);
    await openaiDefault.client.messages.create(BASIC_PARAMS);

    expect(calls.map((c) => c.url)).toEqual([
      "http://gpu-box:11434/v1/chat/completions",
      "https://proxy.example/v1/chat/completions",
      "https://api.openai.com/v1/chat/completions",
    ]);
    expect(calls[1]?.headers.Authorization).toBe("Bearer sk-test");
    expect(calls[1]?.body.max_completion_tokens).toBe(64);
    expect(() => createOllamaClient("  ")).toThrow("Base URL must be a non-empty string.");
    expect(createOllamaClient().messages).toBeDefined();
  });

  it("runs the judge on a separate provider when EVAL_JUDGE_PROVIDER is set", () => {
    const provider = resolveProvider({
      EVAL_PROVIDER: "ollama",
      EVAL_AGENT_MODEL: "llama3.1:8b",
      EVAL_JUDGE_PROVIDER: "openai",
      EVAL_JUDGE_MODEL: "gpt-4o",
      OPENAI_API_KEY: "sk-test",
    });
    expect(provider.agentProvider).toBe("ollama");
    expect(provider.judgeProvider).toBe("openai");
    expect(provider.agentModel).toBe("llama3.1:8b");
    expect(provider.judgeModel).toBe("gpt-4o");
    expect(provider.judgeClient).not.toBe(provider.client);

    const anthropicJudge = resolveProvider({
      EVAL_PROVIDER: "ollama",
      EVAL_JUDGE_PROVIDER: "anthropic",
      ANTHROPIC_API_KEY: "sk-ant-test",
    });
    expect(anthropicJudge.judgeModel).toBe(DEFAULT_ANTHROPIC_MODEL);
  });

  it("strips <think> reasoning from local model answers", async () => {
    expect(stripReasoning("<think>a\nb</think>\nAnswer")).toBe("Answer");
    expect(stripReasoning("<think>never closed")).toBe("");
    expect(stripReasoning("Plain")).toBe("Plain");

    const { fetchFn } = captureFetch({
      choices: [{ finish_reason: "stop", message: { content: "<think>hmm</think>" } }],
    });
    const result = await createOllamaClient(DEFAULT_OLLAMA_BASE_URL, fetchFn).messages.create(
      BASIC_PARAMS,
    );
    expect(result.content).toEqual([]);
  });

  it("leaves OpenAI answers as they are, <think> tags included", async () => {
    const { fetchFn } = captureFetch({
      choices: [{ finish_reason: "stop", message: { content: "<think>x</think> Answer" } }],
    });
    const result = await createOpenAiClient("sk-test", fetchFn).messages.create(BASIC_PARAMS);
    expect(result.content).toEqual([{ type: "text", text: "<think>x</think> Answer" }]);
  });

  it("labels Ollama HTTP errors with the provider name", async () => {
    const client = createOllamaClient(
      DEFAULT_OLLAMA_BASE_URL,
      async () => new Response("model not found", { status: 404 }),
    );
    await expect(client.messages.create(BASIC_PARAMS)).rejects.toThrow(
      "Ollama API error (404): model not found",
    );
  });
});

/** Anthropic-shaped fetch that records each request body. */
function captureAnthropicFetch(): {
  readonly fetchFn: typeof fetch;
  readonly bodies: Record<string, unknown>[];
} {
  const bodies: Record<string, unknown>[] = [];
  const fetchFn: typeof fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(
      JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        model: "claude-haiku-5-5",
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  return { fetchFn, bodies };
}

describe("Anthropic thinking and effort", () => {
  it("sends low effort, thinking headroom and no temperature by default", async () => {
    const { fetchFn, bodies } = captureAnthropicFetch();
    await createAnthropicClient("sk-ant", fetchFn).messages.create(BASIC_PARAMS);
    expect(bodies[0]).toMatchObject({
      max_tokens: BASIC_PARAMS.max_tokens + ANTHROPIC_THINKING_HEADROOM_TOKENS,
      output_config: { effort: "low" },
    });
    expect(bodies[0]).not.toHaveProperty("temperature");
    expect(bodies[0]).not.toHaveProperty("tools");
  });

  it("passes tools through when the agent sends them", async () => {
    const { fetchFn, bodies } = captureAnthropicFetch();
    const tool = { name: "t", description: "d", input_schema: { type: "object" as const } };
    await createAnthropicClient("sk-ant", fetchFn).messages.create({
      ...BASIC_PARAMS,
      tools: [tool],
    });
    expect(bodies[0]?.tools).toEqual([tool]);
  });

  it("sends neither effort nor headroom when effort is off", async () => {
    const { fetchFn, bodies } = captureAnthropicFetch();
    await createAnthropicClient("sk-ant", fetchFn, { effort: undefined }).messages.create(
      BASIC_PARAMS,
    );
    expect(bodies[0]?.max_tokens).toBe(BASIC_PARAMS.max_tokens);
    expect(bodies[0]).not.toHaveProperty("output_config");
  });

  it("takes the effort from EVAL_ANTHROPIC_EFFORT", async () => {
    const { fetchFn, bodies } = captureAnthropicFetch();
    const provider = resolveProvider(
      { ANTHROPIC_API_KEY: "sk-ant", EVAL_ANTHROPIC_EFFORT: "High" },
      fetchFn,
    );
    await provider.client.messages.create(BASIC_PARAMS);
    expect(bodies[0]?.output_config).toEqual({ effort: "high" });
  });

  it("parses EVAL_ANTHROPIC_EFFORT", () => {
    expect(parseAnthropicEffort(undefined)).toBe("low");
    expect(parseAnthropicEffort(" ")).toBe("low");
    expect(parseAnthropicEffort("off")).toBeUndefined();
    expect(parseAnthropicEffort("max")).toBe("max");
    expect(() => parseAnthropicEffort("extreme")).toThrow(
      'Invalid EVAL_ANTHROPIC_EFFORT "extreme": expected "low", "medium", "high", "xhigh", "max" or "off".',
    );
  });
});

describe("provider availability errors", () => {
  it("throws ProviderHttpError with the status from the OpenAI adapter", async () => {
    const fetchFn: typeof fetch = async () => new Response("quota", { status: 429 });
    const error = await createOpenAiClient("sk", fetchFn)
      .messages.create(BASIC_PARAMS)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderHttpError);
    expect(httpStatusOf(error)).toBe(429);
    expect((error as Error).message).toBe("OpenAI API error (429): quota");
  });

  it("reads the status from the Anthropic SDK's errors", async () => {
    const fetchFn: typeof fetch = async () =>
      new Response(JSON.stringify({ type: "error", error: { type: "authentication_error" } }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    const error = await createAnthropicClient("sk-ant", fetchFn)
      .messages.create(BASIC_PARAMS)
      .catch((e: unknown) => e);
    expect(httpStatusOf(error)).toBe(401);
  });

  it("finds no status on values without a numeric one", () => {
    expect(httpStatusOf(undefined)).toBeUndefined();
    expect(httpStatusOf(null)).toBeUndefined();
    expect(httpStatusOf("429")).toBeUndefined();
    expect(httpStatusOf(new Error("x"))).toBeUndefined();
    expect(httpStatusOf({ status: "429" })).toBeUndefined();
  });

  it("treats auth, spend or rate limits and outages as unavailable", () => {
    for (const status of [401, 403, 429, 500, 503, 529]) {
      expect(isUnavailableStatus(status)).toBe(true);
    }
    for (const status of [undefined, 400, 404, 413, 422]) {
      expect(isUnavailableStatus(status)).toBe(false);
    }
  });
});
