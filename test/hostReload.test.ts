import { afterEach, expect, test, vi } from "vitest";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { createBbHost } from "../src/host/bb";
import { disposals, disposeAll, setup } from "./harness";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);

// A ChiefHost built by a generation a reload disposed must refuse its calls, as the bb.sdk getter does, never reach the SDK.
test("a disposed generation's host refuses a read through the real reload, without reaching the SDK", async () => {
  let bb: any;
  let configReads = 0;
  const state = await setup({
    system: { usageLimits: async () => ({}), config: async () => { configReads += 1; return { primaryHostId: "host_1" }; } },
    seed: (ctx) => { bb = ctx.bb; },
  });
  const host = createBbHost(bb);
  expect(await host.machines.primaryId()).toBe("host_1");
  const before = configReads;
  const next = await state.harness.lifecycle.reload(plugin);
  disposals.push(() => next.harness.lifecycle.dispose());
  await expect(host.machines.primaryId()).rejects.toThrow();
  expect(configReads).toBe(before);
});
