import { describe, test, expect } from "bun:test";
import type { LessonArmSplit, EfficacyArm } from "./efficacy-telemetry";

describe("LessonArmSplit", () => {
  test("caveat is exactly 'observational-not-randomized'", () => {
    const memory: EfficacyArm = {} as unknown as EfficacyArm;
    const noMemory: EfficacyArm = {} as unknown as EfficacyArm;
    const split: LessonArmSplit = {
      memory,
      noMemory,
      caveat: "observational-not-randomized",
      recent30d: { memory, noMemory },
    };
    expect(split.caveat).toBe("observational-not-randomized");
  });

  test("recent30d contains memory and noMemory arms", () => {
    const memory: EfficacyArm = {} as unknown as EfficacyArm;
    const noMemory: EfficacyArm = {} as unknown as EfficacyArm;
    const split: LessonArmSplit = {
      memory,
      noMemory,
      caveat: "observational-not-randomized",
      recent30d: { memory, noMemory },
    };
    expect(split).toMatchObject({
      recent30d: {
        memory: memory,
        noMemory: noMemory,
      },
    });
  });

  test("memory and noMemory arms are present and not undefined", () => {
    const memory: EfficacyArm = {} as unknown as EfficacyArm;
    const noMemory: EfficacyArm = {} as unknown as EfficacyArm;
    const split: LessonArmSplit = {
      memory,
      noMemory,
      caveat: "observational-not-randomized",
      recent30d: { memory, noMemory },
    };
    expect(split).toMatchObject({
      memory: expect.any(Object),
      noMemory: expect.any(Object),
    });
  });
});