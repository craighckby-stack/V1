import { describe, test, expect } from "bun:test";
import { ToolSandboxVFSEngine } from "./clean-room-runtime";

describe("ToolSandboxVFSEngine", () => {
  let engine: ToolSandboxVFSEngine;

  // Setup before each test to ensure isolation
  test("initial state is clean", () => {
    engine = new ToolSandboxVFSEngine();
    engine.clear();
    expect(engine.listFiles()).toEqual([]);
  });

  test("writeFile and readFile succeed for a simple path", () => {
    engine = new ToolSandboxVFSEngine();
    const path = "data/file.txt";
    const content = "Hello World";
    engine.writeFile(path, content);
    expect(engine.readFile(path)).toBe(content);
  });

  test("path sanitization blocks directory traversal attempts (../)", () => {
    engine = new ToolSandboxVFSEngine();
    const maliciousPath = "data/../secret.txt";
    // Expect an error to be thrown by sanitizePath internally, leading to a failure in readFile/hasFile
    expect(() => engine.readFile(maliciousPath)).toThrow("SECURITY ALERT: Path traversal barrier breached");
    expect(engine.hasFile(maliciousPath)).toBe(false);
  });

  test("path sanitization handles absolute paths correctly (removes leading /)", () => {
    engine = new ToolSandboxVFSEngine();
    const absolutePath = "/root/file.txt";
    const content = "Absolute content";
    engine.writeFile(absolutePath, content);
    // Internally, it should be stored as "root/file.txt"
    expect(engine.readFile("root/file.txt")).toBe(content);
    expect(engine.listFiles()).toEqual(["root/file.txt"]);
  });

  test("listFiles returns only stored, sanitized keys", () => {
    engine = new ToolSandboxVFSEngine();
    engine.writeFile("a/b.txt", "1");
    engine.writeFile("/c/d.txt", "2"); // Stored as "c/d.txt"
    expect(engine.listFiles()).toEqual(["a/b.txt", "c/d.txt"]);
  });

  test("hasFile returns false for non-existent paths", () => {
    engine = new ToolSandboxVFSEngine();
    expect(engine.hasFile("nonexistent/file.dat")).toBe(false);
  });
});