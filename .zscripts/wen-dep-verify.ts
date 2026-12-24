/**
 * wen-dep-verify.ts — bounded compile-verification of dep-having wEn files.
 * Fetches transitive deps from wEn main (budget-capped), stubs external
 * npm packages, maps @/lib/v1/* and relative imports, runs tsc --noEmit.
 */
import { mkdirSync, writeFileSync, readdirSync } from "fs";
import { resolveTargetToken } from "../src/lib/pipeline/target/target-store";
import { fetchTargetFile } from "../src/lib/pipeline/target/target-github";
import { execSync } from "child_process";
import { join } from "path";

const REPO = "craighckby-stack/wEn";
const ROOT = "/tmp/wen-depcheck/src";
const FETCH_BUDGET = 24;
const ENTRY = process.argv.slice(2); // paths within wEn to verify

let budget = FETCH_BUDGET;
const fetched = new Set<string>();
const external = new Set<string>();
const tokenHolder: { token: string | null } = { token: null };

const IMPORT_RE = /(?:import[\s\S]*?from\s*|export[\s\S]*?from\s*|import\s*\(\s*)['"]([^'"]+)['"]/g;

class DependencyVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DependencyVerificationError";
  }
}

class PathResolver {
  private root: string;
  
  constructor(root: string) {
    this.root = root;
  }
  
  wsl(p: string): string {
    // Map a wEn path to our local mirror path (within src/)
    const rel = p.replace(/^src\//, "").replace(/^@\/lib\//, "lib/").replace(/^@\/app\//, "app/").replace(/^@\/components\//, "components/");
    return join(this.root, rel);
  }
  
  fetchedPathToLocalDir(localPath: string): string {
    return localPath.split("/").slice(0, -1).join("/");
  }
  
  localToWEn(absLocal: string): string | null {
    const norm = absLocal.replace(/\\/g, "/");
    const idx = norm.indexOf("/wen-depcheck/src/");
    if (idx === -1) return null;
    const rel = norm.slice(idx + "/wen-depcheck/src/".length);
    return rel.startsWith("lib/") || rel.startsWith("app/") || rel.startsWith("components/") ? "src/" + rel : rel;
  }
}

class ImportWalker {
  private pathResolver: PathResolver;
  private fetched: Set<string>;
  private budget: number;
  private token: string | null;
  private repo: string;
  
  constructor(
    pathResolver: PathResolver,
    fetched: Set<string>,
    budget: number,
    token: string | null,
    repo: string
  ) {
    this.pathResolver = pathResolver;
    this.fetched = fetched;
    this.budget = budget;
    this.token = token;
    this.repo = repo;
  }
  
  async fetchInto(wPath: string): Promise<string | null> {
    // Try extension variants for extensionless specifiers
    const variants = /\.(ts|tsx)$/.test(wPath) ? [wPath] : [wPath + ".ts", wPath + "/index.ts", wPath + ".tsx", wPath];
    for (const v of variants) {
      if (this.fetched.has(v)) return this.pathResolver.wsl(v);
      if (this.budget <= 0) return null;
      this.budget -= 1;
      this.fetched.add(v);
      const res = await fetchTargetFile(this.repo, v, "main", this.token);
      if (!res.ok) continue;
      const local = this.pathResolver.wsl(v);
      mkdirSync(local.split("/").slice(0, -1).join("/"), { recursive: true });
      writeFileSync(local, res.file.content);
      return local;
    }
    return null;
  }
  
  async walkImports(localPath: string, depth: number): Promise<void> {
    if (depth > 6) return;
    const src = (await import("fs")).readFileSync(localPath, "utf8");
    for (const m of src.matchAll(IMPORT_RE)) {
      const spec = m[1];
      let resolved: string | null = null;
      if (spec.startsWith("@/")) {
        const wPath = "src/" + spec.slice(2);
        resolved = await this.fetchInto(wPath);
        if (resolved) await this.walkImports(resolved, depth + 1);
      } else if (spec.startsWith(".") || spec.startsWith("../")) {
        // resolve relative to the importing file's wEn path
        const wPathDir = this.pathResolver.fetchedPathToLocalDir(localPath); // local dir
        const abs = join(wPathDir, spec);
        // try ts extension variants
        for (const ext of [".ts", "/index.ts", ".tsx", ""]) {
          const wEnPath = this.pathResolver.localToWEn(abs + ext);
          if (!wEnPath) continue;
          resolved = await this.fetchInto(wEnPath);
          if (resolved) { await this.walkImports(resolved, depth + 1); break; }
        }
      } else if (!spec.startsWith("node:") && !spec.startsWith("next") && !spec.startsWith("react")) {
        external.add(spec);
      }
    }
  }
}

const pathResolver = new PathResolver(ROOT);
const importWalker = new ImportWalker(pathResolver, fetched, budget, tokenHolder.token, REPO);

async function main() {
  tokenHolder.token = await resolveTargetToken();
  if (!tokenHolder.token) { console.log("FATAL: no PAT"); process.exit(1); }
  mkdirSync(ROOT, { recursive: true });

  const entryLocals: string[] = [];
  for (const e of ENTRY) {
    // Entry files exist only on their own wEn branches — we already hold
    // their cleaned local copies; seed the walk from them directly.
    const local = pathResolver.wsl(e);
    mkdirSync(local.split("/").slice(0, -1).join("/"), { recursive: true });
    const localCopy = e.includes("auto-test-core")
      ? "/home/z/my-project/.zscripts/wen-harvest/refactor_auto-test-standalone__src_lib_v1_auto-test-core.ts"
      : "/home/z/my-project/.zscripts/wen-harvest/enhanced-audit-scaffolding__scripts_verify-v1-audit-temp.ts";
    writeFileSync(local, (await import("fs")).readFileSync(localCopy, "utf8"));
    fetched.add(e);
    entryLocals.push(local);
    await importWalker.walkImports(local, 0);
  }

  // Stub external npm packages + next/server etc.
  mkdirSync(join(ROOT, "_stubs"), { recursive: true });
  const stubTargets = new Set<string>(["next/server", ...external]);
  let decl = "";
  for (const t of stubTargets) {
    decl += `declare module "${t}";\n`;
  }
  writeFileSync(join(ROOT, "_stubs", "globals.d.ts"), decl + "declare module 'next/server' { export class NextRequest extends Request {} export class NextResponse extends Response { static json(body: unknown, init?: ResponseInit): NextResponse { return undefined as never } } }");

  // Re-copy candidate local files at their real wEn paths (already seeded
  // above from local copies); only the ones passed as entries.
  const verifyList: string[] = [...entryLocals];

  writeFileSync("/tmp/wen-depcheck/tsconfig.json", JSON.stringify({
    compilerOptions: {
      strict: true, skipLibCheck: true, noEmit: true, target: "es2022",
      module: "esnext", moduleResolution: "bundler", esModuleInterop: true,
      baseUrl: ".", paths: { "@/*": ["src/*"] },
      lib: ["dom", "es2022"], types: ["node"],
    }, include: ["src/**/*.ts", "src/**/*.d.ts"],
  }, null, 2));

  console.log(`fetched ${fetched.size} files (budget ${FETCH_BUDGET}) · external stubs: ${[...external].join(", ") || "none"}`);
  let out = "";
  try {
    out = execSync("npx tsc -p /tmp/wen-depcheck/tsconfig.json 2>&1", { cwd: "/home/z/my-project", encoding: "utf8", timeout: 120000 });
  } catch (e: unknown) {
    out = (e as { stdout?: string; message?: string }).stdout ?? (e as Error).message ?? String(e);
  }
  const lines = out.split("\n").filter(l => l.trim() && !l.includes("npm notice"));
  const errLines = lines.filter(l => /error TS/.test(l));
  const candidateErrors = errLines.filter(l => l.includes("auto-test-core") || l.includes("verify-v1-audit-temp"));
  console.log(`tsc errors total: ${errLines.length}`);
  console.log(`errors IN CANDIDATE FILES: ${candidateErrors.length}`);
  for (const l of candidateErrors.slice(0, 10)) console.log("  " + l.slice(0, 180));
  // Sample of dep-side errors (fetched wEn code may not be strict-clean; informational)
  for (const l of errLines.filter(l => !candidateErrors.includes(l)).slice(0, 5)) console.log("  dep:", l.slice(0, 160));
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });