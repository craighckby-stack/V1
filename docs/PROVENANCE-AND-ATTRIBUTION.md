# LOOP Provenance & Attribution

**Status:** Implemented foundation and runtime integration on `provenance-attribution-foundation`; validation/deployment pending  
**Project:** LOOP — `craighckby-stack/V1`  
**Project originator and human direction:** `craighckby-stack`  
**Purpose:** Preserve an honest, inspectable record of how LOOP was conceived, built, assisted, extended and independently verified.

## Attribution statement

LOOP is a human-directed, AI-assisted software project. The project originator provides the direction, goals, architecture decisions, operation and acceptance of changes. Large language models and other AI systems have contributed reasoning, designs, explanations and code during development. Open-source projects and their maintainers contribute the libraries, tools and ideas on which LOOP depends. LOOP itself contributes only where its own recorded actions and evidence demonstrate that it generated, tested and successfully adopted a change.

This is collaborative provenance, not a claim that any one participant created the entire system alone.

## Rules that must remain true

1. **Never invent attribution.** Missing provider, model, author, source or date values stay unknown; do not infer them from a commit message.
2. **Separate suggestion from implementation.** An LLM proposing code is not proof that it authored the final committed implementation.
3. **Separate implementation from verification.** A LOOP-generated proposal is not a LOOP-developed capability until the project records the test result and accepted commit.
4. **Keep human direction visible.** Goals, constraints, architecture decisions, approvals and operator interventions must remain attributable to the human project originator.
5. **Credit external work.** Record upstream repositories, packages, papers, websites and licences when they materially contribute to an adopted capability.
6. **Preserve history.** Provenance events are append-only. Corrections are new events that supersede or annotate earlier records; they do not silently rewrite history. *Bounded-retention exception (operator amendment, 2026-12-04):* the per-LLM-call telemetry events (`llm_response_received`, `llm_call_failed`) are observability, not attribution evidence, and may be pruned after 7 days by the operator retention policy (`pruneProvenanceHighVolumeEvents`, run from the loop's cycle cadence). Every attribution-bearing event — human direction, LOOP mutations and verdicts, external-AI contributions, open-source adoptions, commits and rollbacks — is retained indefinitely under the append-only rule.
7. **Evidence before claims.** Public summaries may claim only what the ledger can substantiate.
8. **No false independence.** A result produced with external model assistance must not be labelled independently developed by LOOP. Use terms such as `AI-assisted`, `LOOP-generated`, `LOOP-tested` and `LOOP-verified` precisely.
9. **Keep attribution separate from licensing.** This ledger records provenance; it does not grant rights, replace third-party licence notices, or change the repository's licence.
10. **Do not weaken the existing mutation gates.** Provenance recording is observational. It must not grant authority to mutate protected files, skip verification or override hot-swap rollback.

## Contribution actors

| Actor type | Meaning |
|---|---|
| `human` | Human direction, architecture, requirements, review, operation or approval |
| `external_ai` | An external LLM or AI tool; provider/model must be recorded when known |
| `loop` | LOOP-generated research, proposals, code or experiments |
| `open_source` | An upstream project, package, paper or contributor |
| `platform` | Runtime, hosting, CI or infrastructure action outside LOOP's own process |
| `unknown` | Evidence does not establish the actor |

Actor type and contribution role are separate. Roles include `direction`, `architecture`, `design`, `prompting`, `code_generation`, `review`, `testing`, `verification`, `research`, `integration`, `operation` and `maintenance`.

## Event record contract

The runtime ledger should use one append-only event per contribution or material provenance transition. Recommended fields:

- `id`: stable unique event ID.
- `occurredAt`: event timestamp in UTC.
- `actorType` and `actorId`: e.g. `external_ai` + provider identifier, or `human` + `craighckby-stack`.
- `actorDisplay`: display label captured at event time.
- `role`: contribution role from the controlled vocabulary.
- `activity`: what happened, e.g. `proposal_created`, `code_written`, `reviewed`, `test_passed`, `hot_swap_accepted`, `rollback`, `source_adopted`.
- `taskId`: research/task/cycle identifier when available.
- `artifactPath`: file, module, document or capability affected.
- `repository`, `branch`, `commitSha`: source-control evidence when available.
- `provider`, `model`, `sessionRef`: external AI details when known; never fabricate missing values.
- `sourceUrl`, `sourceTitle`, `sourceVersion`, `sourceLicence`: external source metadata when relevant.
- `inputHash`, `outputHash`, `evidenceHash`: hashes linking artefacts without requiring full prompt or response storage.
- `verificationStatus`: `unverified`, `tested`, `verified`, `rejected`, `rolled_back` or `not_applicable`.
- `summary`: concise factual description.
- `supersedesEventId`: optional link for corrections or replacement evidence.
- `metadataJson`: bounded structured details, never credentials or session cookies.

The ledger should record enough evidence to support attribution without copying secrets, access tokens, browser storage state or provider credentials.

## Required event lifecycle

For a LOOP research or self-improvement task, the expected provenance chain is:

1. Human-originated goal or LOOP-generated research question is recorded.
2. Each external source/provider consulted is recorded separately.
3. Each material proposal is linked to its provider/model or marked unknown.
4. LOOP's synthesis is recorded as a distinct contribution, not attributed to the external provider.
5. The candidate code or capability is linked to its source task and relevant evidence.
6. Existing tests, debate gates, typechecks and sandbox checks are recorded as verification evidence.
7. A successful hot-swap and commit are recorded as `loop` implementation/acceptance events.
8. A failed candidate is recorded as rejected or rolled back; it must never appear as an adopted capability.
9. Any later human edit or external contribution is recorded as a separate event.

## Existing V1 foundation

V1 already contains useful provenance components:

- `GET /api/provenance?file=<path>` joins Git history, mutation-corpus attempts, postmortems and pipeline runs into a per-file timeline.
- `provenance-digest.ts` supplies per-file history to LOOP's enhancement prompts.
- `mutation-corpus.ts` records mutation attempts, gate outcomes, source hashes, transform summaries and lessons injected.
- `git-log.ts` classifies existing commits as operator or LOOP based on commit-message conventions.
- Postmortems and lessons preserve failure and learning history.

These are valuable but are not yet a complete collaboration ledger. In particular, the current per-file actor classification cannot reliably identify which external provider/model contributed to a particular proposal, and it does not represent the full human/AI/open-source development history.

## Implementation phases

### Phase 1 — durable ledger

- Add a dedicated append-only provenance-event model.
- Add a small server-side writer with validated actor, role, activity and verification values.
- Add a read-only API for filtering by task, actor, provider, artifact and date.
- Add indexes for the main query paths.
- Protect the ledger model, writer and integrity checks from LOOP self-mutation.
- Add automated tests for hashing, validation, idempotency, credential redaction and task filtering.

### Phase 2 — connect existing pipelines

- Record provider/model identity at the actual LLM call boundary, not by guessing later.
- Link provider calls to task IDs, mutation attempts, generated artefact hashes and final commits.
- Record successful verification, hot-swap acceptance, rejection and rollback as distinct events.
- Extend the current per-file provenance timeline to display these events without duplicating existing records.

### Phase 3 — historical attribution

- Add an initial project-origin event describing the human direction and AI-assisted development history.
- Backfill only what can be established from Git history, existing worklogs, postmortems and source references.
- Mark uncertain historical actors as `unknown`; do not retroactively claim a specific model wrote code without evidence.

### Phase 4 — public attribution report

- Generate a human-readable `CREDITS.md` and machine-readable export from verified ledger entries.
- Credit the human project originator, named AI providers/models where evidenced, upstream projects and LOOP's own verified work.
- Preserve required third-party notices and licence texts.
- Distinguish contributions, tools used, inspiration and independent verification.

## Public wording

Use this as the initial project description, subject to correction as historical evidence is collected:

> LOOP is a human-directed, AI-assisted autonomous software-development project. Its development has involved substantial contributions from large language models, open-source software and its human project originator, who provides the direction, architecture decisions, integration and operation. LOOP is being developed to acquire and verify increasingly capable internal methods of research, reasoning and self-improvement. Its provenance record distinguishes external assistance from work generated and verified by LOOP itself.

## Acceptance criteria

The provenance system is not complete until:

- A reader can trace a material change from its initiating goal through external contributions, LOOP synthesis, verification and final commit.
- Provider/model attribution is based on recorded call metadata, not assumptions.
- Failed and rolled-back mutations remain visible but are never counted as adopted improvements.
- Human, external AI, open-source and LOOP contributions are separately queryable.
- Corrections preserve the original record and add an explicit superseding event.
- A generated credits report can be regenerated from the ledger and its claims can be traced to evidence.
- Existing mutation gates, hot-swap behavior and rollback semantics remain unchanged.


## Implementation state — merged to main

The provenance foundation has been merged into `main` (PR #2). The merge adds
the following runtime foundation:

- `ProvenanceEvent` is an additive Prisma model with actor, role, activity,
  provider/model, artifact, source, hashes, verification status and bounded
  metadata fields.
- `provenance-ledger.ts` is the protected server-side append/read module.
  It exposes no update or delete operation and fails soft if the generated
  Prisma client or database table is not ready.
- `GET /api/provenance-ledger` is a read-only, bounded query surface.
- The central `llmComplete` wrapper records the provider/model that actually
  returned a response (or a failed provider-chain attempt), prompt and
  response hashes, latency, attempts and fallback metadata. It does not store
  raw prompt or response content and does not delay the LLM result.
- The mutation corpus records LOOP's gate verdict as a separate contribution
  event. A passing gate is labelled `tested`, not `verified`, because this
  event alone does not prove the final commit was pushed.
- The Prisma model, ledger writer and read API have been added to the
  corresponding self-mutation protection lists.

### Deployment and remaining work

The implementation is merged to `main`, but it has not yet been activated in
the running deployment. No production database migration, Prisma client
generation on the host, process restart or worker restart has been performed
from this change. The deployment must run the repository's normal Prisma
client generation and additive schema push, then restart the relevant
server/worker processes. Until that happens, the old generated client may not
expose the delegate and the ledger reports itself unavailable rather than
breaking LOOP.

The merged implementation records external API LLM calls with task,
artifact and purpose correlation; external siphon sources and LOOP's
concept-level synthesis; mutation gate verdicts and adoption; schema gate
rejections and acceptance; and local versus confirmed pushed commits. The
authenticated POST endpoint records human direction, requirements, decisions,
approvals, reviews, tests, source recommendations and operations. Historical
project-level attribution can be seeded with `bun run provenance:seed`; Git commit
history can be backfilled with `bun run provenance:backfill-git` (non-loop authors
remain `unknown` unless `LOOP_OPERATOR_GIT_AUTHOR` is configured).
individual historical provider/model-to-file attribution remains unknown
unless supported by records. The query API supports task, activity, commit,
provider, actor, artifact and date filters. `bun run provenance:export`
generates `docs/GENERATED-CREDITS.md` from the recorded events. Historical Git
records retain their original author date separately from the ingestion time.

The writer is append-only through the application interface; this version is not a cryptographically tamper-evident database chain. A database administrator can still alter or delete rows directly. Idempotency keys prevent duplicate event insertion but do not provide immutability. Do not describe this version as immutable or tamper-proof. A later integrity layer can add canonical event hashes, chain verification and externally anchored checkpoints.

The focused GitHub Actions validation passed before merge: Prisma schema
validation, Prisma client generation, isolated SQLite schema push, TypeScript
typecheck and the provenance/schema-gate tests. The full repository suite has
not been rerun after the CI workflow was narrowed to those focused tests.

No existing hot-swap, rollback, mutation gate or verifier behavior has been
changed.


### Additional implementation details

- Human events are accepted only by authenticated `POST /api/provenance-ledger`; the global API middleware requires the existing `x-loop-key`. Actor identity is assigned server-side and callers cannot label themselves as LOOP or an external provider.
- LLM call records carry optional `taskId`, `artifactPath` and `purpose` fields. Provider identification uses the actual response model prefix when supplied; failed multi-provider cascades are recorded as `provider-chain`, not falsely attributed to the last fallback.
- External siphon studies create source-attribution and LOOP-synthesis events linked by one study ID. Source code is not copied into provenance metadata.
- Mutation records distinguish a gate-passed candidate, a local commit, and a confirmed pushed commit. A local commit without a confirmed push is not represented as remotely published.
- Event metadata is scalar-only, size-bounded and filters common secret/prompt/response key names. It is not a substitute for a full secret-scanning review.
- `dedupeKey` is unique when supplied. Duplicate inserts are rejected; the original event is never updated.
- Historical bootstrap is idempotent and deliberately records only project-level human origin and historical AI assistance; it does not invent specific provider/model credits.
