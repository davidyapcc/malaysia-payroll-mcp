import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type EvalCase, evaluateLayer1 } from "../../evals/grading.js";
import { loadEvalCases } from "../../evals/runner.js";

/** Answers from a live Claude Haiku 5.5 run that the grader misread, and one it read right. */
const answers = JSON.parse(
  readFileSync(new URL("./fixtures/haiku-run-answers.json", import.meta.url), "utf8"),
) as Record<string, string>;

function evalCase(id: string): EvalCase {
  const found = loadEvalCases().find((c) => c.id === id);
  if (found === undefined) throw new Error(`Missing eval case ${id}`);
  return found;
}

function answer(id: string): string {
  const found = answers[id];
  if (found === undefined) throw new Error(`Missing answer ${id}`);
  return found;
}

/** Grades prose against a successful call with the expected arguments. */
function grade(id: string, prose: string) {
  const c = evalCase(id);
  const call = {
    name: c.expectedTool,
    arguments: c.expectedInput,
    isError: false,
    textContent: "{}",
    structuredContent: {},
  };
  return evaluateLayer1(c, [call], prose);
}

describe("party attribution across 'and'", () => {
  it("accepts the live EIS-01 answer: RM 5.90 from the employee and RM 5.90 from the employer", () => {
    expect(grade("EIS-01", answer("EIS-01")).hasValidProse).toBe(true);
  });

  it("gives each amount the party in its own half of the sentence", () => {
    expect(
      grade("EIS-01", "EIS: the employee pays RM 5.90 and the employer pays RM 5.90.")
        .hasValidProse,
    ).toBe(true);
    expect(
      grade("EIS-01", "EIS is RM 5.90 from the employee and RM 4.00 from the employer.")
        .hasValidProse,
    ).toBe(false);
  });

  it("keeps the sentence whole when the party is named once, after both amounts", () => {
    expect(
      grade(
        "SOC-01",
        "SOCSO of RM 14.75 and SKBBK of RM 22.15 are deducted from the employee. The employer pays RM 51.65 for SOCSO.",
      ).hasValidProse,
    ).toBe(true);
    expect(
      grade(
        "SOC-01",
        "The employee pays RM 14.75 for SOCSO and RM 22.15 for SKBBK. RM 51.65 for SOCSO and RM 0.00 for SKBBK are paid by the employer.",
      ).hasValidProse,
    ).toBe(true);
  });

  it("still fails an answer that swaps the two shares across 'and'", () => {
    expect(
      grade(
        "SOC-01",
        "SOCSO is RM 51.65 from the employee and RM 14.75 from the employer. SKBBK is RM 22.15 from the employee.",
      ).hasValidProse,
    ).toBe(false);
  });

  it("keeps an amount shared by both parties when only one half has it", () => {
    expect(grade("EIS-01", "Both employee and employer pay RM 5.90 for EIS.").hasValidProse).toBe(
      true,
    );
  });

  it("still fails the live NP-05 answer, which never states the RM 186.65 employer contributions total", () => {
    const result = grade("NP-05", answer("NP-05"));
    expect(result.hasValidProse).toBe(false);
    expect(result.failureReasons.join(" ")).toContain("186.65");
  });
});

describe("refusal explanation", () => {
  it("accepts the live SOC-05 answer: the opt-out is only available to local employees", () => {
    const c = evalCase("SOC-05");
    const result = evaluateLayer1(
      c,
      [
        {
          name: "calculate_socso_eis",
          arguments: c.expectedInput,
          isError: true,
          textContent:
            "Foreign workers can't opt out of SKBBK: the opt-out is for local employees only.",
        },
        {
          name: "calculate_socso_eis",
          arguments: { ...c.expectedInput, skbbkStatus: "covered" },
          isError: false,
          textContent: "{}",
          structuredContent: {},
        },
      ],
      answer("SOC-05"),
    );
    expect(result.failureReasons).not.toContain(
      "Final answer did not clearly explain the statutory refusal.",
    );
  });
});
