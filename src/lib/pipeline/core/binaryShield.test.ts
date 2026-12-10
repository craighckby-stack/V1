import { describe, test, expect } from "bun:test";
import { BinaryShield, binaryShieldInstance } from "./binaryShield";

describe("BinaryShield", () => {
  test("binaryShieldInstance is an instance of BinaryShield", () => {
    expect(binaryShieldInstance instanceof BinaryShield).toBe(true);
  });

  test("computeHash returns the correct SHA256 hex digest for a known string", async () => {
    // SHA256("hello") = 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
    const data = "hello";
    const expectedHash = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
    const shield = new BinaryShield();
    expect(await shield.computeHash(data)).toBe(expectedHash);
  });

  test("computeHash throws an error when input data is an empty string", async () => {
    const shield = new BinaryShield();
    await expect(shield.computeHash("")).rejects.toThrow("Input data cannot be empty");
  });

  test("computeHash handles a single character input correctly", async () => {
    // SHA256("a") = ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb
    const data = "a";
    const expectedHash = "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb";
    const shield = new BinaryShield();
    expect(await shield.computeHash(data)).toBe(expectedHash);
  });
});