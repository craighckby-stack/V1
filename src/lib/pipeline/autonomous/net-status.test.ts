import { describe, test, expect, beforeEach } from "bun:test";
import {
  isNetworkErrorText,
  noteNetworkFailure,
  noteNetworkSuccess,
  getNetStatus,
  isOffline,
  nextProbeDue,
  isProbeDueAndOffline,
  recordProbeResult,
  noteSuppressedPushFailure,
  type NetStatusSnapshot,
} from "./net-status";

describe("net-status module", () => {
  beforeEach(() => {
    // Reset state by sending success and resetting failures if needed
    // or triggering recovery to a clean ONLINE state.
    noteNetworkSuccess("test-cleanup");
  });

  test("isNetworkErrorText identifies network errors correctly", () => {
    expect(isNetworkErrorText("Could not resolve host example.com")).toBe(true);
    expect(isNetworkErrorText("ENOTFOUND")).toBe(true);
    expect(isNetworkErrorText("fetch failed due to timeout")).toBe(true);
    expect(isNetworkErrorText("HTTP 401 Unauthorized")).toBe(false);
    expect(isNetworkErrorText(null)).toBe(false);
    expect(isNetworkErrorText(undefined)).toBe(false);
  });

  test("noteNetworkFailure transitions to offline after OFFLINE_THRESHOLD (3) failures", () => {
    const res1 = noteNetworkFailure("test", "ENOTFOUND");
    expect(res1.wentOffline).toBe(false);
    expect(isOffline()).toBe(false);

    const res2 = noteNetworkFailure("test", "ENOTFOUND");
    expect(res2.wentOffline).toBe(false);
    expect(isOffline()).toBe(false);

    const res3 = noteNetworkFailure("test", "ENOTFOUND");
    expect(res3.wentOffline).toBe(true);
    expect(isOffline()).toBe(true);

    const status: NetStatusSnapshot = getNetStatus();
    expect(status.offline).toBe(true);
    expect(status.consecutiveFailures).toBe(3);
    expect(status.lastSource).toBe("test");
  });

  test("noteNetworkSuccess clears offline state and resets consecutive failures", () => {
    noteNetworkFailure("test", "ENOTFOUND");
    noteNetworkFailure("test", "ENOTFOUND");
    noteNetworkFailure("test", "ENOTFOUND");
    expect(isOffline()).toBe(true);

    const recovery = noteNetworkSuccess("test-success");
    expect(recovery.recovered).toBe(true);
    expect(isOffline()).toBe(false);

    const status: NetStatusSnapshot = getNetStatus();
    expect(status.offline).toBe(false);
    expect(status.consecutiveFailures).toBe(0);
    expect(status.lastSuccessAt).not.toBeNull();
  });

  test("noteSuppressedPushFailure increments totalSuppressedPushFailures counter", () => {
    const initial = getNetStatus().totalSuppressedPushFailures;
    noteSuppressedPushFailure();
    noteSuppressedPushFailure();
    const updated = getNetStatus();
    expect(updated.totalSuppressedPushFailures).toBe(initial + 2);
  });

  test("probe timing predicates respond to offline state and nextProbeAt", () => {
    // When online, probes are not due
    expect(isOffline()).toBe(false);
    expect(nextProbeDue()).toBe(false);
    expect(isProbeDueAndOffline()).toBe(false);

    // Trip offline
    noteNetworkFailure("test", "ENOTFOUND");
    noteNetworkFailure("test", "ENOTFOUND");
    noteNetworkFailure("test", "ENOTFOUND");

    expect(isOffline()).toBe(true);
    // nextProbeAt is initialized to Date.now() + PROBE_BASE_MS (15000), so immediately nextProbeDue is false
    expect(nextProbeDue()).toBe(false);
    expect(isProbeDueAndOffline()).toBe(false);
  });

  test("recordProbeResult handles failure and success appropriately", () => {
    noteNetworkFailure("test", "ENOTFOUND");
    noteNetworkFailure("test", "ENOTFOUND");
    noteNetworkFailure("test", "ENOTFOUND");
    expect(isOffline()).toBe(true);

    // Record a failed probe
    const resFail = recordProbeResult(false);
    expect(resFail.recovered).toBe(false);
    expect(isOffline()).toBe(true);

    // Record a successful probe
    const resSuccess = recordProbeResult(true);
    expect(resSuccess.recovered).toBe(true);
    expect(isOffline()).toBe(false);
  });
});