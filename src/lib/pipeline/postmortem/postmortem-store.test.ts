import { describe, test, expect } from "bun:test";
import {
  parseMarkdownPostmortem,
  type PostmortemRecord,
  type PostmortemFailureType,
} from "./postmortem-store";

describe("parseMarkdownPostmortem", () => {
  test("parses a valid markdown postmortem entry", () => {
    const markdown = `
# Postmortem Report

### ❌ [2026-10-25] path/to/file.ts \`source: some-source\`

**Symptom:** Header stripped during refactoring

**EVIDENCE:**
\`\`\`
// Evidence code here
\`\`\`

**CONSTRAINT:** <Avoid stripping headers when refactoring>
`;

    const result = parseMarkdownPostmortem(markdown, "test-repo", "test-branch");
    
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      targetRepo: "test-repo",
      branch: "test-branch",
      filePath: "path/to/file.ts",
      status: "active",
      verificationStatus: "candidate",
      failureType: "HEADER_STRIPPED",
      symptom: "Header stripped during refactoring",
      evidence: "// Evidence code here",
      constraints: "Avoid stripping headers when refactoring",
      parentHash: null,
      hash: null,
    });
  });

  test("skips entries without proper header", () => {
    const markdown = `
# Postmortem Report

### ❌ Invalid header format

**Symptom:** Some symptom
`;

    const result = parseMarkdownPostmortem(markdown, "test-repo", "test-branch");
    
    expect(result).toHaveLength(0);
  });

  test("handles missing evidence section", () => {
    const markdown = `
# Postmortem Report

### ❌ [2026-10-25] path/to/file.ts \`source: some-source\`

**Symptom:** Some symptom without evidence

**CONSTRAINT:** <Some constraint>
`;

    const result = parseMarkdownPostmortem(markdown, "test-repo", "test-branch");
    
    expect(result).toHaveLength(1);
    expect(result[0].evidence).toBe("");
  });

  test("handles missing constraint section", () => {
    const markdown = `
# Postmortem Report

### ❌ [2026-10-25] path/to/file.ts \`source: some-source\`

**Symptom:** Some symptom without constraint

**EVIDENCE:**
\`\`\`
Some evidence
\`\`\`
`;

    const result = parseMarkdownPostmortem(markdown, "test-repo", "test-branch");
    
    expect(result).toHaveLength(1);
    expect(result[0].constraints).toBe("Avoid the failure described above when refactoring path/to/file.ts.");
  });

  test("correctly identifies AST_SYMBOL_DROPPED failure type", () => {
    const markdown = `
# Postmortem Report

### ❌ [2026-10-25] path/to/file.ts \`source: some-source\`

**Symptom:** AST symbol dropped during refactoring

**EVIDENCE:**
\`\`\`
Some evidence
\`\`\`
`;

    const result = parseMarkdownPostmortem(markdown, "test-repo", "test-branch");
    
    expect(result).toHaveLength(1);
    expect(result[0].failureType).toBe("AST_SYMBOL_DROPPED");
  });

  test("correctly identifies COMPILE_ERROR failure type", () => {
    const markdown = `
# Postmortem Report

### ❌ [2026-10-25] path/to/file.ts \`source: some-source\`

**Symptom:** Type annotation error during compilation

**EVIDENCE:**
\`\`\`
Some evidence
\`\`\`
`;

    const result = parseMarkdownPostmortem(markdown, "test-repo", "test-branch");
    
    expect(result).toHaveLength(1);
    expect(result[0].failureType).toBe("COMPILE_ERROR");
  });

  test("defaults to OTHER failure type when no match", () => {
    const markdown = `
# Postmortem Report

### ❌ [2026-10-25] path/to/file.ts \`source: some-source\`

**Symptom:** Some unrelated error

**EVIDENCE:**
\`\`\`
Some evidence
\`\`\`
`;

    const result = parseMarkdownPostmortem(markdown, "test-repo", "test-branch");
    
    expect(result).toHaveLength(1);
    expect(result[0].failureType).toBe("OTHER");
  });

  test("handles multiple entries in markdown", () => {
    const markdown = `
# Postmortem Report

### ❌ [2026-10-25] path/to/file1.ts \`source: some-source\`

**Symptom:** Header stripped during refactoring

**EVIDENCE:**
\`\`\`
// Evidence 1
\`\`\`

### ❌ [2026-10-25] path/to/file2.ts \`source: some-source\`

**Symptom:** Type annotation error

**EVIDENCE:**
\`\`\`
// Evidence 2
\`\`\`
`;

    const result = parseMarkdownPostmortem(markdown, "test-repo", "test-branch");
    
    expect(result).toHaveLength(2);
    expect(result[0].filePath).toBe("path/to/file1.ts");
    expect(result[0].failureType).toBe("HEADER_STRIPPED");
    expect(result[1].filePath).toBe("path/to/file2.ts");
    expect(result[1].failureType).toBe("COMPILE_ERROR");
  });
});