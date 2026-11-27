import type {
  AiStrategy,
  ClassifiedCommit,
  HeuristicResult,
  LlmVerdict,
  RawCommit,
} from '../types/git';

export const DEFAULT_FAIL_PATTERN =
  '\\b(wip|broken|breaks?|failed|failing|rejected|rolled back|rollback|regression|does not work)\\b';
export const DEFAULT_OK_PATTERN = '\\b(accepted|passed|improved|verified)\\b';

export function compileRegexSafe(
  pattern: string,
  fallback: string
): { regex: RegExp; error?: string } {
  if (typeof pattern !== 'string') {
    return { regex: new RegExp(fallback, 'i'), error: 'Input pattern must be a string.' };
  }
  const trimmed = pattern.trim();
  if (!trimmed) {
    return { regex: new RegExp(fallback, 'i') };
  }
  try {
    return { regex: new RegExp(trimmed, 'i') };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error during regex compilation';
    return { regex: new RegExp(fallback, 'i'), error: `Failed to compile regex "${trimmed}": ${message}` };
  }
}

/**
 * Detects SHAs (full or 7+ char prefixes) referenced in revert commits so the original commit
 * is flagged as reverted later.
 */
export function detectRevertedShas(commits: RawCommit[] | null | undefined): Set<string> {
  if (!commits || !Array.isArray(commits)) {
    return new Set<string>();
  }

  const reverted = new Set<string>();
  const prefixToShas = new Map<string, string[]>();
  const subjectToShas = new Map<string, string[]>();

  // First pass: Build maps
  for (const commit of commits) {
    if (!commit?.sha || !commit?.message) continue;
    
    const lowerSha = commit.sha.toLowerCase();
    const prefix7 = lowerSha.slice(0, 7);

    // Efficiently update prefixToShas
    if (!prefixToShas.has(prefix7)) {
      prefixToShas.set(prefix7, []);
    }
    prefixToShas.get(prefix7)!.push(lowerSha);

    const subject = commit.message.split('\n')[0].trim().toLowerCase();
    // Efficiently update subjectToShas
    if (!subjectToShas.has(subject)) {
      subjectToShas.set(subject, []);
    }
    subjectToShas.get(subject)!.push(lowerSha);
  }

  const revertLineRx = /This reverts commit ([0-9a-f]{7,40})/gi;
  const revertHeaderRx = /^\s*Revert\s+"([^"]+)"/i;

  // Second pass: Check for reverts
  for (const commit of commits) {
    if (!commit?.sha || !commit?.message) continue;
    
    const lowerSha = commit.sha.toLowerCase();
    let match: RegExpExecArray | null;

    // Check revert line format
    revertLineRx.lastIndex = 0; // Reset state for each commit
    while ((match = revertLineRx.exec(commit.message)) !== null) {
      const refSha = match[1].toLowerCase();
      const refPrefix7 = refSha.slice(0, 7);
      const candidates = prefixToShas.get(refPrefix7);

      if (candidates) {
        // Only add full SHAs that start with the referenced SHA (refSha)
        for (const fullSha of candidates) {
          if (fullSha.startsWith(refSha)) {
            reverted.add(fullSha);
          }
        }
      }
    }

    // Check revert header format
    revertHeaderRx.lastIndex = 0; // Reset state for each commit
    const headerMatch = revertHeaderRx.exec(commit.message);
    if (headerMatch) {
      const revertedSubject = headerMatch[1].trim().toLowerCase();
      const targets = subjectToShas.get(revertedSubject);
      if (targets) {
        for (const t of targets) {
          // Do not add the current commit itself if it's listed as a target
          if (t !== lowerSha) {
            reverted.add(t);
          }
        }
      }
    }
  }

  return reverted;
}

/**
 * Precedence:
 * 1. Reverted later -> failed (high)
 * 2. CI failed -> failed (high)
 * 3. Failure regex match -> failed (high)
 * 4. CI passed -> successful (high)
 * 5. Success regex match -> successful (high)
 * 6. Ambiguous -> needsAi = true (default tentative successful, low confidence)
 */
export function classifyHeuristic(
  commit: RawCommit,
  options: {
    revertedShas: Set<string>;
    failRx: RegExp;
    okRx: RegExp;
  }
): HeuristicResult {
  if (!commit || typeof commit !== 'object' || !commit.sha || !commit.message) {
    throw new Error('Invalid commit: must be an object with sha and message properties');
  }

  if (!options?.revertedShas || !options?.failRx || !options?.okRx) {
    throw new Error('Invalid options: must include revertedShas, failRx, and okRx');
  }

  const shaLower = commit.sha.toLowerCase();

  if (options.revertedShas.has(shaLower)) {
    return {
      classification: 'failed',
      confidence: 'high',
      source: 'heuristic:reverted',
      reason: 'Commit was later reverted in repository history.',
      needsAi: false,
    };
  }

  if (commit.ciState === 'failure') {
    return {
      classification: 'failed',
      confidence: 'high',
      source: 'heuristic:ci-failed',
      reason: 'Associated CI check suite or status reported failure.',
      needsAi: false,
    };
  }

  if (options.failRx.test(commit.message)) {
    return {
      classification: 'failed',
      confidence: 'high',
      source: 'heuristic:regex-fail',
      reason: 'Commit message matched failure keyword pattern.',
      needsAi: false,
    };
  }

  if (commit.ciState === 'success') {
    return {
      classification: 'successful',
      confidence: 'high',
      source: 'heuristic:ci-passed',
      reason: 'Associated CI checks passed.',
      needsAi: false,
    };
  }

  if (options.okRx.test(commit.message)) {
    return {
      classification: 'successful',
      confidence: 'high',
      source: 'heuristic:regex-ok',
      reason: 'Commit message matched explicit acceptance/verification pattern.',
      needsAi: false,
    };
  }

  return {
    classification: 'successful',
    confidence: 'low',
    source: 'heuristic:default',
    reason: 'No explicit heuristic failure/CI signal; queued for AI classification.',
    needsAi: true,
  };
}

export interface ReconcileResult {
  classified: ClassifiedCommit;
  needsTieBreaker: boolean;
}

/**
 * Reconciles heuristic baseline with Gemini and/or NVIDIA verdicts under the chosen strategy.
 */
export function reconcileDualVerdicts(
  commit: RawCommit,
  heuristic: HeuristicResult,
  geminiVerdict: LlmVerdict | undefined,
  nvidiaVerdict: LlmVerdict | undefined,
  strategy: AiStrategy,
  tieBreakerVerdict?: LlmVerdict
): ReconcileResult {
  if (!commit || typeof commit !== 'object' || !commit.sha || !commit.message) {
    throw new Error('Invalid commit: must be an object with sha and message properties');
  }

  // The full AiStrategy domain: 'consensus' | 'specialist' | 'gemini_only'
  // | 'nvidia_only'. The *_only strategies are the single-LLM modes —
  // exactly what the headless harvester runs (Z.AI in the gemini slot).
  // (Regression note, operator 2026-11-27: an earlier revision collapsed
  // the allowed list to consensus/specialist, so the valid single-LLM
  // strategies threw at runtime instead of taking the single-verdict
  // branch built for them.)
  if (
    !strategy ||
    !['consensus', 'specialist', 'gemini_only', 'nvidia_only'].includes(strategy)
  ) {
    throw new Error(`Invalid strategy: must be one of "consensus", "specialist", "gemini_only" or "nvidia_only", got "${strategy}"`);
  }

  const defaultFootprint = summarizeFootprint(commit.message);

  if (!heuristic.needsAi) {
    return {
      classified: {
        ...commit,
        classification: heuristic.classification,
        confidence: heuristic.confidence,
        source: heuristic.source,
        reason: heuristic.reason,
        footprint: defaultFootprint,
      },
      needsTieBreaker: false,
    };
  }

  if (tieBreakerVerdict) {
    return {
      classified: {
        ...commit,
        classification: tieBreakerVerdict.classification,
        confidence: 'high',
        source: 'dual-ai:tie-breaker',
        reason: `Tie-breaker escalation (${tieBreakerVerdict.model}): ${tieBreakerVerdict.reason}`,
        footprint: tieBreakerVerdict.footprint || defaultFootprint,
        geminiVerdict,
        nvidiaVerdict,
        escalatedTieBreaker: true,
      },
      needsTieBreaker: false,
    };
  }

  if (geminiVerdict && nvidiaVerdict) {
    if (geminiVerdict.classification === nvidiaVerdict.classification) {
      return {
        classified: {
          ...commit,
          classification: geminiVerdict.classification,
          confidence: 'high',
          source: strategy === 'specialist' ? 'dual-ai:specialist-aligned' : 'dual-ai:consensus',
          reason: `Consensus (${geminiVerdict.model} + ${nvidiaVerdict.model}): ${geminiVerdict.reason}`,
          footprint: geminiVerdict.footprint || nvidiaVerdict.footprint || defaultFootprint,
          geminiVerdict,
          nvidiaVerdict,
        },
        needsTieBreaker: false,
      };
    }

    // Disagreement between Gemini and NVIDIA
    if (strategy === 'consensus') {
      return {
        classified: {
          ...commit,
          classification: geminiVerdict.classification,
          confidence: 'medium',
          source: 'dual-ai:disagreement',
          reason: `Split verdict (Gemini=${geminiVerdict.classification}, NVIDIA=${nvidiaVerdict.classification}) awaiting tie-breaker.`,
          footprint: geminiVerdict.footprint || nvidiaVerdict.footprint || defaultFootprint,
          geminiVerdict,
          nvidiaVerdict,
        },
        needsTieBreaker: true,
      };
    }

    // Specialist split: NVIDIA failure signal overrides low-confidence success if high confidence
    const preferNvidia =
      nvidiaVerdict.classification === 'failed' && nvidiaVerdict.confidence === 'high';
    const chosen = preferNvidia ? nvidiaVerdict : geminiVerdict;
    return {
      classified: {
        ...commit,
        classification: chosen.classification,
        confidence: 'medium',
        source: 'dual-ai:specialist-split',
        reason: `Specialist resolution (${chosen.model}): ${chosen.reason}`,
        footprint: chosen.footprint || defaultFootprint,
        geminiVerdict,
        nvidiaVerdict,
      },
      needsTieBreaker: false,
    };
  }

  if (geminiVerdict) {
    return {
      classified: {
        ...commit,
        classification: geminiVerdict.classification,
        confidence: geminiVerdict.confidence,
        source: `ai:${geminiVerdict.model}`,
        reason: geminiVerdict.reason,
        footprint: geminiVerdict.footprint || defaultFootprint,
        geminiVerdict,
      },
      needsTieBreaker: false,
    };
  }

  if (nvidiaVerdict) {
    return {
      classified: {
        ...commit,
        classification: nvidiaVerdict.classification,
        confidence: nvidiaVerdict.confidence,
        source: `ai:${nvidiaVerdict.model}`,
        reason: nvidiaVerdict.reason,
        footprint: nvidiaVerdict.footprint || defaultFootprint,
        nvidiaVerdict,
      },
      needsTieBreaker: false,
    };
  }

  return {
    classified: {
      ...commit,
      classification: heuristic.classification,
      confidence: heuristic.confidence,
      source: heuristic.source,
      reason: heuristic.reason,
      footprint: defaultFootprint,
    },
    needsTieBreaker: false,
  };
}

// Cache regex patterns for summarizeFootprint to avoid repeated compilation
const FOOTPRINT_PATTERNS = {
  conventional: /^([a-zA-Z0-9_-]+)(\([^)]+\))?:\s*(.+)$/,
  fix: /fix|bug|patch|hotfix|race/i,
  feat: /feat|add|implement|support/i,
  refactor: /refactor|clean|rename|format/i,
  doc: /doc|readme|comment/i,
  test: /test|spec|ci|workflow/i,
};

export function summarizeFootprint(message: string): string {
  if (typeof message !== 'string' || !message.trim()) {
    return 'chore';
  }

  const firstLine = message.split('\n')[0].trim();
  const match = FOOTPRINT_PATTERNS.conventional.exec(firstLine);
  if (match) {
    const scope = match[2] ? ` ${match[2]}` : '';
    return `${match[1].toLowerCase()}${scope}`;
  }
  if (FOOTPRINT_PATTERNS.fix.test(firstLine)) return 'bugfix';
  if (FOOTPRINT_PATTERNS.feat.test(firstLine)) return 'feature';
  if (FOOTPRINT_PATTERNS.refactor.test(firstLine)) return 'refactor';
  if (FOOTPRINT_PATTERNS.doc.test(firstLine)) return 'docs';
  if (FOOTPRINT_PATTERNS.test.test(firstLine)) return 'ci-test';
  return 'chore';
}