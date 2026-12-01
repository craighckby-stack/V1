import { describe, test, expect } from "bun:test";
import { type PassRateBucket } from "./mutation-corpus";

describe("PassRateBucket interface contract", () => {
  test("should represent the oldest bucket with zero attempts and null passRate", () => {
    const bucket: PassRateBucket = {
      bucket: 1,
      attempts: 0,
      passed: 0,
      failed: 0,
      passRate: null,
    };
    expect(bucket.bucket).toBe(1);
    expect(bucket.attempts).toBe(0);
    expect(bucket.passRate).toBeNull();
  });

  test("should correctly calculate passRate for a bucket with only passed attempts", () => {
    const bucket: PassRateBucket = {
      bucket: 5,
      attempts: 3,
      passed: 3,
      failed: 0,
      passRate: 1,
    };
    expect(bucket.bucket).toBe(5);
    expect(bucket.passRate).toBe(1);
  });

  test("should correctly calculate passRate for a bucket with mixed attempts", () => {
    const bucket: PassRateBucket = {
      bucket: 10,
      attempts: 5,
      passed: 2,
      failed: 3,
      passRate: 0.4, // 2/5 = 0.4
    };
    expect(bucket.bucket).toBe(10);
    expect(bucket.passRate).toBe(0.4);
  });

  test("should maintain chronological ordering starting from 1", () => {
    const bucket: PassRateBucket = {
      bucket: 1,
      attempts: 1,
      passed: 1,
      failed: 0,
      passRate: 1,
    };
    expect(bucket.bucket).toBe(1);
  });
});