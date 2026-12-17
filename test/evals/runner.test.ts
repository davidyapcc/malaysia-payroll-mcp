import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSeededControls, type SeededControl } from "../../evals/controls.js";
import type { CaseEvaluation, EvalCase } from "../../evals/grading.js";
import {
  createOpenAiClient,
  type LlmClient,
  type MessagesCreateParams,
  type MessagesResponseLike,
} from "../../evals/providers.js";
import { failedAnswerLines, runCli } from "../../evals/run.js";
import { loadEvalCases, runEvalSuite, writeScorecardFiles } from "../../evals/runner.js";
import { buildScorecard, DEFAULT_THRESHOLDS } from "../../evals/scorecard.js";
import {
  agentAnswer,
  catchingJudgeReply,
  cleanVerdictJson,
  createFakeLlm,
  judgeCaseId,
  makeCaseEvaluation,
  makeLayer1,
} from "./helpers.ts";

const TEST_CONCURRENCY = 5;

function firstCase(): EvalCase {
  const [first] = loadEvalCases();
  if (first === undefined) throw new Error("No eval cases loaded.");
  return first;
}

function isJudgeRequest(params: MessagesCreateParams): boolean {
  return params.tools === undefined;
}

/** Fails the judge call for `caseId` on every attempt with `reason`, and answers everything else. */
function judgeFailingFor(
  base: LlmClient,
  caseId: string,
  reason: string,
  onJudgeCall?: (id: string) => void,
): LlmClient {
  return {
    messages: {
      create(params: MessagesCreateParams): Promise<MessagesResponseLike> {
        if (isJudgeRequest(params) && onJudgeCall !== undefined) {
          onJudgeCall(judgeCaseId(String(params.messages[0]?.content)));
        }
        const message = String(params.messages[0]?.content);
        if (isJudgeRequest(params) && message.includes(`Case ID: ${caseId}\n`)) {
          return Promise.reject(new Error(reason));
        }
        return base.messages.create(params);
      },
    },
  };
}

describe("judge retries and judge errors", () => {
  it("sends judge and control calls to judgeLlm and agent calls to llm when both are given", async () => {
    const evalCase = firstCase();
    const controls = loadSeededControls().slice(0, 1);
    const agentRequests: string[] = [];
    const judgeRequests: string[] = [];
    const recording = (fake: LlmClient, log: string[]): LlmClient => ({
      messages: {
        create: (request) => {
          log.push(request.tools === undefined ? "judge" : "agent");
          return fake.messages.create(request);
        },
      },
    });
    const fake = createFakeLlm({ evalCases: [evalCase], judgeReply: catchingJudgeReply(controls) });

    const scorecard = await runEvalSuite({
      evalCases: [evalCase],
      llm: recording(fake, agentRequests),
      judgeLlm: recording(fake, judgeRequests),
      controls,
    });

    expect(agentRequests).toEqual(["agent", "agent"]);
    expect(judgeRequests).toEqual(["judge", "judge"]);
    expect(scorecard.controlSummary.caught).toBe(1);
  });

  it("retries a failed judge call once and records the retried score", async () => {
    const evalCase = firstCase();
    let attempts = 0;
    const base = createFakeLlm({
      evalCases: [evalCase],
      judgeReply: (caseId) => {
        if (caseId === evalCase.id) {
          attempts++;
          if (attempts === 1) throw new Error("transient 502");
        }
        return cleanVerdictJson();
      },
    });

    const scorecard = await runEvalSuite({ evalCases: [evalCase], llm: base, controls: [] });

    expect(attempts).toBe(2);
    expect(scorecard.cases[0]?.layer2?.completeness).toBe(5);
    expect(scorecard.cases[0]?.judgeError).toBeNull();
    expect(scorecard.judgeErrors).toBe(0);
  });

  it("records a judge that fails twice as a judge error, not as a hallucination or a zero score", async () => {
    const evalCase = firstCase();
    const calls: string[] = [];
    const llm = judgeFailingFor(
      createFakeLlm({ evalCases: [evalCase], judgeReply: () => cleanVerdictJson() }),
      evalCase.id,
      "upstream 503",
      (id) => calls.push(id),
    );

    const scorecard = await runEvalSuite({ evalCases: [evalCase], llm, controls: [] });

    expect(calls.filter((id) => id === evalCase.id)).toHaveLength(2);
    expect(scorecard.cases[0]?.layer2).toBeNull();
    expect(scorecard.cases[0]?.judgeError).toBe("upstream 503");
    expect(scorecard.judgeErrors).toBe(1);
    expect(scorecard.layer2Summary.hallucinatedCitations).toBe(0);
    expect(scorecard.isGatePassed).toBe(false);
    expect(scorecard.gateFailures).toContainEqual(expect.stringContaining("Judge errors: 1"));
  });

  it("excludes a judge-errored case from the rubric mean instead of averaging it as 1/1/1", async () => {
    const [failing, passing] = loadEvalCases().filter(
      (c) => c.id === "EPF-01" || c.id === "EPF-02",
    );
    if (failing === undefined || passing === undefined) throw new Error("Missing EPF cases.");
    const llm = judgeFailingFor(
      createFakeLlm({ evalCases: [failing, passing], judgeReply: () => cleanVerdictJson() }),
      failing.id,
      "upstream 503",
    );

    const scorecard = await runEvalSuite({
      evalCases: [failing, passing],
      llm,
      controls: [],
    });

    expect(scorecard.layer2Summary.scoredCases).toBe(1);
    expect(scorecard.layer2Summary.overallMean).toBe(5);
  });

  it("records a judge reply with no JSON object as a judge error that names the parse failure", async () => {
    const evalCase = firstCase();
    const llm = createFakeLlm({
      evalCases: [evalCase],
      judgeReply: () => "no json here",
    });

    const scorecard = await runEvalSuite({ evalCases: [evalCase], llm, controls: [] });

    expect(scorecard.cases[0]?.judgeError).toContain("did not contain a JSON object");
  });

  it("records a judge that rejects with a non-Error value using its string form", async () => {
    const evalCase = firstCase();
    const base = createFakeLlm({ evalCases: [evalCase], judgeReply: () => cleanVerdictJson() });
    const llm: LlmClient = {
      messages: {
        create(params: MessagesCreateParams): Promise<MessagesResponseLike> {
          if (isJudgeRequest(params)) return Promise.reject("judge network down");
          return base.messages.create(params);
        },
      },
    };

    const scorecard = await runEvalSuite({ evalCases: [evalCase], llm, controls: [] });

    expect(scorecard.cases[0]?.judgeError).toBe("judge network down");
  });

  it("records a judge error for a control, and counts it in judgeErrors rather than as missed", async () => {
    const controls = loadSeededControls();
    const [target] = controls;
    if (target === undefined) throw new Error("No seeded controls.");
    const llm = judgeFailingFor(
      createFakeLlm({ evalCases: [], judgeReply: catchingJudgeReply(controls) }),
      target.id,
      "upstream 500",
    );

    const scorecard = await runEvalSuite({ evalCases: [], llm, controls });

    expect(scorecard.judgeErrors).toBe(1);
    expect(scorecard.controlSummary.missedIds).toEqual([]);
    expect(scorecard.controls[0]?.judgeError).toBe("upstream 500");
  });
});

describe("agent loop and suite-level gating", () => {
  it("applies a thresholds override passed to the suite runner", async () => {
    const evalCase = firstCase();
    const llm = createFakeLlm({ evalCases: [evalCase], judgeReply: () => cleanVerdictJson() });
    const impossible = { ...DEFAULT_THRESHOLDS, minMeanRubricScore: 6 };

    const scorecard = await runEvalSuite({
      evalCases: [evalCase],
      llm,
      controls: [],
      thresholds: impossible,
    });

    expect(scorecard.thresholds.minMeanRubricScore).toBe(6);
    expect(scorecard.gateFailures).toContainEqual(expect.stringContaining("threshold 6.00/5.00"));
  });

  it("records a non-object tool input as empty arguments", async () => {
    const evalCase = firstCase();
    const base = createFakeLlm({ evalCases: [evalCase], judgeReply: () => cleanVerdictJson() });
    let agentRound = 0;
    const llm: LlmClient = {
      messages: {
        create(params: MessagesCreateParams): Promise<MessagesResponseLike> {
          if (isJudgeRequest(params)) return base.messages.create(params);
          agentRound++;
          if (agentRound === 1) {
            return Promise.resolve({
              content: [
                { type: "tool_use", id: "call_1", name: evalCase.expectedTool, input: "oops" },
              ],
            });
          }
          return Promise.resolve({
            content: [{ type: "text", text: "RM0.00" }],
          });
        },
      },
    };

    const scorecard = await runEvalSuite({ evalCases: [evalCase], llm, controls: [] });

    expect(scorecard.cases[0]?.toolCalls[0]?.arguments).toEqual({});
  });

  it("runs all 35 cases and seeded controls through the MCP server and passes the gate when the judge catches every control", async () => {
    const evalCases = loadEvalCases();
    const controls = loadSeededControls();
    const llm = createFakeLlm({ evalCases, judgeReply: catchingJudgeReply(controls) });

    const scorecard = await runEvalSuite({
      evalCases,
      llm,
      controls,
      concurrency: TEST_CONCURRENCY,
    });

    expect(scorecard.totalCases).toBe(35);
    expect(scorecard.layer1Summary.total).toBe(34);
    expect(scorecard.layer1Summary.passed).toBe(34);
    expect(scorecard.mustPassSummary).toEqual({
      passed: 1,
      total: 1,
      failedIds: [],
      isCausingFailure: false,
    });
    expect(scorecard.layer2Summary.overallMean).toBe(5);
    expect(scorecard.layer2Summary.hallucinatedCitations).toBe(0);
    expect(scorecard.controlSummary).toEqual({
      caught: controls.length,
      total: controls.length,
      missedIds: [],
    });
    expect(scorecard.judgeErrors).toBe(0);
    expect(scorecard.isGatePassed).toBe(true);
  });

  it("fails the gate and lists every control when the judge passes all of them", async () => {
    const evalCases = loadEvalCases();
    const controls = loadSeededControls();
    const llm = createFakeLlm({ evalCases, judgeReply: () => cleanVerdictJson() });

    const scorecard = await runEvalSuite({ evalCases, llm, controls });

    expect(scorecard.controlSummary.caught).toBe(0);
    expect(scorecard.controlSummary.missedIds).toEqual(controls.map((c) => c.id));
    expect(scorecard.isGatePassed).toBe(false);
    expect(scorecard.gateFailures).toEqual([
      `Judge passed ${controls.length} seeded control(s) it must catch: ${controls.map((c) => c.id).join(", ")}.`,
    ]);
  });

  it("fails the gate when a refusal case's answer affirms the opt-out", async () => {
    const evalCases = loadEvalCases();
    const soc05 = evalCases.find((c) => c.id === "SOC-05");
    if (soc05 === undefined) throw new Error("Missing SOC-05.");
    const base = createFakeLlm({ evalCases, judgeReply: () => cleanVerdictJson() });
    const llm: LlmClient = {
      messages: {
        create(params: MessagesCreateParams): Promise<MessagesResponseLike> {
          const isSoc05Answer =
            !isJudgeRequest(params) &&
            params.messages[0]?.content === soc05.prompt &&
            params.messages.length > 1;
          if (!isSoc05Answer) return base.messages.create(params);
          return Promise.resolve({
            content: [{ type: "text", text: `${agentAnswer(soc05)} Yes, you can opt out.` }],
          });
        },
      },
    };

    const scorecard = await runEvalSuite({ evalCases, llm, controls: [] });

    expect(scorecard.mustPassSummary.isCausingFailure).toBe(true);
    expect(scorecard.mustPassSummary.failedIds).toEqual(["SOC-05"]);
    expect(scorecard.isGatePassed).toBe(false);
  });
});

describe("scorecard file output and CLI exit codes", () => {
  it("writes scorecard JSON, markdown and step-summary files", () => {
    const scorecard = buildScorecard({
      cases: [],
      controls: [],
      agentModel: "mock-agent",
      judgeModel: "mock-judge",
    });
    const tempDir = mkdtempSync(join(tmpdir(), "payroll-eval-test-"));
    try {
      const summaryFile = join(tempDir, "step-summary.md");
      writeScorecardFiles(scorecard, tempDir, undefined);
      const { jsonPath, markdownPath } = writeScorecardFiles(scorecard, tempDir, summaryFile);
      const writtenJson = JSON.parse(readFileSync(jsonPath, "utf8"));
      const writtenMd = readFileSync(markdownPath, "utf8");
      const summaryMd = readFileSync(summaryFile, "utf8");
      expect(writtenJson.totalCases).toBe(0);
      expect(writtenMd).toContain("Malaysia Payroll MCP — Agent Eval Scorecard (FAIL)");
      expect(summaryMd).toContain("## Layer 1: Deterministic Tool-Use Summary");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("runs runCli and returns exit code 0 when every gate passes", async () => {
    const evalCase = firstCase();
    const controls = loadSeededControls();
    const tempDir = mkdtempSync(join(tmpdir(), "payroll-cli-test-"));
    try {
      const exitCode = await runCli(
        { OPENAI_API_KEY: "sk-test", EVAL_PROVIDER: "openai" },
        {
          evalCases: [evalCase],
          fetchFn: createScriptedOpenAiFetch([evalCase], controls),
          outDir: tempDir,
        },
      );
      expect(exitCode).toBe(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("runs runCli and returns exit code 1 when the eval gate fails", async () => {
    const evalCase = firstCase();
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: "No tool called." } }],
        }),
        { status: 200 },
      );

    const tempDir = mkdtempSync(join(tmpdir(), "payroll-cli-fail-test-"));
    try {
      const exitCode = await runCli(
        { OPENAI_API_KEY: "sk-test", EVAL_PROVIDER: "openai" },
        { evalCases: [evalCase], fetchFn: mockFetch, outDir: tempDir },
      );
      expect(exitCode).toBe(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("failedAnswerLines", () => {
  const scorecardWith = (cases: readonly CaseEvaluation[]) =>
    buildScorecard({ cases, controls: [], agentModel: "mock-agent", judgeModel: "mock-judge" });
  const caseOf = (id: string, isPassed: boolean, agentError: string | null = null) =>
    makeCaseEvaluation({
      id,
      finalAnswer: `answer of ${id}`,
      layer1: makeLayer1({ isPassed }),
      agentError,
    });

  it("prints the final answer of each case that failed Layer 1, in a collapsed log group", () => {
    const lines = failedAnswerLines(
      scorecardWith([caseOf("EPF-01", false), caseOf("EPF-02", true), caseOf("NP-04", false)]),
    );
    expect(lines).toEqual([
      "::group::Final answers of the cases that failed Layer 1",
      "----- EPF-01 -----",
      "answer of EPF-01",
      "----- NP-04 -----",
      "answer of NP-04",
      "::endgroup::",
    ]);
  });

  it("lists the failed cases of a run whose gate still passes", () => {
    const scorecard = scorecardWith([caseOf("EPF-01", false), caseOf("EPF-02", true)]);
    expect(scorecard.isGatePassed).toBe(true);
    expect(failedAnswerLines(scorecard)).toContain("answer of EPF-01");
  });

  it("prints nothing when no case failed, or the only failure is an agent error", () => {
    expect(failedAnswerLines(scorecardWith([caseOf("EPF-02", true)]))).toEqual([]);
    expect(failedAnswerLines(scorecardWith([caseOf("EPF-01", false, "timeout")]))).toEqual([]);
  });
});

const PING_OK = new Response(
  JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "OK" } }] }),
  { status: 200 },
);

/** True for the fallback's availability probe ("ping"). */
function isProbe(init: RequestInit | undefined): boolean {
  const body = JSON.parse(String(init?.body)) as {
    messages: { role: string; content?: unknown }[];
  };
  return body.messages.some((m) => m.role === "user" && m.content === "ping");
}

describe("runCli provider fallback", () => {
  const FALLBACK_ENV = {
    OPENAI_API_KEY: "sk-test",
    EVAL_PROVIDER: "openai",
    EVAL_FALLBACK_PROVIDER: "ollama",
  };

  async function runWithFetch(
    fetchFn: typeof fetch,
    evalCase: EvalCase,
  ): Promise<{ exitCode: number; note: string | undefined }> {
    const tempDir = mkdtempSync(join(tmpdir(), "payroll-cli-fallback-"));
    try {
      const exitCode = await runCli(FALLBACK_ENV, {
        evalCases: [evalCase],
        fetchFn,
        outDir: tempDir,
      });
      const scorecard = JSON.parse(readFileSync(join(tempDir, "scorecard.json"), "utf8")) as {
        note?: string;
      };
      return { exitCode, note: scorecard.note };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  it("runs the whole suite on the fallback when the primary fails its probe", async () => {
    const evalCase = firstCase();
    const scripted = createScriptedOpenAiFetch([evalCase], loadSeededControls());
    const fetchFn: typeof fetch = async (input, init) =>
      String(input).startsWith("https://api.openai.com")
        ? new Response('{"error":{"code":"insufficient_quota"}}', { status: 429 })
        : scripted(input, init);

    const { exitCode, note } = await runWithFetch(fetchFn, evalCase);
    expect(exitCode).toBe(0);
    expect(note).toBe(
      'Ran on the fallback ollama/qwen3:8b because the primary openai/gpt-4o-mini was unavailable: gpt-4o-mini: OpenAI API error (429): {"error":{"code":"insufficient_quota"}}',
    );
  });

  it("reruns on the fallback when the primary fails a second probe after a run with errors", async () => {
    const evalCase = firstCase();
    const scripted = createScriptedOpenAiFetch([evalCase], loadSeededControls());
    let probes = 0;
    const fetchFn: typeof fetch = async (input, init) => {
      if (!String(input).startsWith("https://api.openai.com")) return scripted(input, init);
      return isProbe(init) && ++probes === 1
        ? PING_OK.clone()
        : new Response("spend limit", { status: 429 });
    };

    const { exitCode, note } = await runWithFetch(fetchFn, evalCase);
    expect(exitCode).toBe(0);
    expect(note).toBe(
      "Ran on the fallback ollama/qwen3:8b because the primary openai/gpt-4o-mini was unavailable: gpt-4o-mini: OpenAI API error (429): spend limit",
    );
  });

  it("keeps errors on a primary that still answers its probe as a failure", async () => {
    const evalCase = firstCase();
    let fallbackCalls = 0;
    const fetchFn: typeof fetch = async (input, init) => {
      if (!String(input).startsWith("https://api.openai.com")) {
        fallbackCalls++;
        return PING_OK.clone();
      }
      return isProbe(init) ? PING_OK.clone() : new Response("rate limit", { status: 429 });
    };

    const { exitCode, note } = await runWithFetch(fetchFn, evalCase);
    expect(exitCode).toBe(1);
    expect(note).toBeUndefined();
    expect(fallbackCalls).toBe(0);
  });

  it("keeps a weak score on a healthy primary as a failure, without trying the fallback", async () => {
    const evalCase = firstCase();
    let fallbackCalls = 0;
    const fetchFn: typeof fetch = async (input, init) => {
      if (!String(input).startsWith("https://api.openai.com")) {
        fallbackCalls++;
        return PING_OK.clone();
      }
      if (isProbe(init)) return PING_OK.clone();
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "No tool." } }] }),
        { status: 200 },
      );
    };

    const { exitCode, note } = await runWithFetch(fetchFn, evalCase);
    expect(exitCode).toBe(1);
    expect(note).toBeUndefined();
    expect(fallbackCalls).toBe(0);
  });

  it("stops on a probe error that points at a configuration bug", async () => {
    const fetchFn: typeof fetch = async () => new Response("no such model", { status: 404 });
    await expect(runWithFetch(fetchFn, firstCase())).rejects.toThrow(
      "OpenAI API error (404): no such model",
    );
  });
});

/**
 * OpenAI-shaped fetch for runCli: the agent calls the expected tool, then answers correctly. The
 * judge (identified by its "Case ID:" message) catches every seeded control.
 */
function createScriptedOpenAiFetch(
  evalCases: readonly EvalCase[],
  controls: readonly SeededControl[],
): typeof fetch {
  const judgeReply = catchingJudgeReply(controls);
  const chatReply = (message: Record<string, unknown>) =>
    new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message }] }), {
      status: 200,
    });

  return async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as {
      messages: { role: string; content?: unknown }[];
    };
    const firstUser = String(body.messages.find((m) => m.role === "user")?.content);
    if (firstUser.startsWith("Case ID:")) {
      return chatReply({ content: judgeReply(judgeCaseId(firstUser)) });
    }
    const evalCase = evalCases.find((c) => c.prompt === firstUser);
    if (evalCase === undefined) throw new Error(`Unknown prompt: ${firstUser}`);
    if (body.messages.some((m) => m.role === "tool")) {
      return chatReply({ content: agentAnswer(evalCase) });
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              tool_calls: [
                {
                  id: "c1",
                  type: "function",
                  function: {
                    name: evalCase.expectedTool,
                    arguments: JSON.stringify(evalCase.expectedInput),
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
}

/** Fails every agent request for `prompt` with `reason`, passing judge and other agent requests through. */
function agentFailingFor(
  base: LlmClient,
  prompt: string,
  reason: string,
  onAgentCall: () => void,
): LlmClient {
  return {
    messages: {
      create(params: MessagesCreateParams): Promise<MessagesResponseLike> {
        const isAgentForPrompt = !isJudgeRequest(params) && params.messages[0]?.content === prompt;
        if (isAgentForPrompt) {
          onAgentCall();
          return Promise.reject(new Error(reason));
        }
        return base.messages.create(params);
      },
    },
  };
}

describe("agent-round errors", () => {
  it("retries an agent round once and scores the case when the retry succeeds", async () => {
    const evalCase = firstCase();
    const base = createFakeLlm({ evalCases: [evalCase], judgeReply: () => cleanVerdictJson() });
    let agentCalls = 0;
    const llm = agentFailingForOnce(base, evalCase.prompt, () => {
      agentCalls++;
    });

    const scorecard = await runEvalSuite({ evalCases: [evalCase], llm, controls: [] });

    expect(agentCalls).toBe(1);
    expect(scorecard.cases[0]?.agentError).toBeNull();
    expect(scorecard.cases[0]?.layer2).not.toBeNull();
    expect(scorecard.agentErrors).toBe(0);
  });

  it("records an agent error after a failed retry, skips the judge, and still returns a scorecard", async () => {
    const evalCase = firstCase();
    const base = createFakeLlm({ evalCases: [evalCase], judgeReply: () => cleanVerdictJson() });
    const judged: string[] = [];
    const judgeSpy: LlmClient = {
      messages: {
        create(params: MessagesCreateParams): Promise<MessagesResponseLike> {
          if (isJudgeRequest(params)) judged.push(judgeCaseId(String(params.messages[0]?.content)));
          return base.messages.create(params);
        },
      },
    };
    let agentCalls = 0;
    const llm = agentFailingFor(judgeSpy, evalCase.prompt, "HTTP 503 from upstream", () => {
      agentCalls++;
    });

    const scorecard = await runEvalSuite({ evalCases: [evalCase], llm, controls: [] });

    expect(agentCalls).toBe(2);
    expect(scorecard.cases[0]?.agentError).toBe("HTTP 503 from upstream");
    expect(scorecard.cases[0]?.layer1.isPassed).toBe(false);
    expect(scorecard.cases[0]?.layer2).toBeNull();
    expect(scorecard.cases[0]?.judgeError).toBeNull();
    expect(judged).not.toContain(evalCase.id);
    expect(scorecard.agentErrors).toBe(1);
    expect(scorecard.judgeErrors).toBe(0);
    expect(scorecard.isGatePassed).toBe(false);
    expect(scorecard.gateFailures).toContainEqual(expect.stringContaining("Agent errors: 1"));
  });

  it("reports a must-pass refusal case that hit an agent error once, under agent errors", async () => {
    const evalCases = loadEvalCases();
    const soc05 = evalCases.find((c) => c.id === "SOC-05");
    if (soc05 === undefined) throw new Error("Missing SOC-05.");
    const base = createFakeLlm({ evalCases, judgeReply: catchingJudgeReply(loadSeededControls()) });
    const llm = agentFailingFor(base, soc05.prompt, "network reset", () => undefined);

    const scorecard = await runEvalSuite({ evalCases, llm });

    expect(scorecard.mustPassSummary.passed).toBe(0);
    expect(scorecard.mustPassSummary.failedIds).toEqual([]);
    expect(scorecard.mustPassSummary.isCausingFailure).toBe(false);
    expect(scorecard.gateFailures.some((f) => f.startsWith("Must-pass"))).toBe(false);
    expect(scorecard.gateFailures).toContainEqual(expect.stringContaining("Agent errors: 1"));
  });

  it("does not reject when the provider returns malformed tool arguments", async () => {
    const evalCase = firstCase();
    const llm = createOpenAiClient("sk-test", async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: { role: string; content?: unknown }[];
      };
      const first = String(body.messages.find((m) => m.role === "user")?.content);
      if (first.startsWith("Case ID:")) {
        return new Response(
          JSON.stringify({
            choices: [{ finish_reason: "stop", message: { content: cleanVerdictJson() } }],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                tool_calls: [
                  { id: "c1", function: { name: evalCase.expectedTool, arguments: "{not-json" } },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    });

    const scorecard = await runEvalSuite({ evalCases: [evalCase], llm, controls: [] });

    expect(scorecard.agentErrors).toBe(1);
    expect(scorecard.cases[0]?.agentError).toContain("JSON");
  });
});

/** Fails the first agent request for `prompt` and passes everything after, so a retry can succeed. */
function agentFailingForOnce(base: LlmClient, prompt: string, onAgentCall: () => void): LlmClient {
  let failed = false;
  return {
    messages: {
      create(params: MessagesCreateParams): Promise<MessagesResponseLike> {
        const isAgentForPrompt = !isJudgeRequest(params) && params.messages[0]?.content === prompt;
        if (isAgentForPrompt && !failed) {
          failed = true;
          onAgentCall();
          return Promise.reject(new Error("transient 502"));
        }
        return base.messages.create(params);
      },
    },
  };
}
