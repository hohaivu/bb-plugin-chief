import { isEpicPlan } from "../plan/epic";
import { consultParams } from "./shapes";
import type { Ctx } from "../runtime/context";

export function registerConsultTool(ctx: Ctx) {
  const { store } = ctx;
  ctx.registerChiefTool({
    name: "chief_consult",
    presentation: { label: { pending: "Starting advisor…", completed: "Started advisor" } },
    description: "Start one read-only advisor: to review a plan (planThreadId; optional; forge init and delegation wait while it runs), to review an epic planner's epic.md (also planThreadId; required once it reports epicReview), or to diagnose a stuck, looping, blocked or failed worker (workerThreadId; advice only, it never gates chief_delegate replaces: or chief_complete). It may read code and run commands, never edits, and reports its advice to you.",
    parameters: consultParams,
    async execute(params, context) {
      const caller = context.threadId ? store.get(context.threadId) : undefined;
      if (!ctx.isActiveChief(caller)) {
        throw new Error("chief_consult requires an active registered Chief thread.");
      }
      ctx.touchCallerChief(caller);
      if (params.workerThreadId) await ctx.controlledTarget(params.workerThreadId, caller);
      const result = await ctx.startConsult(params, context.threadId);
      if (params.workerThreadId) return `Started advisor “${result.title}” in thread ${result.threadId}. Wait for its advice, then hand the work to a fresh worker with chief_delegate (replaces: ${params.workerThreadId}) and the advice in its context.`;
      return `Started advisor “${result.title}” in thread ${result.threadId}. ${isEpicPlan(store.get(params.planThreadId!)) ? "When it reports, relay its report to the planner with chief_continue." : "Wait for its advice before delegating the plan."}`;
    },
  });}

