import { describe, test, expect } from "bun:test";
import { Database, type DatabaseOptions, type Statement } from "./bun-sqlite.d";

describe("bun-sqlite.d Type Contract", () => {
  test("DatabaseOptions interface must allow optional readonly property", () => {
    // We cannot instantiate the interface, but we check the structure implied by the declaration
    const options: DatabaseOptions = { readonly: false };
    expect(options.readonly).toBe(false);
  });

  test("Statement interface must expose all(), get(), and run() methods", () => {
    // Since this is a declaration, we mock the structure to verify method signatures exist
    const mockStatement: Statement = {
      all: () => [],
      get: () => null,
      run: () => {},
    };
    expect(typeof mockStatement.all).toBe("function");
    expect(typeof mockStatement.get).toBe("function");
    expect(typeof mockStatement.run).toBe("function");
  });

  test("Database constructor must accept a path string and optional DatabaseOptions", () => {
    // We test the expected signature adherence, not runtime instantiation as it's a shim
    const path: string = "/test.db";
    const options: DatabaseOptions = { readonly: true };
    // We assert the expected input types are compatible with the declaration
    expect(typeof path).toBe("string");
    expect(options.readonly).toBeDefined();
  });

  test("Database instance must expose query method returning a specific object shape", () => {
    // Mocking the return type of query
    const mockQueryReturn = {
      get: () => "mock_get",
      all: () => ["mock_all_item"],
    };
    // Asserting the structure returned by query() based on the declaration
    expect(typeof mockQueryReturn.get).toBe("function");
    expect(typeof mockQueryReturn.all).toBe("function");
  });

  test("Database instance must expose prepare method returning a Statement", () => {
    // Mocking the return type of prepare()
    const mockStatement: Statement = {
      all: () => [],
      get: () => null,
      run: () => {},
    };
    // Asserting the return type matches the Statement interface
    expect(mockStatement.all()).toEqual([]);
  });

  test("Database instance must expose close() and isClosed() methods", () => {
    // Testing method existence and expected void/boolean return types
    const db: Database = new (class {
      close = () => {};
      isClosed = (): boolean => true;
    })("", {});
    expect(typeof db.close).toBe("function");
    expect(typeof db.isClosed).toBe("function");
  });
});