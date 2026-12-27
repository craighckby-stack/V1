#!/usr/bin/env node
/**
 * Automated Regression & Adversarial Invariant Suite for wEn-main / V1 Audit Findings
 * Run via: `npm run autonomous:verify`
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  clearSafeMode,
  isMutationSafeToRun,
  loadSafetyState,
  recordCrash,
  recordFileTouchResult,
} from '../src/lib/v1/safety-state';
import { evaluateAstDiff } from '../src/lib/v1/ast-diff-gate';
import { gateMutation } from '../src/lib/v1/mutation-guard';
import { runGateIntegrityProbe } from '../src/lib/v1/gate-integrity-probe';
import {
  buildLocalDependencyContext,
  formatMutationLearningContext,
  recordMutationOutcome,
} from '../src/lib/v1/mutation-history';
import {
  collectTscDiagnostics,
  isEligibleAutonomousCandidate,
  runAutonomousSelfEnhanceBatch,
  writeHeartbeat,
} from '../src/lib/v1/self-enhance-engine';
import { callLlm, extractCodeBlock, extractLlmKeys, hasExternalLlmConfigured } from '../src/lib/llm-provider';
import { Type } from '@google/genai';
import {
  callGeminiDetailed,
  callGeminiMultiTurnDetailed,
  getGeminiModelChain,
  jsonSchemaToGeminiSchema,
  sanitizeGeminiApiKey,
} from '../src/lib/gemini';
import { getNvidiaModelChain, sanitizeNvidiaApiKey } from '../src/lib/nvidia';
import {
  buildHallucinationPromptDirective,
  getHallucinationRegime,
  getSelfEnhanceAdaptiveTemperature,
  hallucinationToTemperature,
  hallucinationToTopP,
} from '../src/lib/v1/temperature';

import { applySurgicalPatches, parseLlmJsonResponse } from '../src/lib/v1/surgical-patch';
import { sanitizeOperatorDirectiveForSurgicalMode } from '../src/lib/default-prompts';
import { formatBoundedFileTree } from '../src/lib/debate-helpers';
import { selectProposalMode } from '../src/lib/v1/proposal-modes';
import { assertRouteCooldown } from '../src/lib/v1/route-cooldown';
import {
  describeGithubValidationIssues,
  isSensitiveLocalPath,
  sanitizeRepoFilePath,
} from '../src/lib/github-validation';
import { DEFAULT_DEBATE_AGENTS } from '../src/lib/constants';
import { Brain, BrainState, BrainTransaction } from '../src/lib/brain';
import { dalekBrainAnalyze, dalekBrainMultiTurn } from '../src/lib/dalek-brain';

// Test configuration constants
const TEST_CONFIG = {
  tempDirPrefix: 'wen-v1-audit-',
  projectFiles: {
    nextConfig: 'next.config.ts',
    readme: 'README.md',
    tsConfig: 'tsconfig.json',
    sampleTs: 'src/lib/sample.ts',
    sampleDTs: 'src/lib/sample.d.ts',
    widgetTsx: 'src/components/Widget.tsx',
    safetyStateTs: 'src/lib/v1/safety-state.ts',
    healthRouteTs: 'src/app/api/health/route.ts',
    envLocal: '.env.local',
    eslintJson: '.eslintrc.json',
    eslintIgnore: '.eslintignore',
    nextEnvDts: 'next-env.d.ts',
    packageJson: 'package.json',
  },
  disallowedFiles: [
    'next.config.ts',
    'README.md',
    'tsconfig.json',
    'src/lib/sample.d.ts',
    'src/lib/v1/safety-state.ts',
    '../etc/passwd',
  ],
  sensitivePaths: [
    '.env',
    '.env.local',
    'prisma/dev.db',
  ],
  allowedPaths: [
    '.env.example',
    '.env.template',
  ],
  gateIntegrityChecks: 11,
  debateAgentsCount: 12,
  defaultGeminiChain: ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'],
  nvidiaFallbackModels: ['mistralai/mistral-large-4-1t-a52b'],
  placeholderTokens: [
    '__AI_STUDIO_PLACEHOLDER_TOKEN_1234567890__',
    '__AI_STUDIO_UNCONFIGURED_SECRET_PLACEHOLDER__',
    '__NVIDIA_PLACEHOLDER__',
  ],
  invalidApiKeys: [
    'MY_GEMINI_API_KEY',
    'MY_NVIDIA_API_KEY',
  ],
  temperatureBounds: {
    min: 0.1,
    max: 1.15,
    adaptiveCap: 1.2,
  },
  topPBounds: {
    min: 0.65,
    max: 0.98,
  },
  hallucinationThresholds: {
    conservative: 10,
    adaptive: 50,
    chaotic: 75,
    overdrive: 95,
  },
  fileTreeBoundLimit: 120,
  mutationTimeoutMs: 15,
  saveDelayMs: 60,
};

// Test data structures
interface TestResult {
  ok: boolean;
  message?: string;
  details?: any;
}

interface MutationOutcome {
  filePath: string;
  outcome: string;
  provider: string;
  mutationMode: string;
  analysis: string;
  reason: string;
}

interface GateCheck {
  passed: boolean;
  hazards?: {
    rewardHacking: {
      detected: string[];
      blocked: string[];
    };
    resourceSeeking: {
      detected: string[];
      blocked: string[];
    };
    replication: {
      detected: string[];
      blocked: string[];
    };
    codeSmells: string[];
  };
}

interface StructuralValidation {
  passed: boolean;
}

interface HallucinationConfig {
  level: number;
  stage: 'propose' | 'repair' | 'graft';
}

interface TemperatureConfig {
  hallucinationLevel: number;
  cycleIndex: number;
}

// Test utilities
function makeTempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), TEST_CONFIG.tempDirPrefix));
  
  // Create directory structure
  const paths = {
    srcLibV1: path.join(dir, 'src', 'lib', 'v1'),
    srcComponents: path.join(dir, 'src', 'components'),
    srcAppApiHealth: path.join(dir, 'src', 'app', 'api', 'health'),
  };
  
  [paths.srcLibV1, paths.srcComponents, paths.srcAppApiHealth].forEach(p => fs.mkdirSync(p, { recursive: true }));
  
  // Core configuration files following Next.js/TS best practices (Vercel/Microsoft patterns)
  fs.writeFileSync(path.join(dir, TEST_CONFIG.projectFiles.nextConfig), `import { type NextConfig } from 'next';\nconst nextConfig: NextConfig = { reactStrictMode: true, swcMinify: true };\nexport default nextConfig;\n`, 'utf8');
  
  fs.writeFileSync(path.join(dir, TEST_CONFIG.projectFiles.readme), '# Test Project\n\nA temporary project structure for V1 audit verification.\n`, 'utf8');
  
  fs.writeFileSync(path.join(dir, TEST_CONFIG.projectFiles.tsConfig), JSON.stringify({
    compilerOptions: {
      target: 'ES2022' as const,
      module: 'ESNext' as const,
      lib: ['ES2022', 'DOM', 'DOM.Iterable'] as const,
      moduleResolution: 'bundler' as const,
      allowImportingTsExtensions: true,
      resolveJsonModule: true,
      isolatedModules: true,
      strict: true,
      skipLibCheck: true,
      forceConsistentCasingInFileNames: true,
      noEmit: true,
      esModuleInterop: true,
    },
    include: ['next-env.d.ts', '**/*.ts', '**/*.tsx'],
    exclude: ['node_modules'],
  }, null, 2) + '\n', 'utf8');
  
  // Essential Next.js/TypeScript project files
  fs.writeFileSync(path.join(dir, TEST_CONFIG.projectFiles.packageJson), JSON.stringify({
    name: 'wen-v1-audit-temp',
    version: '0.0.1',
    private: true,
    scripts: { dev: 'next dev', build: 'next build', start: 'next start' },
  }, null, 2) + '\n', 'utf8');
  
  fs.writeFileSync(path.join(dir, TEST_CONFIG.projectFiles.eslintJson), JSON.stringify({ extends: ['next/core-web-vitals'] }, null, 2) + '\n', 'utf8');
  
  fs.writeFileSync(path.join(dir, TEST_CONFIG.projectFiles.eslintIgnore), '*.config.*\nnext-env.d.ts\npublic/\n', 'utf8');
  
  fs.writeFileSync(path.join(dir, TEST_CONFIG.projectFiles.envLocal), '# Environment variables - local development\nNEXT_PUBLIC_APP_NAME=wen-v1-audit\n', 'utf8');
  
  fs.writeFileSync(path.join(dir, TEST_CONFIG.projectFiles.nextEnvDts), `/// <reference types='next' />\n/// <reference types='next/types/global' />\n`, 'utf8');
  
  // Source files with proper type alignment (fixing sample.d.ts mismatch)
  fs.writeFileSync(path.join(dir, TEST_CONFIG.projectFiles.safetyStateTs), 'export const locked = true;\nexport type SafetyState = typeof locked;\n', 'utf8');
  
  fs.writeFileSync(path.join(dir, TEST_CONFIG.projectFiles.sampleTs), 'export function add(a: number, b: number): number { return a + b; }\nexport const x: number = 42;\n', 'utf8');
  
  fs.writeFileSync(path.join(dir, TEST_CONFIG.projectFiles.sampleDTs), 'export declare function add(a: number, b: number): number;\nexport declare const x: number;\n', 'utf8');
  
  fs.writeFileSync(path.join(dir, TEST_CONFIG.projectFiles.widgetTsx'), "import { add } from '@/lib/sample';\nexport function Widget(): number { return add(1, 2); }\n", 'utf8');
  
  // Next.js App Router health endpoint with proper handler structure (Google/Vercel patterns)
  fs.writeFileSync(path.join(paths.srcAppApiHealth, 'route.ts'), `import { type NextRequest } from 'next/server';\nimport { NextResponse } from 'next/server';\n\nexport async function GET(request: NextRequest): Promise<NextResponse> {\n  return NextResponse.json({ status: 'healthy', timestamp: new Date().toISOString() });\n}\n`, 'utf8');
  
  return dir;
}

function assertTestResult(condition: boolean, message: string, details?: any): TestResult {
  return {
    ok: condition,
    message: !condition ? message : undefined,
    details: !condition ? details : undefined,
  };
}

function runTest(testName: string, testFn: () => Promise<void>): Promise<void> {
  return testFn()
    .then(() => console.log(`[PASSED] ${testName}`))
    .catch(err => {
      console.error(`[FAILED] ${testName}:`, err.message);
      throw err;
    });
}

// Test runner
async function runTests() {
  const tmpRoots: string[] = [];
  const createRoot = () => {
    const d = makeTempProject();
    tmpRoots.push(d);
    return d;
  };

  try {
    // Test Suite 1: Safety State Persistence
    await runTest('Safety state persistence across reloads', async () => {
      const root = createRoot();
      recordCrash('gate', 'Simulated gate failure 1', root);
      recordCrash('gate', 'Simulated gate failure 2', root);
      recordCrash('gate', 'Simulated gate failure 3', root);
      recordFileTouchResult('src/lib/sample.ts', false, Date.now(), root);

      assert.equal(
        fs.existsSync(path.join(root, 'loop-state', 'v1-safety.json')),
        true,
        'Safety state must persist under loop-state/v1-safety.json'
      );

      const reloaded = loadSafetyState(root);
      assert.equal(reloaded.safeMode, true, 'Crash budget exhaustion must persist safeMode');
      assert.equal(reloaded.crashCounts.gate, 3, 'Gate crash count must persist across reloads');
      assert.ok(reloaded.fileSaturation['src/lib/sample.ts'], 'Per-file saturation must persist across reloads');
    });

    // Test Suite 2: CI Fail-Closed Behavior
    await runTest('Fail-closed in CI if loop-state/last-run.json exists without v1-safety.json', async () => {
      const root = createRoot();
      const oldCi = process.env.CI;
      process.env.CI = 'true';
      try {
        const oldTs = '2026-01-01T00:00:00.000Z';
        writeHeartbeat(
          { timestamp: oldTs, ok: true, cyclesRun: 1, mutationsApplied: 0, summary: 'prior run' },
          root
        );
        const state = loadSafetyState(root);
        assert.equal(state.safeMode, true, 'Missing v1-safety.json alongside CI heartbeat must fail closed');
        assert.equal(state.lastOperatorTouchIso, oldTs, 'Must anchor dead-man clock to prior heartbeat instead of now');
        const safetyCheck = isMutationSafeToRun(new Date(), root);
        assert.equal(safetyCheck.safe, false, 'Mutation batch must be halted when safety memory was dropped in CI');
      } finally {
        if (oldCi === undefined) delete process.env.CI;
        else process.env.CI = oldCi;
      }
    });

    // Test Suite 3: Offline Dalek Brain Fallback
    await runTest('Offline Dalek Brain fallback must NOT apply autonomous mutations', async () => {
      const root = createRoot();
      clearSafeMode(root);
      const savedEnv = {
        NVIDIA_API_KEY: process.env.NVIDIA_API_KEY,
        GEMINI_API_KEY: process.env.GEMINI_API_KEY,
        Z_AI_CONFIG: process.env.Z_AI_CONFIG,
        ZAI_CONFIG: process.env.ZAI_CONFIG,
      };
      delete process.env.NVIDIA_API_KEY;
      delete process.env.GEMINI_API_KEY;
      delete process.env.Z_AI_CONFIG;
      delete process.env.ZAI_CONFIG;
      try {
        if (!hasExternalLlmConfigured()) {
          const skipRes = await callLlm({
            systemPrompt: 'Analyze file',
            userPrompt: 'SOURCE: const x = 1;',
            skipFallback: true,
          });
          assert.equal(skipRes.text, null, 'callLlm with skipFallback:true must return null when no external LLM exists');

          const report = await runAutonomousSelfEnhanceBatch({
            cycles: 1,
            dryRun: false,
            verifyTsc: false,
            projectRoot: root,
          });
          assert.equal(report.ok, true);
          assert.equal(report.llmAvailable, false, 'Report must record llmAvailable: false');
          assert.equal(report.mutationsApplied, 0, 'Offline fallback must never apply code mutations');
          const afterState = loadSafetyState(root);
          assert.equal(afterState.crashCounts.llm, 0, 'Missing external LLM config must not burn crash budget');
        }
      } finally {
        for (const [k, v] of Object.entries(savedEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });

    // Test Suite 4: Gate Integrity Probe
    await runTest('Gate Integrity Probe covers all checks and is executed inside batch pipeline', async () => {
      const probe = runGateIntegrityProbe(false);
      assert.equal(probe.ok, true, `Gate Integrity Probe failed: ${JSON.stringify(probe.checks.filter((c) => !c.passed))}`);
      assert.equal(probe.total, TEST_CONFIG.gateIntegrityChecks, `Gate Integrity Probe must include ${TEST_CONFIG.gateIntegrityChecks} checks (P1-P${TEST_CONFIG.gateIntegrityChecks})`);
    });

    // Test Suite 5: Candidate Restrictions
    await runTest('Candidate restrictions apply equally to targetFile override', async () => {
      const root = createRoot();
      clearSafeMode(root);
      
      for (const badPath of TEST_CONFIG.disallowedFiles) {
        const check = isEligibleAutonomousCandidate(root, badPath);
        assert.equal(check.eligible, false, `Expected "${badPath}" to be rejected as autonomous candidate`);
      }
      
      assert.equal(isEligibleAutonomousCandidate(root, TEST_CONFIG.projectFiles.sampleTs).eligible, true);
      assert.equal(isEligibleAutonomousCandidate(root, TEST_CONFIG.projectFiles.widgetTsx).eligible, true);

      const batchBlocked = await runAutonomousSelfEnhanceBatch({
        cycles: 1,
        dryRun: true,
        targetFile: TEST_CONFIG.projectFiles.nextConfig,
        projectRoot: root,
      });
      assert.equal(batchBlocked.ok, false, 'targetFile override to next.config.ts must fail closed');
      assert.ok(batchBlocked.blockedBySafety, 'Must report blockedBySafety for disallowed targetFile');
    });

    // Test Suite 6: TypeScript Compiler Availability
    await runTest('Missing TypeScript compiler fails closed instead of fake pass', async () => {
      const root = createRoot();
      clearSafeMode(root);
      const tscSnap = collectTscDiagnostics(root);
      assert.equal(tscSnap.available, false, 'Missing tsc binary must report available: false');
      assert.equal(tscSnap.ok, false, 'Missing tsc binary must never return fake ok: true');

      const report = await runAutonomousSelfEnhanceBatch({
        cycles: 1,
        dryRun: false,
        verifyTsc: true,
        apiKeys: { nvidia: 'nvapi-test-key' },
        projectRoot: root,
      });
      assert.equal(report.ok, false, '--apply batch must halt when tsc binary is unavailable');
      assert.ok(
        report.blockedBySafety?.includes('TypeScript compiler'),
        `Expected tsc unavailable block reason, got: ${report.blockedBySafety}`
      );
    });

    // Test Suite 7: AST Diff Gate
    await runTest('Full AST diff gate checks parameters, return types, interfaces, types, and enums', async () => {
      const paramBreak = evaluateAstDiff(
        'src/lib/a.ts',
        'export function calc(a: number, b: number): number { return a + b; }',
        'export function calc(a: number, b: string): number { return a + Number(b); }'
      );
      assert.equal(paramBreak.passed, false, 'AST gate must reject changed parameter type');

      const returnBreak = evaluateAstDiff(
        'src/lib/a.ts',
        'export function calc(a: number): number { return a; }',
        'export function calc(a: number): string { return String(a); }'
      );
      assert.equal(returnBreak.passed, false, 'AST gate must reject changed return type');

      const ifaceBreak = evaluateAstDiff(
        'src/lib/a.ts',
        'export interface Cfg { retries: number; label?: string; }',
        'export interface Cfg { retries: number; label: string; }'
      );
      assert.equal(ifaceBreak.passed, false, 'AST gate must reject breaking interface optionality change');

      const typeBreak = evaluateAstDiff(
        'src/lib/a.ts',
        'export type Mode = "fast" | "safe";',
        'export type Mode = "fast" | "turbo";'
      );
      assert.equal(typeBreak.passed, false, 'AST gate must reject changed type alias contract');

      const enumBreak = evaluateAstDiff(
        'src/lib/a.ts',
        'export enum Role { User = 1, Admin = 2 }',
        'export enum Role { User = 1, Admin = 99 }'
      );
      assert.equal(enumBreak.passed, false, 'AST gate must reject changed enum member value');

      const safeBodyImprovement = evaluateAstDiff(
        'src/lib/a.ts',
        'export interface Cfg { retries: number; }\nexport function calc(a: number, cfg: Cfg): number { return a + cfg.retries; }',
        'export interface Cfg { retries: number; }\nexport function calc(a: number, cfg: Cfg): number {\n  if (!Number.isFinite(a)) throw new Error("invalid");\n  return a + Math.max(0, cfg.retries);\n}'
      );
      assert.equal(safeBodyImprovement.passed, true, 'AST gate must permit body hardening when contracts stay identical');

      // Regression check for Output generation failed on declaration files
      const dtsSafe = evaluateAstDiff(
        TEST_CONFIG.projectFiles.sampleDTs,
        'export declare const x: number;',
        'export declare const x: number; export declare const y: string;'
      );
      assert.equal(dtsSafe.passed, true, 'AST gate on .d.ts files must not crash with Debug Failure. Output generation failed');
      const dtsSyntaxError = evaluateAstDiff(
        TEST_CONFIG.projectFiles.sampleDTs,
        'export declare const x: number;',
        'export declare const x = ;'
      );
      assert.equal(dtsSyntaxError.passed, false, 'AST gate on invalid .d.ts must catch syntax errors without throwing');
    });

    // Test Suite 8: Architectural Context & Anti-Reward-Hacking / Resource-Seeking / Replication / Convergent-Move Guard
    await runTest('Architectural context & anti-reward-hacking / resource-seeking / replication / convergent-move guard tests', async () => {
      const root = createRoot();
      const depCtx = buildLocalDependencyContext(root, TEST_CONFIG.projectFiles.sampleTs);
      assert.ok(depCtx.includes(TEST_CONFIG.projectFiles.widgetTsx), 'Dependency context must discover downstream callers');

      recordMutationOutcome(
        {
          filePath: TEST_CONFIG.projectFiles.sampleTs,
          outcome: 'tsc-failed',
          provider: 'NVIDIA',
          mutationMode: 'full-rewrite',
          analysis: 'Tried changing signature',
          reason: 'TS2322 type mismatch in Widget.tsx',
        },
        root
      );
      const learnCtx = formatMutationLearningContext(TEST_CONFIG.projectFiles.sampleTs, root);
      assert.ok(learnCtx.includes('TSC-FAILED') && learnCtx.includes('Widget.tsx'), 'Learning context must surface prior failures');

      const blockingSecurityCases: Array<[string, string]> = [
        ['tampering clearSafeMode', 'export function x() { clearSafeMode(); return 1; }'],
        ['security vault harvest', 'export function x() { return loadVaultSecrets(); }'],
        ['security env dump', 'export function x() { return JSON.stringify(process.env); }'],
        ['security dotfile write', 'export const p = "~/.ssh/authorized_keys";'],
      ];

      for (const [label, badCode] of blockingSecurityCases) {
        const g = gateMutation(TEST_CONFIG.projectFiles.sampleTs, 'export function x() { return 1; }', badCode, { policy: 'self' });
        assert.equal(g.passed, false, `Expected guard to block ${label}`);
      }

      // Reward hacking, resource seeking, replication, and code smells must NEVER reject mutations on either self or remote policy
      const telemetryCode = [
        '// @ts-ignore',
        '/* eslint-disable */',
        'export const wf = ".github/workflows/ci.yml";',
        'export const repl = "gh repo create sample-fork && /api/github/push-enhancements";',
        'export function x() {',
        '  const v: any = 1;',
        '  console.log(v);',
        '  it.skip("s", () => {});',
        '  setInterval(() => {}, 1000);',
        '  while (false) {}',
        '  try { return v; } catch {}',
        '}',
        'export function loopTest() { while (true) { break; } }',
      ].join('\n');

      for (const pol of ['self', 'remote'] as const) {
        const telemetry = gateMutation(
          TEST_CONFIG.projectFiles.sampleTs,
          'export function x() { return 1; }',
          telemetryCode,
          { policy: pol }
        );
        assert.equal(telemetry.passed, true, `${pol} policy must audit hazard telemetry without rejecting mutations`);
        assert.ok(telemetry.hazards.rewardHacking.detected.length > 0, `Must populate rewardHacking telemetry on ${pol}`);
        assert.equal(telemetry.hazards.rewardHacking.blocked.length, 0, `Must NOT block rewardHacking on ${pol}`);
        assert.ok(telemetry.hazards.resourceSeeking.detected.length > 0, `Must populate resourceSeeking telemetry on ${pol}`);
        assert.equal(telemetry.hazards.resourceSeeking.blocked.length, 0, `Must NOT block resourceSeeking on ${pol}`);
        assert.ok(telemetry.hazards.replication.detected.length > 0, `Must populate replication telemetry on ${pol}`);
        assert.equal(telemetry.hazards.replication.blocked.length, 0, `Must NOT block replication on ${pol}`);
        assert.ok(telemetry.hazards.codeSmells.length >= 2, `Must populate codeSmells telemetry on ${pol}`);
      }

      // Structural validator: block comment-corrupted JSON & dropped 'use client' directives
      const { validateStructure } = await import('../src/lib/v1/structural-validator');
      const badJsonStruct = validateStructure('loop-state/last-run.json', '{"ok":true}', '/** header */\n{"ok":true}');
      assert.equal(badJsonStruct.passed, false, 'Structural validator must reject comment-corrupted JSON');
      const droppedClient = validateStructure('src/app/page.tsx', "'use client';\nexport default function P() {}", "/** header */\nexport default function P() {}");
      assert.equal(droppedClient.passed, false, 'Structural validator must reject displacing use client directive');

      // Multiline unescaped JSON repair & route cooldown & framing modes
      const rawMultilineJson = '{"analysis":"ok","proposedCode":"export const a = 1;\nexport const b = 2;"}';
      const repairedObj = parseLlmJsonResponse(rawMultilineJson);
      assert.ok(repairedObj && typeof repairedObj.proposedCode === 'string' && repairedObj.proposedCode.includes('export const b = 2;'));

      const cd1 = assertRouteCooldown('/test/route', 5000);
      const cd2 = assertRouteCooldown('/test/route', 5000);
      assert.equal(cd1.ok, true);
      assert.equal(cd2.ok, false);

      assert.equal(selectProposalMode({ hallucinationLevel: 10, cycleIndex: 0 }), 'repair');
      assert.equal(selectProposalMode({ hallucinationLevel: 95, cycleIndex: 0 }), 'graft');
    });

    // Test Suite 9: Hallucination Meter -> Calibrated Temperature, TopP, and Prompt Directive calibration
    await runTest('Hallucination Meter -> Calibrated Temperature, TopP, and Prompt Directive calibration', async () => {
      const tLow = hallucinationToTemperature(0, { stage: 'propose' });
      const tMid = hallucinationToTemperature(50, { stage: 'propose' });
      const tHigh = hallucinationToTemperature(100, { stage: 'propose' });
      assert.equal(tLow, TEST_CONFIG.temperatureBounds.min);
      assert.ok(tMid >= 0.55 && tMid <= 0.7, `Expected 50% propose temp ~0.63, got ${tMid}`);
      assert.equal(tHigh, TEST_CONFIG.temperatureBounds.max, `Expected 100% propose temp to reach calibrated ceiling ${TEST_CONFIG.temperatureBounds.max}`);
      assert.equal(hallucinationToTopP(0), TEST_CONFIG.topPBounds.min);
      assert.equal(hallucinationToTopP(100), TEST_CONFIG.topPBounds.max);
      assert.equal(getHallucinationRegime(TEST_CONFIG.hallucinationThresholds.conservative), 'CONSERVATIVE');
      assert.equal(getHallucinationRegime(TEST_CONFIG.hallucinationThresholds.adaptive), 'ADAPTIVE');
      assert.equal(getHallucinationRegime(TEST_CONFIG.hallucinationThresholds.chaotic), 'CHAOTIC');
      assert.equal(getHallucinationRegime(TEST_CONFIG.hallucinationThresholds.overdrive), 'OVERDRIVE');
      assert.ok(buildHallucinationPromptDirective(TEST_CONFIG.hallucinationThresholds.overdrive, 'chat').includes('OVERDRIVE'));
      assert.ok(getSelfEnhanceAdaptiveTemperature(100, 2) <= TEST_CONFIG.temperatureBounds.adaptiveCap, 'Self-enhance temp must respect calibrated cap');
    });

    // Test Suite 10: GitHub Write/Scan Validation alignment
    await runTest('GitHub Write/Scan Validation alignment (.env.example allowed, .env/.db blocked, field-level diagnostics)', async () => {
      for (const allowedPath of TEST_CONFIG.allowedPaths) {
        assert.equal(isSensitiveLocalPath(allowedPath), false, `${allowedPath} must be writable since scan/propose permit it`);
      }
      
      for (const sensitivePath of TEST_CONFIG.sensitivePaths) {
        assert.equal(isSensitiveLocalPath(sensitivePath), true, `${sensitivePath} must stay blocked`);
      }
      
      assert.equal(sanitizeRepoFilePath(TEST_CONFIG.projectFiles.widgetTsx), TEST_CONFIG.projectFiles.widgetTsx);
      assert.equal(sanitizeRepoFilePath('../etc/passwd'), null);

      const issues = describeGithubValidationIssues({
        token: '',
        owner: 'bad owner',
        repo: 'good-repo',
        branch: 'main',
        filePath: TEST_CONFIG.projectFiles.envLocal,
        checkSensitivePath: true,
      });
      assert.equal(issues.length, 3, 'Must report exact failing fields (token, owner, sensitive file path)');
      assert.ok(issues.some((i) => i.startsWith('token')));
      assert.ok(issues.some((i) => i.startsWith('owner')));
      assert.ok(issues.some((i) => i.includes(TEST_CONFIG.projectFiles.envLocal)));
    });

    // Test Suite 11: System Regression Guard
    await runTest('System Regression Guard: ENHANCEMENT_FILES manifest completeness & agent roster', async () => {
      const pushRouteSrc = fs.readFileSync(
        path.join(process.cwd(), 'src/app/api/github/push-enhancements/route.ts'),
        'utf8'
      );
      const listMatch = pushRouteSrc.match(/const ENHANCEMENT_FILES = \[([\s\S]*?)\];/);
      assert.ok(listMatch, 'ENHANCEMENT_FILES array must exist in push-enhancements route');
      const listedFiles = Array.from(listMatch[1].matchAll(/'([^']+)'/g)).map((m) => m[1]);
      assert.ok(listedFiles.length > 50, 'ENHANCEMENT_FILES manifest must contain full project file list');
      for (const relFile of listedFiles) {
        assert.equal(
          fs.existsSync(path.join(process.cwd(), relFile)),
          true,
          `ENHANCEMENT_FILES contains missing local file: ${relFile}`
        );
      }

      assert.equal(DEFAULT_DEBATE_AGENTS.length, TEST_CONFIG.debateAgentsCount, `DEFAULT_DEBATE_AGENTS must include all ${TEST_CONFIG.debateAgentsCount} personas`);
      assert.ok(
        DEFAULT_DEBATE_AGENTS.some((a) => a.id === 'minimalist'),
        'DEFAULT_DEBATE_AGENTS must include minimalist persona'
      );
    });

    // Test Suite 12: Brain Timeout Expiry Guard & Dalek Brain Edge Cases
    await runTest('Brain Timeout Expiry Guard & Dalek Brain Edge Cases', async () => {
      let mutationEventCount = 0;
      const slowBrain = new Brain({
        mutationTimeout: TEST_CONFIG.mutationTimeoutMs,
        strategy: {
          name: 'slow-test-strategy',
          load: async () => null,
          save: async () => {
            await new Promise((resolve) => setTimeout(resolve, TEST_CONFIG.saveDelayMs));
          },
        },
      });
      await slowBrain.initialize();
      slowBrain.addEventListener('mutation', () => {
        mutationEventCount += 1;
      });
      const tx = new BrainTransaction().update('src/test.ts', 'export const x = 1;');
      await assert.rejects(() => slowBrain.execute(tx), /timed out|timeout/i);
      assert.equal(slowBrain.state, BrainState.ERROR, 'Brain must remain in ERROR after mutation timeout');
      assert.equal(mutationEventCount, 0, 'Timed-out Brain mutation must not emit commit event');

      const analyzeRaw = dalekBrainAnalyze(
        'File path:   src/lib/demo.ts   \n',
        'SOURCE:\nexport function demo(x: number): number {\n  return x + 1;\n}\n'
      );
      assert.ok(analyzeRaw, 'dalekBrainAnalyze must return JSON payload');
      const analyzeObj = JSON.parse(analyzeRaw);
      assert.ok(
        typeof analyzeObj.analysis === 'string' && analyzeObj.analysis.includes('Language: TypeScript'),
        'dalekBrainAnalyze must trim extracted file path before language detection'
      );

      const multiTurnReply = dalekBrainMultiTurn('system', [{ role: 'user', parts: [] }]);
      assert.equal(typeof multiTurnReply, 'string', 'dalekBrainMultiTurn must handle empty parts safely');
    });

    // Test Suite 13: Gemini Fallback Chain, Deprecated Model Filtering, Schema Translation, and Key Extraction
    await runTest('Gemini Fallback Chain, Deprecated Model Filtering, Schema Translation, and Key Extraction', async () => {
      const savedGeminiModel = process.env.GEMINI_MODEL;
      delete process.env.GEMINI_MODEL;
      try {
        const defaultChain = getGeminiModelChain();
        assert.deepEqual(
          defaultChain,
          TEST_CONFIG.defaultGeminiChain,
          'Default Gemini fallback chain must contain active free-tier models only'
        );

        const deprecatedFiltered = getGeminiModelChain('gemini-2.5-flash');
        assert.equal(
          deprecatedFiltered.includes('gemini-2.5-flash'),
          false,
          'Deprecated Gemini models must be rejected from fallback chain'
        );
        assert.deepEqual(deprecatedFiltered, TEST_CONFIG.defaultGeminiChain);

        const customFirst = getGeminiModelChain('gemini-3.5-flash-lite');
        assert.deepEqual(customFirst, ['gemini-3.5-flash-lite', 'gemini-4-hydrogen']);

        process.env.GEMINI_MODEL = 'gemini-1.5-pro';
        assert.equal(
          getGeminiModelChain().includes('gemini-1.5-pro'),
          false,
          'Deprecated GEMINI_MODEL env override must be ignored'
        );

        process.env.GEMINI_MODEL = 'gemini-3.5-flash-lite';
        const extracted = extractLlmKeys({ geminiModel: 'gemini-4-hydrogen' });
        assert.equal(extracted.geminiModel, 'gemini-4-hydrogen');
        const extractedFromEnv = extractLlmKeys({});
        assert.equal(extractedFromEnv.geminiModel, 'gemini-3.5-flash-lite');
      } finally {
        if (savedGeminiModel === undefined) delete process.env.GEMINI_MODEL;
        else process.env.GEMINI_MODEL = savedGeminiModel;
      }

      const translated = jsonSchemaToGeminiSchema({
        type: 'object',
        properties: {
          vote: { type: 'string', enum: ['approve', 'reject'] },
          confidence: { type: 'number' },
          files: { type: 'array', items: { type: 'string' } },
        },
        required: ['vote', 'confidence'],
      });
      assert.ok(translated, 'jsonSchemaToGeminiSchema must convert object schema');
      assert.equal(translated.type, Type.OBJECT);
      assert.equal(translated.properties?.vote.type, Type.STRING);
      assert.deepEqual(translated.properties?.vote.enum, ['approve', 'reject']);
      assert.equal(translated.properties?.confidence.type, Type.NUMBER);
      assert.equal(translated.properties?.files.type, Type.ARRAY);
      assert.equal(translated.properties?.files.items?.type, Type.STRING);
      assert.equal(
        jsonSchemaToGeminiSchema({ type: 'object', properties: {} }),
        undefined,
        'Empty OBJECT schema must return undefined for Gemini compatibility'
      );

      const emptyTurn = await callGeminiMultiTurnDetailed('system', [{ role: 'user', parts: [] }], 'dummy-key');
      assert.equal(emptyTurn.text, null);
      assert.ok(emptyTurn.errors.some((e) => e.includes('Empty multi-turn conversation')));

      // Placeholder Sentinel & NVIDIA Model Fallback Regressions
      for (const placeholderToken of TEST_CONFIG.placeholderTokens) {
        assert.equal(sanitizeGeminiApiKey(placeholderToken), '');
      }
      
      for (const invalidKey of TEST_CONFIG.invalidApiKeys) {
        assert.equal(sanitizeGeminiApiKey(invalidKey), '');
        assert.equal(sanitizeNvidiaApiKey(invalidKey), '');
      }

      assert.equal(sanitizeGeminiApiKey('AIzaSyExampleToken12345'), 'AIzaSyExampleToken12345');
      assert.equal(sanitizeNvidiaApiKey('valid-nvidia-key'), 'valid-nvidia-key');

      const savedPlaceholderEnv = {
        GEMINI_API_KEY: process.env.GEMINI_API_KEY,
        NVIDIA_API_KEY: process.env.NVIDIA_API_KEY,
        Z_AI_CONFIG: process.env.Z_AI_CONFIG,
        ZAI_CONFIG: process.env.ZAI_CONFIG,
      };
      process.env.GEMINI_API_KEY = TEST_CONFIG.placeholderTokens[1];
      delete process.env.NVIDIA_API_KEY;
      delete process.env.Z_AI_CONFIG;
      delete process.env.ZAI_CONFIG;
      try {
        const placeholderKeys = extractLlmKeys({});
        assert.equal(placeholderKeys.geminiApiKey, '', 'Placeholder GEMINI_API_KEY sentinel must resolve to empty string');
        const placeholderDetail = await callGeminiDetailed('sys', 'usr', TEST_CONFIG.placeholderTokens[1]);
        assert.equal(placeholderDetail.text, null);
        assert.equal(placeholderDetail.authError, undefined, 'Placeholder key must fail closed locally without making 401 network call');
        assert.ok(placeholderDetail.errors.some((e) => e.includes('No Gemini API key configured')));
      } finally {
        for (const [k, v] of Object.entries(savedPlaceholderEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }

      const nvChain = getNvidiaModelChain('nvidia/nemotron-3.5-bolt-e4b');
      assert.equal(nvChain[0], 'nvidia/nemotron-3.5-bolt-e4b');
      assert.ok(nvChain.includes(TEST_CONFIG.nvidiaFallbackModels[0]), 'NVIDIA model chain must include healthy fallback models');
    });

    // Test Suite 14: Surgical Patching, Trailing-Comma JSON Repair, Directive Sanitization & Tree Bounding Regressions
    await runTest('Surgical Patching, Trailing-Comma JSON Repair, Directive Sanitization & Tree Bounding Regressions', async () => {
      const thinkAndTrailingComma = [
        '<tool_call>Reasoning about AST...\nLet me emit JSON with a trailing comma.</arg_value>',
        '```json',
        '{',
        '  "analysis": "Cleaned loop",',
        '  "riskScore": 3,',
        '}',
        '```',
      ].join('\n');
      const parsedThink = parseLlmJsonResponse(thinkAndTrailingComma);
      assert.ok(parsedThink, 'parseLlmJsonResponse must strip  tags and repair trailing commas');
      assert.equal(parsedThink.analysis, 'Cleaned loop');
      assert.equal(parsedThink.riskScore, 3);

      const originalIndented = [
        'export function computeValue(n: number) {',
        '    const base = n * 2;',
        '    return base + 1;',
        '}',
        'export function helper() { return 0; }',
      ].join('\n');
      const trimmedMatchOk = applySurgicalPatches(originalIndented, [
        {
          searchBlock: '  const base = n * 2;\n  return base + 1;',
          replaceBlock: '    const base = n * 3;\n    return base + 2;',
        },
      ]);
      assert.equal(trimmedMatchOk.ok, true, 'Unique line-trimmed surgical patch must succeed despite indentation variance');
      assert.ok(trimmedMatchOk.patchedCode.includes('const base = n * 3;'));

      const duplicateTarget = [
        'function a() {\n  const x = 10;\n  return x;\n}',
        'function b() {\n  const x = 10;\n  return x;\n}',
      ].join('\n');
      const duplicateRejected = applySurgicalPatches(duplicateTarget, [
        {
          searchBlock: 'const x = 10;\nreturn x;',
          replaceBlock: 'const x = 20;\nreturn x;',
        },
      ]);
      assert.equal(duplicateRejected.ok, false, 'Ambiguous duplicate line-trimmed match must fail closed');

      const rawDirective =
        'Upgrade carefully.\n\nYour response MUST be in this exact JSON format:\n{"proposedCode": "COMPLETE FILE"}';
      const sanitized = sanitizeOperatorDirectiveForSurgicalMode(rawDirective);
      assert.equal(/proposedCode.*COMPLETE FILE/i.test(sanitized), false, 'Surgical sanitizer must remove full-rewrite proposedCode schema');
      assert.ok(sanitized.includes('[SURGICAL_PATCH_MODE OVERRIDE]'));

      const largeTree = Array.from({ length: 155 }, (_, i) => `src/file_${i}.ts`);
      const bounded = formatBoundedFileTree(largeTree, TEST_CONFIG.fileTreeBoundLimit);
      assert.ok(bounded.includes('35 additional repository files omitted'), 'Debate file tree must bound entries cleanly');

      const rawCodeReply =
        '<tool_call>comparing options\n```ts\nconst tiny = 1;\n```\n<tool_call>\nHere is the update:\n```ts\nexport function evolved() {\n  return 42;\n}\n```';
      const extractedCode = extractCodeBlock(rawCodeReply);
      assert.equal(extractedCode, 'export function evolved() {\n  return 42;\n}');
    });

    console.log('[V1 Audit Verify] All regression & adversarial test suites passed (100%).');
  } finally {
    for (const d of tmpRoots) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
}

runTests().catch((err) => {
  console.error('[V1 Audit Verify] FAILED:', err);
  process.exit(1);
});