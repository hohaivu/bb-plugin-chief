import { createArchitect } from "../architect/architect";
import { terminal } from "../types";
import { clip } from "../core/text";
import { MAX_RESULT_LENGTH } from "./constants";
import type { Ctx } from "./context";

export function createResearchWiring(ctx: Ctx) {
  const { db } = ctx;
  const { architect } = createArchitect({
    db, log: ctx.bb.log, host: ctx.host, managedRow: ctx.managedRow, terminal, isActiveChief: ctx.isActiveChief,
    environmentHostId: ctx.environmentHostId, discover: ctx.discover, managedSpawn: ctx.managedSpawn,
    // Only an explicit pick resolves here; no pick returns null and the helpers reuse the Architect's resolved execution.
    helperExecution: async (hostId, projectId) => hostId && ctx.readRoleModel(hostId, "research-helper") ? ctx.spawnExecution("research-helper", hostId, projectId) : null,
    freshenCheckout: (chief) => ctx.freshenChiefCheckout(chief, "architect"), projectHost: ctx.projectHost, projectHostId: ctx.projectHostId,
    clip, maxResultLength: MAX_RESULT_LENGTH, permissionModeFor: ctx.permissionModeFor,
  });
  return { architect };
}
