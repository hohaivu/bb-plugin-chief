import { architectParams } from "../architect/architect";
import type { Ctx } from "../runtime/context";

export function registerArchitectTool(ctx: Ctx) {
  ctx.registerChiefTool({
    name: "chief_architect",
    presentation: { label: { pending: "Designing…", completed: "Designed" } },
    description: "Start a read-only Architect thread for the ticket in `question`. It turns the ticket into neutral questions for 1-6 ticket-blind read-only helper threads, then decides itself whether the ticket needs a user-approved design (then chief_plan) or only an answer. It reports through chief_report. The call returns at once; the report arrives as a lifecycle alert, so end your turn instead of polling. Chief only.",
    parameters: architectParams,
    async execute(params, context) {
      if (!context.threadId) throw new Error("chief_architect requires a thread context.");
      return ctx.architect(params, context);
    },
  });
}
