/** Types for autonomous mutation pipeline system */
// Pattern inspired by LOOP project architecture
export type MutationStatus = 'PENDING' | 'IN_PROGRESS' | 'APPLIED' | 'REJECTED' | 'ROLLED_BACK' | 'ARCHIVED'

export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL'

export interface MutationPayloadBase {
  id: string
  sessionId: string
  filePath: string
  status: MutationStatus
  riskScore: number
  riskLevel: RiskLevel
  analysis: string
  proposedCode: string
  createdAt: Date
  updatedAt: Date
}

export interface MutationPayload extends MutationPayloadBase {
  originalCode?: string
  appliedCode?: string
  errors?: string[]
  warnings?: string[]
  metrics?: HealthMetrics
  dependencies?: string[]
  validation?: ValidationResult
  [key: string]: unknown
}

export interface DiscriminatedMutation {
  _type: 'MUTATION'
  payload: MutationPayload
}

export interface HealthMetrics {
  structuralChange: number
  semanticSaturation: number
  velocity: number
  identityPreservation: number
  capabilityAlignment: number
  crossFileImpact: number
  timestamp: Date
  confidenceScore?: number
}

export interface ValidationResult {
  isValid: boolean
  errors: string[]
  warnings: string[]
  schemaVersion?: string
}

export interface PipelineConfig {
  maxConcurrency: number
  timeoutMs: number
  retryAttempts: number
  enableValidation: boolean
  riskThreshold: number
  allowedExtensions: string[]
  excludedPaths: string[]
}

export interface BoundedConcurrencyState {
  activeCount: number
  pendingCount: number
  maxConcurrency: number
  queue: string[]
}

export interface TelemetryEvent {
  type: 'MUTATION_ATTEMPT' | 'MUTATION_SUCCESS' | 'MUTATION_FAILURE' | 'PIPELINE_START' | 'PIPELINE_COMPLETE'
  payload: MutationPayload | PipelineStats
  timestamp: Date
  traceId?: string
  sessionId?: string
}

export interface PipelineStats {
  totalMutations: number
  successfulMutations: number
  failedMutations: number
  avgRiskScore: number
  avgVelocity: number
  timeElapsedMs: number
}

export interface AuditTrailEntry {
  mutationId: string
  action: 'CREATE' | 'UPDATE' | 'REVERT' | 'DELETE'
  timestamp: Date
  userId?: string
  reason?: string
  changes?: Record<string, unknown>
}

export type MutationRecord = MutationPayload & {
  auditTrail: AuditTrailEntry[]
  lineage?: string[]
}

// Zod schemas for runtime validation
// Inspired by Microsoft/AI-For-Beginners validation patterns
export interface SchemaValidation {
  MutationPayloadSchema: unknown
  HealthMetricsSchema: unknown
  PipelineConfigSchema: unknown
}

// Utility types for pipeline operations
export type MutationOperation = 'INSPECT' | 'MUTATE' | 'REVIEW' | 'APPLY' | 'ROLLBACK'

export interface SessionContext {
  sessionId: string
  config: PipelineConfig
  startTime: Date
  currentOperation?: MutationOperation
  state: BoundedConcurrencyState
}

export interface MutationOutcome {
  success: boolean
  mutation?: MutationPayload
  error?: Error
  metrics?: HealthMetrics
  validation?: ValidationResult
}

// Batch processing types inspired by LOOP v2
export interface BatchJob {
  jobId: string
  mutations: MutationPayload[]
  status: 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED'
  createdAt: Date
  completedAt?: Date
  result?: BatchResult
}

export interface BatchResult {
  totalJobs: number
  successfulJobs: number
  failedJobs: number
  results: MutationOutcome[]
  metrics: PipelineStats
}

// Type guards for runtime safety
export function isMutationPayload(value: unknown): value is MutationPayload {
  return typeof value === 'object' && value !== null && 'id' in value && 'sessionId' in value
}

export function isHealthMetrics(value: unknown): value is HealthMetrics {
  return typeof value === 'object' && value !== null && 'structuralChange' in value
}

export function isPipelineConfig(value: unknown): value is PipelineConfig {
  return typeof value === 'object' && value !== null && 'maxConcurrency' in value
}

export function isRiskLevel(value: string): boolean {
  return ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(value.toUpperCase())
}

// Factory types for creating validated payloads
export interface MutationFactoryInput {
  sessionId: string
  filePath: string
  proposedCode: string
  analysis?: string
  riskScore?: number
  originalCode?: string
  dependencies?: string[]
}

export type CreateMutationResult = { success: true; payload: MutationPayload } | { success: false; error: string }

// Event types for pipeline telemetry
export type PipelineEvent = {
  type: 'SESSION_STARTED' | 'SESSION_COMPLETED' | 'MUTATION_CREATED' | 'MUTATION_APPLIED' | 'MUTATION_REJECTED'
  data: unknown
  timestamp: Date
}

// Configuration presets
type PresetName = 'CONSERVATIVE' | 'MODERATE' | 'AGGRESSIVE'

export const PRESET_CONFIGS: Record<PresetName, PipelineConfig> = {
  CONSERVATIVE: {
    maxConcurrency: 1,
    timeoutMs: 30000,
    retryAttempts: 3,
    enableValidation: true,
    riskThreshold: 3,
    allowedExtensions: ['.ts', '.tsx', '.js', '.jsx', '.json'],
    excludedPaths: ['node_modules', '.next', 'dist', 'build']
  },
  MODERATE: {
    maxConcurrency: 3,
    timeoutMs: 60000,
    retryAttempts: 2,
    enableValidation: true,
    riskThreshold: 5,
    allowedExtensions: ['.ts', '.tsx', '.js', '.jsx', '.json', '.css', '.md'],
    excludedPaths: ['node_modules', '.next', 'dist', 'build']
  },
  AGGRESSIVE: {
    maxConcurrency: 5,
    timeoutMs: 120000,
    retryAttempts: 1,
    enableValidation: false,
    riskThreshold: 8,
    allowedExtensions: ['.*'],
    excludedPaths: ['node_modules']
  }
}

// Helper functions for creating validated configurations
export function createConservativeConfig(): PipelineConfig { return { ...PRESET_CONFIGS.CONSERVATIVE } }
export function createModerateConfig(): PipelineConfig { return { ...PRESET_CONFIGS.MODERATE } }
export function createAggressiveConfig(): PipelineConfig { return { ...PRESET_CONFIGS.AGGRESSIVE } }

export function mergePipelineConfig(base: PipelineConfig, override: Partial<PipelineConfig>): PipelineConfig {
  return { ...base, ...override }
}