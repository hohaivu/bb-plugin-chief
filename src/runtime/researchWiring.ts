import { createResearcher } from "../research/researcher";
import { terminal } from "../types";
import { clip } from "../core/text";
import { MAX_RESULT_LENGTH } from "./constants";
import type { Ctx } from "./context";

export function createResearchWiring(ctx: Ctx) {
  const { db } = ctx;
  const { research } = createResearcher({
    db, log: ctx.bb.log, host: ctx.host, managedRow: ctx.managedRow, terminal, isActiveChief: ctx.isActiveChief,
    environmentHostId: ctx.environmentHostId, discover: ctx.discover, managedSpawn: ctx.managedSpawn,
    launchModes: ctx.launchModes, guardReadOnly: (hostId, thread, spawned) => ctx.guardReadOnly(hostId, thread, spawned),
    researchBase: ctx.researchBase, projectHost: ctx.projectHost, projectHostId: ctx.projectHostId,
    clip, maxResultLength: MAX_RESULT_LENGTH,
  });
  return { research };
}
