import { createArchitect } from "../architect/architect";
import { createWorkflowCli } from "../research/workflowCli";
import { terminal } from "../types";
import { clip } from "../core/text";
import { serverPath } from "../forge/forge";
import { execFileAsync } from "./exec";
import { MAX_RESULT_LENGTH } from "./constants";
import type { Ctx } from "./context";

export function createResearchWiring(ctx: Ctx) {
  const { bb, db } = ctx;
  const { architect } = createArchitect({
    db, bb, managedRow: ctx.managedRow, terminal, isActiveChief: ctx.isActiveChief, researchSettings: ctx.researchSettings,
    environmentHostId: ctx.environmentHostId, discover: ctx.discover, managedSpawn: ctx.managedSpawn,
    // Only an explicit pick resolves here; no pick returns null and the helpers reuse the Architect's resolved execution.
    helperExecution: async (hostId, projectId) => hostId && ctx.readRoleModel(hostId, "research-helper") ? ctx.spawnExecution("research-helper", hostId, projectId) : null,
    freshenCheckout: (chief) => ctx.freshenChiefCheckout(chief, "architect"), projectHost: ctx.projectHost, projectHostId: ctx.projectHostId,
    clip, maxResultLength: MAX_RESULT_LENGTH,
  });
  const runWorkflowCli = createWorkflowCli({ serverPath, execFileAsync });
  return { architect, runWorkflowCli };
}
