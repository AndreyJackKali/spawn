import { describe, expect, it } from "vitest";
import { run } from "../../src/api/schemas";

const baseRun = { run_id: "run_1", revision: 1, state: "failed" as const };
const blanks = ["", "  ", "\u200b", "\u2800", "\u0007", "\u0085"];

describe("blank-rendering run attempt state and clarification", () => {
  it("rejects an attempt whose state renders as nothing", () => {
    for (const state of blanks) {
      const parsed = run.safeParse({
        ...baseRun,
        attempts: [
          { attempt_id: "att_1", number: 1, state, error_code: null },
        ],
      });
      expect(parsed.success, JSON.stringify(state)).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: ["attempts", 0, "state"] }),
          ]),
        );
      }
    }
    expect(
      run.safeParse({
        ...baseRun,
        attempts: [
          { attempt_id: "att_1", number: 1, state: "failed", error_code: null },
        ],
      }).success,
    ).toBe(true);
  });

  it("rejects a clarification with a blank id while preserving retained question text", () => {
    for (const value of blanks) {
      const byId = run.safeParse({
        ...baseRun,
        state: "awaiting_input" as const,
        clarification: { clarification_id: value, question: "Which one?" },
      });
      expect(byId.success, `id=${JSON.stringify(value)}`).toBe(false);
      if (!byId.success) {
        expect(byId.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["clarification", "clarification_id"],
            }),
          ]),
        );
      }
      const byQuestion = run.safeParse({
        ...baseRun,
        state: "awaiting_input" as const,
        clarification: { clarification_id: "clar_1", question: value },
      });
      expect(byQuestion.success, `question=${JSON.stringify(value)}`).toBe(true);
    }
    expect(
      run.safeParse({
        ...baseRun,
        state: "awaiting_input" as const,
        clarification: { clarification_id: "clar_1", question: "Which one?" },
      }).success,
    ).toBe(true);
    expect(
      run.safeParse({ ...baseRun, clarification: null }).success,
    ).toBe(true);
  });
});

describe("awaiting-input run clarification", () => {
  it.each([
    ["absent", {}],
    ["undefined", { clarification: undefined }],
    ["null", { clarification: null }],
  ] as const)("requires a clarification instead of %s", (_name, fields) => {
    const parsed = run.safeParse({
      run_id: "run_waiting",
      revision: 1,
      state: "awaiting_input",
      ...fields,
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success)
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ["clarification"] }),
        ]),
      );
  });

  it("retains the actual clarification without changing its question", () => {
    const clarification = {
      clarification_id: "clar_1",
      question: "  Which one?\u200d  ",
    };
    expect(run.parse({
      run_id: "run_waiting",
      revision: 1,
      state: "awaiting_input",
      clarification,
    }).clarification).toEqual(clarification);
  });

  it.each(["queued", "running", "succeeded", "failed", "cancelled"] as const)(
    "keeps clarification optional or null for %s",
    (state) => {
      const input = { run_id: "run_other", revision: 1, state };
      expect(run.safeParse(input).success).toBe(true);
      expect(run.safeParse({ ...input, clarification: null }).success).toBe(true);
      expect(run.safeParse({
        ...input,
        clarification: { clarification_id: "clar_1", question: "Retained?" },
      }).success).toBe(true);
    },
  );
});
