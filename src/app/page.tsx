"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConsoleStream, type ConsoleLine } from "./display/console-stream";
import { OraclePanel } from "@/components/pipeline/oracle-panel";
import { TargetPanel } from "@/components/pipeline/target-panel";
import { executeTargetCommand } from "@/lib/console-commands";
import { SelfModelPanel } from "@/components/pipeline/self-model-panel";
import { EfficacyPanel } from "@/components/pipeline/efficacy-panel";
import { DefensePanel } from "@/components/pipeline/defense-panel";
import { BranchesPanel } from "@/components/pipeline/branches-panel";
import { MergeBackPanel } from "@/components/pipeline/merge-back-panel";
import { BootSplash } from "@/components/pipeline/boot-splash";
import { ApiUnlock } from "@/components/pipeline/api-unlock";
import { GeminiPanel } from "@/components/pipeline/gemini-panel";
import { NvidiaPanel } from "@/components/pipeline/nvidia-panel";
import { AstDiffModal } from "@/components/pipeline/ast-diff-modal";
import { useLoopSocket } from "@/hooks/use-loop-socket";
import { usePipelineStore } from "@/lib/pipeline-store";
import { readJsonSafe } from "@/lib/http-json";

interface LogEntry {
  timestamp: string;
  message: string;
  type: "info" | "success" | "warn" | "error";
}

interface LlmGate {
  active: boolean;
  remainingMs: number;
  endsAtMs: number;
  level: number; // 1=2min, 2=5min, 3=15min, 4=30min escalation
}

/** Per-file saturation state (phase 1: lockout-on-stable). Keyed by
 *  repo-relative file path. A file is `lockedOut` after
 *  SATURATION_THRESHOLD (3) consecutive no-growth cycles. Since
 *  2026-11-26 the lockout AUTO-RELOCKS when its escalating cooldown
 *  expires (5m doubling to a 24h cap); [unlock] forces it immediately,
 *  PINless. The UI shows "PASS COMPLETE" when all eligible files are
 *  locked (transient — the next cooldown expiry re-opens one). */
interface FileSaturation {
  consecutiveNoGrowth: number;
  lockedOut: boolean;
  lockedAt: string | null;
  lastNoGrowthReason: string | null;
  enhancementsThisPass: number;
  /** Times locked out this process — doubles the auto-relock cooldown.
   *  Optional: absent in older worker payloads (treated as 1). */
  lockCount?: number;
}
type SaturationMap = Record<string, FileSaturation>;

interface SelfEnhanceStatus {
  running: boolean;
  /** Cripple-check F8: false = the loop worker process is unreachable
   *  (dead/respawning). Without it, "stopped" and "worker down" were
   *  indistinguishable in the UI. Optional for backward compat with
   *  older payloads. */
  workerReachable?: boolean;
  stats: {
    totalScanned: number;
    totalEnhanced: number;
    totalReverted: number;
    totalPushed: number;
    testsWritten: number;
    cyclesCompleted: number;
    lastEnhancementAt: string | null;
  };
  logs: LogEntry[];
  currentFile: string | null;
  saturation?: SaturationMap;
  llmGate?: LlmGate;
  /** Network/outage state (10-day endurance test — net-status.ts).
   *  offline=true = the loop is in OFFLINE mode: cycles idle, deterministic
   *  SelfTasks still apply locally, pushes defer (commit-only) until the
   *  probe recovers. Optional for backward compat with older workers. */
  net?: {
    offline: boolean;
    since: string | null;
    consecutiveFailures: number;
    lastError: string | null;
    lastSource: string | null;
    lastSuccessAt: string | null;
    nextProbeAt: number | null;
    probeIntervalMs: number;
    totalSuppressedPushFailures: number;
  };
  /** Operator mutation freeze — true while the system is locked in its
   *  current state (no code mutation, no commits, no pushes anywhere).
   *  The dashboard shows a FROZEN chip + a [FREEZE]/[UNFREEZE] control.
   *  Optional for backward compat with older payloads. */
  mutationFrozen?: boolean;
  /** When frozen: who locked it, when, and why (for the chip tooltip). */
  freezeState?: { at: string; by: string; reason?: string } | null;
  /** Operator unrestricted-files mode — true while every PATH restriction
   *  is lifted (protected files, prefixes, scaffolding all in scope;
   *  content gates still enforce). Drives the UNRESTRICTED chip + the
   *  [UNRESTRICTED]/[RESTRICT] header toggle. Optional for backward
   *  compat with older payloads. */
  filesUnrestricted?: boolean;
  /** When unrestricted: who enabled it, when, and why (chip tooltip). */
  unrestrictedState?: { at: string; by: string; reason?: string } | null;
}

interface PushTargetInfo {
  configured: boolean;
  repo?: string;
  branch?: string;
  createdRepo?: boolean;
  lastPushAt?: string | null;
  lastPushSha?: string | null;
  lastPushError?: string | null;
  lastBranchNumber?: number;
}

/** One row of the system's self-generated task queue (static analysis finding). */
interface SelfTask {
  id: string;
  kind: string;
  filePath: string;
  line: number;
  evidence: string;
  priority: number;
  status: string;
  attempts: number;
  deferred: number;
  lastError: string | null;
  fixSummary: string | null;
  commitSha: string | null;
  createdAt: string;
  updatedAt: string;
  doneAt: string | null;
}

interface QueueCounts {
  pending: number;
  in_progress: number;
  done: number;
  failed: number;
  skipped: number;
  lastScanAt: string | null;
}

/** A proposed plan from the chat agent — nothing changes until 'task apply'. */
interface ChatTaskPlan {
  ok: boolean;
  userGoal: string;
  understanding: string;
  files: Array<{ path: string; action: "modify" | "create"; reason: string }>;
  summary: string;
  error?: string;
}

interface ChatTaskApplyResult {
  ok: boolean;
  results: Array<{
    path: string;
    applied: boolean;
    reason: string;
    diffBytes: number;
  }>;
  pushed: boolean;
  commitSha?: string;
  error?: string;
}

/** Render a proposed plan as terminal lines (shared by 'task <goal>' and 'task show'). */
function renderPlan(p: ChatTaskPlan): string[] {
  return [
    "PROPOSED PLAN (nothing has changed yet):",
    `  goal:          ${p.userGoal}`,
    `  understanding: ${p.understanding}`,
    "  files:",
    ...p.files.map((f) => `    ${f.action.padEnd(7)} ${f.path} — ${f.reason}`),
    `  summary:       ${p.summary}`,
    "",
    "Type 'task apply' to execute (each file LLM-rewritten, tsc-gated,",
    "committed and pushed as proof), or 'task deny' to discard.",
  ];
}

// Color system — simplified to the extreme:
//   red   = errors only
//   white = everything else (all logs, boot, commands, output, header, buttons)
// No green, no yellow. Red is the single alarm color.
const PROMPT_COLOR = "#e0e0e0";
const TEXT_COLOR = "#e0e0e0";
const DIM_COLOR = "#777777";
const USER_INPUT_COLOR = "#ffffff";
const ERROR_COLOR = "#ff4444";
const WARN_COLOR = "#ffaa33"; // LLM cooldown countdown + other warn-state chips
// (the hot-swap chip's green lives in the .lswap[data-hot] CSS rule below)

// Shared styles for the config panel (kept DOS-themed to match the terminal)
const cfgInputStyle = {
  flex: 1,
  minWidth: 0, // allow shrink below intrinsic width in squeezed flex rows (mobile PAT paste)
  background: "#000",
  border: `1px solid ${DIM_COLOR}`,
  color: USER_INPUT_COLOR,
  fontFamily: "inherit",
  fontSize: "inherit",
  padding: "4px 6px",
  outline: "none",
  caretColor: PROMPT_COLOR,
};
const cfgBtnStyle = {
  background: "#000",
  border: `1px solid ${DIM_COLOR}`,
  color: PROMPT_COLOR,
  fontFamily: "inherit",
  fontSize: "inherit",
  padding: "4px 10px",
  cursor: "pointer",
  /* Panel action keys must never wrap: in a squeezed mobile header row
     '[ MAKE PUBLIC ]' used to break into a 3-line vertical stack. */
  whiteSpace: "nowrap" as const,
  flexShrink: 0 as const,
};

/** Cap for the unified console stream — long sessions (the loop never
 *  stops logging) must not grow consoleLines (and its DOM) without bound.
 *  Oldest lines drop off the top, like a real terminal's scrollback.
 *  2000 lines ≈ 20 viewports of history: scrollback mode (follow paused)
 *  is only useful if the history being read actually STAYS in the buffer
 *  while new logs append — at the old 400-line cap, a reader watching a
 *  busy loop could literally have the paragraph they were reading trim
 *  out from under them. 2000 simple text divs is still cheap for the
 *  DOM; the line-cap slice keeps the bound. */
const CONSOLE_LINE_CAP = 2000;

// readJsonSafe (from @/lib/http-json): defensive JSON parse for operator-
// visible handlers — a dev-server restart / OOM mid-request makes the
// gateway answer with an HTML error page, and a bare `res.json()` surfaced
// the useless "Unexpected token '<'" SyntaxError in every panel/console
// error slot. Null on non-JSON; callers render an honest message instead.

/** Header chrome button — DOS-styled square key. Shared CSS lives in the
 *  <style> block inside the header (.lbtn family). Dialog openers get
 *  aria-haspopup/aria-expanded plus an inverted "pressed key" look while
 *  their panel is open, so the header doubles as a status strip: you can
 *  always see which panels are on screen. */
function HeaderBtn(props: {
  label: string;
  onClick: () => void;
  title?: string;
  /** The button opens a dialog → expose dialog semantics. */
  dialog?: boolean;
  /** The dialog is currently open → render the inverted pressed look. */
  active?: boolean;
  /** Utility commands (CLEAR) get the dimmest tier of the hierarchy. */
  ghost?: boolean;
}) {
  const { label, onClick, title, dialog, active, ghost } = props;
  const cls = [
    "lbtn",
    ghost ? "lbtn--ghost" : "",
    active ? "lbtn--on" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button
      type="button"
      className={cls}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      title={title}
      aria-label={title ?? label}
      {...(dialog ? { "aria-haspopup": "dialog" as const, "aria-expanded": !!active } : {})}
    >
      [{label}]
    </button>
  );
}

export default function Home() {
  // ── REAL-TIME LOOP STATE (WebSocket) ───────────────────────────────
  // Mounts the socket.io connection to the loop-ws mini-service
  // (/ ?XTransformPort=3003 → Caddy → :3003). The hook pushes every
  // `state` event into the shared store and flips wsConnected — the
  // header's "ws live/ws idle" indicator reads it. (The hook existed
  // but was never mounted: the header permanently showed "ws idle" and
  // the dashboard silently ran on HTTP-poll fallback.)
  useLoopSocket();
  // WS transport indicator (the comment above promised one for months —
  // this is it). Reads the connection flag the hook flips on
  // connect/disconnect/connect_error; rendered in the header strip below.
  const wsConnected = usePipelineStore((s) => s.wsConnected);

  const [status, setStatus] = useState<SelfEnhanceStatus | null>(null);
  const [pushTarget, setPushTarget] = useState<PushTargetInfo | null>(null);
  // Boot splash — true until the observer enters the Loop. Rendered from
  // the very first paint (opaque black overlay, so there is no flash of
  // the system underneath); BootSplash itself decides cold vs warm boot
  // from the session flag after mount.
  const [bootSplash, setBootSplash] = useState(true);
  const [input, setInput] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);
  // Unified console stream — boot, commands, output, and live server logs
  // all flow in ONE chronological timeline. This fixes the "logs generate in
  // the middle" issue: previously logs rendered as a separate block ABOVE
  // the terminal section, so streaming logs appeared in the middle of the
  // screen. Now everything is one stream — new activity (command output OR
  // loop logs) always appears at the bottom near the prompt, like a real
  // terminal with a background process.
  // NOTE: ConsoleLine type is imported from ./display/console-stream (the
  // mutable display layer). page.tsx owns the STATE (consoleLines) but the
  // RENDERING is delegated to the display component, which the loop can
  // refactor freely. The boundary: page.tsx = control surface (protected),
  // display/ = presentation (mutable).
  const [consoleLines, setConsoleLines] = useState<ConsoleLine[]>([
    { id: "boot-0", type: "system", text: "(c) 2026 craighckby-stack" },
    { id: "boot-1", type: "system", text: "" },
    { id: "boot-2", type: "system", text: "Type 'help' for commands." },
    { id: "boot-3", type: "system", text: "" },
  ]);

  // Task engine state — queue counts (polled) + pending chat-task plan
  const [queue, setQueue] = useState<QueueCounts | null>(null);
  const [pendingPlan, setPendingPlan] = useState<ChatTaskPlan | null>(null);

  // Loop start/stop busy state (for the [STOP]/[START] header button)
  const [loopBusy, setLoopBusy] = useState(false);

  // Config panel state
  const [configOpen, setConfigOpen] = useState(false);
  const [cfgToken, setCfgToken] = useState("");
  const [cfgRepo, setCfgRepo] = useState("");
  const [cfgPublic, setCfgPublic] = useState(false);
  const [cfgAutoCreate, setCfgAutoCreate] = useState(false);
  const [cfgShowToken, setCfgShowToken] = useState(false);
  const [cfgLoading, setCfgLoading] = useState(false);
  const [cfgError, setCfgError] = useState<string | null>(null);
  const [cfgStatusMsg, setCfgStatusMsg] = useState<string | null>(null);
  const [cfgTarget, setCfgTarget] = useState<PushTargetInfo | null>(null);
  // Repo visibility — drives the MAKE PUBLIC / MAKE PRIVATE button so the
  // share-link 404 (private repo → unauthenticated viewers can't open
  // commit links) is fixable in one click without leaving the terminal.
  const [cfgRepoPrivate, setCfgRepoPrivate] = useState<boolean | null>(null);
  const [cfgVisLoading, setCfgVisLoading] = useState(false);
  // Archaeology miner — in-flight flag for the MINE HISTORY button.
  const [cfgArchLoading, setCfgArchLoading] = useState(false);

  // Oracle panel state — the system's prophecy/evaluation subsystem.
  // open/close is the only state page.tsx owns; the panel manages its
  // own polling, fetch, and rendering internally (see OraclePanel).
  const [oracleOpen, setOracleOpen] = useState(false);
  // Target panel (rea revival, DIRECTIONS.md Direction 3): the 6-stage
  // verified pipeline pointed at an EXTERNAL repository. Same modal
  // pattern as Oracle — page owns open/close, the panel owns the rest.
  const [targetOpen, setTargetOpen] = useState(false);
  // Self-model panel (audit 7): the loop's measured self-knowledge —
  // bandit scores, calibration curve, Brier verdict. Same modal pattern.
  const [selfModelOpen, setSelfModelOpen] = useState(false);
  // Efficacy panel (Phase 0, Learning Efficacy Milestone): read-only
  // telemetry answering "does accumulated experience help" — lesson
  // ablation split, repeat-failure rate, adoption survival, lesson
  // population health. Same modal pattern as SelfModelPanel.
  const [efficacyOpen, setEfficacyOpen] = useState(false);
  // Defense panel: duress/safe-mode + red-team + secret-scan. The panel
  // owns its own polling like OraclePanel. See docs/CONCEPTS-GRAFTED.md.
  const [defenseOpen, setDefenseOpen] = useState(false);

  // BranchesPanel — the loop's mutation history on GitHub (each loop-NN
  // branch = one successful self-enhancement). On-demand fetch (not
  // polled) so it doesn't burn GitHub API quota. Opened from the
  // [BRANCHES] header button.
  const [branchesOpen, setBranchesOpen] = useState(false);
  // MergeBackPanel — reviewed catch-up of a retained loop-NN branch into
  // the operator-curated main. The loop creates loop-NN branches but has
  // no path back to main; this panel is that path (typecheck-gated). On-
  // demand fetch. Opened from the [MERGE-BACK] header button.
  const [mergeBackOpen, setMergeBackOpen] = useState(false);
  // LLM provider config (polled for the [START] prerequisite tooltip +
  // the onboarding sequence). The key itself is never returned.
  const [llmConfig, setLlmConfig] = useState<{ configured: boolean; nvidiaConfigured?: boolean } | null>(null);
  // own polling of /api/self-enhance/llm-config while open (key is
  // never returned). Opened from the [GEMINI] header button.
  const [geminiOpen, setGeminiOpen] = useState(false);
  // NvidiaPanel — tier-1 LLM provider. Same polling cadence, opened
  // from the [NVIDIA] header button. The panel and GeminiPanel share
  // the same singleton LlmConfig row (different columns); a save in
  // either reboots the loop once.
  const [nvidiaOpen, setNvidiaOpen] = useState(false);
  // Live-enhancement banner: track the last file the loop was working on so
  // the banner stays visible between files (currentFile goes null briefly
  // between enhanceFile calls — without this, the banner would flash
  // "idle" for ~50ms between every file and look broken).
  const [lastSeenFile, setLastSeenFile] = useState<string | null>(null);
  // Spinner frame — rotates every 200ms while the loop is actively
  // enhancing. Cheap state, only ticks when running && currentFile.
  const [spinnerFrame, setSpinnerFrame] = useState(0);
  useEffect(() => {
    if (!status?.running || !status?.currentFile) return;
    const t = setInterval(() => setSpinnerFrame((f) => (f + 1) % 8), 200);
    return () => clearInterval(t);
  }, [status?.running, status?.currentFile]);
  // Track the currentFile → lastSeenFile so the banner persists.
  useEffect(() => {
    if (status?.currentFile) {
      setLastSeenFile(status.currentFile);
    }
  }, [status?.currentFile]);
  // Hot-swap indicator — shows the running pipeline fingerprint + swap
  // count next to [START], so the operator can see the system is live-
  //   swapping its own code. Polled alongside the self-enhance status.
  const [hotSwapStatus, setHotSwapStatus] = useState<{
    swapCount: number;
    runningFingerprint: string;
  } | null>(null);

  const logRef = useRef<HTMLDivElement>(null);
  // "Stick to bottom" tail-follow: the auto-scroll effect below yanks the
  // console to the bottom ONLY when the user is already at (or near) the
  // bottom. Once the user scrolls up to read history, we stop fighting
  // them — new lines still append at the bottom of the scrollback, but
  // the viewport stays where they put it. A ref (not state) is enough
  // for the effect (it reads the ref synchronously); the MIRRORED state
  // below exists only so the UI can render the follow-paused badge.
  // The threshold (40px) tolerates sub-pixel rounding so the last line
  // stays visible without re-snapping.
  const stickToBottomRef = useRef(true);
  const [followPaused, setFollowPaused] = useState(false);
  const STICK_BOTTOM_THRESHOLD_PX = 40;
  const onConsoleScroll = () => {
    const el = logRef.current;
    if (!el) return;
    const distanceFromBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight;
    const next = distanceFromBottom <= STICK_BOTTOM_THRESHOLD_PX;
    stickToBottomRef.current = next;
    // State mirrors the ref ONLY on flips (scroll events fire per-pixel —
    // an unguarded setState here would re-render on every tick of a drag).
    // followPaused is the INVERSE of next (stick); the guard keeps the
    // updater a no-op until the boolean actually changes.
    setFollowPaused((prev) => (prev === !next ? prev : !next));
  };
  // ── Keyboard scrollback (2026-11-17, the "still not able to scroll up"
  // report) ────────────────────────────────────────────────────────────
  // The terminal input always owns focus (click-to-focus), ArrowUp/Down
  // are command history, and PageUp did NOTHING — the input is outside
  // the console's scroll container, so the browser had no scrollable
  // ancestor to act on. Mouse-wheel scrolling worked, but a terminal UI
  // without keyboard scrollback is broken UX. These helpers give the
  // prompt full scrollback control, terminal-style:
  //   PageUp / Shift+PageUp   → up one page   (follow pauses)
  //   PageDown / Shift+PageDown → down one page (bottom re-engages follow)
  //   Shift+ArrowUp/ArrowDown → up/down ~3 lines
  //   Shift+Home              → top of scrollback
  //   Shift+End               → bottom + follow resumes
  // The scroll events these produce flow through onConsoleScroll, so the
  // stick flag + paused badge stay consistent with wheel/touch scrolling.
  const SCROLL_LINE_HEIGHT_PX = 20; // ~1 console line (14px font, 1.4 lh)
  // Flip the stick state OFF right now, from inside the user's input
  // event — NOT from the async scroll event. See the native-listener
  // effect below for why the timing matters.
  const pauseFollowNow = () => {
    stickToBottomRef.current = false;
    setFollowPaused(true);
  };
  const scrollConsoleBy = (dy: number) => {
    if (!Number.isFinite(dy)) return;
    const el = logRef.current;
    if (!el) return;
    // Unstick BEFORE the scroll (not after, not via the async scroll
    // event): if a log append lands between the keyboard scroll and the
    // scroll event's dispatch, the auto-snap effect would otherwise read
    // a stale stick=true and yank the reader back to the bottom.
    if (dy < 0) pauseFollowNow();
    el.scrollBy({ top: dy, behavior: "auto" });
  };
  const scrollConsoleTo = (pos: "top" | "bottom") => {
    const el = logRef.current;
    if (!el) return;
    el.scrollTop = pos === "top" ? 0 : el.scrollHeight;
    // Explicit jumps update the stick state immediately (the scroll event
    // does it too, but setting the ref here keeps even a clamped no-op
    // scroll — already at top — semantically correct).
    stickToBottomRef.current = pos === "bottom";
    setFollowPaused(pos !== "bottom");
  };
  const scrollConsolePage = (dir: 1 | -1) => {
    const el = logRef.current;
    if (!el) return;
    // 80% of the viewport height — a full page would hide the overlap
    // line that anchors the reader's position between hops.
    scrollConsoleBy(dir * Math.max(120, el.clientHeight * 0.8));
  };

  // ── THE TAIL-FOLLOW RACE FIX (the "scroll-up STILL not working" report)
  // ────────────────────────────────────────────────────────────────────
  // Why scroll-up kept losing: the ONLY thing that cleared
  // stickToBottomRef was onConsoleScroll — but scroll events dispatch
  // ASYNCHRONOUSLY, after the browser has already moved scrollTop. When
  // logs append every couple of seconds (status polls, oracle events,
  // command output), the auto-snap effect on [lastLogId] could run in
  // that gap, read a stale stick=true, and slam the viewport back to the
  // bottom before the user's scroll event ever recorded their intent.
  // The reader loses every race — scrolling up feels simply broken.
  //
  // The fix is the one every real terminal uses (xterm.js included):
  // capture the reader's intent SYNCHRONOUSLY on the INPUT events, which
  // run in the same task as the user's gesture — strictly before any
  // pending append effect can fight back:
  //   wheel (up)    → following stops immediately
  //   touchmove     → any touch-drag of the log view pauses follow
  //   pointerdown   → click/drag in the scrollback (text selection,
  //                   scrollbar drag) is reading intent → pause follow
  // Re-engaging stays automatic + unchanged: land within 40px of the
  // bottom (wheel down, PageDown, touch flick) and onConsoleScroll
  // re-sticks; Shift+End and clicking the follow-paused badge resume
  // directly. ctrl+wheel is left alone (browser zoom, not scrolling).
  useEffect(() => {
    const el = logRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return; // pinch-zoom / ctrl+wheel = zoom, not scroll
      if (e.deltaY < 0) pauseFollowNow();
    };
    const onTouchMove = () => pauseFollowNow();
    const onPointerDown = () => pauseFollowNow();
    el.addEventListener("wheel", onWheel, { passive: true, capture: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true, capture: true });
    el.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      el.removeEventListener("wheel", onWheel, { capture: true });
      el.removeEventListener("touchmove", onTouchMove, { capture: true });
      el.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, []);
  const inputRef = useRef<HTMLInputElement>(null);
  const cfgTokenRef = useRef<HTMLInputElement>(null);
  const cfgRepoRef = useRef<HTMLInputElement>(null);
  // Header button strip (mobile ticker). Drag-pan bookkeeping: `moved`
  // suppresses the synthesized click after a real drag — a drag ending on
  // [START] must never START the loop.
  const lbtnRowRef = useRef<HTMLDivElement>(null);
  const rowDragRef = useRef({ down: false, moved: false, startX: 0, startScroll: 0, pointerId: -1 });
  // Which ends of the strip still hide keys (drives the edge fades).
  const [lbtnRowEdges, setLbtnRowEdges] = useState({ left: false, right: false });
  // ── Header button strip: desktop scroll affordances ──────────────────
  // On ≤640px the 15 header keys form ONE nowrap horizontal strip
  // (overflow-x: auto, scrollbar hidden). Touch pans it natively — but
  // with desktop input the strip was a dead zone: a vertical wheel does
  // nothing on a horizontal scroller (and this page's root is
  // fixed/overflow-hidden, so the wheel dies entirely), mouse drag has no
  // native pan, and there is no scrollbar to grab. [CONFIG] sits ~400px
  // past the fold — unreachable with a mouse. Three affordances close
  // that gap:
  //   wheel → vertical wheel over the strip scrolls it sideways
  //           (pass-through at either end so the wheel never traps;
  //           ctrl+wheel = zoom, untouched)
  //   drag  → mouse drag-to-pan with a 6px intent threshold; the click
  //           following a real drag is suppressed capture-phase so a
  //           drag ending on [START] never STARTS the loop
  //   fades → edge gradients show where hidden keys remain (replaces
  //           the invisible scrollbar as the affordance)
  // React's synthetic wheel listener is passive — preventDefault needs a
  // native non-passive registration, hence the raw useEffect below.
  useEffect(() => {
    const el = lbtnRowRef.current;
    if (!el) return;

    const syncEdges = () => {
      const max = el.scrollWidth - el.clientWidth;
      const left = el.scrollLeft > 1;
      const right = max > 0 && el.scrollLeft < max - 1;
      // Same-value bailout: scroll events re-render nothing until an
      // edge actually appears or disappears.
      setLbtnRowEdges((prev) =>
        prev.left === left && prev.right === right ? prev : { left, right },
      );
    };

    // Vertical wheel → horizontal scroll of the strip. NON-passive:
    // without preventDefault the browser would route the wheel to the
    // (non-scrollable, fixed) page instead and the strip stays dead.
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return; // pinch-zoom / browser zoom — never touch
      // Horizontal trackpad pans already scroll the strip natively.
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      const max = el.scrollWidth - el.clientWidth;
      if (max <= 0) return; // desktop widths: strip wraps, nothing to pan
      // Pass-through at the ends: once the strip can scroll no further
      // in the wheel's direction, the event goes to the page instead of
      // trapping the reader at a wall.
      const atEnd = e.deltaY > 0 ? el.scrollLeft >= max - 1 : el.scrollLeft <= 1;
      if (!atEnd) {
        e.preventDefault();
        el.scrollLeft += e.deltaY;
      }
    };

    // Mouse drag-to-pan (pointerType guard: touch keeps native panning,
    // so no double-scroll on phones).
    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || e.button !== 0) return;
      const d = rowDragRef.current;
      d.down = true;
      d.moved = false;
      d.startX = e.clientX;
      d.startScroll = el.scrollLeft;
      d.pointerId = e.pointerId;
    };
    const onPointerMove = (e: PointerEvent) => {
      const d = rowDragRef.current;
      if (!d.down || e.pointerId !== d.pointerId) return;
      const dx = e.clientX - d.startX;
      // Intent threshold: sub-6px jitters stay clicks, not drags.
      if (!d.moved && Math.abs(dx) < 6) return;
      d.moved = true;
      el.scrollLeft = d.startScroll - dx;
    };
    const onPointerUp = (e: PointerEvent) => {
      const d = rowDragRef.current;
      if (e.pointerId !== d.pointerId) return;
      d.down = false;
      d.pointerId = -1;
      if (d.moved) {
        // Keep `moved` armed until the synthesized click has been
        // suppressed (click dispatches after pointerup, before timers).
        window.setTimeout(() => {
          d.moved = false;
        }, 0);
      }
    };
    const onPointerCancel = (e: PointerEvent) => {
      const d = rowDragRef.current;
      if (e.pointerId === d.pointerId) {
        d.down = false;
        d.pointerId = -1;
        d.moved = false;
      }
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    // Suppress the click synthesized after a real drag — capture phase on
    // the strip so the key under the release point never fires.
    const onClickCapture = (e: MouseEvent) => {
      if (rowDragRef.current.moved) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    el.addEventListener("click", onClickCapture, true);

    el.addEventListener("scroll", syncEdges, { passive: true });
    // Chips mount/unmount with loop state (FROZEN, UNRESTRICTED, hot-swap
    // …) — re-sync the fades when the strip or its children resize.
    const ro = new ResizeObserver(syncEdges);
    ro.observe(el);
    const mo = new MutationObserver(syncEdges);
    mo.observe(el, { childList: true });
    syncEdges();

    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      el.removeEventListener("click", onClickCapture, true);
      el.removeEventListener("scroll", syncEdges);
      ro.disconnect();
      mo.disconnect();
    };
  }, []);

  // Dedup set for server logs — once a log (timestamp|message) is in the
  // unified stream, it's never re-added even if it reappears in a later poll
  // (the server sends a fixed-size log buffer on every poll).
  const seenLogKeys = useRef(new Set<string>());
  // audit 2026-12-09: the dedup Set grew unbounded — one retained string per
  // log line forever (a 10-day endurance run = millions of strings). Prune
  // to the most recent 4×CONSOLE_LINE_CAP keys when the cap is exceeded.
  // useCallback'd so the poll effects that use it can depend on it stably.
  const rememberLogKey = useCallback((key: string) => {
    const set = seenLogKeys.current;
    set.add(key);
    const PRUNE_THRESHOLD = CONSOLE_LINE_CAP * 4;
    if (set.size > PRUNE_THRESHOLD) {
      // Set preserves insertion order — rebuild from the last 4×CAP keys.
      const keep = Array.from(set).slice(-PRUNE_THRESHOLD);
      seenLogKeys.current = new Set(keep);
    }
  }, []);
  const lineIdCounter = useRef(0);
  const nextId = () => `cl-${++lineIdCounter.current}`;

  // API-key unlock (auth middleware): patch window.fetch for the lifetime
  // of the page so every MUTATING request (POST/PUT/PATCH/DELETE) to an
  // /api/ path carries the "x-loop-key" header from localStorage
  // ("loopApiKey"). Read-only verbs and non-API paths pass through
  // untouched. Any 401 from an /api/ path dispatches the
  // "loop-api-unauthorized" event, which <ApiUnlock /> listens for.
  // Idempotent (flag on window) so remounts/hot reloads never wrap fetch
  // twice; the original is restored on unmount.
  useEffect(() => {
    const w = window as Window & { __loopFetchPatched?: boolean };
    if (w.__loopFetchPatched) return;
    w.__loopFetchPatched = true;

    const originalFetch = window.fetch;
    const patchedFetch: typeof fetch = (input, init) => {
      // Resolve the method — init wins, else a Request object's own
      // method, else GET (plain string/URL input).
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const isMutating =
        method === "POST" ||
        method === "PUT" ||
        method === "PATCH" ||
        method === "DELETE";

      // Resolve the path for /api/ detection (string, URL, or Request).
      let path = "";
      try {
        const raw =
          typeof input === "string" || input instanceof URL
            ? new URL(input, window.location.origin)
            : new URL(input.url, window.location.origin);
        path = raw.pathname;
      } catch {
        path = String(input);
      }
      const isApi = path.includes("/api/");

      if (isApi && isMutating) {
        // audit 2026-12-09: localStorage access throws in private-browsing
        // modes / storage-denied contexts (api-unlock.tsx wraps every other
        // access for exactly this reason) — the hottest call path must not
        // turn a storage exception into "every mutation fails before the
        // network request is even made". Treat a throw as "no key".
        let key: string | null = null;
        try {
          key = window.localStorage.getItem("loopApiKey");
        } catch {
          key = null;
        }
        if (key) {
          const headers = new Headers(init?.headers);
          // A Request object may carry its own headers — preserve them
          // (init headers win, matching fetch semantics).
          if (input instanceof Request) {
            input.headers.forEach((v, k) => {
              if (!headers.has(k)) headers.set(k, v);
            });
          }
          headers.set("x-loop-key", key);
          init = { ...init, headers };
        }
      }

      const response = originalFetch.call(window, input, init);
      // Surface 401s from API routes to the unlock panel. Attached on a
      // separate chain so callers still receive the untouched promise.
      if (isApi) {
        response.then(
          (res) => {
            if (res.status === 401) {
              window.dispatchEvent(new CustomEvent("loop-api-unauthorized"));
            }
          },
          () => {
            /* network error — callers handle it */
          }
        );
      }
      return response;
    };

    window.fetch = patchedFetch;
    return () => {
      // Restore the original — but only if our patch is still the
      // installed one (something else may have wrapped it since).
      if (window.fetch === patchedFetch) {
        window.fetch = originalFetch;
        w.__loopFetchPatched = false;
      }
    };
  }, []);

  // Poll for status + push target every 2 seconds
  useEffect(() => {
    let mounted = true;

    // In-flight guard (same pattern as target-panel.tsx): a stalled server
    // must not stack overlapping 2s polls — every tick used to fire a fresh
    // fetch round even while the previous one was still hanging, compounding
    // load during an outage. Skip the tick while a round is in flight.
    let pollInFlight = false;

    async function poll() {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        const [statusRes, targetRes, hotSwapRes, llmCfgRes] = await Promise.all([
          fetch("/api/self-enhance/status"),
          fetch("/api/self-enhance/push-target"),
          fetch("/api/hot-swap/status"),
          fetch("/api/self-enhance/llm-config", { cache: "no-store" }),
        ]);
        // Parse-guards: the four bodies are read via readJsonSafe so ONE
        // non-JSON 200 (gateway HTML page during a dev-server restart)
        // skips only its own update instead of aborting the whole tick.
        if (mounted && statusRes.ok) {
          const s = await readJsonSafe<SelfEnhanceStatus>(statusRes);
          if (s) {
            // ── Clock-skew fix: re-anchor the gate's `endsAtMs` to the
            // CLIENT clock before storing. The server returns both
            // `remainingMs` (a relative duration, accurate at the moment
            // it generated the response) and `endsAtMs` (the server's
            // absolute epoch). The render below computes
            // `gateEndsAt - nowTick` where `nowTick = Date.now()` (client
            // epoch) — diffing a server epoch against a client epoch
            // turns any server/client clock skew directly into countdown
            // drift (a client 30s ahead of the server shows 30s less
            // remaining than is actually left). Re-anchoring to
            // `Date.now() + remainingMs` makes BOTH values client-epoch,
            // so the diff is skew-free; each 2s poll re-anchors, so
            // drift only accumulates within one poll window (≤2s).
            if (s.llmGate?.active && typeof s.llmGate.remainingMs === "number") {
              s.llmGate.endsAtMs = Date.now() + s.llmGate.remainingMs;
            }
            setStatus(s);
            // Diff incoming logs against what's already in the unified stream.
            // Only genuinely new logs (timestamp|message not yet seen) are
            // appended — prevents duplicates when the server re-sends its
            // fixed-size log buffer on every poll.
            const newLogs = (s.logs ?? []).filter(
              (l) => !seenLogKeys.current.has(`${l.timestamp}|${l.message}`)
            );
            if (newLogs.length > 0) {
              for (const l of newLogs) rememberLogKey(`${l.timestamp}|${l.message}`);
              setConsoleLines((prev) =>
                [
                  ...prev,
                  ...newLogs.map((l) => ({
                    id: nextId(),
                    type: "log" as const,
                    text: l.message,
                    ts: l.timestamp,
                    logType: l.type,
                  })),
                ].slice(-CONSOLE_LINE_CAP)
              );
            }
          }
        }
        if (mounted && targetRes.ok) {
          const t = await readJsonSafe<PushTargetInfo>(targetRes);
          if (t) setPushTarget(t);
        }
        if (mounted && llmCfgRes.ok) {
          const lc = await readJsonSafe<{ configured: boolean; nvidia?: { configured: boolean } }>(llmCfgRes);
          if (lc) {
            setLlmConfig({ configured: lc.configured, nvidiaConfigured: lc.nvidia?.configured === true });
          }
        } else if (mounted && llmCfgRes.status === 404) {
          // 404 = no config row yet — the route's documented empty state
          // ("everything unconfigured"). Record it so the [START]
          // prerequisite tooltip reflects reality instead of absence-of-data.
          setLlmConfig({ configured: false, nvidiaConfigured: false });
        }
        if (mounted && hotSwapRes.ok) {
          const hs = await readJsonSafe<{ swapCount?: number; runningFingerprint?: string }>(hotSwapRes);
          if (hs) {
            setHotSwapStatus({
              swapCount: hs.swapCount ?? 0,
              runningFingerprint: hs.runningFingerprint ?? "?",
            });
          }
        }
      } catch {
        // ignore — fetch-level failure; the next tick retries
      } finally {
        pollInFlight = false;
      }
    }

    poll();
    const interval = setInterval(poll, 2000);

    return () => {
      mounted = false;
      clearInterval(interval);
    };
  }, [rememberLogKey]);

  // LLM cooldown countdown: tick every second WHILE the gate is active so
  // the header chip counts down smoothly between the 2s status polls. The
  // countdown anchors on `llmGate.endsAtMs` — a CLIENT-epoch value, set
  // in the poll above by `Date.now() + remainingMs` (the server's
  // remainingMs is a relative duration, accurate at response time). The
  // render's `gateEndsAt - nowTick` therefore diffs two client-epoch
  // values, eliminating server/client clock-skew drift; each 2s poll
  // re-anchors, so drift only accumulates within one poll window. When
  // the gate is inactive the interval is cleared (no idle re-renders).
  const gateActive = status?.llmGate?.active ?? false;
  const gateEndsAt = status?.llmGate?.endsAtMs ?? 0;
  // audit 2026-12-09: 0-initializer (the documented nvidia-panel pattern) —
  // Date.now() as the useState initializer runs on both server and client at
  // different instants and produces a hydration mismatch the moment the
  // render shows a wall-clock-derived value pre-mount. The real time enters
  // via the effect below, before the first interval tick.
  const [nowTick, setNowTick] = useState(0);
  useEffect(() => {
    if (!gateActive) return;
    setNowTick(Date.now());
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [gateActive]);
  const gateRemainingMs = gateActive ? Math.max(0, gateEndsAt - nowTick) : 0;
  /** MM:SS (or H:MM:SS past an hour — the max escalation is 30min, but be
   *  robust if the provider ever sends a huge Retry-After). */
  const gateCountdown = useMemo(() => {
    const totalSec = Math.ceil(gateRemainingMs / 1000);
    if (totalSec <= 0) return "00:00";
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const mm = String(m).padStart(2, "0");
    const ss = String(s).padStart(2, "0");
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }, [gateRemainingMs]);

  // Poll the task-queue counts every 5s (limit=1 keeps the payload tiny —
  // the queue stats come back regardless of the limit).
  useEffect(() => {
    let mounted = true;

    // In-flight guard: skip a tick while the previous queue fetch is still
    // hanging (a stalled server must not stack overlapping 5s polls).
    let pollInFlight = false;

    async function pollQueue() {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        const res = await fetch("/api/self-enhance/tasks?limit=1");
        if (mounted && res.ok) {
          const data = await readJsonSafe<{ queue: QueueCounts }>(res);
          if (data?.queue) setQueue(data.queue);
        }
      } catch {
        // ignore
      } finally {
        pollInFlight = false;
      }
    }

    pollQueue();
    const interval = setInterval(pollQueue, 5000);

    return () => {
      mounted = false;
      clearInterval(interval);
    };
  }, []);

  // Poll oracle events every 5s — background oracle activity (auto
  // prophecies after each cycle, scheduler verdicts every 5 min)
  // surfaces in the unified console stream, the same way loop logs do.
  // Uses the same timestamp|message dedup as loop logs so a re-sent
  // event never double-renders. The cursor (`since`) starts undefined;
  // the first response sets it, and subsequent polls fetch only fresh
  // appends (plus client-side dedup as a belt-and-braces guard).
  useEffect(() => {
    let mounted = true;
    let cursor: number | undefined;

    // In-flight guard: skip a tick while the previous events fetch is still
    // hanging (a stalled server must not stack overlapping 5s polls).
    let pollInFlight = false;

    async function pollOracleEvents() {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        const url = cursor === undefined ? "/api/oracle/events" : `/api/oracle/events?since=${cursor}`;
        const res = await fetch(url);
        if (!mounted || !res.ok) return;
        const data = await readJsonSafe<{
          events: Array<{ timestamp: string; message: string; type: string; source: string }>;
          seq: number;
        }>(res);
        if (!data) return;
        cursor = data.seq;
        if ((data.events ?? []).length === 0) return;
        // Dedup against what the unified stream already holds.
        const fresh = data.events.filter(
          (e) => !seenLogKeys.current.has(`oracle|${e.timestamp}|${e.message}`)
        );
        if (fresh.length === 0) return;
        for (const e of fresh) rememberLogKey(`oracle|${e.timestamp}|${e.message}`);
        setConsoleLines((prev) =>
          [
            ...prev,
            ...fresh.map((e) => ({
              id: nextId(),
              type: "log" as const,
              text: `[${e.source}] ${e.message}`,
              ts: e.timestamp,
              logType: (e.type === "success" ? "success" : e.type === "error" ? "error" : e.type === "warn" ? "warn" : "info") as LogEntry["type"],
            })),
          ].slice(-CONSOLE_LINE_CAP)
        );
      } catch {
        // ignore — next poll will retry
      } finally {
        pollInFlight = false;
      }
    }

    pollOracleEvents();
    const interval = setInterval(pollOracleEvents, 5000);

    return () => {
      mounted = false;
      clearInterval(interval);
    };
  }, [rememberLogKey]);

  // Auto-scroll to bottom whenever the unified stream grows — whether from a
  // new command, command output, or a new server log. One stream, one scroll.
  //
  // FIX ("on long runs, the on-screen logs freeze so I can scroll"): the
  // effect used to depend on `consoleLines.length`, which stops changing
  // once the buffer hits the line cap (CONSOLE_LINE_CAP — .slice(-N)
  // pins the length). The effect stopped firing, auto-scroll silently
  // broke, and the stream appeared frozen even though new lines kept
  // appending. Depending on the LAST LINE'S ID keeps tail-follow alive
  // past the cap — the id changes on every append regardless.
  //
  // The stickToBottomRef check makes follow-tail POLITE: scroll up to
  // read history and the stream stops yanking you back; return to the
  // bottom and auto-follow re-engages (onConsoleScroll tracks position).
  //
  // RACE NOTE: this effect is only safe to trust because the scroll-up
  // intent is now recorded SYNCHRONOUSLY on the user's input events
  // (wheel/touchmove/pointerdown listeners + scrollConsoleBy's dy<0
  // path — see "THE TAIL-FOLLOW RACE FIX" above). The ref is therefore
  // never stale when this effect runs: any upward gesture has already
  // flipped it false, in the same task, before a pending append could
  // snap the viewport back out from under the reader.
  const lastLogId = consoleLines[consoleLines.length - 1]?.id;
  useEffect(() => {
    if (!logRef.current) return;
    if (!stickToBottomRef.current) return;
    logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [lastLogId]);

  // Any modal panel open? When one is, the click-to-focus + Escape handlers
  // below must NOT steal focus to the terminal or swallow keys — the panel's
  // own inputs (e.g. the Gemini API key field) need to receive both clicks
  // and keystrokes. Without this guard, clicking the Gemini key input
  // bubbles to document and the global "focus terminal on any click"
  // handler yanks focus back to the console prompt — so the operator's
  // typed/pasted key lands in the terminal, not the key field. Same for
  // Oracle / Defense / Branches / Config panels.
  const anyPanelOpen =
    configOpen || geminiOpen || nvidiaOpen || oracleOpen || defenseOpen || branchesOpen || mergeBackOpen || selfModelOpen || targetOpen || efficacyOpen;

  // Focus input on click anywhere — but NOT while any modal panel is open
  // (the panel's inputs need the click to land + keep focus), and NOT when
  // the click landed inside a fixed in-page dialog/prompt. The API-key
  // unlock panel is a role="dialog" fixed overlay that isn't tracked by
  // `anyPanelOpen`; without this guard, clicking into its inputs bubbles
  // to document and yanks focus back to the terminal, so the typed key
  // never reaches the field (it appears focused, then immediately blurs
  // on each click).
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (anyPanelOpen) return;
      const target = e.target;
      if (target instanceof Element && target.closest('[role="dialog"]')) {
        return;
      }
      inputRef.current?.focus();
    };
    document.addEventListener("click", handler);
    return () => document.removeEventListener("click", handler);
  }, [anyPanelOpen]);

  // Escape closes whichever modal panel is open (config first for back-compat,
  // then Gemini / Oracle / Defense / Branches in z-order).
  useEffect(() => {
    if (!anyPanelOpen) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (configOpen) {
        closeConfig(); // preserves token/state cleanup
      } else if (nvidiaOpen) {
        setNvidiaOpen(false);
      } else if (geminiOpen) {
        setGeminiOpen(false);
      } else if (oracleOpen) {
        setOracleOpen(false);
      } else if (selfModelOpen) {
        setSelfModelOpen(false);
      } else if (efficacyOpen) {
        setEfficacyOpen(false);
      } else if (defenseOpen) {
        setDefenseOpen(false);
      } else if (branchesOpen) {
        setBranchesOpen(false);
      } else if (mergeBackOpen) {
        setMergeBackOpen(false);
      } else if (targetOpen) {
        setTargetOpen(false);
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [anyPanelOpen, configOpen, nvidiaOpen, geminiOpen, oracleOpen, defenseOpen, branchesOpen, mergeBackOpen, selfModelOpen, targetOpen, efficacyOpen]);

  /** Append output lines to the unified console stream. */
  function emitOutput(lines: string[]) {
    if (lines.length === 0) return;
    setConsoleLines((prev) =>
      [...prev, ...lines.map((l) => ({ id: nextId(), type: "output" as const, text: l }))].slice(
        -CONSOLE_LINE_CAP
      )
    );
  }

  /** Clear the entire console (boot + commands + output + logs). Seen-log
   *  keys are preserved so only genuinely NEW logs reappear after clearing
   *  (the loop keeps running and its future logs still show up). */
  function clearConsole() {
    setConsoleLines([]);
    inputRef.current?.focus();
  }

  /** Start or stop the loop from the header [STOP]/[START] button. */
  async function toggleLoop() {
    setLoopBusy(true);
    try {
      const endpoint = running ? "/api/self-enhance/stop" : "/api/self-enhance/start";
      const res = await fetch(endpoint, { method: "POST" });
      // Parse-guard: an HTML gateway error page (dev server restarting)
      // used to surface as "[LOOP] Error: Unexpected token '<'" — say what
      // actually happened instead.
      const data = (await res.json().catch(() => null)) as { started?: boolean; stopped?: boolean; error?: string; message?: string } | null;
      // Refresh status immediately so the button label + ENHANCING/IDLE flip
      const sres = await fetch("/api/self-enhance/status");
      if (!data) {
        emitOutput([
          `[LOOP] Failed — server returned a non-JSON response (HTTP ${res.status}). The dev server may have been restarting; try again.`,
        ]);
        return;
      }
      if (sres.ok) {
        const s = await readJsonSafe<SelfEnhanceStatus>(sres);
        if (s) setStatus(s);
        else emitOutput([`[LOOP] Status refresh returned a non-JSON response (HTTP ${sres.status}) — server restarting?`]);
      }
      // Surface the server's own error verbatim when a start was refused
      // (e.g. the 423 mutation-freeze refusal) — the message explains WHY.
      // audit 2026-12-09: POSITIVE success checks — `=== false` fell through
      // to "Started/Stopped" for responses without the field (the 401 JSON
      // from a keyless browser). Success = ok + the field we asked for.
      const positiveOk = res.ok && (running ? data.stopped === true : data.started === true);
      if (!positiveOk) {
        emitOutput([
          `[LOOP] Refused — ${data.error ?? data.message ?? `HTTP ${res.status}`}`,
        ]);
      } else {
        emitOutput([
          running
            ? `[LOOP] Stopped — ${data.message ?? "self-enhancement halted"}`
            : `[LOOP] Started — ${data.message ?? "continuous self-enhancement running"}`,
        ]);
      }
    } catch (e) {
      emitOutput([`[LOOP] Error: ${(e as Error).message}`]);
    } finally {
      setLoopBusy(false);
    }
  }

  /** Toggle the operator mutation freeze from the header [FREEZE]/[UNFREEZE]
   *  button.
   *
   *  FREEZE (safe direction): locks the system in its current state —
   *  every code-mutation surface (loop cycles, SelfTasks, chat
   *  code-writes, merge-backs, commits, pushes) refuses everywhere, in
   *  both the server and the worker, and the lock survives restarts
   *  (.git/info wipe-proof tier). Operations continue: dashboard, ingest,
   *  oracle feed, health monitoring.
   *
   *  UNFREEZE (PINless, 2026-12-08): the operator-PIN prompt was retired
   *  — it protected nothing the gate chain doesn't already protect, and
   *  a lost secret while frozen created a real deadlock class (the
   *  2026-12-06 .env rewrite). Resuming is a deliberate confirm dialog
   *  (user-initiated, so it never fights the 2s status poll). */
  const [freezeBusy, setFreezeBusy] = useState(false);
  async function toggleFreeze() {
    if (freezeBusy) return;
    const wantFrozen = !frozen;
    let reason: string | undefined;
    if (wantFrozen) {
      // Optional note for the lock record — Cancel aborts the freeze;
      // OK with empty text freezes without a note.
      const note = window.prompt(
        "Freeze self-mutation? The system locks in its current state (code, commits, pushes all refused; dashboard + ingest + health keep running).\n\nOptional note for the lock record:"
      );
      if (note === null) {
        emitOutput(["[FREEZE] Freeze cancelled — the system is unchanged."]);
        return;
      }
      reason = note.trim() || undefined;
    } else {
      // Deliberate-action confirm (replaces the retired operator-PIN
      // prompt): one explicit click, no secret to lose.
      const confirmed = window.confirm(
        "Lift the mutation freeze?\n\nSelf-mutation re-arms: the loop can write, commit, and push again. Every mutation still passes the full gate chain (mutation-guard, structural, AST, secret-scan, sandboxed tests, typecheck, debate).\n\nArming after an unfreeze stays explicit — press [START] to run the loop."
      );
      if (!confirmed) {
        emitOutput(["[FREEZE] Unfreeze cancelled — the system stays locked."]);
        return;
      }
    }
    setFreezeBusy(true);
    try {
      const res = await fetch("/api/self-enhance/freeze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          frozen: wantFrozen,
          ...(reason ? { reason } : {}),
        }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: "non-JSON response" }));
      const sres = await fetch("/api/self-enhance/status");
      if (sres.ok) {
        const s = await readJsonSafe<SelfEnhanceStatus>(sres);
        if (s) setStatus(s);
        else emitOutput([`[FREEZE] Status refresh returned a non-JSON response (HTTP ${sres.status}) — server restarting?`]);
      }
      if (data.ok) {
        emitOutput([
          wantFrozen
            ? `[FREEZE] ENGAGED — ${data.message ?? "system locked in current state"}`
            : `[FREEZE] LIFTED — ${data.message ?? "self-mutation re-enabled"}`,
        ]);
      } else {
        emitOutput([`[FREEZE] Refused — ${data.error ?? `HTTP ${res.status}`}`]);
      }
    } catch (e) {
      emitOutput([`[FREEZE] Error: ${(e as Error).message}`]);
    } finally {
      setFreezeBusy(false);
    }
  }

  /** Toggle the operator unrestricted-files mode from the header
   *  [UNRESTRICTED]/[RESTRICT] button.
   *
   *  ENABLE (PINless, 2026-12-08): lifting every path restriction is the
   *  DANGEROUS direction — the protected set (runtime, gates, control
   *  surface) and the scaffolding set (package.json, schema, Caddyfile)
   *  all become in-scope. The old operator-PIN prompt was retired (same
   *  rationale as the freeze route's unfreeze); the deliberate-action
   *  proof is now the confirm dialog + the operator-set reason on the
   *  persisted record. Content gates (evil tokens, secret scan, AST,
   *  sandboxed tests, typecheck, debate) still enforce in every mode —
   *  unrestricted FILES is not unrestricted CODE.
   *
   *  RESTORE (safe direction): re-arms the full protection set instantly
   *  in every process (wipe-proof tier, read live mid-cycle). */
  const [unrestrictedBusy, setUnrestrictedBusy] = useState(false);
  async function toggleUnrestricted() {
    if (unrestrictedBusy) return;
    const wantUnrestricted = !filesUnrestricted;
    let reason: string | undefined;
    if (wantUnrestricted) {
      // Deliberate-action confirm (replaces the retired operator-PIN
      // prompt) — one explicit click with the danger stated plainly.
      const confirmed = window.confirm(
        "Enable UNRESTRICTED FILES?\n\nEvery path restriction is lifted — protected files (runtime, gates, control surface, UI) and scaffolding (package.json, prisma schema, Caddyfile, tsconfig) all become mutation scope. Content gates (evil tokens, secret scan, AST, sandboxed tests, typecheck, debate) still enforce.\n\nYou can restore restrictions any time via [RESTRICT]."
      );
      if (!confirmed) {
        emitOutput(["[UNRESTRICTED] Enable cancelled — restrictions stay active."]);
        return;
      }
      reason =
        window.prompt(
          "Optional note for the unrestricted-mode record (why the restrictions are being lifted):"
        ) ?? "";
    }
    setUnrestrictedBusy(true);
    try {
      const res = await fetch("/api/self-enhance/unrestricted", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          unrestricted: wantUnrestricted,
          ...(reason && reason.trim() ? { reason: reason.trim() } : {}),
        }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: "non-JSON response" }));
      const sres = await fetch("/api/self-enhance/status");
      if (sres.ok) {
        const s = await readJsonSafe<SelfEnhanceStatus>(sres);
        if (s) setStatus(s);
        else emitOutput([`[UNRESTRICTED] Status refresh returned a non-JSON response (HTTP ${sres.status}) — server restarting?`]);
      }
      if (data.ok) {
        emitOutput([
          wantUnrestricted
            ? `[UNRESTRICTED] ENGAGED — ${data.message ?? "every path restriction lifted; content gates still enforce"}`
            : `[UNRESTRICTED] RESTORED — ${data.message ?? "full protection set active again"}`,
        ]);
      } else {
        emitOutput([`[UNRESTRICTED] Refused — ${data.error ?? `HTTP ${res.status}`}`]);
      }
    } catch (e) {
      emitOutput([`[UNRESTRICTED] Error: ${(e as Error).message}`]);
    } finally {
      setUnrestrictedBusy(false);
    }
  }

  async function openConfig() {
    // H3: onboarding panels are mutually exclusive — opening CONFIG
    // closes NVIDIA + GEMINI so the operator isn't staring at two modals
    // at once (which caused the "disconnect" the operator reported).
    setNvidiaOpen(false);
    setGeminiOpen(false);
    setConfigOpen(true);
    setCfgError(null);
    setCfgStatusMsg(null);
    setCfgLoading(false);
    setCfgRepoPrivate(null);
    // Whether the target is already configured — captured from THIS call's
    // fetch, not from the render closure. The old code read `cfgTarget` in
    // the focus timeout, which is the value from the PREVIOUS open (null on
    // the first open): an already-configured system got the token field
    // focused instead of the repo field, the exact case the comment below
    // promises not to do.
    let configuredNow = false;
    // Fetch the current target state for the panel
    try {
      const res = await fetch("/api/self-enhance/push-target");
      if (res.ok) {
        const t = await readJsonSafe<PushTargetInfo>(res);
        if (!t) {
          setCfgError(`Target status returned a non-JSON response (HTTP ${res.status}) — server restarting?`);
        } else {
          configuredNow = t.configured;
          setCfgTarget(t);
          if (t.configured && t.repo) setCfgRepo(t.repo);
          // Pull current visibility from GitHub so the button reflects the
          // real state (the owner may have flipped it on github.com).
          if (t.configured) {
            fetch("/api/self-enhance/visibility")
              .then((r) => readJsonSafe<{ private?: boolean; error?: string }>(r))
              .then((v) => {
                if (v && typeof v.private === "boolean") setCfgRepoPrivate(v.private);
              })
              .catch(() => { /* best-effort — button just stays neutral */ });
          }
        }
      }
    } catch {
      /* best-effort */
    }
    // Focus the most useful field after the modal renders: token when
    // configuring fresh, repo when reconfiguring an existing connection
    // (the old code had an empty branch here — a comment promising focus
    // that never happened).
    setTimeout(() => {
      if (configuredNow) {
        cfgRepoRef.current?.focus();
      } else {
        cfgTokenRef.current?.focus();
      }
    }, 50);
  }

  function closeConfig() {
    setConfigOpen(false);
    setCfgError(null);
    setCfgStatusMsg(null);
    // Clear the sensitive token from component state on close
    setCfgToken("");
    setCfgShowToken(false);
    // Return focus to the terminal
    inputRef.current?.focus();
  }

  /** Unlock a saturated file so the loop re-evaluates it next cycle.
   *  Resets its no-growth counter — a fresh start.
   *
   *  PINLESS (2026-11-26): the two-tier PIN prompt (operator PIN +
   *  secret master PIN + a persisted master-mode session bypass) was
   *  retired. Unlocking a saturated file is low-stakes — every
   *  subsequent write still passes the full gate chain — and the churn
   *  control is the escalating auto-relock backoff (each lockout doubles
   *  the file's cooldown, 5m to a 24h cap), not PIN friction. The click
   *  unlocks directly; every outcome emits honest feedback to the console
   *  stream and ALWAYS refreshes status after the attempt — the next 2s
   *  poll would catch up, but an immediate refresh closes the "I clicked
   *  and nothing visibly changed" gap. */
  // Per-file in-flight flags for the saturation [unlock] buttons (rapid
  // clicks used to fire duplicate POSTs — the button disables while its
  // request runs, matching the header's *Busy flag pattern).
  const [unlockBusyPaths, setUnlockBusyPaths] = useState<ReadonlySet<string>>(new Set());
  async function unlockFileDirect(filePath: string) {
    if (unlockBusyPaths.has(filePath)) return;
    const short = filePath.split("/").pop() ?? filePath;
    setUnlockBusyPaths((prev) => new Set(prev).add(filePath));
    try {
      const res = await fetch("/api/self-enhance/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filePath }),
      });
      const data = await res
        .json()
        .catch(() => ({ ok: false, error: "non-JSON response" }));
      if (data.ok) {
        emitOutput([
          `[LOOP] ${short} unlocked — eligible for next cycle`,
        ]);
      } else {
        // The worker returns honest reasons ("already unlocked", "file
        // not tracked by saturation", …). Surface, don't swallow.
        const why = data.reason || data.error || "unknown";
        emitOutput([`[LOOP] ${short} not unlocked — ${why}`]);
      }
    } catch (err) {
      emitOutput([`[LOOP] ${short} unlock failed — ${(err as Error).message}`]);
    } finally {
      setUnlockBusyPaths((prev) => {
        const next = new Set(prev);
        next.delete(filePath);
        return next;
      });
      // ALWAYS refresh — success or failure, the panel must reflect truth.
      try {
        const sres = await fetch("/api/self-enhance/status");
        if (sres.ok) {
          const s = await readJsonSafe<SelfEnhanceStatus>(sres);
          if (s) setStatus(s);
          else emitOutput([`[LOOP] Status refresh returned a non-JSON response (HTTP ${sres.status}) — server restarting?`]);
        }
      } catch {
        /* the 2s poll will recover */
      }
    }
  }

  async function submitConfig() {
    setCfgLoading(true);
    setCfgError(null);
    setCfgStatusMsg(null);
    const token = cfgToken.trim();
    const repo = cfgRepo.trim();
    if (!token || !repo) {
      setCfgLoading(false);
      setCfgError("Both token and repo are required.");
      return;
    }
    try {
      const res = await fetch("/api/self-enhance/push-target", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repo,
          token,
          isPublic: cfgPublic,
          createIfMissing: cfgAutoCreate,
        }),
      });
      const data = await readJsonSafe<{ ok?: boolean; error?: string; created?: boolean; repo?: string; login?: string }>(res);
      if (!data) {
        setCfgError(`Configuration failed — server returned a non-JSON response (HTTP ${res.status}). The dev server may have been restarting; try again.`);
        return;
      }
      if (!data.ok) {
        setCfgLoading(false);
        setCfgError(data.error ?? "Configuration failed");
        return;
      }
      setCfgStatusMsg(
        data.created
          ? `Created github.com/${data.repo} (private). Push first proof now?`
          : `Connected as ${data.login}. Push first proof now?`
      );
      // C4 (Phase 2): the old code immediately pushed the current state
      // as the "first proof" — sweeping any in-flight worker changes into
      // the commit. Now the operator chooses: confirm to push, or skip
      // (the loop pushes on its own next successful enhancement anyway).
      const doPush = window.confirm(
        `Push the current state as the first proof to github.com/${data.repo}?\n\n` +
        `This commits every local change and pushes to the repo's seed branch.\n` +
        `Click Cancel to skip — the loop will push on its next successful enhancement.`
      );
      if (!doPush) {
        // Token saved, push skipped — refresh the panel's target view so
        // it shows "configured" (H6: always refresh after token-save
        // success, regardless of push outcome).
        const fresh = await fetch("/api/self-enhance/push-target");
        if (fresh.ok) {
          const t = await readJsonSafe<PushTargetInfo>(fresh);
          if (t) setCfgTarget(t);
        }
        setCfgToken("");
        setCfgShowToken(false);
        setCfgStatusMsg(`Connected to github.com/${data.repo}. First proof push skipped — the loop will push on its next enhancement.`);
        return;
      }
      // Immediately push the current state as the first proof
      try {
        const pushRes = await fetch("/api/self-enhance/push", { method: "POST" });
        // audit 2026-12-09: a non-JSON push response (dev-server restart /
        // OOM) is NOT necessarily a push failure — but it is definitely not
        // a success. Say which; don't blame a "diverged" remote.
        const pushData = await readJsonSafe<{ pushed?: boolean; error?: string; commitSha?: string; repo?: string }>(pushRes);
        if (!pushData) {
          const fresh = await fetch("/api/self-enhance/push-target");
          if (fresh.ok) {
            const t = await readJsonSafe<PushTargetInfo>(fresh);
            if (t) setCfgTarget(t);
          }
          setCfgError(`Connected, but the initial push returned a non-JSON response (HTTP ${pushRes.status}) — the dev server may have been restarting. Try 'push' from the terminal.`);
        } else if (pushData.pushed) {
          emitOutput([
            `[CONFIG] Connected to github.com/${data.repo} as ${data.login}`,
            `[CONFIG] First proof push: commit ${pushData.commitSha} → github.com/${pushData.repo}`,
            `[CONFIG] Every successful self-enhancement will now push automatically.`,
          ]);
          // Refresh the panel's target view
          const fresh = await fetch("/api/self-enhance/push-target");
          if (fresh.ok) {
            const t = await readJsonSafe<PushTargetInfo>(fresh);
            if (t) setCfgTarget(t);
          }
          setCfgToken("");
          setCfgShowToken(false);
          setCfgStatusMsg(`Pushed commit ${pushData.commitSha}. Connected ✓`);
        } else {
          // H6: refresh cfgTarget even on push failure — the token IS
          // configured (the server has it); the panel should show the
          // configured state, not the stale pre-connect view.
          const fresh = await fetch("/api/self-enhance/push-target");
          if (fresh.ok) {
            const t = await readJsonSafe<PushTargetInfo>(fresh);
            if (t) setCfgTarget(t);
          }
          setCfgError(`Connected, but initial push failed: ${pushData.error ?? "unknown"}`);
        }
      } catch {
        // H6: same for network errors — the token is configured server-side.
        const fresh = await fetch("/api/self-enhance/push-target");
        if (fresh.ok) {
          const t = await readJsonSafe<PushTargetInfo>(fresh);
          if (t) setCfgTarget(t);
        }
        setCfgError("Connected, but initial push failed (network error). Try 'push' from the terminal.");
      }
    } catch (e) {
      setCfgError((e as Error).message);
    } finally {
      setCfgLoading(false);
    }
  }

  async function disconnectTarget() {
    setCfgLoading(true);
    setCfgError(null);
    setCfgStatusMsg(null);
    try {
      const res = await fetch("/api/self-enhance/push-target", { method: "DELETE" });
      const data = await readJsonSafe<{ ok?: boolean; error?: string }>(res);
      if (!data) {
        setCfgError(`Disconnect failed — server returned a non-JSON response (HTTP ${res.status}). Try again.`);
        return;
      }
      if (data.ok) {
        setCfgTarget({ configured: false });
        setCfgRepo("");
        setCfgStatusMsg("Disconnected. The loop will commit locally only.");
        emitOutput(["[CONFIG] Push target disconnected. The loop will commit locally only."]);
      } else {
        setCfgError(data.error ?? "Disconnect failed");
      }
    } catch (e) {
      setCfgError((e as Error).message);
    } finally {
      setCfgLoading(false);
    }
  }

  /** Flip the GitHub repo's visibility via the stored PAT. The share-link
   *  404 (private repo → commit links only work for collaborators) is the
   *  whole reason this exists — MAKE PUBLIC turns the BRANCHES dialog's
   *  commit links into real shareable URLs for anyone. */
  async function setRepoVisibility(makePrivate: boolean) {
    setCfgVisLoading(true);
    setCfgError(null);
    setCfgStatusMsg(null);
    try {
      const res = await fetch("/api/self-enhance/visibility", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ private: makePrivate }),
      });
      const data = await readJsonSafe<{ ok?: boolean; error?: string; private?: boolean; repo?: string }>(res);
      if (!data) {
        setCfgError(`Visibility change failed — server returned a non-JSON response (HTTP ${res.status}). Try again.`);
        return;
      }
      if (data.ok) {
        setCfgRepoPrivate(typeof data.private === "boolean" ? data.private : null);
        const next = data.private ? "PRIVATE" : "PUBLIC";
        setCfgStatusMsg(`Repo is now ${next}. Commit links ${data.private ? "are 404 to non-collaborators again" : "will resolve for anyone you share them with"}.`);
        emitOutput([`[CONFIG] github.com/${data.repo} visibility → ${next}.`]);
      } else {
        setCfgError(data.error ?? "Visibility change failed");
      }
    } catch (e) {
      setCfgError((e as Error).message);
    } finally {
      setCfgVisLoading(false);
    }
  }

  /** Run the archaeology miner — deterministic git-history mining
   *  (the CAE 3-path detector) that seeds pre-loop failure themes into
   *  the Lesson table and writes the fragility/stability report.
   *  Zero LLM cost — safe to run any time, including while the LLM
   *  gate is blocked. */
  async function runArchaeologyMiner() {
    setCfgArchLoading(true);
    setCfgError(null);
    setCfgStatusMsg(null);
    try {
      const res = await fetch("/api/self-enhance/archaeology", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ force: false }),
      });
      const data = await readJsonSafe<{ ok?: boolean; error?: string; report?: Record<string, unknown> }>(res);
      if (!data) {
        setCfgError(`Archaeology run failed — server returned a non-JSON response (HTTP ${res.status}). Try again.`);
        return;
      }
      if (!data.ok) {
        setCfgError(data.error ?? "Archaeology run failed");
        return;
      }
      const r = data.report as {
        totalCommits: number;
        wrongCommits: number;
        fixPairs: number;
        lessonsSeeded: number;
        lessonsSkipped?: string;
        fragileFiles: Array<{ file: string; wrongCycles: number }>;
        stableFiles: unknown[];
      };
      const topFragile = r.fragileFiles[0]
        ? ` · most fragile: ${r.fragileFiles[0].file.split("/").pop()} (${r.fragileFiles[0].wrongCycles}×)`
        : "";
      const seeded =
        r.lessonsSeeded > 0
          ? `${r.lessonsSeeded} lesson(s) seeded`
          : r.lessonsSkipped
            ? "lessons already present"
            : "no qualifying themes (bar: 3+ evidence commits)";
      setCfgStatusMsg(
        `⛏ Mined ${r.totalCommits} commits: ${r.wrongCommits} wrong, ${r.fixPairs} paired with fixes, ` +
        `${seeded}. ${r.stableFiles.length} historically-stable candidates.${topFragile}`
      );
      emitOutput([
        `[ARCHAEOLOGY] ${r.totalCommits} commits mined — ${r.wrongCommits} wrong (${r.fixPairs} paired), ` +
        `${r.lessonsSeeded} lessons seeded, ${r.stableFiles.length} stable candidates. Report: postmortems/archaeology-report.json`,
      ]);
    } catch (e) {
      setCfgError((e as Error).message);
    } finally {
      setCfgArchLoading(false);
    }
  }

  async function executeCommand(cmd: string) {
    const trimmed = cmd.trim();
    if (!trimmed) return;

    // audit 2026-12-09: cap the command history (the console line buffer has
    // CONSOLE_LINE_CAP discipline; history grew unbounded next to it).
    setHistory((prev) => [...prev, trimmed].slice(-200));
    setHistoryIdx(-1);

    // Parse args from the RAW string — tokens and repo names are case-sensitive
    // (lowercasing everything would corrupt a pasted GitHub PAT).
    const parts = trimmed.split(/\s+/);
    const command = parts[0].toLowerCase();

    switch (command) {
      case "help":
        return [
          "Available commands:",
          "  start       — Start continuous self-enhancement loop",
          "  stop        — Stop the loop",
          "  reboot      — Restart the loop NOW with the current provider config",
          "                (does NOT change the armed state — [START] arms, [STOP] disarms)",
          "  trigger     — Run one enhancement cycle",
          "  status      — Show current status",
          "  push        — Push current live state to GitHub",
          "  push <token> <owner/repo> [public] — Configure the GitHub push target",
          "                (auto-creates the repo if missing; private by default)",
          "  push force  — (removed) force-push disabled (audit 3); runs a normal push",
          "  push clear  — Disconnect the push target",
          "  config      — Open the Git config panel (or click [CONFIG] in header)",
          "  target      — Open the TARGET panel (6-stage gauntlet pointed at any repo)",
          "  target <owner/repo> — Point the STRICT gate chain at an external repo",
          "  target dry  — full gate rehearsal, nothing lands | target run — land it",
          "  target status — audit trail | target off — disconnect",
          "  logs        — Show recent logs",
          "  files       — List files being enhanced",
          "  answer      — AUTO-YES: answer ALL the loop's pending yes/no",
          "                questions with yes  (also: answer list | answer",
          "                yes|no | answer <id> yes|no)",
          "  tasks [status] — Self-generated task queue (system-defined input)",
          "  rescan      — Re-analyze own source, queue new tasks",
          "  skip        — Veto the next pending task (user override)",
          "  task <goal> — Assign the agent a goal — it proposes a plan",
          "  task apply  — Execute the pending plan (LLM + tsc gate + push)",
          "  task deny   — Discard the pending plan",
          "  oracle      — Oracle subsystem: the system's own predictions",
          "  oracle prophecy — Make one prophecy (LLM, grounded in history)",
          "  oracle judge    — Evaluate all due prophecies now",
          "  oracle list     — List recent prophecies + verdicts",
          "  oracle status   — Track record: counts, calibration, Brier score",
          "  memory      — Fleet-harvester corpus: harvested engine prior-art + evidence",
          "  provenance <file> — Per-file timeline: who (loop/you/gauntlet) changed what, when",
          "                (joins git + mutations + postmortems + gauntlet runs + lessons)",
          "  benchmark   — Does the complexity earn its keep? A/B over the mutation corpus",
          "                (lessons vs not, provenance vs not, postmortem vs not — honest confidence)",
          "  policy      — The learned mutation policy (10/10 #6): which transform kinds",
          "                pass the gates — own history + wild fleet prior, two honest tiers",
          "  dropbox     — Status of external-system learning (dropbox/<system>/ folder)",
          "  dropbox scan — Ingest now (budget-capped, distills candidate lessons)",
          "  autofork    — Status of curated reference-repo learning (autofork-seeds.json)",
          "  autofork scan — Fetch + ingest the next seed repo now (budget-capped)",
          "  autofork scan <owner/repo> — Ingest a specific repo (any language: Python, Go, Rust, etc.)",
          "  clear       — Clear the terminal",
          "  help        — Show this help",
          "",
          "Background behaviors (no command — they run on their own):",
          "  fleet-harvester  — mini-service on :3010, harvests commit-history lessons",
          "  curiosity drive  — flag-gated (set SystemFlag 'curiosity-drive-enabled')",
          "  health metrics   — snapshots the codebase health every 10 cycles",
          "  operator questions — the loop poses yes/no questions; answer them here",
          "",
          "Scrollback:",
          "  mouse wheel up            — pauses tail-follow instantly",
          "  (click / drag) in the log — pauses follow (read + select text)",
          "  PageUp / PageDown        — scroll the console up/down one page",
          "  Shift+ArrowUp/ArrowDown  — scroll ~3 lines",
          "  Shift+Home               — jump to top of scrollback",
          "  Shift+End                — jump to bottom + resume tail-follow",
          "  (while paused, new logs keep appending below — see the",
          "   'follow paused' badge; click it, hit Shift+End, or scroll to",
          "   the bottom to re-follow)",
          "",
        ];

      case "start": {
        try {
          const res = await fetch("/api/self-enhance/start", { method: "POST" });
          // Parse-guard: when the dev server is down/restarting, the
          // gateway answers with an HTML error page — res.json() used to
          // throw a raw "Unexpected token '<'" at the operator. Say what
          // actually happened instead.
          const data = (await res.json().catch(() => null)) as { started?: boolean; error?: string; message?: string; alreadyRunning?: boolean } | null;
          if (!data) {
            return [
              `Loop start failed — server returned a non-JSON response (HTTP ${res.status}). The dev server may have been restarting; try again.`,
            ];
          }
          // Honest refusal path — POSITIVE success check (audit 2026-12-09,
          // browser-verified): the old `data.started === false` fell through
          // to "LOOP STARTED" for any response without a started field (e.g.
          // the middleware's 401 JSON from a browser with no stored key).
          // Only an explicit started:true is success.
          if (data.started !== true) {
            return [
              "LOOP DID NOT START — the request was refused:",
              `  ${data.error ?? data.message ?? `HTTP ${res.status}`}`,
            ];
          }
          // Immediately fetch fresh status + queue so the user sees the
          // system's live state the moment it starts — not just "Started".
          const [sres, qres] = await Promise.all([
            fetch("/api/self-enhance/status"),
            fetch("/api/self-enhance/tasks?limit=1"),
          ]);
          const st = sres.ok ? await readJsonSafe<SelfEnhanceStatus>(sres) : null;
          const q = qres.ok ? ((await readJsonSafe<{ queue: QueueCounts }>(qres))?.queue ?? null) : null;
          if (st) setStatus(st);
          if (q) setQueue(q);

          const stats = st?.stats;
          const alreadyRunning = data.alreadyRunning === true;
          const lines = [
            alreadyRunning ? "LOOP IS ALREADY RUNNING — live activity:" : "LOOP STARTED — watch it work:",
            "",
            `  Running:          YES`,
            `  Cycles completed: ${stats?.cyclesCompleted ?? 0}`,
            `  Files scanned:    ${stats?.totalScanned ?? 0} (cumulative across cycles)`,
            `  Files enhanced:   ${stats?.totalEnhanced ?? 0}`,
            `  Tests pinned:     ${stats?.testsWritten ?? 0} (ratchet)`,
            `  Rejected by gate: ${stats?.totalReverted ?? 0} (proposals the gate chain stopped pre-push)`,
            `  Pushed to git:    ${stats?.totalPushed ?? 0}`,
            `  Current file:     ${st?.currentFile ?? "(starting first cycle...)"}`,
            `  Task queue:        ${q ? `${q.pending} pending / ${q.done} done / ${q.failed} failed / ${q.skipped} skipped` : "?"}`,
          ];
          if (sres.ok && st === null) {
            lines.push("  (status refresh returned a non-JSON response — server restarting? stats may be stale)");
          }
          // Show the last few meaningful gate verdicts from the log buffer
          const recentLogs = (st?.logs ?? []).slice(-6).reverse();
          if (recentLogs.length > 0) {
            lines.push("", "  Recent activity (newest first):");
            for (const l of recentLogs) {
              const msg = l.message.length > 72 ? `${l.message.slice(0, 71)}…` : l.message;
              lines.push(`    [${l.timestamp}] ${msg}`);
            }
          }
          lines.push(
            "",
            "The loop is now cycling in the background. Real-time activity streams below:",
            "  scan → ratchet (pin tests) → enhance (LLM) → structural gate → typecheck → debate → test → write → push",
            ""
          );
          return lines;
        } catch (e) {
          return [`Error: ${(e as Error).message}`];
        }
      }

      case "stop": {
        try {
          const res = await fetch("/api/self-enhance/stop", { method: "POST" });
          // audit 2026-12-09: the old handler printed "loop stopped"
          // unconditionally — no ok-check, no body read. During a dev-server
          // restart the gateway answers with an HTML error page and the
          // console declared success while the loop kept running — the
          // exact "lie the operator could act on" the start command already
          // guards against. Mirror start/reboot/trigger's parse-guard.
          const data = (await res.json().catch(() => null)) as
            | { stopped?: boolean; error?: string; message?: string }
            | null;
          if (!data) {
            return [
              `Stop failed — server returned a non-JSON response (HTTP ${res.status}). The dev server may have been restarting; try again.`,
            ];
          }
          // Positive success check (same lie-class fix as start/reboot).
          if (data.stopped !== true) {
            return [`Stop REFUSED — ${data.error ?? data.message ?? `HTTP ${res.status}`}`];
          }
          return [data.message ? `Loop stopped — ${data.message}` : "Self-enhancement loop stopped"];
        } catch (e) {
          return [`Error: ${(e as Error).message}`];
        }
      }

      case "reboot": {
        // Restart the loop in THIS session with the current provider
        // config (the console twin of the NVIDIA panel's [REBOOT LOOP
        // NOW]). Does NOT change the armed state: a loop the operator
        // [STOP]ped stays disarmed for future boots — [START] arms.
        try {
          const res = await fetch("/api/self-enhance/reboot", { method: "POST" });
          // Parse-guard: an HTML gateway error page (dev server
          // restarting) must not surface as "Unexpected token '<'".
          const data = (await res.json().catch(() => null)) as
            | { rebooted?: boolean; message?: string; error?: string }
            | null;
          if (!data) {
            return [
              `Reboot failed — server returned a non-JSON response (HTTP ${res.status}). The dev server may have been restarting; try again.`,
            ];
          }
          // audit 2026-12-09 (browser-verified): success must be POSITIVE.
          // The old `data.rebooted === false` check fell through to the
          // success line for ANY response without a rebooted field — e.g.
          // the middleware's 401 JSON from a browser with no stored key —
          // printing "Loop rebooted" for a request the gate never let
          // through. Only an explicit rebooted:true is success.
          if (data.rebooted !== true) {
            return [`Reboot REFUSED — ${data.error ?? `HTTP ${res.status}`}`];
          }
          return [
            `Loop rebooted — ${data.message ?? "fresh loop running with the current provider config."}`,
          ];
        } catch (e) {
          return [`Error: ${(e as Error).message}`];
        }
      }

      case "trigger":
      case "run": {
        try {
          const res = await fetch("/api/self-enhance/trigger", { method: "POST" });
          // Parse-guard (same as start): an HTML gateway error page during
          // a dev-server restart must not surface as "Unexpected token '<'".
          const data = (await res.json().catch(() => null)) as { filesScanned?: number; filesEnhanced?: number; error?: string } | null;
          if (!data) {
            return [`Cycle failed — server returned a non-JSON response (HTTP ${res.status}). The dev server may have been restarting; try again.`];
          }
          // Honest refusal path — a 423 (mutation freeze) or any other
          // server-side refusal carries filesScanned:0 + an error. Say
          // WHY instead of "Cycle complete: scanned 0, enhanced 0".
          if (data.error) {
            return [`Cycle REFUSED — ${data.error}`];
          }
          return [
            `Cycle complete: scanned ${data.filesScanned ?? 0}, enhanced ${data.filesEnhanced ?? 0}`,
          ];
        } catch (e) {
          return [`Error: ${(e as Error).message}`];
        }
      }

      case "status": {
        const s = status;
        if (!s) return ["No status available yet"];
        const lines = [
          `Running:       ${s.running ? "YES" : "NO"}`,
          `Files scanned: ${s.stats.totalScanned}`,
          `Files enhanced: ${s.stats.totalEnhanced}`,
          `Rejected by gate: ${s.stats.totalReverted}`,
          `Tests pinned:   ${s.stats.testsWritten}`,
          `Pushes to git:  ${s.stats.totalPushed}`,
          `Last enhanced:  ${s.stats.lastEnhancementAt ?? "never"}`,
          `Current file:   ${s.currentFile ?? "idle"}`,
        ];
        if (queue) {
          lines.push(
            `Task queue:     ${queue.pending} pending / ${queue.done} done / ${queue.failed} failed / ${queue.skipped} skipped`
          );
        }
        if (pendingPlan) {
          lines.push(
            `Pending plan:   "${pendingPlan.userGoal.slice(0, 60)}" — 'task apply' or 'task deny'`
          );
        }
        const t = pushTarget;
        if (t?.configured) {
          // RECLAIM: lastBranchNumber is now a LIFETIME TALLY (how many
          // mutations have ever succeeded), NOT the next branch number.
          // The next branch slot comes from findLowestFreeBranchSlot()
          // (bounded ~1-100, reclaimable). We show the tally as "lifetime"
          // and the next slot from the branches API (if cached).
          const tally = t.lastBranchNumber ?? 0;
          lines.push(
            `Push target:    github.com/${t.repo} (seed: ${t.branch})`,
            `Mutations:      ${tally} pushed (lifetime tally — branch slots are reclaimed, bounded ~1-100)`,
            `Last push:      ${t.lastPushSha ? `commit ${t.lastPushSha}` : "never"}${t.lastPushAt ? ` at ${t.lastPushAt}` : ""}`
          );
          if (t.lastPushError) lines.push(`Last error:     ${t.lastPushError}`);
        } else {
          lines.push("Push target:    NOT CONFIGURED (click [CONFIG] or run 'config')");
        }
        return lines;
      }

      case "push": {
        const sub = parts[1]; // raw (case-preserved) subcommand/arg

        // push force — force-push REMOVED (audit 3: history rewrites are
        // no longer possible). The route ignores body.force entirely, so
        // this subcommand now performs a normal push.
        if (sub && sub.toLowerCase() === "force") {
          try {
            const res = await fetch("/api/self-enhance/push", { method: "POST" });
            const data = await readJsonSafe<{ pushed?: boolean; error?: string; commitSha?: string; repo?: string }>(res);
            if (!data) return [`Push failed — non-JSON response (HTTP ${res.status}). The dev server may have been restarting; try again.`];
            if (data.pushed) return [`Pushed to GitHub: commit ${data.commitSha} (${data.repo})`];
            return [`Push failed: ${data.error ?? "unknown error"}`];
          } catch (e) {
            return [`Error: ${(e as Error).message}`];
          }
        }

        // push clear — disconnect the target
        if (sub && sub.toLowerCase() === "clear") {
          try {
            const res = await fetch("/api/self-enhance/push-target", { method: "DELETE" });
            const data = await readJsonSafe<{ ok?: boolean; error?: string }>(res);
            if (!data) return [`Failed — non-JSON response (HTTP ${res.status}). Try again.`];
            return data.ok ? ["Push target cleared — the loop will commit locally only"] : [`Failed: ${data.error}`];
          } catch (e) {
            return [`Error: ${(e as Error).message}`];
          }
        }

        // push <token> <owner/repo> [public] — configure the target
        if (parts.length >= 3) {
          const token = parts[1];
          const repo = parts[2];
          const isPublic = (parts[3] ?? "").toLowerCase() === "public";
          try {
            const res = await fetch("/api/self-enhance/push-target", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ repo, token, isPublic }),
            });
            const data = await readJsonSafe<{ ok?: boolean; error?: string; created?: boolean; repo?: string; login?: string }>(res);
            if (!data) return [`Configuration failed — non-JSON response (HTTP ${res.status}). The dev server may have been restarting; try again.`];
            if (!data.ok) return [`Configuration failed: ${data.error}`];
            const lines = [
              data.created
                ? `Created repo github.com/${data.repo} (private) — push target configured`
                : `Connected to github.com/${data.repo} as ${data.login}`,
              "Token verified. Pushing current live state...",
            ];
            // Immediately push the current state as the first proof
            try {
              const pushRes = await fetch("/api/self-enhance/push", { method: "POST" });
              const pushData = await readJsonSafe<{ pushed?: boolean; error?: string; commitSha?: string; repo?: string }>(pushRes);
              if (!pushData) {
                lines.push(`Initial push returned a non-JSON response (HTTP ${pushRes.status}) — the dev server may have been restarting; run 'push' to retry.`);
              } else if (pushData.pushed) {
                lines.push(`Pushed: commit ${pushData.commitSha} → github.com/${pushData.repo}`);
                lines.push("Every successful self-enhancement will now be pushed automatically.");
              } else {
                lines.push(`Initial push failed: ${pushData.error ?? "unknown"}`);
              }
            } catch {
              lines.push("Initial push failed (network error) — the remote may have diverged (force-push is disabled)");
            }
            return lines;
          } catch (e) {
            return [`Error: ${(e as Error).message}`];
          }
        }

        // plain push — push to the configured target
        try {
          const cfg = pushTarget;
          if (!cfg?.configured) {
            return [
              "No push target configured.",
              "Click [CONFIG] in the header, or run: push <github_token> <owner/repo> [public]",
              "Example: push ghp_xxxxxxxxxxxx yourname/self-enhance",
              "",
              "The repo is auto-created if it doesn't exist (private by default;",
              "add 'public' to make it public). The token needs repo scope.",
              "Get one at github.com/settings/tokens",
            ];
          }
          const res = await fetch("/api/self-enhance/push", { method: "POST" });
          const data = await readJsonSafe<{ pushed?: boolean; error?: string; commitSha?: string; repo?: string }>(res);
          if (!data) return [`Push failed — non-JSON response (HTTP ${res.status}). The dev server may have been restarting; try again.`];
          if (data.pushed) return [`Pushed to GitHub: commit ${data.commitSha} (${data.repo})`];
          return [`Push failed: ${data.error ?? "unknown error"}`];
        } catch (e) {
          return [`Error: ${(e as Error).message}`];
        }
      }

      case "config":
      case "cfg": {
        openConfig();
        return ["Opening Git config panel... (or click [CONFIG] in the header)"];
      }

      case "target":
      case "rea": {
        // Bare `target` / `rea` keeps the established UX: open the 6-stage
        // rea pipeline panel (same as the [TARGET] header button). The
        // SUBCOMMANDS route to the strict-gate target mode (shared module
        // with the extracted dispatcher in src/lib/console-commands.ts):
        //   target <owner/repo> [branch] | target dry | target run |
        //   target status | target off
        if (parts.length > 1) {
          return executeTargetCommand(parts, emitOutput);
        }
        setTargetOpen(true);
        return [
          "Opening TARGET panel — the 6-stage gauntlet...",
          "Fetch a repo → sanitize → reason (LLM) → AST gate → debate tribunal →",
          "push survivors to an <branch>-evolution branch (never the target branch).",
          "Reads are anonymous on public repos; pushes need a PAT with repo scope.",
          "",
          "One-click AUTO: paste a PAT + repo URL → the system picks the highest-",
          "signal file, runs all 6 stages, and auto-pushes survivors to the side",
          "branch. Manual mode (single-file test) is the second card in the panel.",
          "",
          "For the STRICT gate chain (self-parity guards + scar memory + one",
          "loop-t-NN branch per mutation): target <owner/repo>, then 'target dry'",
          "or 'target run'. 'target status' shows the audit trail.",
        ];
      }

      case "logs": {
        const logs = status?.logs ?? [];
        if (logs.length === 0) return ["No logs yet"];
        return logs.slice(0, 20).map((l) => `[${l.timestamp}] ${l.message}`);
      }

      case "files":
      case "list": {
        // Fetched LIVE from /api/self-enhance/files (scanned from disk) —
        // never a hardcoded listing, so it can't drift from reality.
        try {
          const res = await fetch("/api/self-enhance/files");
          if (!res.ok) return [`Error: files endpoint returned ${res.status}`];
          const data = await readJsonSafe<{
            root: string;
            totalFiles: number;
            protectedCount: number;
            enhanceableCount: number;
            files: Array<{ path: string; protectedFile: boolean }>;
          }>(res);
          if (!data) {
            return [`Error: files endpoint returned a non-JSON response (HTTP ${res.status}) — server restarting?`];
          }
          const byDir = new Map<string, string[]>();
          for (const f of data.files) {
            const parts = f.path.split("/");
            const dir = parts.slice(0, -1).join("/").replace("src/lib/pipeline/", "");
            const name = parts[parts.length - 1].replace(/\.ts$/, "");
            const label = f.protectedFile ? `${name} [protected]` : name;
            if (!byDir.has(dir)) byDir.set(dir, []);
            byDir.get(dir)!.push(label);
          }
          const lines = [
            `Self-enhancement targets (${data.root}) — scanned from disk:`,
            "",
          ];
          for (const [dir, names] of [...byDir.entries()].sort()) {
            lines.push(`  ${dir || "."}/ — ${names.join(", ")}`);
          }
          lines.push(
            "",
            `${data.totalFiles} files total: ${data.enhanceableCount} enhanceable, ${data.protectedCount} protected (the gates themselves).`
          );
          return lines;
        } catch (e) {
          return [`Error: ${(e as Error).message}`];
        }
      }

      case "tasks":
      case "queue": {
        try {
          const arg1 = (parts[1] ?? "").toLowerCase();
          const validStatuses = ["pending", "in_progress", "done", "failed", "skipped"];
          const statusFilter = validStatuses.includes(arg1) ? arg1 : undefined;
          const limitToken = parts.slice(1).find((p) => /^\d+$/.test(p));
          const limit = limitToken ? Math.min(Math.max(Number(limitToken), 1), 50) : 15;
          const params = new URLSearchParams({ limit: String(limit) });
          if (statusFilter) params.set("status", statusFilter);
          const res = await fetch(`/api/self-enhance/tasks?${params.toString()}`);
          if (!res.ok) return [`Error: tasks endpoint returned ${res.status}`];
          const data = await readJsonSafe<{ tasks: SelfTask[]; queue: QueueCounts }>(res);
          if (!data) {
            return [`Error: tasks endpoint returned a non-JSON response (HTTP ${res.status}) — server restarting?`];
          }
          const q = data.queue;
          const lines = [
            "TASK QUEUE — the system's self-defined input",
            "(static analysis of src/lib/pipeline/ — deterministic, no LLM):",
            `  pending=${q.pending} in_progress=${q.in_progress} done=${q.done} failed=${q.failed} skipped=${q.skipped}`,
            "",
          ];
          if (data.tasks.length === 0) {
            lines.push(
              statusFilter
                ? `No ${statusFilter} tasks right now.`
                : "Queue is empty — run 'rescan' to analyze the source and queue tasks."
            );
          } else {
            lines.push(`${statusFilter ?? "next"} tasks (showing ${data.tasks.length}):`);
            for (const t of data.tasks) {
              const loc = `${t.filePath.replace("src/lib/pipeline/", "")}:${t.line}`;
              const ev = t.evidence.length > 58 ? `${t.evidence.slice(0, 57)}…` : t.evidence;
              lines.push(`  p${t.priority}  ${t.kind.padEnd(19)} ${loc.padEnd(40)} ${ev}`);
            }
          }
          lines.push(
            "",
            "Commands: 'rescan' re-analyzes the source, 'skip' vetoes the next",
            "pending task, 'task <goal>' assigns the agent a goal of your own.",
            ""
          );
          return lines;
        } catch (e) {
          return [`Error: ${(e as Error).message}`];
        }
      }

      case "rescan":
      case "scan": {
        emitOutput(["[RESCAN] Analyzing src/lib/pipeline with the TypeScript compiler API..."]);
        try {
          const res = await fetch("/api/self-enhance/rescan", { method: "POST" });
          const data = await readJsonSafe<{ ok?: boolean; error?: string; filesAnalyzed?: number; findings?: number; newTasks?: number; alreadyQueued?: number; skippedProtected?: number }>(res);
          if (!data) return [`Rescan failed — non-JSON response (HTTP ${res.status}). The dev server may have been restarting; try again.`];
          if (!data.ok) return [`Rescan failed: ${data.error ?? "unknown error"}`];
          return [
            "Rescan complete — the system re-defined its own input:",
            `  files analyzed:   ${data.filesAnalyzed}`,
            `  findings:         ${data.findings}`,
            `  new tasks queued: ${data.newTasks}`,
            `  already queued:   ${data.alreadyQueued}`,
            `  protected files:  ${data.skippedProtected} (the gates — never self-modified)`,
          ];
        } catch (e) {
          return [`Error: ${(e as Error).message}`];
        }
      }

      case "skip":
      case "veto": {
        try {
          const res = await fetch("/api/self-enhance/skip", { method: "POST" });
          const data = await readJsonSafe<{ skipped?: boolean; error?: string; kind?: string; filePath?: string; line?: number }>(res);
          if (!data) return [`Skip failed — non-JSON response (HTTP ${res.status}). Try again.`];
          if (!data.skipped) return ["No pending task to skip — the queue is empty."];
          return [
            `Vetoed: ${data.kind} at ${data.filePath?.replace("src/lib/pipeline/", "")}:${data.line} (marked skipped).`,
            "The system defines its own input — you just overrode one item of it.",
          ];
        } catch (e) {
          return [`Error: ${(e as Error).message}`];
        }
      }

      case "task": {
        // Single-token subcommands are reserved; anything longer is a goal
        // (so "task apply" is a command, but "task apply the fix to X" is a goal).
        const sub = (parts[1] ?? "").toLowerCase();
        const isSub =
          parts.length === 2 &&
          ["apply", "run", "deny", "cancel", "discard", "show", "plan"].includes(sub);
        const goal = trimmed.slice(parts[0].length).trim();

        // task apply — execute the pending plan
        if (isSub && (sub === "apply" || sub === "run")) {
          if (!pendingPlan) {
            return [
              "No plan pending. Describe a goal first:",
              "  task <what you want, in plain English>",
            ];
          }
          emitOutput([
            "[TASK] Applying the approved plan...",
            "[TASK] (per file: LLM rewrite -> brace gate -> tsc gate -> commit -> push)",
            "[TASK] (this can take a minute or two — the tsc gate alone runs ~10-30s)",
          ]);
          try {
            const res = await fetch("/api/self-enhance/chat-task/apply", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(pendingPlan),
            });
            const data = await readJsonSafe<ChatTaskApplyResult>(res);
            if (!data) {
              return [`Apply failed — non-JSON response (HTTP ${res.status}). The dev server may have been restarting; try 'task apply' again.`];
            }
            if (!res.ok || data.ok === false) {
              return [`Apply failed: ${data.error ?? `HTTP ${res.status}`}`];
            }
            const lines = ["PLAN RESULTS:"];
            for (const r of data.results) {
              lines.push(`  ${r.applied ? "OK  " : "FAIL"} ${r.path} — ${r.reason}`);
            }
            if (data.commitSha) lines.push(`  committed: ${data.commitSha}`);
            lines.push(`  pushed:    ${data.pushed ? "yes — GitHub holds the proof" : "no"}`);
            if (data.error) lines.push(`  note:      ${data.error}`);
            setPendingPlan(null);
            return lines;
          } catch (e) {
            return [`Error: ${(e as Error).message}`];
          }
        }

        // task deny — discard the pending plan
        if (isSub && ["deny", "cancel", "discard"].includes(sub)) {
          if (!pendingPlan) return ["No pending plan to discard."];
          const discarded = pendingPlan.userGoal;
          setPendingPlan(null);
          return [`Plan discarded: "${discarded}" — nothing was changed.`];
        }

        // task show — redisplay the pending plan / usage
        if (isSub && ["show", "plan"].includes(sub)) {
          return pendingPlan ? renderPlan(pendingPlan) : [
            "No plan pending. Usage:",
            "  task <describe a goal in plain English>  — propose a plan",
            "  task apply                               — execute the pending plan",
            "  task deny                                — discard the pending plan",
          ];
        }

        // bare 'task' — usage or pending plan
        if (!goal) {
          return pendingPlan
            ? renderPlan(pendingPlan)
            : [
                "Usage:",
                "  task <describe a goal in plain English>  — propose a plan",
                "  task apply                               — execute the pending plan",
                "  task deny                                — discard the pending plan",
                "Example: task make the sanitizer log every redaction it makes",
              ];
        }

        // task <goal> — propose a plan (the agent reads codebase context)
        emitOutput([
          `[TASK] Goal received: ${goal}`,
          "[TASK] Gathering codebase context, asking the LLM to plan...",
        ]);
        try {
          const res = await fetch("/api/self-enhance/chat-task/propose", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ goal }),
          });
          const plan = await readJsonSafe<ChatTaskPlan>(res);
          if (!plan) {
            return [`Plan proposal failed — non-JSON response (HTTP ${res.status}). The dev server may have been restarting; try again.`];
          }
          if (!plan.ok) {
            return [`Plan proposal failed: ${plan.error ?? "LLM unavailable"}`];
          }
          if (plan.files.length === 0) {
            return [
              `The LLM could not map the goal to files: ${plan.understanding}`,
              "Try describing the goal more concretely (which module, what behavior).",
            ];
          }
          setPendingPlan(plan);
          return renderPlan(plan);
        } catch (e) {
          return [`Error: ${(e as Error).message}`];
        }
      }

      case "oracle": {
        const sub = (parts[1] ?? "").toLowerCase();
        try {
          // No subcommand — summary view (same as 'oracle status' but
          // with a usage hint when the arg is unrecognized).
          if (sub === "" || sub === "status") {
            const [sres, schres] = await Promise.all([
              fetch("/api/oracle/status"),
              fetch("/api/oracle/events?since=0"),
            ]);
            const s = sres.ok ? await readJsonSafe<{
              ok?: boolean;
              counts?: { total?: number; pending?: number; fulfilled?: number; failed?: number; retired?: number };
              judgedCount?: number;
              calibration?: Array<{ threshold: number; fraction: number | null; fulfilled: number; total: number }>;
              brierScore?: number | null;
            }>(sres) : null;
            // Scheduler status comes through the events ring — find the
            // most recent scheduler-booted event for a one-line summary.
            const ev = schres.ok ? await readJsonSafe<{ events?: Array<{ message?: string }> }>(schres) : null;
            const booted = (ev?.events ?? []).some(
              (e: { message?: string }) => (e.message ?? "").startsWith("Oracle scheduler booted")
            );
            if (!s?.ok) return ["Oracle status unavailable — try again in a moment."];
            const c = s.counts ?? {};
            const lines = [
              "ORACLE — the system's prophecies about its own future",
              "",
              `  Track record:  ${c.total} total · ${c.pending} pending · ${c.fulfilled} fulfilled · ${c.failed} failed · ${c.retired} retired`,
              `  Auto-eval:     ${booted ? "running (due prophecies judged every 5 min)" : "not yet booted"}`,
            ];
            // Calibration lines — only meaningful once something is judged
            if ((s.judgedCount ?? 0) > 0) {
              lines.push(`  Calibration:`);
              for (const cal of s.calibration ?? []) {
                lines.push(
                  `    ≥ ${Math.round(cal.threshold * 100)}%: ${
                    cal.fraction === null ? "(none yet)" : `${Math.round(cal.fraction * 100)}% fulfilled (${cal.fulfilled}/${cal.total})`
                  }`
                );
              }
              lines.push(
                `  Brier score:   ${s.brierScore?.toFixed(3) ?? "?"} (0=perfect, 0.25=random, 1=always wrong)`
              );
            } else {
              lines.push("  Calibration:   (nothing judged yet — run 'oracle judge' or wait for the scheduler)");
            }
            lines.push(
              "",
              "Subcommands: oracle prophecy | oracle judge | oracle list | oracle status",
              "Or click [ORACLE] in the header for the full panel.",
              ""
            );
            return lines;
          }

          if (sub === "prophecy" || sub === "predict") {
            emitOutput(["[ORACLE] Gathering system history, asking the LLM to predict..."]);
            const res = await fetch("/api/oracle/generate", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ count: 1 }),
            });
            const data = await readJsonSafe<{ ok?: boolean; generated?: Array<{ claim: string; confidence: number; domain?: string; evaluateBy: string; falsifiabilityCriterion: string }>; failures?: Array<{ reason?: string; error?: string }> }>(res);
            if (!data) {
              return [`Prophecy failed — non-JSON response (HTTP ${res.status}). The dev server may have been restarting; try again.`, ""];
            }
            if (data.ok && data.generated && data.generated.length > 0) {
              const p = data.generated[0];
              return [
                "PROPHECY MADE:",
                `  "${p.claim}"`,
                "",
                `  confidence:    ${Math.round(p.confidence * 100)}%`,
                `  domain:        ${p.domain ?? "?"}`,
                `  judged:        ${new Date(p.evaluateBy).toISOString().slice(0, 16).replace("T", " ")} (or run 'oracle judge')`,
                "",
                `  criterion:     ${p.falsifiabilityCriterion}`,
                "",
                "The claim is stored. It will be judged against what actually happens.",
                "",
              ];
            }
            const f = data.failures?.[0];
            return [
              `Prophecy failed: ${f?.reason ?? "unknown"}`,
              `  ${f?.error ?? ""}`,
              "",
              "The Oracle never fabricates a prediction. Try again when the LLM is available.",
              "",
            ];
          }

          if (sub === "judge" || sub === "evaluate") {
            emitOutput(["[ORACLE] Judging due prophecies against what actually happened..."]);
            const res = await fetch("/api/oracle/evaluate", { method: "POST" });
            const data = await readJsonSafe<{ ok?: boolean; error?: string; judgedCount?: number; skippedCount?: number; judged?: Array<{ verdict?: string; claim?: string }>; skipped?: Array<{ claim?: string; reason?: string }> }>(res);
            if (!data) return [`Evaluation failed — non-JSON response (HTTP ${res.status}). Try again.`];
            if (!data.ok) return [`Evaluation failed: ${data.error ?? "unknown"}`];
            if (data.judgedCount === 0 && data.skippedCount === 0) {
              return ["No prophecies are due yet — nothing to judge.", ""];
            }
            const lines = ["VERDICTS:"];
            for (const j of data.judged ?? []) {
              lines.push(`  ${String(j.verdict).toUpperCase().padEnd(9)} "${String(j.claim).slice(0, 90)}"`);
            }
            for (const sk of data.skipped ?? []) {
              lines.push(`  SKIPPED   "${String(sk.claim).slice(0, 80)}" (${sk.reason} — stays pending)`);
            }
            lines.push("", `Judged: ${data.judgedCount} · Skipped: ${data.skippedCount}`, "");
            return lines;
          }

          if (sub === "list" || sub === "ls") {
            const res = await fetch("/api/oracle/prophecies?limit=15");
            const data = await readJsonSafe<{ prophecies?: Array<{ claim: string; status: string; confidence: number; domain: string | null; evaluateBy: string }> }>(res);
            if (!data) return [`Oracle list failed — non-JSON response (HTTP ${res.status}). Try again.`];
            const list = (data.prophecies ?? []) as Array<{
              claim: string;
              status: string;
              confidence: number;
              domain: string | null;
              evaluateBy: string;
            }>;
            if (list.length === 0) {
              return ["No prophecies yet. Run 'oracle prophecy' to make the first one.", ""];
            }
            const lines = [`RECENT PROPHECIES (newest first, ${list.length}):`];
            for (const p of list) {
              const conf = `${Math.round(p.confidence * 100)}%`;
              const due = new Date(p.evaluateBy);
              const dueStr = Number.isNaN(due.getTime()) ? "?" : due.toISOString().slice(0, 16).replace("T", " ");
              lines.push(
                `  [${p.status.toUpperCase().padEnd(9)}] ${conf.padStart(4)} ${(p.domain ?? "?").padEnd(9)} due ${dueStr}`
              );
              lines.push(`    "${p.claim.slice(0, 110)}"`);
            }
            lines.push("", "");
            return lines;
          }

          return [
            `Unknown oracle subcommand: '${sub}'.`,
            "Usage: oracle [status] | oracle prophecy | oracle judge | oracle list",
            "",
          ];
        } catch (e) {
          return [`Oracle error: ${(e as Error).message}`];
        }
      }

      case "answer": {
        // The loop's "voice" reply path. The loop poses yes/no questions via
        // /api/operator-questions (DB-backed); the operator answers here.
        //   answer            — AUTO-YES: answer EVERY pending question with
        //                       "yes" (operator directive 2026-12-10: "change
        //                       this to auto yes" — the loop must not sit
        //                       stalled waiting on the operator)
        //   answer list       — list pending questions without answering
        //   answer yes|no     — batch-answer ALL pending with that choice
        //   answer <id> yes|no — answer a specific question by short id
        // Bare-`answer`-means-yes is an explicit operator directive; the
        // <id> form still requires an explicit yes|no so a typo can never
        // silently record the permissive direction (audit 2026-12-02 veto
        // semantics preserved where an id is involved).
        // The answer is operator-only input — the loop can pose but never
        // self-answer (recordAnswer lives in the protected control surface).
        try {
          const arg1 = (parts[1] ?? "").toLowerCase();

          const fetchPending = async () => {
            const res = await fetch("/api/operator-questions");
            if (!res.ok) {
              throw new Error(`operator-questions endpoint returned ${res.status}`);
            }
            const data = await readJsonSafe<{
              pending: Array<{ id: string; cycleNumber: number; text: string; rationale: string | null; createdAt: string }>;
            }>(res);
            if (!data) {
              throw new Error(`operator-questions returned a non-JSON response (HTTP ${res.status}) — server restarting?`);
            }
            return data.pending;
          };

          const postAnswer = async (answer: "yes" | "no", id?: string) => {
            const body: Record<string, string> = { answer };
            if (id) body.id = id;
            const res = await fetch("/api/operator-questions", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            });
            if (!res.ok) {
              const err = await res.json().catch(() => ({}));
              throw new Error((err as { error?: string }).error ?? `HTTP ${res.status}`);
            }
            const result = await readJsonSafe<{ text: string; status: string }>(res);
            if (!result) {
              throw new Error(`confirmation returned a non-JSON response (HTTP ${res.status}) — server restarting?`);
            }
            return result;
          };

          // ── list (inspection only) ────────────────────────────────────
          if (arg1 === "list") {
            const pending = await fetchPending();
            if (pending.length === 0) {
              return ["No pending questions from the loop."];
            }
            const lines = [
              `PENDING QUESTIONS FROM THE LOOP (${pending.length}):`,
              "",
            ];
            for (const q of pending) {
              lines.push(`  [${q.id.slice(-6)}] (cycle ${q.cycleNumber}) ${q.text}`);
              if (q.rationale) lines.push(`         why: ${q.rationale}`);
              lines.push(`         → answer ${q.id.slice(-6)} yes  OR  answer ${q.id.slice(-6)} no`);
              lines.push("");
            }
            return lines;
          }

          // ── specific id — explicit yes|no required ────────────────────
          if (arg1 && arg1 !== "yes" && arg1 !== "no") {
            const shortId = arg1;
            const answerToken = (parts[2] ?? "").toLowerCase();
            if (answerToken !== "yes" && answerToken !== "no") {
              return [
                `Usage: answer ${shortId} yes  OR  answer ${shortId} no — an explicit yes|no is required (got '${parts[2] ?? ""}').`,
                `Type 'answer' to auto-YES all pending, or 'answer list' to inspect.`,
              ];
            }
            const pending = await fetchPending();
            const match = pending.find((q) => q.id.endsWith(shortId));
            if (!match) {
              return [`No pending question matching id '${shortId}'. Type 'answer list' to see pending.`];
            }
            const result = await postAnswer(answerToken as "yes" | "no", match.id);
            return [
              `Answer recorded: ${result.status.replace("answered_", "").toUpperCase()}`,
              `  Question: ${result.text}`,
              "The loop will read this on its next relevant cycle.",
            ];
          }

          // ── bare `answer` = AUTO-YES ALL · `answer yes|no` = batch ────
          const choice: "yes" | "no" = arg1 === "no" ? "no" : "yes";
          const pending = await fetchPending();
          if (pending.length === 0) {
            return [
              choice === "yes"
                ? "No pending questions from the loop — nothing to auto-yes."
                : "No pending questions from the loop.",
            ];
          }
          const lines = [
            choice === "yes"
              ? `AUTO-YES: answering ${pending.length} pending question${pending.length === 1 ? "" : "s"} with YES…`
              : `Answering ${pending.length} pending question${pending.length === 1 ? "" : "s"} with NO…`,
            "",
          ];
          let ok = 0;
          let failed = 0;
          for (const q of pending) {
            try {
              const result = await postAnswer(choice, q.id);
              ok++;
              lines.push(
                `  [${q.id.slice(-6)}] ${choice.toUpperCase()} — ${result.status.replace("answered_", "").toUpperCase()} · ${q.text}`,
              );
            } catch (err) {
              failed++;
              lines.push(
                `  [${q.id.slice(-6)}] FAILED — ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
          lines.push("");
          lines.push(
            `Done: ${ok} answered${failed > 0 ? `, ${failed} failed` : ""}. The loop reads answers on its next relevant cycle.`,
          );
          return lines;
        } catch (err) {
          return [`Error: ${err instanceof Error ? err.message : String(err)}`];
        }
      }

      case "memory": {
        try {
          const res = await fetch("/api/memory/corpus");
          const data = await readJsonSafe<{ ok?: boolean; error?: string; status?: { loaded?: boolean; engines?: number; failed?: number; successful?: number; repos?: number; generatedAt?: string | null }; digest?: string; sampleHits?: Array<{ id: string; role: string; score: number; matched: string[] }> }>(res);
          if (!data) return [`Corpus read failed — non-JSON response (HTTP ${res.status}). Try again.`];
          if (!data.ok) return [`Corpus read failed: ${data.error ?? "unknown"}`];
          const s = data.status as {
            loaded: boolean; engines: number; failed: number;
            successful: number; repos: number; generatedAt: string | null;
          };
          if (!s.loaded) {
            return [
              "GitHistory-Sync corpus: NOT LOADED",
              "  (memory/commit-history.*.json absent or unreadable — the",
              "   distiller and prior-art RAG run without fleet evidence)",
              "",
            ];
          }
          const lines = [
            "GitHistory-Sync corpus (external fleet evidence):",
            `  Engines:       ${s.engines} harvested source files (prior-art RAG)`,
            `  Commits:       ${s.successful} successful / ${s.failed} classified-failed`,
            `  Fleet:         ${s.repos} sibling repos`,
            `  Generated:     ${s.generatedAt ? s.generatedAt.slice(0, 10) : "?"}`,
            "",
            "  Fleet digest (injected into the lesson distiller):",
          ];
          for (const line of String(data.digest ?? "").split("\n")) {
            lines.push("  " + line);
          }
          const hits = (data.sampleHits ?? []) as Array<{ id: string; role: string; score: number; matched: string[] }>;
          if (hits.length > 0) {
            lines.push("", "  Prior-art search sample ('orchestrator agent loop'):");
            for (const h of hits) {
              lines.push(`    [${h.score}] ${h.role} — ${h.id} (matched: ${h.matched.join(", ")})`);
            }
          }
          lines.push("");
          return lines;
        } catch (e) {
          return [`Memory error: ${(e as Error).message}`];
        }
      }

      case "clear":
      case "cls":
        clearConsole();
        return ["Terminal cleared."];

      case "exit":
      case "quit":
        return ["Cannot exit — the system runs continuously. Use 'stop' to halt enhancement."];

      case "about":
        return [
          "LOOP — autonomous self-improving system",
          "Rewrites its own code, verifies every change",
          "(typecheck + gates + tests), pushes to git.",
          "Failures become postmortems; tests only tighten.",
          "You are the feedback: 'task <goal>' / 'skip' / 'stop'.",
        ];

      case "provenance": {
        // The per-file provenance timeline — the direct answer to "what
        // part of the system fixed this, and when?" Joins git log +
        // mutation corpus + postmortems + pipeline runs + lessons into
        // ONE chronological timeline per file. Usage:
        //   provenance <file>        — full timeline (newest-first)
        //   provenance               — usage hint
        // The actor column tells you WHO made each change:
        //   operator = the human (you), loop = the autonomous self-enhance
        //   loop, manual/auto = the gauntlet runners, system = red-team/duress.
        const fileArg = parts.slice(1).join(" ").trim();
        if (!fileArg) {
          return [
            "provenance — the per-file timeline of who changed what, and when.",
            "Usage: provenance <file>",
            "  Joins git log + mutation corpus + postmortems + pipeline runs + lessons",
            "  into one chronological timeline for that file.",
            "  Example: provenance src/lib/retro-boot-audio.ts",
            "",
          ];
        }
        try {
          const res = await fetch(`/api/provenance?file=${encodeURIComponent(fileArg)}`);
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            return [`provenance lookup failed (${res.status}): ${(err as { error?: string }).error ?? "unknown"}`];
          }
          const data = await readJsonSafe<{
            file: string;
            summary: {
              total: number; shown: number;
              byActor: Record<string, number>; byKind: Record<string, number>;
              gitCommits: number; loopMutations: number; postmortems: number;
              pipelineRuns: number; activeLessons: number;
            };
            timeline: Array<{
              at: string; kind: string; actor: string; title: string;
              details: Record<string, unknown>;
            }>;
          }>(res);
          if (!data) {
            return [`provenance lookup returned a non-JSON response (HTTP ${res.status}) — server restarting?`];
          }
          if (data.timeline.length === 0) {
            return [
              `provenance: ${data.file}`,
              "  no records found (not tracked in git, no mutations, no postmortems, no gauntlet runs).",
              "  Check the path — use the repo-relative form (e.g. src/lib/retro-boot-audio.ts).",
              "",
            ];
          }
          const s = data.summary;
          const lines = [
            `provenance: ${data.file}`,
            `  ${s.total} event(s) total · ${s.shown} shown · git:${s.gitCommits} mutations:${s.loopMutations} scars:${s.postmortems} gauntlet:${s.pipelineRuns} lessons:${s.activeLessons}`,
            `  actors: ${Object.entries(s.byActor).map(([k, v]) => `${k}:${v}`).join("  ")}`,
            "",
            "TIMELINE (newest first):",
            "",
          ];
          for (const e of data.timeline) {
            const ts = e.at.replace("T", " ").replace(/\.\d+Z$/, "Z");
            const actorTag =
              e.actor === "loop" ? "[LOOP]"
              : e.actor === "operator" ? "[YOU] "
              : e.actor === "manual" ? "[MANL]"
              : e.actor === "auto" ? "[AUTO]"
              : e.actor === "system" ? "[SYS] "
              : `[${e.actor.toUpperCase().padEnd(4)}]`;
            const kindTag = e.kind.padEnd(12);
            lines.push(`  ${ts}  ${actorTag} ${kindTag} ${e.title}`);
            // One detail line for the most informative fields per kind.
            if (e.kind === "git-commit") {
              const m = (e.details.message as string)?.split("\n")[0] ?? "";
              if (m.length > 90) lines.push(`         msg: ${m.slice(0, 120)}`);
            } else if (e.kind === "mutation") {
              const t = e.details.transform as string | null;
              if (t) lines.push(`         transform: ${t}`);
              const li = e.details.lessonsInjected as string[] | undefined;
              if (li && li.length > 0) lines.push(`         lessons injected: ${li.length}`);
            } else if (e.kind === "postmortem") {
              lines.push(`         symptom: ${(e.details.symptom as string)?.slice(0, 120)}`);
              lines.push(`         source: ${e.details.source} · status: ${e.details.status} · verification: ${e.details.verification}`);
            } else if (e.kind === "pipeline-run") {
              lines.push(`         ${e.details.repo}/${e.details.branch} · proof: ${(e.details.proof as string)?.slice(0, 10)}`);
            }
            lines.push("");
          }
          return lines;
        } catch (err) {
          return [`provenance error: ${err instanceof Error ? err.message : String(err)}`];
        }
      }

      case "benchmark": {
        // The #1 gap from the 10/10 list: does the complexity earn its
        // keep? A retrospective A/B over the mutation corpus — three
        // natural experiments (lessons, provenance, postmortem) with
        // honest confidence labels and confounders stated. Read-only.
        try {
          const res = await fetch("/api/benchmark");
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            return [`benchmark unavailable (${res.status}): ${(err as { error?: string }).error ?? "unknown"}`];
          }
          const r = await readJsonSafe<{
            overall: {
              lifetime: { enhanced: number; failed: number; passRatePct: number };
              recent: { enhanced: number; failed: number; passRatePct: number; trend: string };
              cyclesCompleted: number;
            };
            experiments: Array<{
              name: string;
              description: string;
              confounder: string;
              armA: { n: number; enhanced: number; failed: number; passRatePct: number };
              armB: { n: number; enhanced: number; failed: number; passRatePct: number };
              deltaPct: number;
              confidence: string;
              verdict: string;
            }>;
          }>(res);
          if (!r) {
            return [`benchmark returned a non-JSON response (HTTP ${res.status}) — server restarting?`];
          }
          const o = r.overall;
          const lines = [
            "BENCHMARK — does the complexity earn its keep?",
            "(observational, not randomized — confounders stated per experiment)",
            "",
            `OVERALL: lifetime ${o.lifetime.enhanced}/${o.lifetime.enhanced + o.lifetime.failed} enhanced (${o.lifetime.passRatePct}%) · recent 20: ${o.recent.passRatePct}% · ${o.recent.trend}`,
            "",
            "EXPERIMENTS (3 natural experiments over the mutation corpus):",
            "",
          ];
          for (let i = 0; i < r.experiments.length; i++) {
            const e = r.experiments[i];
            lines.push(`${i + 1}. ${e.name.toUpperCase()}`);
            lines.push(`   ${e.description}`);
            lines.push(`   Arm A (control): ${e.armA.enhanced}/${e.armA.n} enhanced (${e.armA.passRatePct}%)`);
            lines.push(`   Arm B (treatment): ${e.armB.enhanced}/${e.armB.n} enhanced (${e.armB.passRatePct}%)`);
            lines.push(`   Delta: ${e.deltaPct > 0 ? "+" : ""}${e.deltaPct}pp (B - A) · confidence: ${e.confidence}`);
            lines.push(`   Verdict: ${e.verdict}`);
            lines.push(`   Confounder: ${e.confounder}`);
            lines.push("");
          }
          lines.push("Re-run as the loop accumulates cycles — confidence improves with N.");
          return lines;
        } catch (err) {
          return [`benchmark error: ${err instanceof Error ? err.message : String(err)}`];
        }
      }

      case "policy": {
        // 10/10 #6 — the learned mutation policy: which KINDS of
        // transforms pass the gates. Two tiers: own gate history
        // (MutationCorpus, deferred until N) and the wild fleet prior
        // (the harvested archive under memory/). Read-only.
        try {
          const res = await fetch("/api/policy");
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            return [`policy unavailable (${res.status}): ${(err as { error?: string }).error ?? "unknown"}`];
          }
          const r = await readJsonSafe<{
            verdict: string;
            trainedAt: string;
            own: {
              totalDefinitive: number;
              active: boolean;
              cells: Array<{ family: string; attempts: number; passes: number; passRate: number; deferred: boolean }>;
            };
            wild: {
              successfulCommits: number;
              failedCommits: number;
              repos: string[];
              strongFailures: number;
              weakFailures: number;
              cells: Array<{ family: string; successfulCommits: number; failedCommits: number; successRate: number }>;
            };
            constants: Record<string, number>;
          }>(res);
          if (!r) {
            return [`policy returned a non-JSON response (HTTP ${res.status}) — server restarting?`];
          }
          const lines = [
            "MUTATION POLICY — the loop's learned transform prior (10/10 #6)",
            `verdict: ${r.verdict}`,
            `trained: ${r.trainedAt.replace("T", ".").replace(/\.\d+Z$/, "Z")}`,
            "",
            `OWN TIER (this loop's gate history — ${r.own.totalDefinitive} definitive outcome(s)):`,
          ];
          if (r.own.cells.length === 0) {
            lines.push("  (no definitive outcomes recorded yet — the corpus rebuilds as the loop runs)");
          } else {
            for (const c of r.own.cells) {
              lines.push(
                c.deferred
                  ? `  ${c.family.padEnd(14)} deferred (N=${c.attempts} < ${r.constants.minOwnAttempts}) — no rate reported`
                  : `  ${c.family.padEnd(14)} ${(c.passRate * 100).toFixed(0)}% pass over ${c.attempts} attempt(s) (${c.passes} enhanced)`
              );
            }
          }
          lines.push("");
          lines.push(
            `WILD TIER (harvested fleet archive — ${r.wild.successfulCommits} successful / ${r.wild.failedCommits} failed commits, ${r.wild.repos.length} repo(s)):`
          );
          if (r.wild.cells.length === 0) {
            lines.push("  (no archive found under memory/ — push one via GitHistory Sync)");
          } else {
            for (const c of r.wild.cells.slice(0, 8)) {
              lines.push(
                `  ${c.family.padEnd(14)} ${(c.successRate * 100).toFixed(0)}% success over ${c.successfulCommits + c.failedCommits} commit(s)`
              );
            }
            lines.push(
              `  failure evidence: ${r.wild.strongFailures} strong (reverted/CI-failed) + ${r.wild.weakFailures} weak (regex-match @ ${r.constants.regexFailWeight} weight)`
            );
          }
          lines.push("");
          lines.push(
            `Injected into refactor prompts: ${r.own.active ? "OWN tier" : r.wild.cells.length > 0 ? "WILD prior (own tier deferred)" : "nothing (both tiers silent)"} · block budget ${r.constants.blockBudget} chars`
          );
          return lines;
        } catch (err) {
          return [`policy error: ${err instanceof Error ? err.message : String(err)}`];
        }
      }

      case "dropbox": {
        // The #8 from the 10/10 list: the loop learns from external
        // systems the operator drops into dropbox/<system>/. This command
        // shows the status (what's been ingested) and, with `scan`, triggers
        // a budget-capped ingest (MAX 3 files/scan).
        //   dropbox          — status (what's ingested, what's pending)
        //   dropbox scan     — ingest now (budget-capped, best-effort)
        const sub = (parts[1] ?? "").toLowerCase();
        try {
          if (sub === "scan") {
            const res = await fetch("/api/dropbox", { method: "POST" });
            if (!res.ok) {
              return [`dropbox scan failed: HTTP ${res.status}`];
            }
            // audit 2026-12-09: parse AFTER the ok-check (an HTML gateway
            // page must surface as an honest status, not a SyntaxError),
            // and via readJsonSafe so a mid-request OOM can't throw raw.
            const data = await readJsonSafe<{
              scanned?: number; newFiles?: number; ingested?: number;
              lessonsDistilled?: number; skipped?: string[]; errors?: string[];
              error?: string;
            }>(res);
            if (!data) {
              return [`dropbox scan failed — non-JSON response (HTTP ${res.status}). Try again.`];
            }
            const lines = [
              `DROPBOX SCAN — scanned ${data.scanned}, new ${data.newFiles}, ingested ${data.ingested}`,
              `Candidate lessons distilled: ${data.lessonsDistilled}`,
            ];
            if ((data.skipped ?? []).length > 0) {
              lines.push(`Skipped (${(data.skipped ?? []).length}):`);
              for (const s of (data.skipped ?? []).slice(0, 8)) lines.push(`  · ${s}`);
            }
            lines.push("");
            lines.push("The candidate lessons are now in the Lesson table (source: dropbox).");
            lines.push("The bandit scores them — helpful ones rise into the prompt, harmful ones sink.");
            return lines;
          }
          // Default: status.
          const res = await fetch("/api/dropbox");
          if (!res.ok) {
            return [`dropbox status failed: HTTP ${res.status}`];
          }
          const data = await readJsonSafe<{
            configured?: boolean; totalFiles?: number; ingestedFiles?: number;
            pendingFiles?: number; candidateLessons?: number;
            bySystem?: Array<{ system: string; lessons: number }>;
            error?: string;
          }>(res);
          if (!data) {
            return [`dropbox status failed — non-JSON response (HTTP ${res.status}). Try again.`];
          }
          const lines = [
            "DROPBOX — the loop learns from external systems",
            "",
            `Configured: ${data.configured ? "yes (dropbox/ folder exists)" : "no (create dropbox/<system>/ and drop files in)"}`,
            `Total files: ${data.totalFiles} · Ingested: ${data.ingestedFiles} · Pending: ${data.pendingFiles}`,
            `Candidate lessons (active): ${data.candidateLessons}`,
          ];
          if ((data.bySystem ?? []).length > 0) {
            lines.push("");
            lines.push("BY SYSTEM:");
            for (const s of (data.bySystem ?? [])) {
              lines.push(`  · ${s.system}: ${s.lessons} lesson(s)`);
            }
          }
          lines.push("");
          lines.push("Type 'dropbox scan' to ingest now (budget-capped at 3 files).");
          return lines;
        } catch (err) {
          return [`dropbox error: ${err instanceof Error ? err.message : String(err)}`];
        }
      }

      case "autofork": {
        // The auto-fork direction: the loop autonomously fetches curated
        // reference repos (autofork-seeds.json) and ingests them through
        // the same candidate → verified → promoted lifecycle as the
        // dropbox. The distill + seed logic is shared with the dropbox;
        // only the source (GitHub repos vs local folder) differs.
        //   autofork                    — status (seed list, per-repo progress)
        //   autofork scan               — ingest the next enabled seed (budget-capped, 3 files)
        //   autofork scan <owner/repo>  — ingest a specific repo (can be any public repo, not just seeds)
        //                                  works on ANY language (Python, Go, Rust, etc.) — auto-fork
        //                                  distills lessons, the broad picker accepts any source language.
        const sub = (parts[1] ?? "").toLowerCase();
        const repoArg = parts[2]?.trim();
        try {
          if (sub === "scan") {
            const body = repoArg ? { repo: repoArg } : {};
            const res = await fetch("/api/autofork", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            });
            if (!res.ok) {
              return [`autofork scan failed: HTTP ${res.status}`];
            }
            const data = await readJsonSafe<{
              scanned?: number; reposScanned?: number; filesIngested?: number;
              lessonsDistilled?: number; skipped?: string[]; errors?: string[];
              error?: string;
            }>(res);
            if (!data) {
              return [`autofork scan failed — non-JSON response (HTTP ${res.status}). Try again.`];
            }
            const lines = [
              `AUTOFORK SCAN — ${data.reposScanned} repo(s) scanned, ${data.filesIngested} file(s) ingested`,
              `Candidate lessons distilled: ${data.lessonsDistilled}`,
            ];
            if ((data.skipped ?? []).length > 0) {
              lines.push(`Skipped (${(data.skipped ?? []).length}):`);
              for (const s of (data.skipped ?? []).slice(0, 8)) lines.push(`  · ${s}`);
            }
            if ((data.errors ?? []).length > 0) {
              lines.push(`Errors (${(data.errors ?? []).length}):`);
              for (const e of (data.errors ?? []).slice(0, 8)) lines.push(`  · ${e}`);
            }
            lines.push("");
            lines.push("The candidate lessons are now in the Lesson table (source: autofork).");
            lines.push("The bandit scores them — helpful ones rise into the prompt, harmful ones sink.");
            lines.push("One repo per scan — re-run 'autofork scan' to ingest the next seed repo.");
            return lines;
          }
          // Default: status.
          const res = await fetch("/api/autofork");
          if (!res.ok) {
            return [`autofork status failed: HTTP ${res.status}`];
          }
          const data = await readJsonSafe<{
            configured?: boolean; seedsCount?: number; enabledSeeds?: number;
            seeds?: Array<{ repo: string; enabled: boolean; reason: string }>;
            ingestedFiles?: number; candidateLessons?: number;
            bySystem?: Array<{ system: string; lessons: number }>;
            error?: string;
          }>(res);
          if (!data) {
            return [`autofork status failed — non-JSON response (HTTP ${res.status}). Try again.`];
          }
          const lines = [
            "AUTOFORK — the loop learns from curated reference repos",
            "",
            `Seeds: ${data.seedsCount} total, ${data.enabledSeeds} enabled (edit autofork-seeds.json)`,
            `Files ingested: ${data.ingestedFiles} · Candidate lessons (active): ${data.candidateLessons}`,
          ];
          if ((data.seeds ?? []).length > 0) {
            lines.push("");
            lines.push("SEED LIST:");
            for (const s of (data.seeds ?? [])) {
              const tag = s.enabled ? "✓" : "✗";
              lines.push(`  ${tag} ${s.repo} — ${s.reason}`);
            }
          }
          if ((data.bySystem ?? []).length > 0) {
            lines.push("");
            lines.push("BY SYSTEM (ingested lessons):");
            for (const s of (data.bySystem ?? [])) {
              lines.push(`  · ${s.system}: ${s.lessons} lesson(s)`);
            }
          }
          lines.push("");
          lines.push("Type 'autofork scan' to ingest one repo now (budget-capped at 3 files).");
          return lines;
        } catch (err) {
          return [`autofork error: ${err instanceof Error ? err.message : String(err)}`];
        }
      }

      default:
        return [`Unknown command: ${command}. Type 'help' for available commands.`];
    }
  }

  // Post-command status refresh (in handleSubmit below): the bare setTimeout
  // was never tracked — on unmount it could still fire, fetch, and setState
  // on a dead component. Track the timer id (cleared on unmount) and guard
  // the async continuation with a mounted flag.
  const statusRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const statusRefreshMountedRef = useRef(true);
  useEffect(() => {
    statusRefreshMountedRef.current = true;
    return () => {
      statusRefreshMountedRef.current = false;
      if (statusRefreshTimerRef.current !== null) {
        clearTimeout(statusRefreshTimerRef.current);
        statusRefreshTimerRef.current = null;
      }
    };
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const cmd = input;
    setInput("");
    if (!cmd.trim()) return;

    // Echo the command to the terminal — mask any pasted GitHub token
    const masked = cmd.replace(
      /\b(ghp_|github_pat_|gho_|ghu_|ghr_|ghs_)[A-Za-z0-9_]+/g,
      "$1****"
    );
    setConsoleLines((prev) =>
      [...prev, { id: nextId(), type: "command" as const, text: masked }].slice(-CONSOLE_LINE_CAP)
    );

    // Execute and show output
    // audit 2026-12-09: safety net — every command case has its own
    // try/catch, but an escape (a stray parse, a state bug) used to surface
    // as an unhandled rejection with NOTHING on the console. Translate any
    // escaped error into an honest console line instead.
    let output: string[] | undefined;
    try {
      output = await executeCommand(cmd);
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      output = msg.includes("JSON")
        ? [`Command failed — the server returned a non-JSON response. The dev server may have been restarting; try again.`]
        : [`Command error: ${msg}`];
    }
    if (output && output.length > 0) {
      setConsoleLines((prev) =>
        [...prev, ...output.map((line) => ({ id: nextId(), type: "output" as const, text: line }))].slice(
          -CONSOLE_LINE_CAP
        )
      );
    }

    // Force a status poll (tracked: cleared on unmount, continuation
    // guarded so a late fetch never touches state after the page is gone).
    if (statusRefreshTimerRef.current !== null) {
      clearTimeout(statusRefreshTimerRef.current);
    }
    statusRefreshTimerRef.current = setTimeout(async () => {
      statusRefreshTimerRef.current = null;
      if (!statusRefreshMountedRef.current) return;
      try {
        const res = await fetch("/api/self-enhance/status");
        if (!statusRefreshMountedRef.current) return;
        if (res.ok) {
          const s = await readJsonSafe<SelfEnhanceStatus>(res);
          if (s) {
            setStatus(s);
          } else {
            emitOutput([`[LOOP] Status refresh returned a non-JSON response (HTTP ${res.status}) — server restarting?`]);
          }
        }
      } catch {
        /* ignore — the 2s poll will recover */
      }
    }, 500);
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    // ── Keyboard scrollback first ──────────────────────────────────────
    // PageUp/PageDown (plain or Shift) scroll the console — terminal
    // scrollback. Shift+Home/End jump to top/bottom (End re-engages
    // follow). Shift+ArrowUp/Down nudge by ~3 lines. Plain ArrowUp/Down
    // remain command history below (terminal convention). All scroll
    // keys preventDefault so the browser never tries (and fails — the
    // input has no scrollable ancestor) to act on them itself.
    if (e.key === "PageUp") {
      e.preventDefault();
      scrollConsolePage(-1);
      return;
    }
    if (e.key === "PageDown") {
      e.preventDefault();
      scrollConsolePage(1);
      return;
    }
    if (e.shiftKey && e.key === "Home") {
      e.preventDefault();
      scrollConsoleTo("top");
      return;
    }
    if (e.shiftKey && e.key === "End") {
      e.preventDefault();
      scrollConsoleTo("bottom");
      return;
    }
    if (e.shiftKey && e.key === "ArrowUp") {
      e.preventDefault();
      scrollConsoleBy(-SCROLL_LINE_HEIGHT_PX * 3);
      return;
    }
    if (e.shiftKey && e.key === "ArrowDown") {
      e.preventDefault();
      scrollConsoleBy(SCROLL_LINE_HEIGHT_PX * 3);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (history.length > 0) {
        const newIdx = historyIdx === -1 ? history.length - 1 : Math.max(0, historyIdx - 1);
        setHistoryIdx(newIdx);
        setInput(history[newIdx]);
      }
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (historyIdx !== -1) {
        const newIdx = historyIdx + 1;
        if (newIdx >= history.length) {
          setHistoryIdx(-1);
          setInput("");
        } else {
          setHistoryIdx(newIdx);
          setInput(history[newIdx]);
        }
      }
    }
  }

  const running = status?.running ?? false;
  // Operator mutation freeze — true while the system is locked in its
  // current state. Drives the header FROZEN chip, the [FREEZE]/[UNFREEZE]
  // control, and the [START] disabled state.
  const frozen = status?.mutationFrozen === true;
  // Operator unrestricted-files mode — true while every PATH restriction is
  // lifted. Drives the UNRESTRICTED chip + the [UNRESTRICTED]/[RESTRICT]
  // control.
  const filesUnrestricted = status?.filesUnrestricted === true;

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "#000",
        color: TEXT_COLOR,
        fontFamily: "'Courier New', 'Lucida Console', monospace",
        fontSize: "14px",
        lineHeight: "1.4",
        padding: "8px",
        overflow: "hidden",
        display: "flex",
        flexDirection: "column",
      }}
    >
      {/* Header bar */}
      <div
        style={{
          borderBottom: `1px solid ${DIM_COLOR}`,
          paddingBottom: "4px",
          marginBottom: "8px",
          flexShrink: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          rowGap: "6px",
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
          <span style={{ color: PROMPT_COLOR, fontWeight: "bold" }}>LOOP</span>
          <span
            aria-label={running ? "Loop running" : "Loop stopped"}
            title={running ? "Running" : "Stopped"}
            style={{
              color: running ? PROMPT_COLOR : DIM_COLOR,
              fontSize: "16px",
              lineHeight: 1,
              animation: running ? "loopPulse 1.6s ease-in-out infinite" : "none",
            }}
          >
            {running ? "●" : "○"}
          </span>
          {/* Operator mutation-freeze chip — the "stop evolving, hold this
              state" lock. Amber (same family as the LLM-cooldown warning,
              but static — a lock, not a countdown) with the lock glyph so
              it reads as a STATE, not an activity. The tooltip carries the
              full who/when/why from the freeze tier. */}
          {frozen && (
            <span
              aria-label="Mutation freeze active — system locked in current state"
              title={
                status?.freezeState
                  ? `MUTATION FREEZE — locked ${status.freezeState.at.replace("T", " ").slice(0, 19)} UTC by ${status.freezeState.by}${status.freezeState.reason ? `: "${status.freezeState.reason}"` : ""}. Code, commits, and pushes are refused everywhere; dashboard, ingest, and health monitoring keep operating. [UNFREEZE] lifts the lock (confirm, no PIN).`
                  : "MUTATION FREEZE active — the system is locked in its current state. [UNFREEZE] lifts the lock (confirm, no PIN)."
              }
              style={{
                color: WARN_COLOR,
                fontSize: "12px",
                fontFamily: "inherit",
                letterSpacing: "0.5px",
                whiteSpace: "nowrap",
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                border: `1px solid ${WARN_COLOR}`,
                padding: "2px 6px",
              }}
            >
              <span aria-hidden>▮</span>
              FROZEN
            </span>
          )}
          {/* LLM rate-limit countdown — visible whenever the shared gate is
              active. Ticks down every second (anchored on the server's
              endsAtMs); "RESUMING…" shows in the final sub-poll window after
              the local countdown hits zero but before the next poll clears
              the chip. The loop itself is PAUSED in a stoppable wait during
              this entire window — STOP breaks it within 1s. */}
          {gateActive && (
            <span
              aria-label={`LLM rate-limited — paused, resuming in ${gateCountdown}`}
              title={
                status?.llmGate?.level
                  ? `LLM rate-limited — loop paused until quota window resets (escalation level ${status.llmGate.level}/4). STOP still works during the pause.`
                  : "LLM rate-limited — loop paused until quota window resets."
              }
              style={{
                color: WARN_COLOR,
                fontSize: "12px",
                fontFamily: "inherit",
                letterSpacing: "0.5px",
                whiteSpace: "nowrap",
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
              }}
            >
              <span aria-hidden>⏳</span>
              {gateRemainingMs > 0 ? (
                <span>
                  LLM&nbsp;COOLDOWN&nbsp;
                  <span style={{ fontVariantNumeric: "tabular-nums" }}>{gateCountdown}</span>
                </span>
              ) : (
                <span>RESUMING…</span>
              )}
            </span>
          )}
        </div>
        <style>{`
          @keyframes loopPulse {
            0%, 100% { opacity: 1; }
            50% { opacity: 0.35; }
          }

          /* ── Enhancement banner pulse ─────────────────────────────────
             The "ENHANCING: <file>" banner pulses brighter than the
             running-dot loopPulse — this is the system ACTIVELY working
             on a file right now (not just "the loop is on"). The brighter
             floor (0.7 vs 0.35) keeps the filename readable through the
             pulse — you never lose sight of which file is being mutated. */
          @keyframes enhancePulse {
            0%, 100% { background: #000; }
            50% { background: rgba(224, 224, 224, 0.06); }
          }

          /* ── Visible scrollbars (.loop-scroll) ──────────────────────────
             The unified console and the saturation panel scroll
             INTERNALLY (flex column, overflow-hidden root), but overlay
             scrollbars take zero layout space and paint dark-on-black —
             invisible on this theme. Users read the cut-at-the-fold
             console as "overlapping / can't scroll" because there is no
             visible affordance. Classic webkit scrollbar styling (track
             + thumb always painted). NOTE: deliberately NOT setting the
             standard scrollbar-width/scrollbar-color — Chrome disables
             ::-webkit-scrollbar styling when those are present, which
             silently reverts the console to an invisible overlay bar. */
          .loop-scroll::-webkit-scrollbar {
            width: 10px;
            height: 10px;
          }
          .loop-scroll::-webkit-scrollbar-track {
            background: #0a0a0a;
          }
          .loop-scroll::-webkit-scrollbar-thumb {
            background: #3d3d3d;
            border-radius: 5px;
            border: 2px solid #0a0a0a;
          }
          .loop-scroll::-webkit-scrollbar-thumb:hover {
            background: #5a5a5a;
          }
          .loop-scroll::-webkit-scrollbar-corner {
            background: #0a0a0a;
          }

          /* ── Header button system (.lbtn) ──────────────────────────────
             DOS chrome: square keys, 1px border, invert on press.
             Hierarchy: primary (START) brightest · danger (STOP) red alarm
             · ghost (CLEAR) dimmest · everything else standard white.
             Dialog openers (.lbtn--on) invert while their panel is open,
             so the header doubles as a which-panel-is-open strip. */
          .lbtn-row {
            display: flex;
            align-items: center;
            gap: 6px;
            row-gap: 6px;
            flex-wrap: wrap;
            justify-content: flex-end;
            min-width: 0;
          }
          .lbtn {
            appearance: none;
            background: #000;
            border: 1px solid #777;
            color: #e0e0e0;
            font-family: inherit;
            font-size: 12px;
            letter-spacing: 0.5px;
            line-height: 1;
            padding: 6px 10px;
            min-height: 26px;
            cursor: pointer;
            white-space: nowrap;
            user-select: none;
            -webkit-user-select: none;
            -webkit-tap-highlight-color: transparent;
            transition:
              background 120ms ease,
              border-color 120ms ease,
              color 120ms ease,
              box-shadow 120ms ease;
          }
          .lbtn:hover {
            background: rgba(224, 224, 224, 0.08);
            border-color: #e0e0e0;
            color: #ffffff;
          }
          .lbtn:active {
            background: rgba(224, 224, 224, 0.18);
            transform: translateY(1px);
          }
          .lbtn:focus-visible {
            outline: 1px dashed #e0e0e0;
            outline-offset: 2px;
          }
          .lbtn:disabled {
            opacity: 0.45;
            cursor: wait;
            transform: none;
          }
          /* Primary = START while idle — brightest idle chrome. */
          .lbtn--primary {
            border-color: #e0e0e0;
            color: #ffffff;
            box-shadow: 0 0 8px rgba(224, 224, 224, 0.18);
          }
          .lbtn--primary:hover {
            box-shadow: 0 0 10px rgba(224, 224, 224, 0.32);
          }
          /* Danger = STOP while running — the single red alarm accent. */
          .lbtn--danger {
            border-color: rgba(255, 68, 68, 0.6);
            color: #ff4444;
          }
          .lbtn--danger:hover {
            background: rgba(255, 68, 68, 0.12);
            border-color: #ff4444;
            color: #ff6666;
            box-shadow: 0 0 8px rgba(255, 68, 68, 0.3);
          }
          .lbtn--danger:active {
            background: rgba(255, 68, 68, 0.22);
          }
          /* Ghost = utility (CLEAR) — dimmest tier until hovered. */
          .lbtn--ghost {
            border-color: #555;
            color: #b8b8b8;
          }
          /* Open dialog → inverted pressed key. */
          .lbtn--on,
          .lbtn--on:hover {
            background: #e0e0e0;
            border-color: #e0e0e0;
            color: #000;
          }
          .lbtn--on:active {
            background: #cccccc;
          }
          /* Hot-swap counter chip — same chrome height as the keys. */
          .lswap {
            color: #777;
            font-size: 12px;
            line-height: 1;
            padding: 6px 8px;
            border: 1px solid #555;
            white-space: nowrap;
            user-select: none;
          }
          .lswap[data-hot] {
            color: #44dd88;
            border-color: rgba(68, 221, 136, 0.5);
          }
          /* ≤640px: the header becomes a single horizontal scroll strip
             (terminal-ticker style). The previous mobile rules let 14
             nowrap keys wrap into 5 ragged right-aligned rows (~40% of a
             phone viewport) with MERGE-BACK orphaned alone on the last
             line — worse than useless on a phone. One scrollable row
             keeps every key reachable and the console visible. */
          @media (max-width: 640px) {
            .lbtn-row {
              flex-wrap: nowrap;
              overflow-x: auto;
              overflow-y: hidden;
              justify-content: flex-start;
              gap: 5px;
              padding-bottom: 2px;
              scrollbar-width: none;
              position: relative; /* anchors the edge fades */
              cursor: grab; /* the strip pans under the mouse */
            }
            .lbtn-row::-webkit-scrollbar { display: none; }
            .lbtn, .lswap { font-size: 11px; padding: 5px 9px; }
            /* Edge fades — paint where hidden keys remain (right = more
               ahead, left = scrolled back). Out-of-flow (absolute, not
               flex items) and pointer-events: none so they never steal a
               click meant for the key underneath. */
            .lbtn-fade {
              position: absolute;
              top: 0;
              bottom: 0;
              width: 28px;
              pointer-events: none;
              z-index: 1;
            }
            .lbtn-fade--r {
              right: 0;
              background: linear-gradient(to right, rgba(0, 0, 0, 0), rgba(0, 0, 0, 0.92));
            }
            .lbtn-fade--l {
              left: 0;
              background: linear-gradient(to left, rgba(0, 0, 0, 0), rgba(0, 0, 0, 0.92));
            }
          }
          /* Coarse pointers (phones/tablets): 44px touch targets. Height
             only — the old 16px side-padding override also landed here and
             turned every key into a pill twice its label width. */
          @media (pointer: coarse) {
            .lbtn { min-height: 44px; }
          }
        `}</style>
        <div className="lbtn-row" ref={lbtnRowRef}>
          {/* WS transport chip — live/idle state of the socket.io link to
              the loop-ws mini-service (:3003 via the gateway). Green when
              connected (same chrome as a hot lswap), dim when idle. The
              dashboard itself runs on the 2s HTTP poll; this chip only
              reports the real-time channel's health. */}
          <span
            className="lswap"
            data-hot={wsConnected || undefined}
            title={wsConnected
              ? "WebSocket live — real-time loop-state channel connected (loop-ws :3003)."
              : "WebSocket idle — real-time channel not connected; the dashboard runs on the 2s HTTP poll."}
            aria-label={`WebSocket ${wsConnected ? "live" : "idle"}`}
          >
            ws {wsConnected ? "live" : "idle"}
          </span>
          {/* Hot-swap indicator — shows the running pipeline fingerprint +
              swap count. Pulled from /api/hot-swap/status. When the swap
              count ticks up, the system just replaced its own running
              code. See docs/HOT-SWAP.md. */}
          {hotSwapStatus && (
            <span
              title={`Hot-swap: ${hotSwapStatus.swapCount} swap(s) since boot. Running pipeline fingerprint: ${hotSwapStatus.runningFingerprint}. The system replaces its own pipeline code between cycles — no restart needed.`}
              className="lswap"
              data-hot={hotSwapStatus.swapCount > 0 || undefined}
            >
              ⟳{hotSwapStatus.swapCount}
            </span>
          )}
          {/* [START] prerequisite gate (Phase 2): the loop needs a push target
              (so its mutations land somewhere). Z.AI is the always-available LLM
              fallback, so an LLM key is NOT strictly required — but the tooltip
              guides the operator to add one for a second quota. This stops the
              "start a half-configured loop" scenario the operator flagged. */}
          {/* Operator unrestricted-files chip — the "every path restriction
              lifted" state. Red family (it IS the danger surface being
              open) with the open-lock glyph so it reads as a STATE, not an
              activity. The tooltip carries who/when/why from the tier. */}
          {filesUnrestricted && (
            <span
              aria-label="Unrestricted files active — every path restriction lifted; content gates still enforce"
              title={
                status?.unrestrictedState
                  ? `UNRESTRICTED FILES — enabled ${status.unrestrictedState.at.replace("T", " ").slice(0, 19)} UTC by ${status.unrestrictedState.by}${status.unrestrictedState.reason ? `: "${status.unrestrictedState.reason}"` : ""}. Every path restriction (protected files, prefixes, scaffolding) is lifted — all files in scope. Content gates (evil tokens, secret scan, AST, tests, typecheck, debate) still enforce. [RESTRICT] re-arms the full set, no PIN.`
                  : "UNRESTRICTED FILES active — every path restriction lifted; content gates still enforce. [RESTRICT] re-arms the full set, no PIN."
              }
              style={{
                color: "#f87171",
                fontSize: "12px",
                fontFamily: "inherit",
                letterSpacing: "0.5px",
                whiteSpace: "nowrap",
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                cursor: "help",
                animation: "loopPulse 2.4s ease-in-out infinite",
              }}
            >
              ⊘ UNRESTRICTED
            </span>
          )}
          {/* [FREEZE] — the operator's "stop evolving, hold this state"
              lock. While unfrozen the button offers the lock (safe
              direction); while frozen it offers the unlock (PINless since
              2026-12-08 — a deliberate confirm dialog, no secret to
              lose). Styled as a danger-family button when it ARMS a lock
              (destructive-to-evolution) and standard while it releases
              one. */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              toggleFreeze();
            }}
            disabled={freezeBusy}
            title={
              frozen
                ? "UNFREEZE — re-enable self-mutation (confirm dialog; the loop then starts only via an explicit [START])."
                : "FREEZE — lock the system in its current state: all code mutation, commits, and pushes refuse everywhere (survives restarts). Dashboard, ingest, and health monitoring keep operating."
            }
            aria-label={frozen ? "Unfreeze self-mutation (confirm dialog)" : "Freeze self-mutation — lock the current state"}
            className={frozen ? "lbtn" : "lbtn lbtn--danger"}
          >
            [{freezeBusy ? "···" : frozen ? "UNFREEZE" : "FREEZE"}]
          </button>
          {/* [UNRESTRICTED]/[RESTRICT] — the operator's "unrestricted all
              files" toggle. While restricted the button offers UNRESTRICTED
              (confirm dialog since 2026-12-08 — lifting every path
              restriction is the dangerous direction, now guarded by a
              deliberate confirm instead of a PIN); while unrestricted it
              offers RESTRICT (safe direction). Styled as danger-family
              while it ARMS the open mode and standard while it releases
              one. */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              toggleUnrestricted();
            }}
            disabled={unrestrictedBusy}
            title={
              filesUnrestricted
                ? "RESTRICT — re-arm the full protection set (protected files, prefixes, scaffolding) instantly in every process. Restoring protection is the safe direction."
                : "UNRESTRICTED — lift EVERY path restriction: protected files (runtime, gates, control surface, UI) and scaffolding (package.json, prisma schema, Caddyfile, tsconfig) all become mutation scope. Content gates (evil tokens, secret scan, AST, sandboxed tests, typecheck, debate) still enforce. Confirm dialog required."
            }
            aria-label={filesUnrestricted ? "Restrict files — re-arm the full protection set" : "Unrestrict all files — lift every path restriction (confirm dialog)"}
            className={filesUnrestricted ? "lbtn" : "lbtn lbtn--danger"}
          >
            [{unrestrictedBusy ? "···" : filesUnrestricted ? "RESTRICT" : "UNRESTRICTED"}]
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              toggleLoop();
            }}
            disabled={loopBusy || frozen || (pushTarget?.configured !== true && !running)}
            title={
              frozen
                ? "MUTATION FREEZE active — [START] is refused while the system is locked. Press [UNFREEZE] first (confirm dialog)."
                : pushTarget?.configured !== true
                ? "Onboarding: 1. [CONFIG] — paste a Git token + repo → 2. [NVIDIA] or [GEMINI] — paste an LLM key (optional, Z.AI is the fallback) → 3. [START]"
                : llmConfig?.configured !== true && llmConfig?.nvidiaConfigured !== true
                  ? "Ready. Z.AI is the fallback LLM — add an NVIDIA or Gemini key for a second quota."
                  : "Start the self-enhancement loop (push target + LLM configured)"
            }
            aria-label={running ? "Stop the self-enhancement loop" : "Start the self-enhancement loop"}
            className={running ? "lbtn lbtn--danger" : "lbtn lbtn--primary"}
          >
            [{running ? "STOP" : "START"}]
          </button>
          <HeaderBtn
            label="CLEAR"
            onClick={clearConsole}
            title="Clear the terminal"
            ghost
          />
          <HeaderBtn
            label="CONFIG"
            onClick={openConfig}
            title="Open Git push configuration"
            dialog
            active={configOpen}
          />
          <HeaderBtn
            label="TARGET"
            onClick={() => setTargetOpen(true)}
            title="TARGET — 6-stage gauntlet: fetch repo → sanitize → reason → AST gate → debate → push to <branch>-evolution"
            dialog
            active={targetOpen}
          />
          <HeaderBtn
            label="NVIDIA"
            onClick={() => {
              // H3: onboarding panels are mutually exclusive.
              setConfigOpen(false);
              setGeminiOpen(false);
              setNvidiaOpen(true);
            }}
            title="Tier-1 LLM provider — paste an NVIDIA key for free-catalog NIM models (nvidia first → gemini → Z.AI)"
            dialog
            active={nvidiaOpen}
          />
          <HeaderBtn
            label="GEMINI"
            onClick={() => {
              // H3: onboarding panels are mutually exclusive.
              setConfigOpen(false);
              setNvidiaOpen(false);
              setGeminiOpen(true);
            }}
            title="LLM provider chain — paste a Gemini key for a second quota (gemini first, Z.AI fallback)"
            dialog
            active={geminiOpen}
          />
          <HeaderBtn
            label="ORACLE"
            onClick={() => setOracleOpen(true)}
            title="Oracle — the system predicts its own future"
            dialog
            active={oracleOpen}
          />
          <HeaderBtn
            label="🧠 SELF-MODEL"
            onClick={() => setSelfModelOpen(true)}
            title="Self-model — the loop's measured self-knowledge (bandit scores, calibration, Brier verdict)"
            dialog
            active={selfModelOpen}
          />
          <HeaderBtn
            label="EFFICACY"
            onClick={() => setEfficacyOpen(true)}
            title="Efficacy — does accumulated experience measurably help? (lesson ablation split, repeat-failure rate, adoption survival)"
            dialog
            active={efficacyOpen}
          />
          <HeaderBtn
            label="DEFENSE"
            onClick={() => setDefenseOpen(true)}
            title="Defense — duress · red-team · secret-scan (concepts grafted from your GitHub repos)"
            dialog
            active={defenseOpen}
          />
          <HeaderBtn
            label="BRANCHES"
            onClick={() => setBranchesOpen(true)}
            title="Branches — every loop-NN branch is one successful self-enhancement the loop pushed to GitHub"
            dialog
            active={branchesOpen}
          />
          <HeaderBtn
            label="MERGE-BACK"
            onClick={() => setMergeBackOpen(true)}
            title="Merge-back — catch main up to a retained loop-NN branch (typecheck-gated, reviewed)"
            dialog
            active={mergeBackOpen}
          />
          {/* Edge fades — "more keys this way" affordance for the
              hidden-scrollbar strip. Rendered last, out-of-flow (absolute
              positioning removes them from flex layout) and
              pointer-events: none, so they never take a flex slot nor
              intercept a click meant for a key underneath. */}
          {lbtnRowEdges.left && <span aria-hidden className="lbtn-fade lbtn-fade--l" />}
          {lbtnRowEdges.right && <span aria-hidden className="lbtn-fade lbtn-fade--r" />}
        </div>
      </div>

      {/* ── Worker-down banner (cripple-check F8) ─────────────────────────
          The worker process (port 3004) hosts the self-enhance loop. When
          its /status poll fails, the status route reports an honestly-idle
          loop PLUS workerReachable:false — previously that state was
          indistinguishable from "loop stopped", so a dead worker looked
          like a normal idle system. This banner makes the failure (and
          the background respawn) visible. Hidden while the worker is
          reachable (including before the first poll resolves). */}
      {status && status.workerReachable === false && (
        <div
          role="alert"
          aria-label="Self-enhance worker unreachable — respawning in background"
          style={{
            borderTop: `1px solid ${ERROR_COLOR}`,
            borderBottom: `1px solid ${ERROR_COLOR}`,
            padding: "6px 8px",
            background: "#000",
            display: "flex",
            alignItems: "center",
            gap: "8px",
            fontSize: "12px",
            fontWeight: "bold",
            color: ERROR_COLOR,
          }}
        >
          <span aria-hidden>✕</span>
          <span>WORKER DOWN — loop worker (port 3004) unreachable. Respawning in background; loop status below is a placeholder until it returns.</span>
        </div>
      )}

      {/* ── Offline banner (10-day endurance test — net-status.ts) ─────
          A network outage no longer halts the loop (network-class push
          failures are exempt from the circuit breaker; cycles idle;
          deterministic tasks still apply locally; pushes defer). This
          banner makes the DEGRADED-but-alive state visible: amber, not
          red — the system is working as designed, waiting for the
          network. Hidden while online (and while the worker is down —
          the worker-down banner owns that state). */}
      {status && status.workerReachable !== false && status.net?.offline === true && (
        <div
          role="status"
          aria-label="Network offline — loop degraded to local-only work, pushes deferred"
          style={{
            borderTop: "1px solid #e6a817",
            borderBottom: "1px solid #e6a817",
            padding: "6px 8px",
            background: "#000",
            display: "flex",
            alignItems: "center",
            gap: "8px",
            fontSize: "12px",
            fontWeight: "bold",
            color: "#e6a817",
          }}
        >
          <span aria-hidden>⚠</span>
          <span>
            OFFLINE — network unreachable since {status.net.since ? new Date(status.net.since).toLocaleTimeString() : "?"}. Loop degraded, not halted: deterministic fixes still apply + commit locally; pushes deferred (they ride the next successful push); auto-probing every {Math.max(1, Math.round((status.net.probeIntervalMs || 15000) / 1000))}s. Recovery is automatic.
          </span>
        </div>
      )}

      {/* ── Live enhancement banner ──────────────────────────────────────
          The "you can SEE the system enhancing itself" banner. Shows what
          file the loop is mutating RIGHT NOW, with a rotating spinner and
          live stats counters. Without this, enhancement activity was only
          visible as scrolling logs in the ConsoleStream — you had to be
          staring at the stream at the exact moment to see it happen.

          States:
            - running + currentFile:   ⚡ ENHANCING: <file>  + spinner
                                       (bright, pulsing — the system is
                                       actively mutating this file right now)
            - running, no currentFile: ⚡ CYCLE: scanning / between files
                                       (brief — the loop is fetching the
                                       next file or between enhanceFile calls)
            - stopped:                 banner hidden entirely (the system
                                       isn't enhancing anything)

          The banner uses lastSeenFile (persisted from the last
          currentFile) so it doesn't flash empty between files — the
          loop sets currentFile to null for ~50ms between enhanceFile
          calls, which would otherwise look like the banner broke.

          Stats line (always visible when running): shows the cumulative
          ACTIVITY counters so you can watch the system's throughput at a
          glance — enhanced / rejected (gate rejections, pre-push) / pushed /
          cycles. The "rejected" label is deliberate: these are proposals the
          gate chain stopped BEFORE a push ever happened — never mutations
          that landed and were rolled back. These are ACTIVITY (how much the
          loop did), NOT OUTCOME (whether what it did helped). Three OUTCOME
          signals follow:
          1. `lessons helped/hindered` — the loop's own learning (did its
             accumulated knowledge help or hinder future cycles?). If
             hindered exceeds helped, the loop is learning the wrong things.
          2. `tests N Δ±X` — the codebase's test count + delta since the
             last health snapshot (every 10 cycles). The EXTERNAL objective:
             did the codebase actually grow its safety net?
          3. `tsc N Δ±X` / `lint N Δ±X` — type errors + lint errors +
             delta. The EXTERNAL health signal: 0 = clean. A rising tsc
             count means the loop is shipping type-broken code through the
             gate; a falling one means it's cleaning up. */}
      {(() => {
        const isRunning = status?.running ?? false;
        if (!isRunning) return null;
        const activeFile = status?.currentFile ?? lastSeenFile;
        const isEnhancing = !!status?.currentFile;
        const spinner = "⠋⠙⠹⠸⠼⠴⠦⠧"[spinnerFrame] ?? "·";
        const stats = status?.stats;
        const lessonOutcomes = (status as { lessonOutcomes?: { helped: number; hindered: number; activeLessons: number } } | null)?.lessonOutcomes;
        const healthTrend = (status as { healthTrend?: { current: { testCount: number; testFail: number; tscErrors: number; lintErrors: number; protectedFileCount: number; cycleNumber: number }; delta: { testCount: number; testFail: number; tscErrors: number; lintErrors: number } } } | null)?.healthTrend;
        // Health trend suffix — the EXTERNAL objective signal. Shows the
        // latest test count + tsc/lint error counts with the delta from
        // the previous snapshot (Δ since last capture). "tests 522 Δ+0"
        // means 522 tests, no change since last snapshot. "tsc 0" with no
        // delta means the codebase is type-clean and has been. Omitted
        // when healthTrend is null (no snapshots yet — the first capture
        // happens at cycle 10, so this is null for the first ~100s of
        // loop uptime, which is honest).
        const healthLine = healthTrend
          ? [
              `tests ${healthTrend.current.testCount}${healthTrend.delta.testCount !== 0 ? ` Δ${healthTrend.delta.testCount >= 0 ? "+" : ""}${healthTrend.delta.testCount}` : ""}`,
              `tsc ${healthTrend.current.tscErrors}${healthTrend.delta.tscErrors !== 0 ? ` Δ${healthTrend.delta.tscErrors >= 0 ? "+" : ""}${healthTrend.delta.tscErrors}` : ""}`,
              `lint ${healthTrend.current.lintErrors}${healthTrend.delta.lintErrors !== 0 ? ` Δ${healthTrend.delta.lintErrors >= 0 ? "+" : ""}${healthTrend.delta.lintErrors}` : ""}`,
            ].join(" · ")
          : null;
        const statsLine = stats
          ? [
              `enhanced:${stats.totalEnhanced ?? 0}`,
              `rejected:${stats.totalReverted ?? 0}`,
              `pushed:${stats.totalPushed ?? 0}`,
              `cycles:${stats.cyclesCompleted ?? 0}`,
              // OUTCOME suffix — the only honest "did it help?" signal.
              // Omitted when lessonOutcomes is missing (worker down + DB
              // read failed) so the line never shows a misleading :0/:0.
              ...(lessonOutcomes
                ? [`lessons helped:${lessonOutcomes.helped} hindered:${lessonOutcomes.hindered}`]
                : []),
              // HEALTH suffix — the EXTERNAL objective (test/tsc/lint
              // trend). The deepest honesty: did the codebase actually
              // get healthier, regardless of how busy the loop was?
              ...(healthLine ? [healthLine] : []),
            ].join(" · ")
          : "";
        // Filename: show basename for readability, full path on hover.
        const fileDisplay = activeFile
          ? activeFile.split("/").pop() ?? activeFile
          : "(scanning…)";
        return (
          <div
            aria-label={
              isEnhancing
                ? `Currently enhancing ${activeFile ?? ""}`
                : "Self-enhancement loop running, between files"
            }
            role="status"
            style={{
              borderTop: `1px solid ${isEnhancing ? PROMPT_COLOR : DIM_COLOR}`,
              borderBottom: `1px solid ${DIM_COLOR}`,
              padding: "6px 8px",
              background: "#000",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "10px",
              flexWrap: "wrap",
              fontSize: "12px",
              color: isEnhancing ? PROMPT_COLOR : DIM_COLOR,
              fontWeight: isEnhancing ? "bold" : "normal",
              animation: isEnhancing
                ? "enhancePulse 1.4s ease-in-out infinite"
                : "none",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                minWidth: 0,
                flex: 1,
              }}
            >
              <span
                aria-hidden
                style={{
                  color: isEnhancing ? PROMPT_COLOR : DIM_COLOR,
                  fontSize: "14px",
                  width: "1.2em",
                  display: "inline-block",
                  textAlign: "center",
                }}
              >
                {isEnhancing ? spinner : "⚡"}
              </span>
              <span style={{ color: isEnhancing ? PROMPT_COLOR : DIM_COLOR }}>
                {isEnhancing ? "ENHANCING:" : "CYCLE:"}
              </span>
              <span
                title={activeFile ?? ""}
                style={{
                  fontFamily: "inherit",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  minWidth: 0,
                  flex: 1,
                  color: isEnhancing ? USER_INPUT_COLOR : DIM_COLOR,
                }}
              >
                {fileDisplay}
              </span>
            </div>
            {statsLine && (
              <span
                aria-label="Cumulative enhancement stats"
                style={{
                  color: DIM_COLOR,
                  fontSize: "10px",
                  // Mobile: the line runs 110–150 chars (~600–900px at 10px
                  // mono) — nowrap clipped it past a 375px viewport with no
                  // way to read the tail. It wraps at the " · " separators
                  // on narrow screens and stays one line on wide ones.
                  whiteSpace: "normal",
                  maxWidth: "100%",
                  letterSpacing: "0.5px",
                  textAlign: "right",
                }}
              >
                {statsLine}
              </span>
            )}
          </div>
        );
      })()}

      {/* Saturation / lockout panel (phase 1). Shows per-file no-growth
          counters and [unlock] buttons for locked files. When all
          eligible files are locked, shows "PASS COMPLETE — review &
          unlock" so the user knows the system has converged. The panel
          is only visible when there's saturation data to show (at least
          one file has been evaluated). Hidden until first cycle.

          Deterministic-skip locks (file too large / too small / self-model
          zero-diff) get a ⚠ marker and a tooltip warning that unlocking
          will re-lock on the next cycle unless the underlying condition
          changes — these locks reflect a condition (file size, model
          verdict) that doesn't change between cycles, so a bare unlock
          is futile. The button stays (operator agency: they may have
          just shrunk the file) but the warning prevents the "I unlocked
          it and it locked again — the button is broken" confusion. */}
      {(() => {
        const sat = status?.saturation ?? {};
        const entries = Object.entries(sat);
        if (entries.length === 0) return null;
        const lockedCount = entries.filter(([, s]) => s.lockedOut).length;
        const allLocked = lockedCount === entries.length && lockedCount > 0;
        // Deterministic-skip reason? (inlined — saturation.ts has server-only
        // lazy imports we can't pull into this client component).
        const isDet = (reason: string | null): boolean =>
          !!reason &&
          (reason.startsWith("Skipped (file too large") ||
            reason.startsWith("Skipped (file too small") ||
            reason.startsWith("Skipped (self-model predicts zero-diff"));
        const detLocked = entries.filter(
          ([, s]) => s.lockedOut && isDet(s.lastNoGrowthReason)
        ).length;
        return (
          <div
            aria-label={
              allLocked
                ? "Pass complete — all files locked out, all files locked out; the next auto-relock re-opens one on its own"
                : `Saturation: ${lockedCount}/${entries.length} files locked out`
            }
            style={{
              borderTop: `1px solid ${allLocked ? WARN_COLOR : DIM_COLOR}`,
              borderBottom: `1px solid ${DIM_COLOR}`,
              padding: "4px 8px",
              background: "#000",
              display: "flex",
              alignItems: "center",
              gap: "10px",
              flexWrap: "wrap",
              fontSize: "11px",
              color: DIM_COLOR,
              // MOBILE CRUSH FIX ("screen doesn't scroll up still"): with
              // 16+ locked files the wrapped chip wall grows past 950px on
              // a 390px viewport — taller than the screen. The root is a
              // fixed, overflow:hidden flex column, so the wall crushed
              // the console to ~36px and NOTHING on the page could scroll
              // (the only scrollable element was invisible). Cap the panel
              // at ~3 chip rows (20vh on short viewports) and let it
              // scroll internally; the console reclaims the space.
              maxHeight: "min(132px, 22vh)",
              overflowY: "auto",
              flexShrink: 0,
            }}
            className="loop-scroll"
          >
            <span style={{ color: allLocked ? WARN_COLOR : DIM_COLOR, fontWeight: "bold" }}>
              {allLocked ? "🎯 PASS COMPLETE" : "SATURATION"}
            </span>
            {(() => {
              // AUTO-RELOCK countdown (2026-11-26): locked files re-enter
              // rotation on their own when the escalating cooldown expires
              // (5m doubling to a 24h cap). The header shows when the NEXT
              // one fires, so "PASS COMPLETE" reads as the transient state
              // it is — the loop restarts the pass itself, no operator
              // required. Mirrors saturation.ts relockCooldownMs (kept local
              // — saturation.ts carries server-only lazy imports).
              const cooldownMs = (s: FileSaturation): number => {
                const base = 5 * 60 * 1000;
                const cap = 24 * 60 * 60 * 1000;
                const n = Math.max(1, Math.min(s.lockCount ?? 1, 30));
                return Math.min(base * 2 ** (n - 1), cap);
              };
              const nextRelock = entries
                .filter(([, s]) => s.lockedOut && s.lockedAt)
                .map(([, s]) => Date.parse(s.lockedAt as string) + cooldownMs(s))
                .filter((t) => Number.isFinite(t))
                .sort((a, b) => a - b)[0];
              if (!nextRelock || !allLocked) return null;
              const mins = Math.max(0, Math.round((nextRelock - Date.now()) / 60000));
              const label =
                mins < 60
                  ? `${mins}m`
                  : `${Math.floor(mins / 60)}h${mins % 60 ? ` ${mins % 60}m` : ""}`;
              return (
                <span
                  aria-label={`Auto-relock scheduled in ${label} — the next pass starts itself when this cooldown expires`}
                  title={`Auto-relock: locked files re-enter rotation when their escalating cooldown expires (5m doubling to a 24h cap). Next one fires in ${label}. [unlock] forces any file back immediately.`}
                  style={{ color: "#10b981", fontSize: "10px", border: "1px solid #10b981", padding: "1px 5px", borderRadius: "2px", letterSpacing: "0.1em" }}
                >
                  ↻ AUTO-RELOCK {label}
                </span>
              );
            })()}
            {entries.map(([path, s]) => {
              const short = path.split("/").pop() ?? path;
              const det = s.lockedOut && isDet(s.lastNoGrowthReason);
              const reason = s.lastNoGrowthReason ?? "locked";
              return (
                <span
                  key={path}
                  title={s.lockedOut ? `${short} — ${reason}` : undefined}
                  aria-label={`${short}: ${s.lockedOut ? "locked" : `${s.consecutiveNoGrowth}/${3} no-growth`}`}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                    color: s.lockedOut ? WARN_COLOR : s.consecutiveNoGrowth > 0 ? PROMPT_COLOR : DIM_COLOR,
                  }}
                >
                  <span aria-hidden>{s.lockedOut ? "🔒" : "▪"}</span>
                  <span style={{ fontFamily: "inherit" }}>{short}</span>
                  {!s.lockedOut && s.consecutiveNoGrowth > 0 && (
                    <span style={{ color: DIM_COLOR, fontSize: "10px" }}>
                      ({s.consecutiveNoGrowth}/3)
                    </span>
                  )}
                  {s.lockedOut && det && (
                    <span aria-hidden title="Deterministic skip — will re-lock next cycle unless the condition changes" style={{ color: WARN_COLOR, fontSize: "10px" }}>
                      ⚠
                    </span>
                  )}
                  {s.lockedOut && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        // PINless direct unlock (2026-11-26): low-stakes
                        // action; the gate chain vets every write, the
                        // auto-relock backoff controls churn.
                        unlockFileDirect(path);
                      }}
                      disabled={unlockBusyPaths.has(path)}
                      aria-label={`Unlock ${short} for the next cycle now`}
                      title={
                        (det
                          ? `Locked: ${reason}. Will re-lock on the next cycle unless the underlying condition changes (e.g. shrink the file below 12000b).`
                          : `Locked: ${reason}.`) +
                        " Click unlocks now (PINless) — the auto-relock would re-open it when its escalating cooldown expires anyway; this skips the wait."
                      }
                      style={{
                        ...cfgBtnStyle,
                        padding: "1px 6px",
                        fontSize: "10px",
                        color: det ? WARN_COLOR : PROMPT_COLOR,
                        borderColor: det ? WARN_COLOR : PROMPT_COLOR,
                        opacity: det ? 0.85 : 1,
                        cursor: unlockBusyPaths.has(path) ? "wait" : "pointer",
                      }}
                    >
                      {unlockBusyPaths.has(path) ? "[···]" : "[unlock]"}
                    </button>
                  )}
                </span>
              );
            })}
            {allLocked && (
              <span style={{ color: DIM_COLOR, fontSize: "10px" }}>
                auto-relock re-opens files as cooldowns expire — [unlock] forces one now
              </span>
            )}
            {detLocked > 0 && !allLocked && (
              <span style={{ color: WARN_COLOR, fontSize: "10px" }} title="⚠ marks files locked by a deterministic skip (file size / self-model). Unlocking them re-locks on the next cycle unless the condition changes.">
                ⚠ will re-lock unless fixed
              </span>
            )}
          </div>
        );
      })()}

      {/* Unified console — boot, commands, output, and live server logs all
          in one chronological stream. Rendered by the mutable display layer
          (src/app/display/console-stream.tsx). The loop can refactor the
          display component freely — colors, layout, formatting, new panels.
          page.tsx owns the state (consoleLines) and the control surface; the
          display layer only renders what it's given.
          The relative wrapper hosts the follow-paused badge (absolute, top
          right) — it overlays the console edge instead of shifting layout
          when follow state flips. */}
      <div style={{ position: "relative", flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
        <ConsoleStream
          lines={consoleLines}
          logRef={logRef}
          onScroll={onConsoleScroll}
        />
        {followPaused && (
          <button
            type="button"
            aria-label="Scrollback mode — new logs are not auto-followed. Click to jump to the bottom and resume following."
            title="Scrollback mode — you are reading history while new logs keep appending below. Click here (or press Shift+End, or scroll to the bottom) to resume tail-follow."
            onClick={() => scrollConsoleTo("bottom")}
            style={{
              /* Full-width statusline, not a floating chip: the old
                 top-right absolute chip was ~330px of semi-transparent
                 text parked ON TOP of log lines on a phone — it looked
                 like the terminal was printing garbage. A solid bordered
                 bar across the console edge reads as chrome, not content. */
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "6px",
              padding: "3px 8px",
              background: "#000",
              borderTop: `1px solid ${DIM_COLOR}`,
              borderBottom: `1px solid ${DIM_COLOR}`,
              color: DIM_COLOR,
              fontSize: "10px",
              letterSpacing: "0.08em",
              fontFamily: "inherit",
              cursor: "pointer",
              zIndex: 5,
            }}
          >
            ▲ scrollback · follow paused · click or Shift+End resumes
          </button>
        )}
      </div>

      {/* Prompt */}
      <div
        style={{
          borderTop: `1px solid ${DIM_COLOR}`,
          paddingTop: "4px",
          marginTop: "4px",
          flexShrink: 0,
          display: "flex",
          alignItems: "center",
        }}
      >
        <form onSubmit={handleSubmit} style={{ flex: 1, display: "flex" }}>
          <span style={{ color: PROMPT_COLOR, marginRight: "8px" }}>{">"}</span>
          <input
            ref={inputRef}
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            style={{
              flex: 1,
              background: "transparent",
              border: "none",
              outline: "none",
              color: USER_INPUT_COLOR,
              fontFamily: "inherit",
              fontSize: "inherit",
              caretColor: PROMPT_COLOR,
            }}
          />
        </form>
      </div>

      {/* Git config modal — DOS-styled, click-outside + Escape to close */}
      {configOpen && (
        <div
          onClick={closeConfig}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0, 0, 0, 0.75)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 100,
            padding: "16px",
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="cfg-title"
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "#000",
              border: `1px solid ${PROMPT_COLOR}`,
              color: PROMPT_COLOR,
              fontFamily: "inherit",
              fontSize: "14px",
              padding: "16px",
              width: "min(560px, 92vw)",
              maxHeight: "90vh",
              overflowY: "auto",
              boxShadow: "0 0 24px rgba(255, 255, 255, 0.08)",
            }}
          >
            <div
              id="cfg-title"
              style={{
                fontWeight: "bold",
                borderBottom: `1px solid ${DIM_COLOR}`,
                paddingBottom: "8px",
                marginBottom: "12px",
                whiteSpace: "pre",
                overflow: "hidden",
              }}
            >
              GIT CONFIG
            </div>

            {/* Token */}
            <div style={{ marginBottom: "12px" }}>
              <div style={{ color: DIM_COLOR, marginBottom: "4px" }}>GitHub Token</div>
              <div style={{ display: "flex", gap: "4px" }}>
                <input
                  ref={cfgTokenRef}
                  type={cfgShowToken ? "text" : "password"}
                  value={cfgToken}
                  onChange={(e) => setCfgToken(e.target.value)}
                  placeholder="ghp_... (paste your GitHub PAT)"
                  autoComplete="off"
                  spellCheck={false}
                  style={cfgInputStyle}
                />
                <button
                  type="button"
                  onClick={() => setCfgShowToken((v) => !v)}
                  style={cfgBtnStyle}
                >
                  {cfgShowToken ? "[HIDE]" : "[SHOW]"}
                </button>
              </div>
            </div>

            {/* Repo */}
            <div style={{ marginBottom: "12px" }}>
              <div style={{ color: DIM_COLOR, marginBottom: "4px" }}>
                Repository (owner/name)
              </div>
              <input
                ref={cfgRepoRef}
                type="text"
                value={cfgRepo}
                onChange={(e) => setCfgRepo(e.target.value)}
                placeholder="yourname/self-enhance"
                autoComplete="off"
                spellCheck={false}
                style={cfgInputStyle}
              />
            </div>

            {/* Public toggle */}
            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: "6px",
                cursor: "pointer",
                marginBottom: "8px",
                color: PROMPT_COLOR,
                userSelect: "none",
              }}
            >
              <input
                type="checkbox"
                checked={cfgPublic}
                onChange={(e) => setCfgPublic(e.target.checked)}
                style={{ accentColor: PROMPT_COLOR }}
              />
              <span>Public repo (unchecked = private)</span>
            </label>

            {/* Auto-create toggle */}
            <label
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: "6px",
                cursor: "pointer",
                marginBottom: "12px",
                color: PROMPT_COLOR,
                userSelect: "none",
              }}
            >
              <input
                type="checkbox"
                checked={cfgAutoCreate}
                onChange={(e) => setCfgAutoCreate(e.target.checked)}
                style={{ accentColor: PROMPT_COLOR, marginTop: "2px", flexShrink: 0 }}
              />
              <span>
                Auto-create repo if missing
                <span style={{ color: DIM_COLOR, display: "block", fontSize: "12px", marginTop: "2px" }}>
                  Needs a classic PAT with repo scope.
                </span>
              </span>
            </label>

            {/* Current target status */}
            {cfgTarget?.configured && (
              <div
                style={{
                  borderTop: `1px solid ${DIM_COLOR}`,
                  marginTop: "12px",
                  paddingTop: "8px",
                  marginBottom: "12px",
                }}
              >
                <div style={{ color: DIM_COLOR, marginBottom: "4px" }}>CURRENT TARGET</div>
                <div style={{ wordBreak: "break-all" }}>
                  github.com/{cfgTarget.repo} (branch {cfgTarget.branch}
                  {cfgTarget.createdRepo ? ", auto-created" : ""})
                </div>
                <div style={{ color: DIM_COLOR }}>
                  Last push:{" "}
                  {cfgTarget.lastPushSha ? `commit ${cfgTarget.lastPushSha}` : "never"}
                  {cfgTarget.lastPushAt ? ` at ${cfgTarget.lastPushAt}` : ""}
                </div>
                {cfgTarget.lastPushError && (
                  <div style={{ color: ERROR_COLOR, marginTop: "4px", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                    Last error: {cfgTarget.lastPushError}
                  </div>
                )}
              </div>
            )}

            {/* Action buttons */}
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
              <button
                type="button"
                onClick={submitConfig}
                disabled={cfgLoading}
                style={{
                  ...cfgBtnStyle,
                  opacity: cfgLoading ? 0.5 : 1,
                  cursor: cfgLoading ? "wait" : "pointer",
                }}
              >
                [ CONNECT &amp; PUSH ]
              </button>
              {cfgTarget?.configured && (
                <button
                  type="button"
                  onClick={disconnectTarget}
                  disabled={cfgLoading}
                  style={{
                    ...cfgBtnStyle,
                    opacity: cfgLoading ? 0.5 : 1,
                    cursor: cfgLoading ? "wait" : "pointer",
                  }}
                >
                  [ DISCONNECT ]
                </button>
              )}
              {cfgTarget?.configured && (
                <button
                  type="button"
                  onClick={() => {
                    if (cfgRepoPrivate === null) return;
                    // Going TO public is the dangerous direction (history
                    // leaves the building) — confirm. Going back to private
                    // is a safe re-hide, no confirmation needed.
                    if (cfgRepoPrivate /* currently private → making public */) {
                      if (
                        !window.confirm(
                          "Make github.com/" + cfgTarget.repo + " PUBLIC?\n\n" +
                          "Anyone on the internet will be able to read the code, the postmortems, the branch history — everything the loop has ever pushed.\n\n" +
                          "This is reversible (you can make it private again), but anything anyone clones or forks while it's public is theirs.\n\n" +
                          "Proceed?"
                        )
                      ) return;
                    }
                    setRepoVisibility(!cfgRepoPrivate);
                  }}
                  disabled={cfgVisLoading || cfgRepoPrivate === null}
                  style={{
                    ...cfgBtnStyle,
                    opacity: cfgVisLoading || cfgRepoPrivate === null ? 0.5 : 1,
                    cursor: cfgVisLoading ? "wait" : "pointer",
                    // Amber when the next action is dangerous (making public),
                    // dim when it's a safe re-hide.
                    borderColor: cfgRepoPrivate ? "#ff6a3d" : DIM_COLOR,
                    color: cfgRepoPrivate ? "#ff6a3d" : DIM_COLOR,
                  }}
                  title={
                    cfgRepoPrivate === null
                      ? "Fetching current visibility from GitHub…"
                      : cfgRepoPrivate
                        ? "Make this repo public so the BRANCHES commit links resolve for anyone you share them with"
                        : "Make this repo private again — commit links will 404 for non-collaborators"
                  }
                >
                  {cfgVisLoading
                    ? "[ … ]"
                    : cfgRepoPrivate === null
                      ? "[ VISIBILITY? ]"
                      : cfgRepoPrivate
                        ? "[ MAKE PUBLIC ]"
                        : "[ MAKE PRIVATE ]"}
                </button>
              )}
              <button
                type="button"
                onClick={runArchaeologyMiner}
                disabled={cfgArchLoading}
                title="Deterministic git-history mining (zero LLM cost): the 3-path detector (revert / self-fail / fix-pair) classifies every commit the repo ever had, seeds recurring failure themes into the Lesson table, and writes postmortems/archaeology-report.json"
                style={{
                  ...cfgBtnStyle,
                  opacity: cfgArchLoading ? 0.5 : 1,
                  cursor: cfgArchLoading ? "wait" : "pointer",
                }}
              >
                {cfgArchLoading ? "[ MINING… ]" : "[ MINE HISTORY ]"}
              </button>
              <button type="button" onClick={closeConfig} style={cfgBtnStyle}>
                [ CLOSE ]
              </button>
            </div>

            {/* Status / error */}
            {cfgStatusMsg && (
              <div style={{ color: PROMPT_COLOR, marginTop: "10px", whiteSpace: "pre-wrap" }}>
                {cfgStatusMsg}
              </div>
            )}
            {cfgError && (
              <div style={{ color: ERROR_COLOR, marginTop: "10px", whiteSpace: "pre-wrap" }}>
                {cfgError}
              </div>
            )}

            {/* Footer hint */}
            <div style={{ color: DIM_COLOR, marginTop: "12px", fontSize: "12px", lineHeight: 1.4 }}>
              Token stored locally only. Each successful enhancement pushes to its
              own branch <span style={{ color: PROMPT_COLOR }}>loop-01</span>,{" "}
              <span style={{ color: PROMPT_COLOR }}>loop-02</span>, ... — the branch
              above is the seed (loop-00).
            </div>
          </div>
        </div>
      )}

      {/* Oracle panel — the system's prophecy/evaluation subsystem.
          Renders as a modal overlay when oracleOpen is true. The panel
          manages its own polling, fetch, and rendering; page.tsx just
          owns the open/close state. */}
      <OraclePanel open={oracleOpen} onClose={() => setOracleOpen(false)} />
      <TargetPanel open={targetOpen} onClose={() => setTargetOpen(false)} />
      <SelfModelPanel open={selfModelOpen} onClose={() => setSelfModelOpen(false)} />
      <EfficacyPanel open={efficacyOpen} onClose={() => setEfficacyOpen(false)} />
      <DefensePanel open={defenseOpen} onClose={() => setDefenseOpen(false)} />
      <BranchesPanel open={branchesOpen} onClose={() => setBranchesOpen(false)} />
      <MergeBackPanel open={mergeBackOpen} onClose={() => setMergeBackOpen(false)} />
      <GeminiPanel open={geminiOpen} onClose={() => setGeminiOpen(false)} />
      <NvidiaPanel open={nvidiaOpen} onClose={() => setNvidiaOpen(false)} />
      {/* AST diff viewer — the consumer for the runners' [ View AST Diff ]
          buttons (store-driven, so it mounts once here rather than inside
          each runner). Renders only while an inspectorFile is set. */}
      <AstDiffModal />

      {/* Boot splash — the CRT cold/warm boot ceremony. Sits above
          everything (z-1000) until the observer presses ENTER THE LOOP.
          On entry, hand focus to the terminal prompt so the system is
          immediately typable. */}
      {bootSplash && (
        <BootSplash
          onEnter={() => {
            setBootSplash(false);
            inputRef.current?.focus();
          }}
        />
      )}

      {/* API unlock panel — listens for 401s from the patched fetch
          (auth middleware) and prompts for the API key. Fixed
          bottom-right; only appears when a mutation is rejected. */}
      <ApiUnlock />
    </div>
  );
}
