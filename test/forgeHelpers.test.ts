import { describe, expect, test } from "vitest";
import { cleanupEligible, cleanupIndex, type CleanupRow } from "../src/forge/cleanup";
import { unlessDeadline } from "../src/review/impactSlice";

const row = (thread_id: string, over: Partial<CleanupRow>): CleanupRow => ({
  thread_id, role: "worker", state: "complete", project_id: "p", chief_thread_id: "c", worker_thread_id: null,
  plan_thread_id: null, plan_wave: null, replaces_thread_id: null, plan_waves: null, cleanup_approved_at: null, pr_url: null, ...over,
});

describe("cleanupEligible ownership", () => {
  test.each([
    ["the same Chief and project", {}, true],
    ["another Chief", { chief_thread_id: "other" }, false],
    ["another project", { project_id: "other" }, false],
  ])("an advisor of an approved worker in %s", (_name, over, eligible) => {
    const index = cleanupIndex([row("w", { cleanup_approved_at: 1 }), row("a", { role: "advisor", worker_thread_id: "w", ...over })]);
    expect(cleanupEligible(index, () => []).has("a")).toBe(eligible);
  });
});

test("unlessDeadline rethrows a git deadline and gives the fallback for any other error", async () => {
  await expect(Promise.reject(new Error("deadline")).catch(unlessDeadline(null))).rejects.toThrow("deadline");
  await expect(Promise.reject(new Error("boom")).catch(unlessDeadline(null))).resolves.toBeNull();
});
