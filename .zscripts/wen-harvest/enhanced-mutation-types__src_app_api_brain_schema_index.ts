// Core types for autonomous mutation pipeline system
export type MutationStatus = 'PENDING' | 'IN_PROGRESS' | 'APPLIED' | 'REJECTED' | 'ROLLED_BACK' | 'ARCHIVED'
export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL'
export type MutationOperation = 'INSPECT' | 'MUTATE' | 'REVIEW' | 'APPLY' | 'ROLLBACK'
export type PresetName = 'CONSERVATIVE' | 'MODERATE' | 'AGGRESSIVE'

// Core interfaces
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

export type PipelineEvent = {
  type: 'SESSION_STARTED' | 'SESSION_COMPLETED' | 'MUTATION_CREATED' | 'MUTATION_APPLIED' | 'MUTATION_REJECTED'
  data: unknown
  timestamp: Date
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

// Factory functions for creating validated payloads
export function createMutation(input: MutationFactoryInput): CreateMutationResult {
  const riskLevel = input.riskScore !== undefined 
    ? getRiskLevelFromScore(input.riskScore) 
    : 'MEDIUM'
  
  const payload: MutationPayload = {
    id: generateMutationId(),
    sessionId: input.sessionId,
    filePath: input.filePath,
    status: 'PENDING',
    riskScore: input.riskScore ?? 5,
    riskLevel,
    analysis: input.analysis ?? '',
    proposedCode: input.proposedCode,
    createdAt: new Date(),
    updatedAt: new Date(),
    originalCode: input.originalCode,
    dependencies: input.dependencies
  }
  
  return { success: true, payload }
}

export function createConservativeConfig(): PipelineConfig { 
  return { ...PRESET_CONFIGS.CONSERVATIVE } 
}

export function createModerateConfig(): PipelineConfig { 
  return { ...PRESET_CONFIGS.MODERATE } 
}

export function createAggressiveConfig(): PipelineConfig { 
  return { ...PRESET_CONFIGS.AGGRESSIVE } 
}

export function mergePipelineConfig(base: PipelineConfig, override: Partial<PipelineConfig>): PipelineConfig {
  return { ...base, ...override }
}

// Utility functions
export function getRiskLevelFromScore(score: number): RiskLevel {
  if (score <= 3) return 'LOW'
  if (score <= 5) return 'MEDIUM'
  if (score <= 7) return 'HIGH'
  return 'CRITICAL'
}

export function generateMutationId(): string {
  return `mut_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
}

export function validateMutationPayload(payload: MutationPayload): ValidationResult {
  const errors: string[] = []
  const warnings: string[] = []
  
  if (!payload.id) errors.push('Missing required field: id')
  if (!payload.sessionId) errors.push('Missing required field: sessionId')
  if (!payload.filePath) errors.push('Missing required field: filePath')
  if (!payload.proposedCode) errors.push('Missing required field: proposedCode')
  
  if (payload.riskScore < 0 || payload.riskScore > 10) {
    warnings.push('Risk score should be between 0 and 10')
  }
  
  return {
    isValid: errors.length === 0,
    errors,
    warnings
  }
}

export function createMutationWithValidation(input: MutationFactoryInput): CreateMutationResult {
  const mutation = createMutation(input)
  
  if (!mutation.success) {
    return mutation
  }
  
  const validation = validateMutationPayload(mutation.payload)
  
  if (!validation.isValid) {
    return {
      success: false,
      error: `Validation failed: ${validation.errors.join(', ')}`
    }
  }
  
  return {
    success: true,
    payload: {
      ...mutation.payload,
      validation
    }
  }
}