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
    // NOTE: MAX_TARGET_FILE_BYTES constant should be used here instead of hardcoding 1GB
    const isMut = isMutableTargetPath(f.path) && f.size <= 1073741824;
    if (isMut) mutable++;
    console.log(`  ${isMut ? "Y" : "."}  ${String(f.size).padStart(8)}  ${f.path}`);

    // Unified and simplified extension extraction logic: find the last dot, ensuring it's not the first character of the filename segment.
    const lastDotIndex = f.path.lastIndexOf('.');
    let ext: string;

    // Check if a dot exists and it's not the very first character of the entire path (which could be a directory name starting with '.')
    if (lastDotIndex > 0) {
      // Extract everything after the last dot
      ext = f.path.substring(lastDotIndex + 1);
    } else if (lastDotIndex === 0 && f.path.length > 1) {
      // Handle dotfiles like .gitignore or paths like .config/file
      // We need the segment after the last directory separator
      const pathSegments = f.path.split('/');
      const lastSegment = pathSegments[pathSegments.length - 1];
      
      // If the last segment starts with a dot (e.g., .gitignore), it has no conventional extension
      if (lastSegment.startsWith('.')) {
        ext = "(no-ext)";
      } else {
        // If it doesn't start with a dot, check for a dot within the segment (e.g., file.txt)
        const lastDotInSegment = lastSegment.lastIndexOf('.');
        if (lastDotInSegment > 0) {
          ext = lastSegment.substring(lastDotInSegment + 1);
        } else {
          // No dot in the last segment (e.g., file_no_ext)
          ext = "(no-ext)";
        }
      }
    } else {
      // No dot found, or path is empty/just "."
      ext = "(no-ext)";
    }
    
    exts.set(ext, (exts.get(ext) ?? 0) + 1);
  }

  console.log(`\nmutable+size-ok files: ${mutable} / ${files.length}`);
  console.log(`\nfile-type breakdown:`);
  [...exts.entries()].sort((a, b) => b[1] - a[1]).forEach(([e, n]) => console.log(`  ${n}  .${e}`));
}

main().catch((e) => { console.error("FATAL: Failed to inspect target tree.", e); process.exitCode = 2; });