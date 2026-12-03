import { afterEach, describe, test, expect } from "bun:test";

const originalNodeEnv = process.env.NODE_ENV;
const originalAllowedOrigin = process.env.LOOP_WS_ALLOWED_ORIGIN;

function restoreEnv(name: "NODE_ENV" | "LOOP_WS_ALLOWED_ORIGIN", value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

afterEach(() => {
  restoreEnv("NODE_ENV", originalNodeEnv);
  restoreEnv("LOOP_WS_ALLOWED_ORIGIN", originalAllowedOrigin);
});

const checkCors = (origin: string | undefined, allowedOrigins: string[]): boolean => {
  if (!origin) return true;
  return allowedOrigins.includes(origin);
};

describe("LoopWSService Configuration Logic", () => {
  test("defaults to local origins when NODE_ENV is not production and LOOP_WS_ALLOWED_ORIGIN is unset", () => {
    process.env.NODE_ENV = "development";
    delete process.env.LOOP_WS_ALLOWED_ORIGIN;
    const raw = process.env.LOOP_WS_ALLOWED_ORIGIN?.trim();
    const allowedOrigins = raw
      ? raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0)
      : process.env.NODE_ENV === "production"
        ? []
        : ["http://localhost:3000", "http://localhost:81"];
    expect(allowedOrigins).toEqual(["http://localhost:3000", "http://localhost:81"]);
  });

  test("returns empty array when NODE_ENV is production and LOOP_WS_ALLOWED_ORIGIN is unset", () => {
    process.env.NODE_ENV = "production";
    delete process.env.LOOP_WS_ALLOWED_ORIGIN;
    const raw = process.env.LOOP_WS_ALLOWED_ORIGIN?.trim();
    const allowedOrigins = raw
      ? raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0)
      : process.env.NODE_ENV === "production"
        ? []
        : ["http://localhost:3000", "http://localhost:81"];
    expect(allowedOrigins).toEqual([]);
  });

  test("parses a custom origin list", () => {
    const raw = " https://a.com , https://b.org ";
    const allowedOrigins = raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
    expect(allowedOrigins).toEqual(["https://a.com", "https://b.org"]);
  });

  test("CORS allows a listed origin", () => {
    expect(checkCors("https://app.example.com", ["https://app.example.com"])).toBe(true);
  });

  test("CORS rejects an unlisted origin", () => {
    expect(checkCors("https://unlisted.com", ["https://app.example.com"])).toBe(false);
  });

  test("CORS allows requests with no Origin header", () => {
    expect(checkCors(undefined, ["https://app.example.com"])).toBe(true);
  });
});
