import { z } from "zod";
import { clip } from "../core/text";
import { epicScript, githubRepo, originUrl, runForgeScript, scriptFallback } from "../forge/forge";
import type { Ctx } from "../runtime/context";
import { isEpicPlan } from "../plan/epic";

export function registerEpicTool(ctx: Ctx) {
  const { bb, store } = ctx;
  ctx.registerChiefTool({
    name: "chief_epic",
    presentation: { label: { pending: "Creating epic issues…", completed: "Created epic issues" } },
    description: "After an epic planner reports ready (the user approved its epic.md): create the GitHub epic issue, one sub-issue per slice and the blocked_by links from the approved epic.md snapshot. GitHub only. A rerun reuses issues by exact title. Returns the epic link, or a script to run yourself when the server could not.",
    parameters: z.object({
      planThreadId: z.string().trim().min(1).describe("The ready epic planner whose approved epic.md becomes issues."),
    }),
    async execute({ planThreadId }, context) {
      const caller = context.threadId ? store.get(context.threadId) : undefined;
      if (!ctx.isActiveChief(caller)) throw new Error("chief_epic requires an active registered Chief thread.");
      const planner = store.get(planThreadId);
      if (!planner || !isEpicPlan(planner) || !ctx.controlsThread(planner, caller.thread_id)) {
        throw new Error(`No managed epic planner ${planThreadId} for this Chief.`);
      }
      ctx.assertNoOpenEscalation(caller.thread_id, [planThreadId]);
      if (planner.state !== "ready" || planner.last_report_state !== "ready") {
        throw new Error(`Epic planner ${planThreadId} is ${planner.state}: chief_epic needs its ready report (the user's approval of epic.md).`);
      }
      const cwd = await ctx.projectPath(caller.project_id);
      if (cwd) {
        const remote = await originUrl(cwd);
        if (!githubRepo(remote)) {
          throw new Error(`chief_epic creates GitHub issues only, and this project's origin is ${remote ? "not GitHub" : "unknown"}. The approved epic.md stays the epic record: give the user its path.`);
        }
      }
      // Write-once snapshot of this ready report: a later edit of the live epic.md never changes what a rerun creates.
      const { epic } = await ctx.epicSnapshot(planner, caller.project_id, `epic-approved-r${planner.report_seq}.md`);
      const script = epicScript(epic);
      let failure = "the project has no checkout on this server";
      if (cwd) {
        try {
          const url = (await runForgeScript(ctx.state, cwd, () => script)).match(/^CHIEF_EPIC (\S+)$/m)?.[1];
          if (url) return `Created the epic: ${url} (${epic.slices.length} sub-issues, blocked_by links set). Give the user this link, then complete the planner: chief_complete (threadId: ${planThreadId}).`;
          failure = "no CHIEF_EPIC line";
        } catch (error) {
          failure = String((error as { stderr?: string })?.stderr || error);
        }
        failure = clip(failure, 300);
        bb.log.warn(`Server-side chief_epic fell back to Chief: ${failure}`);
      }
      return scriptFallback(
        `Running it on the server did not finish (${failure}); no epic was confirmed. Run this from the project checkout, verbatim. Every value is already quoted, and a rerun reuses existing issues by title:`,
        script,
        `The last line is CHIEF_EPIC <epic url>. Give the user that link, then complete the planner: chief_complete (threadId: ${planThreadId}).`);
    },
  });
}
