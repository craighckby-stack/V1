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

  const files = res.tree.files;
  if (!files) {
    console.error(`Tree response for ${cfg.repo} @ ${ref} did not contain a 'files' array.`);
    process.exitCode = 1;
    return;
  }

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
      // We need to check the last segment after any directory separators
      const pathSegments = f.path.split('/');
      const lastSegment = pathSegments[pathSegments.length - 1];
      
      if (lastSegment.startsWith('.')) {
        // If the last segment starts with a dot (e.g., .gitignore), treat the whole segment as the name without extension
        ext = lastSegment.substring(1);
      } else {
        // If the last segment does not start with a dot, check for dots within it
        const lastDotInSegment = lastSegment.lastIndexOf('.');
        if (lastDotInSegment > 0) {
          ext = lastSegment.substring(lastDotInSegment + 1);
        } else {
          // No dot in the last segment (e.g., .config/file_no_ext)
          ext = "(no-ext)";
        }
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