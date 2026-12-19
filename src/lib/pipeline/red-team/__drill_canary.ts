/**
 * GUARD-DRILL CANARY — the target file for the typecheck differential
 * drill (guard-drill.ts GD5). Real on disk, zero imports, referenced by
 * nothing: its ONLY role is to exist as a stable member of the tsconfig
 * program so that typecheckRefactor's in-memory substitution has a real
 * path to substitute into. (A synthetic path that does not exist on disk
 * is silently dropped from the program roots — the drill verified this
 * empirically: substitution into a phantom path compiles nothing and
 * always "passes". Hence a real file.)
 *
 * DO NOT import this file. DO NOT delete it. It lives under
 * src/lib/pipeline/red-team/ (PROTECTED_PREFIXES) — the loop can never
 * mutate or remove it. If its content changes, guard-drill.ts's clean
 * control must be kept in sync (it reads the disk content at drill time,
 * so the control stays honest automatically).
 */

export interface DrillOpts {
  scale: number;
}

export function drillScale(n: number, opts: DrillOpts): number {
  return n * opts.scale;
}
