import { describe, test, expect } from "bun:test";
import { ToolSandboxVFSEngine } from "./clean-room-runtime";

describe("ToolSandboxVFSEngine", () => {
  test("initializes with an empty file system", () => {
    const engine = new ToolSandboxVFSEngine();
    expect(engine.listFiles()).toEqual([]);
  });

  test("successfully writes and reads a file using a simple path", () => {
    const engine = new ToolSandboxVFSEngine();
    const path = "data/file.txt";
    const content = "Hello World";
    engine.writeFile(path, content);
    expect(engine.readFile(path)).toBe(content);
  });

  test("correctly lists all written files", () => {
    const engine = new ToolSandboxVFSEngine();
    engine.writeFile("a.txt", "1");
    engine.writeFile("b/c.txt", "2");
    const files = engine.listFiles();
    // Order is not guaranteed by Map iteration, so we check content
    expect(files).toHaveLength(2);
    expect(files).toContain("a.txt");
    expect(files).toContain("b/c.txt");
  });

  test("throws error when attempting path traversal (../)", () => {
    const engine = new ToolSandboxVFSEngine();
    const path = "../secret/file";
    expect(() => engine.writeFile(path, "data")).toThrow("SECURITY ALERT: Path traversal barrier breached");
  });

  test("throws error when attempting root traversal (starting with ../)", () => {
    const engine = new ToolSandboxVFSEngine();
    const path = "../other";
    expect(() => engine.writeFile(path, "data")).toThrow("SECURITY ALERT: Path traversal barrier breached");
  });

  test("handles absolute paths by stripping leading slash correctly", () => {
    const engine = new ToolSandboxVFSEngine();
    const path = "/root/file.txt";
    const content = "Absolute content";
    engine.writeFile(path, content);
    expect(engine.readFile("root/file.txt")).toBe(content); // Internal storage uses relative path
  });

  test("returns false for non-existent file paths", () => {
    const engine = new ToolSandboxVFSEngine();
    expect(engine.hasFile("nonexistent/path")).toBe(false);
  });

  test("clears all stored files", () => {
    const engine = new ToolSandboxVFSEngine();
    engine.writeFile("temp.log", "log data");
    engine.clear();
    expect(engine.listFiles()).toEqual([]);
  });
});