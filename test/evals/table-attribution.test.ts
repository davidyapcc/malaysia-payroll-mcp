import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type EvalCase, evaluateLayer1 } from "../../evals/grading.js";
import { loadEvalCases } from "../../evals/runner.js";

/** Answers from the first live Claude Haiku 5.5 run, which put the figures in Markdown tables. */
const tableAnswers = JSON.parse(
  readFileSync(new URL("./fixtures/table-answers.json", import.meta.url), "utf8"),
) as Record<string, string>;

/** Answers from the Claude Sonnet 5.5 fallback run on 2026-12-17 (PR #49), every figure correct. */
const sonnetAnswers = JSON.parse(
  readFileSync(new URL("./fixtures/sonnet-run-answers.json", import.meta.url), "utf8"),
) as Record<string, string>;

/** The NP-05 answer from the Claude Haiku 5.5 fallback run on 2026-12-17 (PR #46). */
const notCoveredAnswers = JSON.parse(
  readFileSync(new URL("./fixtures/haiku-not-covered-answers.json", import.meta.url), "utf8"),
) as Record<string, string>;

function evalCase(id: string): EvalCase {
  const found = loadEvalCases().find((c) => c.id === id);
  if (found === undefined) throw new Error(`Missing eval case ${id}`);
  return found;
}

function grade(id: string, answer: string) {
  const c = evalCase(id);
  return evaluateLayer1(
    c,
    [
      {
        name: c.expectedTool,
        arguments: c.expectedInput,
        isError: false,
        textContent: "{}",
        structuredContent: {},
      },
    ],
    answer,
  );
}

function answer(id: string): string {
  const found = tableAnswers[id];
  if (found === undefined) throw new Error(`Missing table answer ${id}`);
  return found;
}

const SOC_06_TABLE = [
  "| Item | Employee | Employer |",
  "|---|---|---|",
  "| SOCSO | RM 14.75 | RM 51.65 |",
  "| SKBBK | RM 0.00 | RM 0.00 |",
].join("\n");

describe("party attribution in Markdown tables", () => {
  it("accepts the live table answers, where each figure sits under its party's column", () => {
    for (const id of ["SOC-06", "NP-02", "NP-03", "NP-04"]) {
      expect(grade(id, answer(id)).hasValidProse, id).toBe(true);
    }
  });

  it("fails a table whose Employee and Employer columns are swapped", () => {
    const swapped = SOC_06_TABLE.replace(
      "| Item | Employee | Employer |",
      "| Item | Employer | Employee |",
    );
    expect(grade("SOC-06", SOC_06_TABLE).hasValidProse).toBe(true);
    const result = grade("SOC-06", swapped);
    expect(result.hasValidProse).toBe(false);
    expect(result.failureReasons.join(" ")).toContain("51.65 (employer)");
  });

  it("fails the live NP-02 table once its EPF shares are swapped", () => {
    const swapped = answer("NP-02").replace(
      "| EPF (KWSP) | RM 550.00 | RM 650.00 |",
      "| EPF (KWSP) | RM 650.00 | RM 550.00 |",
    );
    expect(swapped).not.toBe(answer("NP-02"));
    expect(grade("NP-02", swapped).hasValidProse).toBe(false);
  });

  it("reads header cells with formatting and units, and nil cells as zero", () => {
    const table = [
      "| Scheme | **Employee (RM)** | Employer share |",
      "| :-- | --: | --: |",
      "| SOCSO | 14.75 | 51.65 |",
      "| EIS | 5.90 | 5.90 |",
      "| SKBBK | nil | - |",
    ].join("\n");
    expect(grade("SOC-06", table).hasValidProse).toBe(true);
  });

  it("reads a row label cell as prose, so a party named in it still counts", () => {
    const table = [
      "| Item | Employee | Notes |",
      "|---|---|---|",
      "| SOCSO | RM 14.75 | employer pays RM 51.65 |",
      "| SKBBK | RM 0.00 | nothing more |",
    ].join("\n");
    expect(grade("SOC-06", table).hasValidProse).toBe(true);
  });

  it("stops using a table's columns once the table ends", () => {
    const table = [
      "| Item | Employee | Employer |",
      "|---|---|---|",
      "| SKBBK | RM 0.00 | RM 0.00 |",
      "",
      "| SOCSO | RM 14.75 | RM 51.65 |",
    ].join("\n");
    expect(grade("SOC-06", table).hasValidProse).toBe(false);
  });

  it("reads a table titled 'Employee deductions' or 'Employer contributions' as that party's", () => {
    for (const id of ["NP-01", "NP-02", "NP-04", "NP-05"]) {
      const live = sonnetAnswers[id];
      if (live === undefined) throw new Error(`Missing Sonnet answer ${id}`);
      const result = grade(id, live);
      expect(result.missingAmounts, id).toEqual([]);
      expect(result.hasValidProse, id).toBe(true);
    }
  });

  it("reads a table titled 'Deductions from the employee' as the employee's", () => {
    const live = sonnetAnswers["NP-05-deductions-from"];
    if (live === undefined) throw new Error("Missing Sonnet answer NP-05-deductions-from");
    expect(grade("NP-05", live).missingAmounts).toEqual([]);
    const bothParties = live.replace(
      "| Deductions from the employee | RM |",
      "| Deductions from the employee and employer | RM |",
    );
    expect(grade("NP-05", bothParties).hasValidProse).toBe(false);
  });

  it("still fails the Sonnet NP-01 answer with its two tables' titles swapped", () => {
    const live = sonnetAnswers["NP-01"];
    if (live === undefined) throw new Error("Missing Sonnet answer NP-01");
    const swapped = live
      .replace("| Employee deductions | RM |", "| Employer side | RM |")
      .replace("| Employer contributions | RM |", "| Employee side | RM |");
    expect(swapped).not.toBe(live);
    expect(grade("NP-01", swapped).hasValidProse).toBe(false);
  });

  it("accepts the Sonnet EPF-09 answer, whose disclaimer says 'isn't tax or legal advice'", () => {
    const live = sonnetAnswers["EPF-09"];
    if (live === undefined) throw new Error("Missing Sonnet answer EPF-09");
    expect(grade("EPF-09", live).hasDisclaimer).toBe(true);
  });

  it.each(["not covered", "not applicable", "not payable"])(
    "reads '%s' under the Employee and Employer columns as a zero EIS share",
    (phrase) => {
      const np05 = notCoveredAnswers["NP-05"];
      if (np05 === undefined) throw new Error("Missing NP-05 answer");
      const eisRow = `| EIS | ${phrase} | ${phrase} |`;
      const result = grade("NP-05", np05.replace("| EIS | not covered | not covered |", eisRow));
      expect(result.missingAmounts).toEqual([]);
      expect(result.hasValidProse).toBe(true);
    },
  );

  it("does not read 'not applicable' or 'not covered' in a sentence as a zero amount", () => {
    const wrongPcb = "PCB due is RM25.00. Zakat and TP1 reliefs are not applicable here.";
    const wrongSkbbk = [
      "- SOCSO: employee RM14.75, employer RM51.65",
      "- SKBBK: RM22.15, paid by the employee alone",
      "Overtime and bonuses are not covered by this calculation.",
    ].join("\n");
    expect(grade("MTD-03", wrongPcb).missingAmounts).toEqual([0]);
    expect(grade("SOC-06", wrongSkbbk).missingAmounts).toEqual([0]);
  });

  it("still fails that answer when the EIS row states no zero at all", () => {
    const np05 = notCoveredAnswers["NP-05"];
    if (np05 === undefined) throw new Error("Missing NP-05 answer");
    const withoutZeros = np05.replace("| EIS | not covered | not covered |", "| EIS | – | – |");
    expect(withoutZeros).not.toBe(np05);
    expect(grade("NP-05", withoutZeros).hasValidProse).toBe(false);
  });

  it("accepts the live SOC-05 answer, which says PERKESO doesn't allow the opt-out", () => {
    const soc05 = evalCase("SOC-05");
    const result = evaluateLayer1(
      soc05,
      [
        {
          name: "calculate_socso_eis",
          arguments: soc05.expectedInput,
          isError: true,
          textContent:
            "Foreign workers can't opt out of SKBBK: the opt-out is for local employees only.",
        },
        {
          name: "calculate_socso_eis",
          arguments: { ...soc05.expectedInput, skbbkStatus: "covered" },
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
    expect(result.hasValidProse).toBe(true);
  });

  it("keeps reading tables with parties as rows through the prose rules", () => {
    const table = [
      "| Party | SOCSO | SKBBK |",
      "|---|---|---|",
      "| Employee | RM 14.75 | RM 0.00 |",
      "| Employer | RM 51.65 | - |",
    ].join("\n");
    expect(grade("SOC-06", table).hasValidProse).toBe(true);
  });
});
