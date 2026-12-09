import { describe, test, expect } from "bun:test";
import { TASK_KINDS } from "./self-task-generator";

describe("TASK_KINDS constant", () => {
  test("should contain 'todo-comment' with priority 1 and 'llm' method", () => {
    const _kind = TASK_KINDS["todo-comment"];
    expect(_kind?.priority).toBe(1);
    expect(_kind?.method).toBe("llm");
  });

  test("should contain 'empty-catch' with priority 2 and 'llm' method", () => {
    const _kind = TASK_KINDS["empty-catch"];
    expect(_kind?.priority).toBe(2);
    expect(_kind?.method).toBe("llm");
  });

  test("should contain 'any-usage' with priority 3 and 'llm' method", () => {
    const _kind = TASK_KINDS["any-usage"];
    expect(_kind?.priority).toBe(3);
    expect(_kind?.method).toBe("llm");
  });

  test("should contain tasks with priority 4 ('missing-return-type' and 'unused-import')", () => {
    const _missingReturn = TASK_KINDS["missing-return-type"];
    const _unusedImport = TASK_KINDS["unused-import"];
    expect(_missingReturn?.priority).toBe(4);
    expect(_unusedImport?.priority).toBe(4);
  });

  test("should contain 'magic-number' with priority 5 and 'llm' method", () => {
    const _kind = TASK_KINDS["magic-number"];
    expect(_kind?.priority).toBe(5);
    expect(_kind?.method).toBe("llm");
  });

  test("should contain 'oracle-failed-prophecy' with priority 7 and 'llm' method", () => {
    const _kind = TASK_KINDS["oracle-failed-prophecy"];
    expect(_kind?.priority).toBe(7);
    expect(_kind?.method).toBe("llm");
  });

  test("should have exactly 8 defined task kinds", () => {
    expect(Object.keys(TASK_KINDS).length).toBe(8);
  });
});