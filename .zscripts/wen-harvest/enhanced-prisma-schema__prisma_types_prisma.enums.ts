generator client {
  provider = "prisma-client-js"
  previewFeatures = ["orderByRelation", "filterJson", "multiSelect"]
}

datasource db {
  provider = "sqlite"
  url      = env("DATABASE_URL")
}

/// Represents an autonomous mutation session in the evolution pipeline
model Session {
  id                String            @id @default(cuid())
  branch            String            @default("ALPHA")
  status            SessionStatus     @default(ACTIVE)
  startedAt         DateTime          @default(now())
  updatedAt         DateTime          @updatedAt
  mutationsApplied  Int               @default(0)
  mutationsRejected Int               @default(0)
  evolutionCycle    Int               @default(0)
  overallHealth     HealthStatus      @default(HEALTHY)
  mutations         MutationHistory[]
  rejections        RejectionRecord[]
  healthChecks      HealthSnapshot[]
  createdAt         DateTime          @default(now())
  updatedAtAt       DateTime          @updatedAt

  @@index([status])
  @@index([branch])
  @@index([startedAt])
  @@index([overallHealth])
  @@index([mutationsApplied, mutationsRejected])
  @@index([evolutionCycle])
}

/// Tracks the history of each mutation attempt
model MutationHistory {
  id            String         @id @default(cuid())
  sessionId     String
  session       Session        @relation(fields: [sessionId], references: [id], onDelete: Cascade)
  filePath      String
  fileSha       String         @default("")
  originalCode  String         @default("")
  proposedCode  String         @default("")
  analysis      String         @default("")
  riskScore     Int            @default(5)
  affectedFiles Json           @default("{}")
  status        MutationStatus @default(PENDING)
  commitSha     String         @default("")
  provider      String         @default("")
  debateResult  Json           @default("{}")
  impactResult  Json           @default("{}")
  errorMessage  String         @default("")
  createdAt     DateTime       @default(now())

  @@index([sessionId])
  @@index([status])
  @@index([filePath])
  @@index([createdAt])
  @@index([commitSha])
  @@index([riskScore])
  @@index([provider])
  @@unique([sessionId, filePath, createdAt])
}

/// Records rejected mutations with detailed analysis
model RejectionRecord {
  id           String   @id @default(cuid())
  sessionId    String
  session      Session  @relation(fields: [sessionId], references: [id], onDelete: Cascade)
  filePath     String
  reason       String   @default("")
  analysis     String   @default("")
  riskScore    Int      @default(5)
  patternTags  Json     @default("{}")
  createdAt    DateTime @default(now())

  @@index([sessionId])
  @@index([filePath])
  @@index([createdAt])
  @@index([riskScore])
}

/// Captures health snapshots of the mutation session
model HealthSnapshot {
  id                   String   @id @default(cuid())
  sessionId            String
  session              Session  @relation(fields: [sessionId], references: [id], onDelete: Cascade)
  structuralChange     Float    @default(0)
  semanticSaturation   Float    @default(0)
  velocity             Float    @default(0)
  identityPreservation Float    @default(1)
  capabilityAlignment  Float    @default(0)
  crossFileImpact      Float    @default(0)
  overallHealth        HealthStatus @default(HEALTHY)
  createdAt            DateTime @default(now())

  @@index([sessionId])
  @@index([createdAt])
  @@index([overallHealth])
  @@index([velocity])
  @@index([identityPreservation])
}

/// Enum for session lifecycle states
enum SessionStatus {
  ACTIVE
  PAUSED
  COMPLETED
  FAILED
  CANCELLED
}

/// Enum for mutation processing states
enum MutationStatus {
  PENDING
  APPLIED
  REJECTED
  FAILED
  SKIPPED
}

/// Enum for health assessment states
enum HealthStatus {
  HEALTHY
  WARNING
  CRITICAL
  DEGRADED
}