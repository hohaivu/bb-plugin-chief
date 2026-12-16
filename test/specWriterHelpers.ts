import { expect, test } from "vitest";
import { READY, type State, delegateWave, plan, planWaves, readyIdle, report, rowOf, setLive, tool, workerOn } from "./flowHelpers";
import { approvePlan, start, wave } from "./harness";

export const SPEC_DELTA = "## Spec delta\n- docs/specs/totals.md: CHANGED totals never go negative";
/** An implementation wave that runs a Spec Writer before its worker. */
export const NOT_DOING = "\n\n## What we're NOT doing\n- x";
export const specImpl = (n = 1, extra: object = {}) => ({ body: wave(n, `Build the totals.\n\n${SPEC_DELTA}`) + NOT_DOING, spec: true, dependsOn: n === 1 ? [] : [n - 1], ...extra });
export const lastAlert = (state: State) => state.sent.at(-1).input[0].text as string;
export const roster = async (state: State, chiefThreadId: string) => String(await tool(state, "chief_roster", { includeComplete: true }, chiefThreadId));
export const skipSpecs = (state: State, chiefThreadId: string, planThreadId: string, reason = "docs are unchanged") =>
  tool(state, "chief_skip_specs", { planThreadId, reason }, chiefThreadId);
export const storedWave = (state: State, planThreadId: string, waveNo = 1) => JSON.parse(planWaves(state, planThreadId))[waveNo - 1];
export const swap = async (state: State, chief: { threadId: string }, planThreadId: string, waveNo: number, replaces: string, kind: string) => {
  await delegateWave(state, chief.threadId, planThreadId, waveNo, { replaces, kind });
  return workerOn(state, planThreadId, waveNo).thread_id as string;
};

/** Chief + a plan (default: one spec implementation wave). Nothing delegated. */
export async function specPlan(state: State, waves: object[] = [specImpl()], approve = false) {
  const chief = await start(state);
  const planner = await plan(state, chief.threadId, waves);
  // A plan with two or more implementation waves needs its one advisor review first.
  if (approve || waves.filter((entry: any) => !entry.design).length > 1) await approvePlan(state, chief.threadId, planner.threadId);
  return { chief, planner };
}
/** The newest implementation-lane row (worker, designer or a legacy writer that replaced one) and the newest side writer of a wave. */
export const ownerOn = (state: State, planThreadId: string, waveNo: number) =>
  state.db.prepare(`SELECT * FROM managed_threads WHERE plan_thread_id=? AND plan_wave=? AND role='worker' AND (kind IS NULL OR kind<>'spec-writer' OR replaces_thread_id IN (SELECT thread_id FROM managed_threads WHERE kind IS NULL OR kind<>'spec-writer')) ORDER BY rowid DESC`).get(planThreadId, waveNo) as any;
export const writerOn = (state: State, planThreadId: string, waveNo: number) =>
  state.db.prepare(`SELECT * FROM managed_threads WHERE plan_thread_id=? AND plan_wave=? AND kind='spec-writer' ORDER BY rowid DESC`).get(planThreadId, waveNo) as any;
/** Delegates the plan's Spec Writer on wave `waveNo` (the last spec wave): a side-lane row in its own worktree. Every wave must be ready first. */
export const CHAIN = "feature/chain";
export const CHAIN_PR = "https://github.com/o/r/pull/7";
export const delegateWriter = async (state: State, chief: { threadId: string }, planThreadId: string, waveNo = 1, extra: object = {}) => {
  // A head wave's writer takes the chain's branch and PR from chief_forge_init; a later wave's comes from the chain's owner.
  const chain = waveNo === 1 ? { branch: CHAIN, prUrl: CHAIN_PR } : {};
  await delegateWave(state, chief.threadId, planThreadId, waveNo, { kind: "spec-writer", ...chain, ...extra });
  return writerOn(state, planThreadId, waveNo).thread_id as string;
};
/** specPlan with wave 1's worker delegated by the default call (still busy). */
export async function withWorker(state: State, waves?: object[], extra: object = {}) {
  const ctx = await specPlan(state, waves);
  await delegateWave(state, ctx.chief.threadId, ctx.planner.threadId, 1, { branch: CHAIN, prUrl: CHAIN_PR, ...extra });
  return { ...ctx, worker: ownerOn(state, ctx.planner.threadId, 1).thread_id as string };
}
/** Wave 1's worker ready and idle, then the plan's Spec Writer (still busy). One-wave plans only. */
export async function withBoth(state: State, waves?: object[], extra: object = {}) {
  const ctx = await withWorker(state, waves);
  await readyIdle(state, ctx.worker);
  return { ...ctx, writer: await delegateWriter(state, ctx.chief, ctx.planner.threadId, 1, extra) };
}
/** The whole chain, every row ready and idle: wave 1's worker, then the plan's Spec Writer. */
export async function fullChain(state: State, waves?: object[]) {
  const ctx = await withBoth(state, waves);
  await readyIdle(state, ctx.writer);
  return ctx;
}

/** Puts wave 1's Spec Writer into `how`: ready (busy host), ready and idle, blocked and idle, idle with no report, or complete.
 * complete cannot be reached through the public calls (every route refuses it), so the row is forced and the store reloaded. */
export type WriterState = "ready" | "ready and idle" | "blocked" | "idle with no report" | "complete";
export async function putWriter(state: State, chiefThreadId: string, writer: string, how: WriterState) {
  if (how === "ready") await report(state, writer, { state: "ready", result: READY });
  if (how === "ready and idle") await readyIdle(state, writer);
  if (how === "blocked") {
    await report(state, writer, { state: "blocked", result: "Cannot write the delta", blocker: "Delta names no domain", recommendation: "Re-plan" });
    setLive(state, writer, "idle");
  }
  if (how === "idle with no report") {
    setLive(state, writer, "idle");
    await state.harness.behavior.emitThreadEvent("thread.idle", { thread: state.live.get(writer)!, lastAssistantText: "Stopped without a report" });
  }
  if (how === "complete") {
    await readyIdle(state, writer);
    state.db.prepare(`UPDATE managed_threads SET state='complete' WHERE thread_id=?`).run(writer);
    await tool(state, "chief_roster", { todo: { text: "reload the row cache" } }, chiefThreadId);
  }
  expect(rowOf(state, writer).state).toBe({ ready: "ready", "ready and idle": "ready", blocked: "blocked", "idle with no report": "idle", complete: "complete" }[how]);
}
export const section = (prompt: string, heading: string) => (prompt.split(`\n## ${heading}\n`)[1] ?? "").split("\n## ")[0]!;
// ---- First-touch baseline specs (wave 2 tests) ----
// <baseline-oracle-begin>
// The oracle fixtures below were run unchanged against base 6d288a2 to capture test/fixtures/*-6d288a2.txt; only the storage
// root is normalized. On 6d288a2 the baseline heading is plain text, so `baseImpl` is a plain spec wave there.
export const BASELINE = "## Spec baseline\n- docs/specs/totals.md (new): totals.ts `computeTotal`";
/** A spec wave whose body names a new spec file's baseline. */
export const baseImpl = (n = 1, extra: object = {}) => ({ body: wave(n, `Build the totals.\n\n${SPEC_DELTA}\n\n${BASELINE}`) + NOT_DOING, spec: true, dependsOn: n === 1 ? [] : [n - 1], ...extra });

// ---- Docs work list world (wave 8 tests) ----
export const CHAIN_B = "feature/chain-b";
export const CHAIN_B_PR = "https://github.com/o/r/pull/8";
/** The `## Docs needed` text each row reports (undefined: the row reports none). */
export type DocsNotes = Partial<Record<"w1" | "w2" | "w3" | "w4" | "w5" | "w6", string>>;
/** One plan, two chains whose Spec deltas name the same docs path. Chain A: wave 1 (spec), wave 2 (plain), wave 3 (spec), wave 4 (plain).
 * Chain B: wave 5 (spec), wave 6 (plain). Each chain's Simplify pass (waves 7 and 8) follows it. Every implementation row reports ready and idle, then the plan's one Spec Writer s5 runs on wave 5
 * (the last spec wave, chain B) and owns every wave. s5 reports ready and idle, then blocked last when `blockB` is set (a string is its blocker text). */
export async function docsChains(state: State, notes: DocsNotes = {}, blockB: boolean | string = false) {
  const waves = [specImpl(1), { body: wave(2) + NOT_DOING, dependsOn: [1] }, specImpl(3), { body: wave(4) + NOT_DOING, dependsOn: [3] }, specImpl(5, { dependsOn: [] }), { body: wave(6) + NOT_DOING, dependsOn: [5] }];
  const { chief, planner } = await specPlan(state, waves);
  const P = planner.threadId;
  const done = (id: string, note?: string) => readyIdle(state, id, note === undefined ? READY : `${READY}\n\n## Docs needed\n${note}`);
  const chainB = { branch: CHAIN_B, prUrl: CHAIN_B_PR };
  const ids: string[] = [];
  // Waves 7 and 8 are intake's Simplify passes on the tips of chain A (wave 4) and chain B (wave 6).
  const replaced: Record<number, number> = { 7: 4, 8: 6 };
  for (let n = 1; n <= 8; n++) {
    await delegateWave(state, chief.threadId, P, n, n === 1 ? { branch: CHAIN, prUrl: CHAIN_PR } : n === 5 ? chainB : { replaces: ids[(replaced[n] ?? n - 1) - 1] });
    ids.push(ownerOn(state, P, n).thread_id as string);
    await done(ids[n - 1]!, notes[`w${n}` as keyof DocsNotes]);
  }
  const s5 = await delegateWriter(state, chief, P, 5, chainB);
  const firstWriterPrompt = state.spawned.at(-1).prompt as string;
  await done(s5);
  if (blockB) await report(state, s5, { state: "blocked", result: "Cannot write the delta", blocker: typeof blockB === "string" ? blockB : "Delta names no domain", recommendation: "Re-plan" });
  const [w1, w2, w3, w4, w5, w6, w7, w8] = ids as [string, string, string, string, string, string, string, string];
  return { chief, planner, P, s5, w1, w2, w3, w4, w5, w6, w7, w8, firstWriterPrompt };
}
/** The prompt of the thread the last chief_delegate spawned. */
export const lastPrompt = (state: State) => state.spawned.at(-1).prompt as string;
/** The `## Docs work list` section of a brief, heading line included, or "" when it has none. */
export const docsWorkList = (prompt: string) => {
  const at = prompt.indexOf("\n## Docs work list");
  return at < 0 ? "" : prompt.slice(at).split("\n## ").slice(0, 2).join("\n## ").trimEnd();
};
