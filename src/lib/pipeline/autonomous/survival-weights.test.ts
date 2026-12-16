import { describe, test, expect } from "bun:test";
import { classifyFilePath } from "./survival-weights";

describe("classifyFilePath", () => {
  test("returns api-route for paths starting with src/app/api/", () => {
    expect(classifyFilePath("src/app/api/users")).toBe("api-route");
  });

  test("returns ui-component for paths starting with src/components/", () => {
    expect(classifyFilePath("src/components/Button")).toBe("ui-component");
  });

  test("returns autonomous-lib for paths starting with src/lib/pipeline/autonomous/", () => {
    expect(classifyFilePath("src/lib/pipeline/autonomous/monitor")).toBe("autonomous-lib");
  });

  test("returns other-lib for paths starting with src/lib/ but not the previous prefixes", () => {
    expect(classifyFilePath("src/lib/utils")).toBe("other-lib");
  });

  test("returns prisma for paths starting with prisma/ or ending with schema.prisma", () => {
    expect(classifyFilePath("prisma/schema.prisma")).toBe("prisma");
  });

  test("returns other-src for paths starting with src/ that do not match earlier prefixes", () => {
    expect(classifyFilePath("src/app/api")).toBe("other-src");
    expect(classifyFilePath("src/other")).toBe("other-src");
  });

  test("returns root-other for paths that do not match any prefix, including empty string", () => {
    expect(classifyFilePath("some/other/path")).toBe("root-other");
    expect(classifyFilePath("")).toBe("root-other");
  });
});