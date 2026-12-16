import { afterEach, describe, expect, test, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { escalationSummary } from "../src/runtime/escalations";
import { MAX_ALERT_LENGTH } from "../src/core/text";
import { NO_DEVIATIONS, PLAN_FIXTURE, approvePlan, chiefReview, delegate, disposeAll, execFileMock, ghHead, setup, start, status } from "./harness";
import { delegateWave, plan, planWave, readyIdle, reviewerCount, workerOn } from "./flowHelpers";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);

type State = Awaited<ReturnType<typeof setup>>;
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const call = (state: State, tool: string, params: object, threadId: string) => state.harness.behavior.callAgentTool(tool, params, { threadId, projectId: "proj_1" }) as Promise<any>;
const escalations = (state: State) => state.db.prepare("SELECT * FROM chief_escalations ORDER BY id").all() as any[];
const alertsTo = (state: State, chief: string) => state.sent.filter((message) => message.threadId === chief).map((message) => message.input[0].text as string);
const REQUEST = "**Decide:** Which database holds sessions?\n**Options:** Postgres or Redis.\n**Recommend:** SECRET-RECOMMENDATION use Postgres.\n**Meanwhile:** nothing.";
const OWNER = (id: number) => ({ decision: { escalationId: id, text: "Use Redis." } });

/** A Chief with a blocked worker A (the escalated thread) and an unrelated worker B. */
async function world() {
  const state = await setup();
  const chief = (await start(state)).threadId;
  const a = (await delegate(state, chief, "Worker A")).threadId;
  const b = (await delegate(state, chief, "Worker B")).threadId;
  await call(state, "chief_report", { state: "blocked", result: "Stuck", blocker: "Needs a database choice", recommendation: "Use Postgres" }, a);
  state.live.set(a, { ...state.live.get(a)!, status: "idle" });
  return { state, chief, a, b };
}
const escalate = (state: State, chief: string, threadId: string | undefined, request = REQUEST) => call(state, "chief_escalate", { ...(threadId ? { threadId } : {}), request }, chief);

describe("escalationSummary", () => {
  // Contract: the summary is the Decide text and never Chief's own Recommend; Regression: Pending quoting Recommend as the question.
  test.each([
    ["inline Decide", "**Options:** a\n**Decide:** Pick one?\n**Recommend:** A", "Pick one?"],
    ["Decide on the next line", "Decide:\n\nPick one?\nRecommend: A", "Pick one?"],
    ["bold Decide with a colon inside", "**Decide:** Pick   one?\n**Recommend:** A", "Pick one?"],
    ["no Decide: the first line", "\nWhat now?\nRecommend: A", "What now?"],
    ["no Decide, Recommend first", "Recommend: A\nWhat now?", "What now?"],
  ])("%s", (_name, request, expected) => {
    expect(escalationSummary(request)).toBe(expected);
  });

  test("clips to the limit", () => {
    expect(escalationSummary(`Decide: ${"x".repeat(300)}`, 20)).toHaveLength(20);
  });
});

describe("open escalations", () => {
  // Contract: a repeat of the same (Chief, thread, request) reuses the open row and answers the same text; a new one opens after resolution.
  test("chief_escalate is idempotent while open and opens a new row once resolved", async () => {
    const { state, chief, a } = await world();
    const first = await escalate(state, chief, a);
    const second = await escalate(state, chief, a);
    expect(second).toBe(first);
    expect(escalations(state)).toHaveLength(1);
    expect(first).toContain("escalation #1");
    await call(state, "chief_roster", OWNER(1), chief);
    const third = await escalate(state, chief, a);
    expect(third).toContain("escalation #2");
    expect(escalations(state).map((row) => row.state)).toEqual(["resolved", "open"]);
  });

  // Contract: child events never resolve an open escalation, and every lifecycle alert to the Chief carries the bounded banner.
  // Regression: a worker's ready report on another thread read as the owner's answer.
  test("a child report leaves the escalation open and its alert carries the banner", async () => {
    const { state, chief, a, b } = await world();
    await call(state, "chief_report", { state: "ready", result: `Before${NO_DEVIATIONS}` }, b);
    await settle();
    const before = alertsTo(state, chief).at(-1)!;
    expect(before).not.toContain("Open Need you");
    await state.harness.behavior.callAgentTool("chief_escalate", { threadId: a, request: REQUEST }, { threadId: chief, projectId: "proj_1" });
    await call(state, "chief_report", { state: "blocked", result: "Still stuck", blocker: "More", recommendation: "r" }, a);
    await call(state, "chief_report", { state: "ready", result: `After${NO_DEVIATIONS}` }, b);
    await settle();
    expect(escalations(state).map((row) => row.state)).toEqual(["open"]);
    const alerts = alertsTo(state, chief);
    for (const alert of alerts.slice(-2)) {
      expect(alert.split("\n")[1]).toContain("Open Need you");
      expect(alert).toContain("#1");
      expect(alert).not.toContain("SECRET-RECOMMENDATION");
      expect(alert.length).toBeLessThanOrEqual(MAX_ALERT_LENGTH);
      expect(alert).toMatch(/\n\[alert [0-9a-f]{10}\]$/);
    }
  });

  // Contract: open escalations lead Pending and the roster row, the hold replaces the imperative call, and a Chief without escalations is unchanged.
  test("chief_roster and bb chief status show the escalations first, held threads hold their next action", async () => {
    const { state, chief, a, b } = await world();
    const plain = await call(state, "chief_roster", {}, chief);
    expect(plain).not.toContain("waiting on owner");
    await escalate(state, chief, a);
    await escalate(state, chief, undefined, "Decide: Which region?\nRecommend: eu");
    const roster = await call(state, "chief_roster", {}, chief);
    const pending = roster.slice(roster.indexOf("Pending:")).split("\n");
    expect(pending[1]).toMatch(/^- escalation #2 \[waiting on owner, since /);
    expect(pending[2]).toContain(`(${a})`);
    expect(pending[2]).toContain("Waiting on owner: escalation #1");
    expect(pending[2]).toContain('chief_roster (decision: { escalationId: 1, text: "<owner\'s answer>" })');
    expect(pending[2]).not.toContain("SECRET-RECOMMENDATION");
    expect(pending.join("\n")).not.toMatch(/Blocked: Needs a database choice/);
    const block = (id: string) => roster.split(/\n(?=\w+ \| )/).find((part) => part.includes(`| ${id}\n`))!;
    expect(block(a)).toContain("waiting on owner: escalation #1 (Which database holds sessions?)");
    expect(block(b)).not.toContain("waiting on owner");
    const cli = await state.harness.behavior.runCli(["status"], { threadId: chief, projectId: "proj_1" });
    expect(cli.stdout).toContain("escalation #2");
    const shell = await state.harness.behavior.runCli(["status", "--project", "proj_1"], { projectId: "proj_1" });
    expect(shell.stdout).toContain(`escalation #2 (Chief ${chief})`);
  });

  // Contract: advancing calls on the escalated thread are refused naming #id; Meanwhile work and safety tools are not.
  test("guards refuse advancing calls on the escalated thread only", async () => {
    const { state, chief, a, b } = await world();
    await escalate(state, chief, a);
    for (const [tool, params] of [
      ["chief_continue", { threadId: a, instruction: "Go on" }],
      ["chief_complete", { threadId: a }],
      ["chief_review", { workerThreadId: a }],
      ["chief_delegate", { title: "Redo", mission: "Redo it", replaces: a }],
    ] as const) {
      await expect(call(state, tool, params, chief), tool).rejects.toThrow(/open escalation #1.*escalationId: 1/s);
    }
    await expect(call(state, "chief_plan", { title: "Revise", mission: "Revise", revises: a }, chief)).rejects.toThrow(/open escalation #1/);
    await call(state, "chief_inspect", { threadId: a }, chief);
    await call(state, "chief_roster", {}, chief);
    await expect(call(state, "chief_stop", { threadId: a }, chief)).rejects.toThrow(/nothing to stop/);
    const meanwhile = await delegate(state, chief, "Meanwhile work");
    expect(meanwhile.threadId).toBeTruthy();
    // A threadless escalation blocks nothing.
    await call(state, "chief_roster", OWNER(1), chief);
    await escalate(state, chief, undefined, "Decide: General?\nRecommend: yes");
    await call(state, "chief_continue", { threadId: a, instruction: "Go on" }, chief);
  });

  // Contract: only decision.escalationId resolves; a bad id fails before any todo or decisions.md write; the decision inherits the escalation's thread.
  test("chief_roster resolves explicitly and atomically", async () => {
    const { state, chief, a } = await world();
    const other = ((await state.harness.behavior.callRpc("create", { projectId: "proj_1" })) as { threadId: string }).threadId;
    await escalate(state, chief, a);
    const decisions = join(state.storageRoot, chief, "decisions.md");
    await call(state, "chief_roster", { decision: { text: "Sequence: A before B." } }, chief);
    expect(escalations(state)[0].state).toBe("open");
    const before = await readFile(decisions, "utf8");
    for (const id of [99, 1]) {
      if (id === 1) await call(state, "chief_roster", OWNER(1), chief);
      const todosBefore = state.db.prepare("SELECT COUNT(*) AS n FROM chief_todos").get() as { n: number };
      const attempt = call(state, "chief_roster", { todo: { text: "never added" }, decision: { text: "Nope", escalationId: id } }, chief);
      await expect(attempt).rejects.toThrow(id === 99 ? /No escalation #99/ : /already resolved/);
      expect((state.db.prepare("SELECT COUNT(*) AS n FROM chief_todos").get() as { n: number }).n).toBe(todosBefore.n);
    }
    const after = await readFile(decisions, "utf8");
    expect(after).toContain(a);
    expect(after).toContain("Use Redis.");
    expect(after).not.toContain("Nope");
    expect(after.length).toBeGreaterThan(before.length);
    expect(escalations(state)[0]).toMatchObject({ state: "resolved", answer: "Use Redis." });
    // Another Chief cannot resolve it.
    await escalate(state, chief, a, "Decide: Again?");
    await expect(call(state, "chief_roster", { decision: { text: "x", escalationId: 2 } }, other)).rejects.toThrow();
    // Resolved: the hold, the banner and the guards are gone.
    await call(state, "chief_roster", OWNER(2), chief);
    const roster = await call(state, "chief_roster", {}, chief);
    expect(roster).not.toContain("waiting on owner");
    await call(state, "chief_continue", { threadId: a, instruction: "Go on" }, chief);
  });

  // Contract: an escalation on an archived thread no longer holds anything.
  test("an archived thread releases its escalation", async () => {
    const { state, chief, a } = await world();
    await escalate(state, chief, a);
    state.live.set(a, { ...state.live.get(a)!, archivedAt: Date.now() });
    await state.harness.behavior.emitThreadEvent("thread.archived", { thread: state.live.get(a)! });
    await settle();
    expect(escalations(state)[0].state).toBe("open");
    const roster = await call(state, "chief_roster", {}, chief);
    expect(roster).not.toContain("escalation #1");
    expect(roster).not.toContain("Waiting on owner");
  });

  // Contract: handOver moves the open escalations of the superseded Chief, and only those.
  test("a replacement Chief inherits the open escalations", async () => {
    const { state, chief, a } = await world();
    await escalate(state, chief, a);
    await call(state, "chief_roster", OWNER(1), chief);
    await escalate(state, chief, a, "Decide: Second?");
    state.live.set(chief, { ...state.live.get(chief)!, archivedAt: Date.now() });
    await state.harness.behavior.emitThreadEvent("thread.archived", { thread: state.live.get(chief)! });
    await state.supervisorCycle();
    const successor = (await status(state)).threads.find((row) => row.role === "chief" && row.threadId !== chief)!.threadId;
    expect(escalations(state).map((row) => [row.state, row.chief_thread_id])).toEqual([["resolved", chief], ["open", successor]]);
  });

  // Contract: the escalation that waits on a planner at waiting_on_user resolves when the planner resumes; an ordinary one never resolves by a report.
  test("only a planner-waiting escalation resolves when the planner reports without waitingOnUser", async () => {
    const state = await setup();
    const chief = (await start(state)).threadId;
    await call(state, "chief_plan", { title: "Plan A", mission: "Plan it" }, chief);
    await call(state, "chief_plan", { title: "Plan B", mission: "Plan it too" }, chief);
    const [p1, p2] = (await status(state)).threads.filter((row) => row.role === "planner").map((row) => row.threadId as string);
    await call(state, "chief_report", { state: "blocked", blocker: "Questions round 1", recommendation: "Ask in the planner thread.", waitingOnUser: true }, p1!);
    await call(state, "chief_report", { state: "active", result: "Working." }, p2!);
    await escalate(state, chief, p1);
    await escalate(state, chief, p2);
    expect(escalations(state).map((row) => row.planner_waiting)).toEqual([1, 0]);
    await call(state, "chief_report", { state: "active", result: "Resumed." }, p1!);
    await call(state, "chief_report", { state: "active", result: "Still working." }, p2!);
    expect(escalations(state).map((row) => row.state)).toEqual(["resolved", "open"]);
    expect(escalations(state)[0].answer).toBe("Owner answered in planner thread.");
  });

  // Contract: a plan advisor reporting for an escalated planner renders the owner's hold, not the plan route.
  test("an advisor's alert holds the chain while its planner waits on the owner", async () => {
    const state = await setup();
    const chief = (await start(state)).threadId;
    await call(state, "chief_plan", { title: "Rework", mission: "Plan it" }, chief);
    const planner = (await status(state)).threads.find((row) => row.role === "planner")!.threadId as string;
    await call(state, "chief_report", { state: "ready", result: "One wave.", plan: [{ body: PLAN_FIXTURE, dependsOn: [] }] } as any, planner);
    await call(state, "chief_consult", { planThreadId: planner, title: "Plan", mission: "Review this plan" }, chief);
    const advisor = (await status(state)).threads.find((row) => row.role === "advisor")!.threadId as string;
    await escalate(state, chief, planner);
    await call(state, "chief_report", { state: "ready", result: "Sound.", verdict: "approve" }, advisor);
    await settle();
    const alert = alertsTo(state, chief).at(-1)!;
    expect(alert).toContain("Waiting on owner: escalation #1");
    expect(alert).not.toMatch(/chief_delegate|chief_forge_init/);
    await expect(call(state, "chief_forge_init", { title: "Wave 1", planThreadId: planner, wave: 1 }, chief)).rejects.toThrow(/open escalation #1/);
    await expect(call(state, "chief_delegate", { title: "Wave 1", mission: "x", planThreadId: planner, wave: 1 }, chief)).rejects.toThrow(/open escalation #1/);
  });

  // Contract: an escalation on any target or actor of a review gate holds the gate's line and every call on its members.
  test("an escalated reviewer holds its gate", async () => {
    const state = await setup();
    execFileMock.mockImplementation(async (file: string, args: string[]) => file === "gh" && args[0] === "pr" ? { stdout: ghHead("feature/x") } : { stdout: "" });
    const chief = (await start(state)).threadId;
    const worker = (await delegate(state, chief, "Fix totals", { branch: "feature/x", prUrl: "https://github.com/acme/shop/pull/8" })).threadId;
    await call(state, "chief_report", { state: "ready", result: `Done${NO_DEVIATIONS}` }, worker);
    state.live.set(worker, { ...state.live.get(worker)!, status: "idle" });
    const reviewer = (await chiefReview(state, chief, { workerThreadId: worker })).threadId;
    await escalate(state, chief, reviewer);
    const roster = await call(state, "chief_roster", {}, chief);
    const pending = roster.slice(roster.indexOf("Pending:"), roster.indexOf(`| ${worker}`) === -1 ? undefined : roster.indexOf("worker |"));
    expect(pending).toContain("Waiting on owner: escalation #1");
    expect(pending).not.toMatch(/chief_complete|chief_review/);
    await expect(call(state, "chief_complete", { threadId: worker }, chief)).rejects.toThrow(/open escalation #1/);
    await expect(call(state, "chief_review", { workerThreadId: worker }, chief)).rejects.toThrow(/open escalation #1/);
  });

  /** An approved plan of `waves`, each delegated on its own branch and reported ready; returns the planner and the wave workers in order. */
  async function readyPlan(state: State, chief: string, waves: object[], ready = waves.length) {
    const planner = await plan(state, chief, waves);
    await approvePlan(state, chief, planner.threadId);
    const workers: string[] = [];
    for (let n = 1; n <= ready; n++) {
      await delegateWave(state, chief, planner.threadId, n, { branch: `feature/w${n}`, prUrl: `https://github.com/o/r/pull/${n}` });
      workers.push(workerOn(state, planner.threadId, n).thread_id);
      await readyIdle(state, workers[n - 1]!);
    }
    return { planner: planner.threadId, workers };
  }

  // Contract: the plan's first review pins every wave's tip, so an open Need you on any wave holds it, whichever wave reported last.
  // Regression: chief_review on the last wave opened the plan gate pinned on an escalated wave 1.
  test("a plan review is held while any wave it pins has an open escalation", async () => {
    const state = await setup();
    const chief = (await start(state)).threadId;
    const { workers: [first, last] } = await readyPlan(state, chief, [planWave(1), planWave(2, { dependsOn: [] })]);
    await escalate(state, chief, first);
    await expect(call(state, "chief_review", { workerThreadId: last }, chief)).rejects.toThrow(/open escalation #1/);
    expect(await reviewerCount(state)).toBe(0);
    const roster = await call(state, "chief_roster", {}, chief);
    expect(roster.slice(roster.indexOf("Pending:"))).not.toContain(`chief_review (workerThreadId: ${last})`);
    expect(roster.slice(roster.indexOf("Pending:"))).toContain("Waiting on owner: escalation #1");
  });

  // Contract: chief_delegate checks the plan it resolves, not only the one it was given. Regression: replaces: W inherited a held planner P and launched.
  test("a replacement that inherits its plan is held while the planner has an open escalation", async () => {
    const state = await setup();
    const chief = (await start(state)).threadId;
    const { planner, workers: [w] } = await readyPlan(state, chief, [planWave(1)]);
    await call(state, "chief_report", { state: "blocked", result: "Stuck", blocker: "b", recommendation: "r" }, w!);
    await escalate(state, chief, planner);
    const spawned = state.spawned.length;
    await expect(call(state, "chief_delegate", { title: "Redo", mission: "Redo it", replaces: w }, chief)).rejects.toThrow(/open escalation #1/);
    expect(state.spawned).toHaveLength(spawned);
  });

  // Contract: a stacked head is cut from its base wave's branch, so an open Need you on that wave's worker holds forge pre-flight and delegation; an unstacked head is not held.
  test("a stacked chain head is held while its base wave's worker has an open escalation", async () => {
    const state = await setup();
    const chief = (await start(state)).threadId;
    const { planner, workers: [base] } = await readyPlan(state, chief, [planWave(1), planWave(2, { dependsOn: [], stackOn: 1 }), planWave(3, { dependsOn: [] })], 1);
    await escalate(state, chief, base);
    const forge = (n: number) => call(state, "chief_forge_init", { title: `Wave ${n}`, planThreadId: planner, wave: n }, chief);
    await expect(forge(2)).rejects.toThrow(/open escalation #1/);
    await expect(call(state, "chief_delegate", { title: "Wave 2", mission: "x", planThreadId: planner, wave: 2, branch: "feature/w2" }, chief)).rejects.toThrow(/open escalation #1/);
    expect(await forge(3)).toContain("feature/");
  });
});
