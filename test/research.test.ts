import { describe, expect, test } from "vitest";
import { modelSelectionSchema } from "../src/research/researcher";

describe("reasoningLevel validation", () => {
  const pick = { providerId: "codex", model: "gpt-6-astra" };

  test("a stored model selection accepts a provider-specific reasoning level", () => {
    expect(modelSelectionSchema.safeParse({ ...pick, reasoningLevel: "provider-auto" }).success).toBe(true);
  });

  test("a stored model selection rejects an empty reasoning level", () => {
    expect(modelSelectionSchema.safeParse({ ...pick, reasoningLevel: "" }).success).toBe(false);
    expect(modelSelectionSchema.safeParse({ ...pick, reasoningLevel: "   " }).success).toBe(false);
  });
});
