import { researchParams } from "../research/researcher";
import type { Ctx } from "../runtime/context";

export function registerResearchTool(ctx: Ctx) {
  ctx.registerChiefTool({
    name: "chief_research",
    presentation: { label: { pending: "Researching…", completed: "Researched" } },
    description: "Start a read-only Researcher thread for the question in `question`. It turns it into neutral questions for 1-6 ticket-blind read-only helper threads and reports an answer with its fact report through chief_report. It writes no design and asks the user nothing. The call returns at once; the report arrives as a lifecycle alert, so end your turn instead of polling. Chief only.",
    parameters: researchParams,
    async execute(params, context) {
      if (!context.threadId) throw new Error("chief_research requires a thread context.");
      return ctx.research(params, context);
    },
  });
}
