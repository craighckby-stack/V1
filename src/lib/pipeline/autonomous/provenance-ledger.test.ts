import { describe, expect, test } from "bun:test";
import { appendProvenanceEvent, hashProvenanceText, listProvenanceEvents, recordProvenanceEvent } from "./provenance-ledger";

describe("provenance ledger", () => {
  test("hashes content with SHA-256 and treats empty content as absent", () => {
    expect(hashProvenanceText("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(hashProvenanceText("")).toBeNull();
    expect(hashProvenanceText(null)).toBeNull();
  });

  test("rejects an unapproved role before attempting a database write", async () => {
    const saved = await recordProvenanceEvent({
      actorType: "loop", actorId: "test", actorDisplay: "Test",
      role: "invented-role", activity: "test_event",
      summary: "This event must be rejected.",
    });
    expect(saved).toBe(false);
  });

  test("appends an idempotent event, redacts credentials and filters by task", async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const taskId = `provenance-test-${suffix}`;
    const dedupeKey = `provenance-test:${suffix}`;
    const token = "ghp_123456789012345678901234567890123456";
    const event = {
      actorType: "human" as const, actorId: "test-operator", actorDisplay: "Provenance test",
      role: "direction", activity: "direction_recorded", taskId,
      summary: `Test record containing ${token}`,
      verificationStatus: "not_applicable" as const, dedupeKey,
      metadata: { safeLabel: "kept", apiKey: "must-not-be-stored", prompt: "must-not-be-stored" },
    };
    expect(await recordProvenanceEvent(event)).toBe(true);
    expect(await recordProvenanceEvent(event)).toBe(false);
    const result = await listProvenanceEvents({ take: 10, taskId });
    expect(result.available).toBe(true);
    expect(result.events.length).toBe(1);
    expect(result.events[0].summary).toContain("[REDACTED_TOKEN]");
    expect(result.events[0].summary).not.toContain(token);
    const metadata = JSON.parse(result.events[0].metadataJson) as Record<string, unknown>;
    expect(metadata.safeLabel).toBe("kept");
    expect(metadata.apiKey).toBeUndefined();
    expect(metadata.prompt).toBeUndefined();
    expect(result.events[0].dedupeKey).toBe(dedupeKey);
  });

  test("appendProvenanceEvent discriminates duplicate keys from write faults (status-code contract)", async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const base = {
      actorType: "human" as const, actorId: "test-operator", actorDisplay: "Provenance test",
      role: "direction", activity: "direction_recorded",
      summary: "Discriminated write-result test",
      verificationStatus: "not_applicable" as const,
      dedupeKey: `provenance-test:discriminated:${suffix}`,
    };
    // First append succeeds.
    const first = await appendProvenanceEvent(base);
    expect(first.ok).toBe(true);
    // Re-append with the SAME dedupeKey must report "duplicate" — the
    // HTTP layer answers 409 for this, never 500, and the warn-once
    // ledger-failure log must NOT fire for an idempotency hit.
    const second = await appendProvenanceEvent(base);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.reason).toBe("duplicate");
      expect(typeof second.detail).toBe("string");
    }
    // Validation refusals must report "invalid" (HTTP 400), not a generic
    // boolean collapse.
    const invalid = await appendProvenanceEvent({ ...base, role: "not-a-real-role", dedupeKey: undefined });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.reason).toBe("invalid");
    // The boolean wrapper keeps the fail-soft pipeline contract.
    expect(await recordProvenanceEvent(base)).toBe(false);
  });
});
