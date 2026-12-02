import { afterEach, describe, expect, test, vi } from "vitest";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { configurationContext, disposeAll, setup, start } from "./harness";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);

// Chief's host text names the design hand-off (docs/specs/research.md Chief tools and Design hand-off). The byte-level preservation against 16bbc52 lives in toolConfigPreservation.test.ts.
describe("Chief's host text", () => {
  // Contract (research.md Chief tools, Design hand-off): Chief's text tells it to plan an approved design through chief_plan architectThreadId.
  // Regression: the old research paragraph that had no design hand-off.
  test("the text names the chief_plan hand-off", async () => {
    const state = await setup();
    const chief = await start(state);
    const config = await state.harness.behavior.resolveAgentConfiguration(configurationContext(chief.threadId));
    expect(config.tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining(["chief_plan", "chief_architect"]));
    expect(config.instructions).toContain("architectThreadId");
    expect(config.instructions).toContain("undesignedReason");
  });
});
