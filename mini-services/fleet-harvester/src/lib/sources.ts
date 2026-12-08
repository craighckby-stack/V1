export interface TopPreset {
  value: string;
  label: string;
}

export const CURATED_PRESETS: TopPreset[] = [
  { value: 'craighckby-stack', label: '#1 craighckby-stack (Your account)' },
  { value: 'infiniflow/ragflow', label: '#2 infiniflow/ragflow (Largest open-source RAG system)' },
  { value: 'torvalds/linux', label: '#3 torvalds/linux (Most-committed Linux kernel)' },
  { value: 'microsoft/vscode', label: '#4 microsoft/vscode (Top committed editor)' },
  { value: 'vercel/next.js', label: '#5 vercel/next.js (Top committed web framework)' },
  { value: 'facebook/react', label: '#6 facebook/react (Core UI library)' },
  { value: 'huggingface/transformers', label: '#7 huggingface/transformers (Top committed AI/ML hub)' },
  { value: 'kubernetes/kubernetes', label: '#8 kubernetes/kubernetes (Cloud infrastructure)' },
  { value: 'python/cpython', label: '#9 python/cpython (Python runtime)' },
  { value: 'rust-lang/rust', label: '#10 rust-lang/rust (Rust compiler)' },
  { value: 'IBM/mcp-context-forge', label: '#11 IBM/mcp-context-forge (IBM — Enterprise AI & MCP forge)' },
  { value: 'deepseek-ai/DeepSeek-V3', label: '#12 deepseek-ai/DeepSeek-V3 (DeepSeek — Flagship LLM)' },
  { value: 'google-deepmind/deepmind-research', label: '#13 google-deepmind/deepmind-research (DeepMind — Research archive)' },
  { value: 'trekhleb/javascript-algorithms', label: '#14 trekhleb/javascript-algorithms (JavaScript — Core JS algorithms)' },
  { value: 'firebase/firebase-js-sdk', label: '#15 firebase/firebase-js-sdk (Firebase — Official JS SDK)' },
  { value: 'langchain-ai/langchain', label: '#16 langchain-ai/langchain (Huge RAG — LangChain framework)' },
  { value: 'run-llama/llama_index', label: '#17 run-llama/llama_index (Huge RAG — LlamaIndex framework)' },
  { value: 'langgenius/dify', label: '#18 langgenius/dify (Huge RAG — Dify LLM & RAG platform)' },
  { value: 'open-webui/open-webui', label: '#19 open-webui/open-webui (Huge RAG — Open WebUI RAG workspace)' },
  { value: 'Mintplex-Labs/anything-llm', label: '#20 Mintplex-Labs/anything-llm (Huge RAG — AnythingLLM private RAG)' },
  { value: 'FlowiseAI/Flowise', label: '#21 FlowiseAI/Flowise (Huge RAG — Visual RAG & agent builder)' },
  { value: 'HKUDS/LightRAG', label: '#22 HKUDS/LightRAG (Huge RAG — Graph-enhanced LightRAG)' },
  { value: 'deepset-ai/haystack', label: '#23 deepset-ai/haystack (Huge RAG — Haystack RAG pipelines)' },
];

export const TOP_10_PRESETS: TopPreset[] = CURATED_PRESETS;

export const TOOL_TAG = 'via GitHistory Sync';
export const DEFAULT_BASE_PATH = 'memory/commit-history.json';

export interface ParsedSource {
  type: 'repo' | 'owner';
  owner: string;
  repo?: string;
  raw: string;
}

/**
 * Checks if a string conforms to the owner/repository slug format.
 */
export function isRepoSlug(slug: string): boolean {
  return /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(slug);
}

/**
 * Validates a GitHub owner name (alphanumeric, dots, hyphens, underscores).
 */
export function isValidOwnerName(name: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(name);
}

/**
 * Validates a GitHub owner name, specifically matching the structure expected for a single owner target.
 */
export function isOwnerSlug(name: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(name);
}

/**
 * Validates a GitHub repository name (alphanumeric, dots, hyphens, underscores, no leading/trailing special chars).
 */
export function isValidRepoName(name: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(name);
}

/**
 * Parses comma- or newline-separated GitHub usernames, orgs, owner/repo slugs,
 * or full GitHub URLs into normalized, deduplicated targets.
 *
 * NORMALIZATION ORDER (regression note, operator 2026-11-27): an earlier
 * revision matched URLs with a character class that excluded ".", so
 * "https://github.com/vercel/next.js.git" fell through to a raw path-split
 * fallback that produced garbage targets (owner "https:", repo
 * "github.com/vercel/next.js") and broke dedup against the plain slug
 * "vercel/next.js". Normalization now happens BEFORE parsing: strip the
 * GitHub URL prefix, strip trailing slashes and ".git", THEN split the
 * remainder into owner[/repo].
 */
export function parseSources(input: string | null | undefined): ParsedSource[] {
  if (!input) return [];

  const tokens = input
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  // Use a single set to track normalized keys for deduplication across both types
  const seen = new Set<string>();
  const results: ParsedSource[] = [];

  for (const token of tokens) {
    // 1. Strip an optional GitHub URL prefix (https://github.com/,
    //    www.github.com/, github.com/) — what remains is owner[/repo...].
    let cleanToken = token.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '');
    
    // 2. Strip a trailing slash and a trailing ".git".
    cleanToken = cleanToken.replace(/\/+$/, '').replace(/\.git$/i, '');

    if (!cleanToken) continue;

    // 3. Split into owner[/repo]. Deeper paths keep the first two segments; a bare owner stays an owner target.
    const parts = cleanToken.split('/').filter(Boolean);
    const owner = parts[0];
    const repo = parts.length >= 2 ? parts[1] : undefined;
    
    if (!owner) continue;

    const isRepoTarget = !!repo && isRepoSlug(`${owner}/${repo}`);

    if (isRepoTarget) {
      const key = `${owner.toLowerCase()}/${repo!.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({ type: 'repo', owner: owner, repo: repo, raw: `${owner}/${repo}` });
      }
    } else if (!repo) {
      // Owner only
      const key = owner.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        results.push({ type: 'owner', owner: owner, raw: owner });
      }
    }
  }

  return results;
}

/**
 * Appends new preset tokens to an existing sources string without duplicating entries.
 */
export function appendPresetToSources(existing: string | null | undefined, additions: string[]): string {
  if (!Array.isArray(additions)) {
    throw new TypeError('Additions must be an array of strings.');
  }
  
  if (existing === null || existing === undefined) {
    const existingString = '';
    const current = parseSources(existingString);
    const existingKeys = new Set(current.map((c) => c.raw.toLowerCase()));
    const merged: string[] = [...current.map((c) => c.raw)];
    
    // Parse all additions once
    const parsedAdditions = parseSources(additions.join(', '));

    for (const item of parsedAdditions) {
      const key = item.raw.toLowerCase();
      if (!existingKeys.has(key)) {
        existingKeys.add(key);
        merged.push(item.raw);
      }
    }
    return merged.join(', ');
  }
  
  const existingString = existing;
  
  if (additions.length === 0) return existingString;
  
  const current = parseSources(existingString);
  const existingKeys = new Set(current.map((c) => c.raw.toLowerCase()));
  const merged: string[] = [...current.map((c) => c.raw)];

  // Parse all additions once
  const parsedAdditions = parseSources(additions.join(', '));

  for (const item of parsedAdditions) {
    const key = item.raw.toLowerCase();
    if (!existingKeys.has(key)) {
      existingKeys.add(key);
      merged.push(item.raw);
    }
  }

  return merged.join(', ');
}

/**
 * Validates destination repository, branch, and file path.
 * Throws a descriptive Error if invalid.
 */
export function validateDestination(repo: string, branch: string, filePath: string): void {
  const trimmedRepo = repo.trim();
  const trimmedBranch = branch.trim();
  const trimmedPath = filePath.trim();

  // owner/repository — two non-empty segments separated by exactly one
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(trimmedRepo)) {
    throw new Error(`Invalid repository format: "${repo}". Repository must look like "owner/repository" (e.g., "craighckby-stack/V1").`);
  }
  if (!trimmedBranch || /\s/.test(trimmedBranch)) {
    throw new Error(`Invalid branch name: "${branch}". Branch name cannot be empty or contain spaces.`);
  }
  if (!trimmedPath || trimmedPath.startsWith('/') || trimmedPath.endsWith('/')) {
    throw new Error(`Invalid file path: "${filePath}". File path must point to a relative file (e.g., ${DEFAULT_BASE_PATH}).`);
  }
  for (const seg of trimmedPath.split('/').filter(Boolean)) {
    if (seg === '.' || seg.includes('..')) { // Stricter check for path traversal
      throw new Error(`Invalid path segment in "${filePath}": segment "${seg}" is forbidden due to path traversal risk.`);
    }
  }
}

/**
 * Derives the split archive file paths (.successful.<ext>, .failed.<ext>, .engines.<ext>) from a base path and format.
 */
export function deriveLogPaths(
  basePath: string | null | undefined,
  format: string // Changed type from ArchiveFormat to string as ArchiveFormat is removed
): { successful: string; failed: string; engines: string } {
  const extMap: Record<string, string> = {
    'json': 'json',
    'md': 'md',
    // ArchiveFormat union uses 'markdown' (types/git.ts) — map it to the
    // real file extension. Without this entry, a markdown archive derived
    // .json paths (the fallback) while the formatter wrote markdown.
    'markdown': 'md',
    'csv': 'csv',
  };
  const ext = extMap[String(format).toLowerCase()] || 'json'; // Default to json if format is unrecognized
  
  // Clean basePath if provided, otherwise use DEFAULT_BASE_PATH
  const inputBase = (basePath && basePath.trim().length > 0) ? basePath.trim() : DEFAULT_BASE_PATH;
  
  // Ensure no leading slashes are present for consistent path manipulation
  const cleanBase = inputBase.replace(/^\/+/, '');
  
  const lastSlash = cleanBase.lastIndexOf('/');
  
  // Determine directory and file stem based on lastSlash
  const dir = lastSlash >= 0 ? cleanBase.slice(0, lastSlash + 1) : '';
  const file = lastSlash >= 0 ? cleanBase.slice(lastSlash + 1) : cleanBase;
  
  // Stem calculation: remove known extensions, default to 'commit-history' if no recognizable stem remains
  const stem =
    file
      .replace(/\.(json|md|markdown|csv)$/i, '')
      .replace(/\.(successful|failed|engines)$/i, '') || 'commit-history';

  return {
    successful: `${dir}${stem}.successful.${ext}`,
    failed: `${dir}${stem}.failed.${ext}`,
    engines: `${dir}${stem}.engines.${ext}`,
  };
}

/**
 * Filters repositories by comma-separated substring patterns.
 */
export function matchesRepoFilter(fullName: string, filterText: string): boolean {
  if (typeof filterText !== 'string') {
    throw new TypeError(`Filter text must be a string, received ${typeof filterText}.`);
  }
  
  const trimmedFilterText = filterText.trim();
  if (!trimmedFilterText) return true;
  
  const tokens = trimmedFilterText
    .split(/[\n,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  
  if (tokens.length === 0) return true;
  const target = fullName.toLowerCase();
  return tokens.some((tok) => target.includes(tok));
}