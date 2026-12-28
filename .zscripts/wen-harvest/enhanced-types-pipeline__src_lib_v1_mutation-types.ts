/**
 * types.ts — Core type definitions for the autonomous mutation pipeline
 * Integrates bounded concurrency, discriminated unions, and telemetry hooks
 */

/**
 * Branded type pattern for runtime type safety
 * Prevents accidental mixing of similar primitive types
 */
export type Brand<T, B extends string> = T & { readonly __brand: B };
export type SessionId = Brand<string, 'SessionId'>;
export type FileId = Brand<string, 'FileId'>;
export type RiskScore = Brand<number, 'RiskScore'>;

/**
 * Discriminated union for mutation payload status
 * Enables exhaustive type checking in reducers and handlers
 */
export type MutationStatus = 'pending' | 'applied' | 'rejected' | 'in_progress' | 'rolled_back';

/**
 * Extended metadata for mutation telemetry
 */
export interface MutationMetadata {
  timestamp: number;
  author?: string;
  sourceRepository?: string;
  changeType: 'refactor' | 'feature' | 'fix' | 'optimization' | 'security';
  complexity: number;
  linesAdded: number;
  linesRemoved: number;
  testCoverage?: number;
  circuitBreaker?: CircuitBreakerState;
}

/**
 * New file definition for atomic file creation
 */
export interface NewFile {
  path: string;
  content: string;
  language?: string;
}

/**
 * Core mutation payload with bounded extensibility
 * Index signature allows plugin extensions while maintaining type safety
 */
export type MutationPayloadExtensions = Record<string, unknown>;
export interface MutationPayload {
  sessionId: SessionId;
  filePath: string;
  fileId: FileId;
  status: MutationStatus;
  riskScore: RiskScore;
  analysis: string;
  proposedCode: string;
  affectedFiles: string[];
  newFiles: NewFile[];
  metadata?: MutationMetadata;
  [key: string]: unknown;
}

/**
 * Health metrics for pipeline observability
 * Modeled after Prometheus/Grafana metrics from Distributed-Cron-Go
 */
export interface HealthMetrics {
  structuralChange: number;
  semanticSaturation: number;
  velocity: number;
  identityPreservation: number;
  capabilityAlignment: number;
  crossFileImpact: number;
  errorRate?: number;
  throughput?: number;
  latencyP95?: number;
}

/**
 * Circuit breaker state for bounded concurrency
 * Prevents runaway resource consumption
 */
export interface CircuitBreakerState {
  isOpen: boolean;
  failureCount: number;
  lastFailureTime?: number;
  threshold: number;
  timeout: number;
}

/**
 * Telemetry event for mutation pipeline observability
 */
export interface MutationTelemetryEvent {
  sessionId: SessionId;
  eventType: 'mutation_started' | 'mutation_applied' | 'mutation_rejected' | 'mutation_rolled_back' | 'circuit_opened' | 'circuit_closed';
  timestamp: number;
  payload?: Partial<MutationPayload>;
  metrics?: Partial<HealthMetrics>;
  error?: string;
}

/**
 * Bounded concurrency configuration
 * Limits parallel mutation operations to prevent resource exhaustion
 */
export interface ConcurrencyConfig {
  maxConcurrentMutations: number;
  maxConcurrentFileWrites: number;
  semaphoreTimeout: number;
  retryAttempts: number;
  retryDelay: number;
}

/**
 * Mutation result with outcome details
 */
export interface MutationResult {
  success: boolean;
  payload: MutationPayload;
  appliedChanges: AppliedChange[];
  errors?: string[];
  rollbackPlan?: RollbackPlan;
}

/**
 * Applied change tracking
 */
export interface AppliedChange {
  type: 'file_modified' | 'file_created' | 'file_deleted' | 'dependency_added' | 'dependency_removed';
  path: string;
  previousHash?: string;
  newHash?: string;
  timestamp: number;
}

/**
 * Rollback plan for failed mutations
 */
export interface RollbackPlan {
  steps: RollbackStep[];
  canExecute: boolean;
  estimatedTime: number;
}

export interface RollbackStep {
  action: 'restore_file' | 'delete_file' | 'revert_commit';
  path: string;
  backup?: string;
}

/**
 * Pipeline configuration with feature flags
 */
export interface PipelineConfig {
  enabled: boolean;
  autoApproveLowRisk: boolean;
  maxRiskThreshold: number;
  requireTests: boolean;
  telemetryEnabled: boolean;
  circuitBreaker: CircuitBreakerState;
  concurrency: ConcurrencyConfig;
}

/**
 * Session state for mutation tracking
 */
export interface MutationSessionState {
  sessionId: SessionId;
  status: 'active' | 'completed' | 'failed' | 'cancelled';
  payloads: MutationPayload[];
  results: MutationResult[];
  health: HealthMetrics;
  config: PipelineConfig;
  startTime: number;
  endTime?: number;
}

/**
 * Type guard utility
 */
export function assert<T>(value: unknown, pred: (v: unknown) => value is T): asserts value is T {
  if (!pred(value)) {
    throw new Error(`Type assertion failed`);
  }
}

/**
 * Type guard for MutationPayload
 */
export function isMutationPayload(value: unknown): value is MutationPayload {
  return (
    typeof value === 'object' &&
    value !== null &&
    'sessionId' in value &&
    'filePath' in value &&
    'status' in value &&
    'riskScore' in value
  );
}

/**
 * Type guard for HealthMetrics
 */
export function isHealthMetrics(value: unknown): value is HealthMetrics {
  return (
    typeof value === 'object' &&
    value !== null &&
    'structuralChange' in value &&
    'semanticSaturation' in value &&
    'velocity' in value
  );
}

/**
 * Utility type for partial updates
 */
export type PartialMutationPayload = Partial<Omit<MutationPayload, 'sessionId' | 'filePath' | 'fileId'>> & Required<Pick<MutationPayload, 'sessionId' | 'filePath' | 'fileId'>>;

/**
 * Result type for mutation operations
 */
export type MutationOperationResult<T> = 
  | { success: true; data: T }
  | { success: false; error: string; code?: number };

/**
 * Bounded semaphore for concurrency control
 */
export interface BoundedSemaphore {
  acquire(): Promise<void>;
  release(): void;
  tryAcquire(): boolean;
  getAvailablePermits(): number;
  destroy(): void;
}

/**
 * Mutation pipeline event emitter interface
 */
export interface MutationEventEmitter {
  on(event: MutationTelemetryEvent['eventType'], listener: (event: MutationTelemetryEvent) => void): void;
  off(event: MutationTelemetryEvent['eventType'], listener: (event: MutationTelemetryEvent) => void): void;
  emit(event: MutationTelemetryEvent): void;
  removeAllListeners(): void;
}