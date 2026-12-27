import { describe, test, expect } from "bun:test";
import { siphonMirrorRoot, mirrorPathFor, findExternalSystem, isSystemIdValid, getSystemByUrl, EXTERNAL_SYSTEMS, type ExternalSystem } from "./external-menu";

describe("external-menu", () => {
  test("siphonMirrorRoot returns default path when no env var is set", () => {
    const originalEnv = process.env.LOOP_SIPHON_MIRRORS;
    delete process.env.LOOP_SIPHON_MIRRORS;
    
    const expected = `${process.cwd()}/mirrors`;
    expect(siphonMirrorRoot()).toBe(expected);
    
    process.env.LOOP_SIPHON_MIRRORS = originalEnv;
  });

  test("siphonMirrorRoot returns env var path when set", () => {
    const testPath = "/custom/mirror/path";
    process.env.LOOP_SIPHON_MIRRORS = testPath;
    
    expect(siphonMirrorRoot()).toBe(testPath);
    
    delete process.env.LOOP_SIPHON_MIRRORS;
  });

  test("mirrorPathFor constructs correct path for a system", () => {
    const system: ExternalSystem = {
      id: "dgm",
      owner: "jennyzzt",
      repo: "dgm",
      branch: "main",
      url: "https://github.com/jennyzzt/dgm",
      licence: "Apache-2.0",
      label: "Darwin Gödel Machine",
      focus: "Evolutionary archive of agent variants"
    };
    
    const expected = `${process.cwd()}/mirrors/dgm`;
    expect(mirrorPathFor(system)).toBe(expected);
  });

  test("findExternalSystem returns correct system for known ID", () => {
    const system = findExternalSystem("dgm");
    expect(system).toBeDefined();
    expect(system?.id).toBe("dgm");
    expect(system?.owner).toBe("jennyzzt");
    expect(system?.repo).toBe("dgm");
    expect(system?.branch).toBe("main");
    expect(system?.url).toBe("https://github.com/jennyzzt/dgm");
    expect(system?.licence).toBe("Apache-2.0");
    expect(system?.label).toBe("Darwin Gödel Machine");
    expect(system?.focus).toContain("Evolutionary archive of agent variants");
  });

  test("findExternalSystem returns undefined for unknown ID", () => {
    expect(findExternalSystem("unknown-system")).toBeUndefined();
  });

  test("isSystemIdValid returns true for known system IDs", () => {
    expect(isSystemIdValid("dgm")).toBe(true);
    expect(isSystemIdValid("evoskill")).toBe(true);
    expect(isSystemIdValid("sigil")).toBe(true);
    expect(isSystemIdValid("dodo")).toBe(true);
    expect(isSystemIdValid("milo")).toBe(true);
    expect(isSystemIdValid("prime-agent")).toBe(true);
  });

  test("isSystemIdValid returns false for unknown system IDs", () => {
    expect(isSystemIdValid("unknown-system")).toBe(false);
    expect(isSystemIdValid("")).toBe(false);
  });

  test("getSystemByUrl returns correct system for known URL", () => {
    const system = getSystemByUrl("https://github.com/jennyzzt/dgm");
    expect(system).toBeDefined();
    expect(system?.id).toBe("dgm");
    expect(system?.owner).toBe("jennyzzt");
    expect(system?.repo).toBe("dgm");
    expect(system?.branch).toBe("main");
    expect(system?.url).toBe("https://github.com/jennyzzt/dgm");
    expect(system?.licence).toBe("Apache-2.0");
    expect(system?.label).toBe("Darwin Gödel Machine");
  });

  test("getSystemByUrl returns undefined for unknown URL", () => {
    expect(getSystemByUrl("https://github.com/unknown/repo")).toBeUndefined();
    expect(getSystemByUrl("")).toBeUndefined();
  });

  test("EXTERNAL_SYSTEMS contains all predefined systems", () => {
    expect(EXTERNAL_SYSTEMS).toHaveLength(7);

    const ids = EXTERNAL_SYSTEMS.map(s => s.id);
    expect(ids).toContain("dgm");
    expect(ids).toContain("evoskill");
    expect(ids).toContain("sigil");
    expect(ids).toContain("dodo");
    expect(ids).toContain("milo");
    expect(ids).toContain("prime-agent");
    expect(ids).toContain("dalek-caan");
  });

  test("EXTERNAL_SYSTEMS systems have correct structure", () => {
    const dgmSystem = EXTERNAL_SYSTEMS.find(s => s.id === "dgm");
    expect(dgmSystem).toBeDefined();
    expect(dgmSystem?.id).toBe("dgm");
    expect(dgmSystem?.owner).toBe("jennyzzt");
    expect(dgmSystem?.repo).toBe("dgm");
    expect(dgmSystem?.branch).toBe("main");
    expect(dgmSystem?.url).toBe("https://github.com/jennyzzt/dgm");
    expect(dgmSystem?.licence).toBe("Apache-2.0");
    expect(dgmSystem?.label).toBe("Darwin Gödel Machine");
    expect(dgmSystem?.focus).toContain("Evolutionary archive");
  });
});