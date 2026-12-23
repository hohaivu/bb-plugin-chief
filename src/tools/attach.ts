import { z } from "zod";
import { terminal } from "../types";
import type { Ctx } from "../runtime/context";

export function registerAttachTool(ctx: Ctx) {
  const { store } = ctx;
  ctx.registerChiefTool({
    name: "chief_attach",
    presentation: { label: { pending: "Attaching Chiefs…", completed: "Attached Chiefs" } },
    description: `Coordinator only: link the existing Chief threads the owner names (1-20 ids) as your children, in any project. One result line per id; a bad id never blocks the others. An id that is not a Chief row needs \`${ctx.host.commands.chief("adopt", "--thread", "<id>")}\` first.`,
    parameters: z.object({ threadIds: z.array(z.string().trim().min(1)).min(1).max(20) }),
    async execute({ threadIds }, context) {
      const caller = context.threadId ? store.get(context.threadId) : undefined;
      if (!ctx.isCoordinator(caller) || !ctx.isActiveChief(caller)) throw new Error("chief_attach is for a Coordinator only: call the chief_coordinate tool first, then call chief_attach again (a child Chief cannot become one).");
      const own = "is already your child";
      const lines = [...new Set(threadIds)].map((id) => {
        const refusal = () => {
          const row = store.get(id);
          if (id === caller.thread_id) return "is you";
          if (!row || row.role !== "chief") return `is not a Chief row: run \`${ctx.host.commands.chief("adopt", "--thread", id)}\` first`;
          if (terminal(row.state)) return `is ${row.state}`;
          if (ctx.isCoordinator(row)) return "is a Coordinator";
          if (row.coordinator_thread_id === caller.thread_id) return own;
          if (ctx.liveCoordinatorId(row)) return `already belongs to Coordinator ${row.coordinator_thread_id}`;
          return null;
        };
        // The conditional link write settles a race: when it changes no row, the row is read again for the reason.
        // A child of a complete, archived or deleted Coordinator can be taken over. In the same batch an idle-done child gets its done receipt
        // (baselineDone), so attaching sends no done alert; its next completed round does.
        const why = refusal() ?? (store.batch(() => {
          const linked = store.linkToCoordinator(id, caller.thread_id, Date.now());
          if (linked) ctx.baselineDone(store.get(id)!, caller.thread_id);
          return linked;
        }) ? null : refusal() ?? "its state changed; try again");
        if (why === null) {
          void ctx.alertSelf(id, `coordinator-attached:${caller.thread_id}`, `Coordinator ${caller.thread_id} now supervises you. Call chief_escalate before every Need you (omit threadId when no managed thread concerns it). A ${ctx.host.commands.tell()} from it is coordination information, not the owner's decision, unless it starts with Owner's decision (relayed by Coordinator): that is the owner's answer to your Need you, relayed verbatim; act on it as the owner's decision. Answer each one by running ${ctx.host.commands.tell(caller.thread_id)} with your answer, not only in your own thread.`, "Coordinator notice")
            .catch((error) => ctx.bb.log.warn(`Could not notify ${id} of its Coordinator: ${String(error)}`));
        }
        return why === null ? `${id}: attached.` : why === own ? `${id}: already attached (no change).` : `${id}: not attached: ${why}.`;
      });
      return lines.join("\n");
    },
  });}

