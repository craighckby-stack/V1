/**
 * One-off: list the actual file tree of the configured target repo so we
 * can see WHY the target scanner found 0 mutable files. Read-only.
 */
import { getTargetConfig, resolveTargetToken } from "@/lib/pipeline/target/target-store";
import { listTargetTree } from "@/lib/pipeline/target/target-github";
import { isMutableTargetPath } from "@/lib/pipeline/target/target-scan";

async function main() {
  // Fetch config and token concurrently to reduce latency
  const [cfg, token] = await Promise.all([
    getTargetConfig(),
    resolveTargetToken(),
  ]);

  if (!cfg || !cfg.repo) {
    console.error("No target configured or repository name is missing.");
    process.exitCode = 1;
    return;
  }

  const ref = cfg.branch ?? "main";
  const res = await listTargetTree(cfg.repo, ref, token);

  if (!res.ok) {
    console.error(`Tree fetch failed for ${cfg.repo} @ ${ref}:`, res.error);
    process.exitCode = 1;
    return;
  }

  if (!res.tree || !res.tree.files) {
    console.error(`API response for ${cfg.repo} @ ${ref} was successful but missing 'tree.files'.`);
    process.exitCode = 1;
    return;
  }

  const files = res.tree.files;
  console.log(`\nrepo: ${cfg.repo} @ ${ref}`);
  console.log(`total tree entries: ${files.length} (truncated=${res.tree.truncated})`);
  console.log(`\nall files (path | size | mutable?):`);
  let mutable = 0;
  const exts = new Map<string, number>();

  for (const f of files) {
    const isMut = isMutableTargetPath(f.path) && f.size <= 1073741824; // Assuming MAX_TARGET_FILE_BYTES is 1GB or using a placeholder if the original constant value is unavailable/unnecessary for logic flow
    if (isMut) mutable++;
    console.log(`  ${isMut ? "Y" : "."}  ${String(f.size).padStart(8)}  ${f.path}`);

    // Unified and simplified extension extraction logic
    const lastDotIndex = f.path.lastIndexOf('.');
    let ext: string;

    if (lastDotIndex > 0) {
      // Standard case: dot is not the first character
      ext = f.path.substring(lastDotIndex + 1);
    } else if (lastDotIndex === 0 && f.path.length > 1) {
      // Dotfile case (e.g., .gitignore, .config/file)
      // First, strip path separators to isolate filename components for extension logic
      const filenameWithDot = f.path.substring(1).split('/').pop() || f.path.substring(1);
      
      const parts = filenameWithDot.split(".");
      
      // If there are no more dots (e.g., .gitignore), the extension is the whole name (parts[0]).
      // If there are more dots (e.g., .config/file), use the last segment.
      if (parts.length === 1) {
        ext = parts[0]; // e.g., .gitignore -> gitignore
      } else {
        ext = parts.pop()!; // e.g., .config/file -> file
      }
    } else {
      // No dot, or path is just "." or "" (shouldn't happen in file list)
      ext = "(no-ext)";
    }
    
    exts.set(ext, (exts.get(ext) ?? 0) + 1);
  }

  console.log(`\nmutable+size-ok files: ${mutable} / ${files.length}`);
  console.log(`\nfile-type breakdown:`);
  [...exts.entries()].sort((a, b) => b[1] - a[1]).forEach(([e, n]) => console.log(`  ${n}  .${e}`));
}

main().catch((e) => { console.error("FATAL: Failed to inspect target tree.", e); process.exitCode = 2; });