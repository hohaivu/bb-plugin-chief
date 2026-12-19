import { describe, expect, test } from "vitest";
import { fixChains, gateDecision, routeFindings, type ProgressRow } from "../src/plan/planProgress";
import type { GateTarget, ReviewGate } from "../src/db/threadStore";

// Contract: the review gate's decision, reviewer only. `gateDecision` is pure: it reads the gate row, the rows it names, the
// reviewer's newest verdict with its findings, and the Spec Writer rows. Blocking findings whose `file` starts with `docs/` are docs findings; the rest are code
// findings. The first matching rule wins.
type Row = ProgressRow;

const row = (id: string, over: Partial<Row> = {}): Row => ({
  thread_id: id, role: "worker", kind: null, state: "ready", last_report_state: "ready", created_at: 1,
  plan_thread_id: null, plan_wave: null, plan_waves: null, replaces_thread_id: null, report_seq: 1, branch: "feature/a",
  verdict: null, worker_thread_id: null, regression: null, findings: null, ...over,
});
const finding = (file: string, severity = "blocking") => ({ file, line: 3, severity, message: `Problem in ${file}`, fix: "Fix it" });
const reviewerRow = (over: Partial<Row> = {}, findings: ReturnType<typeof finding>[] = []) =>
  row("RV", { role: "reviewer", verdict: "approve", findings: JSON.stringify(findings), ...over });
const fixerRow = (over: Partial<Row> = {}) => row("FX", { kind: "worker", replaces_thread_id: "W", ...over });
const writerRow = (id: string, over: Partial<Row> = {}) => row(id, { kind: "spec-writer", ...over });

const TARGET: GateTarget = { threadId: "W", reportSeq: 1, branch: "feature/a", prUrl: "https://github.com/acme/shop/pull/1", headSha: "a".repeat(40), base: "main" };
const gateOf = (over: Partial<Omit<ReviewGate, "fixers">> & { fixers?: Record<string, string> } = {}): ReviewGate => ({
  gate_key: "task:W", project_id: "proj_1", chief_thread_id: "CH", plan_thread_id: null, targets: [TARGET],
  reviewer_thread_id: "RV", tester_thread_id: null, corrector_thread_id: null, created_at: 1, ...over, fixers: new Map(Object.entries(over.fixers ?? {})),
});

const VERDICT_AT = 100;
const BEFORE_VERDICT = 50;
const AFTER_VERDICT = 200;
const TERMINAL = new Set(["complete", "archived", "deleted"]);

/** The gate over `rows` (the target W is added at its pinned report unless a row for it is given). */
function decide(rows: Row[], over: { gate?: ReviewGate | undefined; writers?: Row[]; startRefusal?: string | null; independent?: boolean; original?: Row } = {}) {
  const byId = new Map([row("W"), ...rows].map((each) => [each.thread_id, each] as const));
  const writers = over.writers ?? [];
  for (const writer of writers) byId.set(writer.thread_id, writer);
  const gate = "gate" in over ? over.gate : gateOf();
  const decision = gateDecision({
    gate, row: (id) => byId.get(id), startRefusal: over.startRefusal ?? null, originalReviewer: over.original, independent: over.independent,
    verdictAt: VERDICT_AT, writers, chains: gate ? fixChains(gate, (id) => byId.get(id), over.independent ?? false) : [], terminal: (state) => TERMINAL.has(state),
  });
  // The routed findings as counts; the reviewer as its id.
  return decision.kind === "fix" ? { ...decision, reviewer: decision.reviewer.thread_id, chains: decision.chains.map((chain) => ({ ...chain, findings: chain.findings.length })) } : decision;
}

describe("gateDecision: no gate yet", () => {
  test("rule 1: start when readiness passes", () => {
    expect(decide([], { gate: undefined })).toEqual({ kind: "start" });
  });

  test("rule 1: block with the readiness refusal when it does not", () => {
    expect(decide([], { gate: undefined, startRefusal: "wave 2 is still pending" })).toEqual({ kind: "block", refusal: "wave 2 is still pending" });
  });
});

describe("gateDecision: restart (the reviewer is missing, failed or blocked)", () => {
  test.each<[string, Row[], Partial<ReviewGate>]>([
    ["the reviewer thread is not set", [], { reviewer_thread_id: null }],
    ["the reviewer row is gone", [], {}],
    ["the reviewer failed", [reviewerRow({ state: "failed" })], {}],
    ["the reviewer is archived", [reviewerRow({ state: "archived" })], {}],
  ])("%s -> restart the reviewer", (_name, rows, gate) => {
    expect(decide(rows, { gate: gateOf(gate) })).toMatchObject({ kind: "restart", sides: ["reviewer"], blocked: [] });
  });

  test("a blocked reviewer is named as the environment blocker", () => {
    expect(decide([reviewerRow({ state: "blocked" })])).toMatchObject({ kind: "restart", sides: ["reviewer"], blocked: [expect.objectContaining({ thread_id: "RV" })] });
  });
});

describe("gateDecision: wait", () => {
  test.each(["active", "starting"])("a %s reviewer -> wait names it", (state) => {
    const decision = decide([reviewerRow({ state })]);
    expect(decision.kind).toBe("wait");
    expect((decision as { who: Row[] }).who.map((side) => side.thread_id)).toEqual(["RV"]);
  });
});

describe("gateDecision: the reviewer reported", () => {
  test("approve passes", () => {
    expect(decide([reviewerRow()])).toEqual({ kind: "pass" });
  });

  test("a gate whose reviewer completed with the last target still reads pass", () => {
    expect(decide([reviewerRow({ state: "complete" })])).toEqual({ kind: "pass" });
  });

  // Old gate rows may still name a tester or corrector: neither holds the gate.
  test("a legacy tester or corrector on an old gate is ignored", () => {
    const legacy = gateOf({ tester_thread_id: "TS", corrector_thread_id: "CR" });
    expect(decide([reviewerRow(), row("TS", { kind: "tester", state: "active" }), row("CR", { kind: "tester", state: "failed" })], { gate: legacy })).toEqual({ kind: "pass" });
  });

  test("request_changes with one blocking code finding is fix", () => {
    expect(decide([reviewerRow({ verdict: "request_changes" }, [finding("src/totals.ts")])])).toEqual({ kind: "fix", codeFindings: 1, required: 1, reviewer: "RV", chains: [{ branch: "feature/a", replaces: "W", findings: 1 }] });
  });

  test("two code findings are both counted", () => {
    expect(decide([reviewerRow({ verdict: "request_changes" }, [finding("src/a.ts"), finding("src/b.ts")])])).toEqual({ kind: "fix", codeFindings: 2, required: 1, reviewer: "RV", chains: [{ branch: "feature/a", replaces: "W", findings: 2 }] });
  });

  test("a nit is not a code finding: approve with only a nit passes", () => {
    expect(decide([reviewerRow({}, [finding("src/a.ts", "nit")])])).toEqual({ kind: "pass" });
  });

  test.each(["documentation/x.md", "src/docs/x.ts", "Docs/x.md", "README.md"])("a blocking finding on %s is a code finding (only a path starting with docs/ is docs)", (file) => {
    expect(decide([reviewerRow({ verdict: "request_changes" }, [finding(file)])])).toEqual({ kind: "fix", codeFindings: 1, required: 1, reviewer: "RV", chains: [{ branch: "feature/a", replaces: "W", findings: 1 }] });
  });

  test("a code finding wins over a docs finding: fix, with only the code finding counted", () => {
    const reviewer = reviewerRow({ verdict: "request_changes" }, [finding("docs/specs/x.md"), finding("src/a.ts")]);
    expect(decide([reviewer], { writers: [writerRow("SW", { created_at: BEFORE_VERDICT })] })).toEqual({ kind: "fix", codeFindings: 1, required: 1, reviewer: "RV", chains: [{ branch: "feature/a", replaces: "W", findings: 1 }] });
  });
});

describe("gateDecision: docs findings go to a Spec Writer repair, never to a fix run", () => {
  const docsReviewer = () => reviewerRow({ verdict: "request_changes" }, [finding("docs/specs/review.md")]);

  test("a docs finding with multiple gate Spec Writers escalates instead of choosing one", () => {
    const gate = gateOf({ targets: [TARGET, { ...TARGET, threadId: "SW1" }, { ...TARGET, threadId: "SW2" }] });
    const decision = decide([docsReviewer()], { gate, writers: [writerRow("SW1", { created_at: 10 }), writerRow("SW2", { created_at: 20 })] });
    expect(decision).toMatchObject({ kind: "escalate", why: expect.stringContaining("2 Spec Writers (SW1, SW2)") });
  });

  test("a docs finding with one gate Spec Writer and no repair yet is docsRepair to it", () => {
    const gate = gateOf({ targets: [TARGET, { ...TARGET, threadId: "SW1" }] });
    expect(decide([docsReviewer()], { gate, writers: [writerRow("SW1", { created_at: BEFORE_VERDICT })] })).toMatchObject({ kind: "docsRepair", replaces: expect.objectContaining({ thread_id: "SW1" }) });
  });

  test("a planned gate's docs finding with no side-lane Spec Writer escalates", () => {
    expect(decide([docsReviewer()], { gate: gateOf({ plan_thread_id: "P" }), writers: [] }).kind).toBe("escalate");
  });

  test("an unplanned gate's docs finding with no fix run is docsRepair replacing its first target", () => {
    expect(decide([docsReviewer()], { writers: [] })).toMatchObject({ kind: "docsRepair", replaces: expect.objectContaining({ thread_id: "W" }) });
  });

  test("an unplanned gate's docs finding after a ready fix run is docsRepair replacing the fix run", () => {
    expect(decide([docsReviewer(), fixerRow()], { gate: gateOf({ fixers: { "feature/a": "FX" } }), writers: [] })).toMatchObject({ kind: "docsRepair", replaces: expect.objectContaining({ thread_id: "FX" }) });
  });

  test("an unplanned gate's second docs round replaces the current repair writer, not the fix run it superseded", () => {
    const gate = gateOf({ fixers: { "feature/a": "FX" } });
    const first = writerRow("R1", { created_at: BEFORE_VERDICT, replaces_thread_id: "FX" });
    expect(decide([docsReviewer(), fixerRow({ state: "complete" })], { gate, writers: [first] })).toMatchObject({ kind: "docsRepair", replaces: expect.objectContaining({ thread_id: "R1" }) });
    const later = writerRow("R2", { created_at: BEFORE_VERDICT + 1, replaces_thread_id: "R1" });
    expect(decide([docsReviewer(), fixerRow({ state: "complete" })], { gate, writers: [{ ...first, state: "complete" }, later] })).toMatchObject({ kind: "docsRepair", replaces: expect.objectContaining({ thread_id: "R2" }) });
    expect(decide([docsReviewer(), fixerRow()], { gate, writers: [{ ...first, state: "complete" }] })).toMatchObject({ kind: "docsRepair", replaces: expect.objectContaining({ thread_id: "FX" }) });
  });

  test("an unplanned gate with a complete fix run and no live repair escalates instead of naming the complete fix run", () => {
    const gate = gateOf({ fixers: { "feature/a": "FX" } });
    const archived = writerRow("R1", { created_at: BEFORE_VERDICT, replaces_thread_id: "FX", state: "archived" });
    expect(decide([docsReviewer(), fixerRow({ state: "complete" })], { gate, writers: [archived] })).toMatchObject({ kind: "escalate" });
  });

  test("an unplanned gate on a Spec Writer target names its ready fix run, then the live repair, never the target", () => {
    const gate = gateOf({ fixers: { "feature/a": "FX" }, targets: [{ ...TARGET, threadId: "T" }] });
    const target = writerRow("T");
    expect(decide([docsReviewer(), target, fixerRow({ replaces_thread_id: "T" })], { gate, writers: [target] })).toMatchObject({ kind: "docsRepair", replaces: expect.objectContaining({ thread_id: "FX" }) });
    const first = writerRow("R1", { created_at: BEFORE_VERDICT, replaces_thread_id: "FX" });
    expect(decide([docsReviewer(), target, fixerRow({ replaces_thread_id: "T", state: "complete" })], { gate, writers: [target, first] })).toMatchObject({ kind: "docsRepair", replaces: expect.objectContaining({ thread_id: "R1" }) });
  });

  test("a busy repair created after the verdict is wait", () => {
    const repair = writerRow("SW3", { created_at: AFTER_VERDICT, state: "active" });
    expect(decide([docsReviewer()], { writers: [repair] })).toMatchObject({ kind: "wait", who: [expect.objectContaining({ thread_id: "SW3" })] });
  });

  test("a failed repair created after the verdict escalates naming it, a blocked one still escalates, an active one still waits", () => {
    const repair = (state: string) => writerRow("SW3", { created_at: AFTER_VERDICT, state });
    expect(decide([docsReviewer()], { writers: [repair("failed")] })).toMatchObject({ kind: "escalate", why: expect.stringContaining("SW3") });
    expect(decide([docsReviewer()], { writers: [repair("blocked")] })).toMatchObject({ kind: "escalate", why: expect.stringContaining("SW3") });
    expect(decide([docsReviewer()], { writers: [repair("active")] })).toMatchObject({ kind: "wait" });
  });

  test("a docs finding with a ready repair created after the verdict is settled: pass", () => {
    const repair = writerRow("SW3", { created_at: AFTER_VERDICT });
    expect(decide([docsReviewer()], { writers: [writerRow("SW1", { created_at: BEFORE_VERDICT }), repair] })).toEqual({ kind: "pass" });
  });
});

describe("gateDecision: the fix run", () => {
  const codeReviewer = () => reviewerRow({ verdict: "request_changes" }, [finding("src/a.ts")]);
  const withFixer = (fixer: Row, rows: Row[] = [codeReviewer()], writers: Row[] = []) =>
    decide([...rows, fixer], { gate: gateOf({ fixers: { "feature/a": "FX" } }), writers });

  test("a busy fix run is wait, naming it", () => {
    const decision = withFixer(fixerRow({ state: "active" }));
    expect(decision.kind).toBe("wait");
    expect((decision as { who: Row[] }).who.map((side) => side.thread_id)).toEqual(["FX"]);
  });

  test("a ready fix run settles the code findings: pass", () => {
    expect(withFixer(fixerRow())).toEqual({ kind: "pass" });
  });

  test("a blocked fix run escalates, naming chief_continue", () => {
    const decision = withFixer(fixerRow({ state: "blocked", last_report_state: "blocked" }));
    expect(decision).toMatchObject({ kind: "escalate", why: expect.stringContaining("chief_continue (threadId: FX)") });
  });

  test("a failed fix run escalates (continue it, or escalate: never a second fix)", () => {
    expect(withFixer(fixerRow({ state: "failed" })).kind).toBe("escalate");
  });

  test("a fix run that stopped before it reported is absent: fix again", () => {
    expect(withFixer(fixerRow({ state: "failed", report_seq: 0, last_report_state: null })).kind).toBe("fix");
  });

  test("a ready fix run with a settled docs repair passes", () => {
    const rows = [reviewerRow({ verdict: "request_changes" }, [finding("docs/specs/x.md"), finding("src/a.ts")])];
    expect(withFixer(fixerRow(), rows, [writerRow("SW", { created_at: AFTER_VERDICT })])).toEqual({ kind: "pass" });
  });
});

describe("gateDecision: a target changed after the gate pinned it", () => {
  test("a newer report_seq on a target is escalate naming it, even when everything else would pass", () => {
    const decision = decide([row("W", { report_seq: 2 }), reviewerRow()]);
    expect(decision.kind).toBe("escalate");
    expect((decision as { why: string }).why).toContain("W changed after the gate pinned it");
  });

  test("a target at its pinned report_seq does not escalate", () => {
    expect(decide([row("W", { report_seq: 1 }), reviewerRow()])).toEqual({ kind: "pass" });
  });

  test("one moved target among two escalates and names that one", () => {
    const second: GateTarget = { ...TARGET, threadId: "W2", branch: "feature/b" };
    const decision = decide([row("W2", { report_seq: 2 }), reviewerRow()], { gate: gateOf({ targets: [TARGET, second] }) });
    expect(decision.kind).toBe("escalate");
    expect((decision as { why: string }).why).toContain("W2 changed after the gate pinned it");
  });
});

describe("gateDecision: one fix run per independent chain branch", () => {
  const B: GateTarget = { ...TARGET, threadId: "W2", branch: "feature/b" };
  const tagged = (branch: string, file: string) => ({ ...finding(file), message: `[${branch}] Problem in ${file}` });
  const reviewer = (findings: ReturnType<typeof finding>[]) => reviewerRow({ verdict: "request_changes" }, findings);
  const both = [tagged("feature/a", "src/a.ts"), tagged("feature/b", "src/b.ts")];
  const two = (rows: Row[]) => decide([row("W2"), ...rows], { gate: gateOf({ targets: [TARGET, B], fixers: Object.fromEntries(rows.filter((each) => each.kind === "worker" && each.thread_id.startsWith("F")).map((each) => [each.branch!, each.thread_id])) }), independent: true });
  const fixerOn = (id: string, branch: string, over: Partial<Row> = {}) => fixerRow({ thread_id: id, branch, ...over });

  test("findings on both branches ask for one fix run each", () => {
    expect(two([reviewer(both)])).toEqual({ kind: "fix", codeFindings: 2, required: 2, reviewer: "RV", chains: [
      { branch: "feature/a", replaces: "W", findings: 1 }, { branch: "feature/b", replaces: "W2", findings: 1 },
    ] });
  });

  test("a branch with a live fix run is not listed again", () => {
    expect(two([reviewer(both), fixerOn("FA", "feature/a", { state: "active" })])).toMatchObject({ kind: "fix", chains: [{ branch: "feature/b", replaces: "W2", findings: 1 }] });
  });

  test("a never-reported fix run is listed, replaced by itself", () => {
    const stopped = fixerOn("FB", "feature/b", { state: "failed", report_seq: 0, last_report_state: null });
    expect(two([reviewer(both), fixerOn("FA", "feature/a"), stopped])).toMatchObject({ kind: "fix", chains: [{ branch: "feature/b", replaces: "FB" }] });
  });

  test("every routed branch live and one unfinished waits on it", () => {
    expect(two([reviewer(both), fixerOn("FA", "feature/a"), fixerOn("FB", "feature/b", { state: "active" })])).toMatchObject({ kind: "wait", who: [{ thread_id: "FB" }] });
  });

  test("a blocked fix run on one branch escalates", () => {
    expect(two([reviewer(both), fixerOn("FA", "feature/a"), fixerOn("FB", "feature/b", { state: "blocked" })])).toMatchObject({ kind: "escalate" });
  });

  test("every routed branch's fix run ready passes", () => {
    expect(two([reviewer(both), fixerOn("FA", "feature/a"), fixerOn("FB", "feature/b")])).toEqual({ kind: "pass" });
  });

  test("a branch with no findings needs no fix run", () => {
    expect(two([reviewer([tagged("feature/b", "src/b.ts")])])).toMatchObject({ kind: "fix", chains: [{ branch: "feature/b" }] });
  });

  test("untagged and unknown-tag findings route to the first chain; the counts sum to the code findings", () => {
    const decision = two([reviewer([finding("src/a.ts"), tagged("feature/zzz", "src/z.ts"), tagged("feature/b", "src/b.ts"), finding("docs/x.md")])]);
    expect(decision).toMatchObject({ kind: "fix", codeFindings: 3, chains: [{ branch: "feature/a", findings: 2 }, { branch: "feature/b", findings: 1 }] });
  });

  test("not independent: one chain, today's single fix run, every finding on it", () => {
    const decision = decide([row("W2"), reviewer(both)], { gate: gateOf({ targets: [TARGET, B] }) });
    expect(decision).toEqual({ kind: "fix", codeFindings: 2, required: 1, reviewer: "RV", chains: [{ branch: "feature/a", replaces: "W", findings: 2 }] });
  });
});

describe("gateDecision: the original verdict alone owes code fixes", () => {
  const B: GateTarget = { ...TARGET, threadId: "W2", branch: "feature/b" };
  const tagged = (branch: string, file: string) => ({ ...finding(file), message: `[${branch}] Problem in ${file}` });
  const original = (findings: ReturnType<typeof finding>[]) => reviewerRow({ thread_id: "RV0", verdict: "request_changes" }, findings);
  const advisory = (findings: ReturnType<typeof finding>[] = [], verdict = "approve") => reviewerRow({ thread_id: "RV", created_at: AFTER_VERDICT, verdict }, findings);
  const fixerOn = (id: string, branch: string, over: Partial<Row> = {}) => fixerRow({ thread_id: id, branch, ...over });
  const twoGate = (fixers: Record<string, string>) => gateOf({ targets: [TARGET, B], fixers });

  test("an advisory approve does not pass a gate whose second branch still has no fix run", () => {
    const rows = [row("W2"), original([tagged("feature/a", "src/a.ts"), tagged("feature/b", "src/b.ts")]), advisory(), fixerOn("FA", "feature/a")];
    expect(decide(rows, { gate: twoGate({ "feature/a": "FA" }), independent: true, original: rows[1] })).toMatchObject({ kind: "fix", reviewer: "RV0", required: 2, chains: [{ branch: "feature/b", replaces: "W2", findings: 1 }] });
  });

  test("an advisory finding tagged for another branch adds no fix obligation", () => {
    const rows = [row("W2"), original([tagged("feature/a", "src/a.ts")]), advisory([tagged("feature/b", "src/b.ts")], "request_changes"), fixerOn("FA", "feature/a")];
    expect(decide(rows, { gate: twoGate({ "feature/a": "FA" }), independent: true, original: rows[1] })).toEqual({ kind: "pass" });
  });

  test("a branch named like an Object.prototype member has no fix run until one is named", () => {
    const odd: GateTarget = { ...TARGET, threadId: "W5", branch: "constructor" };
    const rows = [reviewerRow({ verdict: "request_changes" }, [finding("src/a.ts")]), row("W5", { branch: "constructor" })];
    expect(decide(rows, { gate: gateOf({ targets: [odd] }) })).toMatchObject({ kind: "fix", chains: [{ branch: "constructor", replaces: "W5" }] });
  });

  test("two blocked fix runs name the first chain's, whichever was admitted first", () => {
    const rows = [row("W2"), original([tagged("feature/a", "src/a.ts"), tagged("feature/b", "src/b.ts")]), fixerOn("FA", "feature/a", { state: "blocked" }), fixerOn("FB", "feature/b", { state: "blocked" })];
    const decision = decide(rows, { gate: { ...twoGate({ "feature/b": "FB", "feature/a": "FA" }), reviewer_thread_id: "RV0" }, independent: true, original: rows[1] });
    expect(decision).toMatchObject({ kind: "escalate", why: expect.stringContaining("fix run FA is blocked") });
  });

  test("a finding for a branch whose only target is a Spec Writer escalates: no code carrier", () => {
    const rows = [row("SW", { kind: "spec-writer" }), row("W2"), reviewerRow({ verdict: "request_changes" }, [tagged("feature/a", "src/a.ts")])];
    expect(decide(rows, { gate: gateOf({ targets: [{ ...TARGET, threadId: "SW" }, B] }), independent: true })).toMatchObject({ kind: "escalate", why: expect.stringContaining("no implementation worker carries") });
  });
});

describe("fixChains and routeFindings", () => {
  const B: GateTarget = { ...TARGET, threadId: "W2", branch: "feature/b" };
  const SAME: GateTarget = { ...TARGET, threadId: "W3" };
  const WRITER: GateTarget = { ...TARGET, threadId: "SW", branch: "feature/docs" };
  const kinds: Record<string, { kind: string | null }> = { SW: { kind: "spec-writer" } };
  const rowKind = (id: string) => kinds[id] ?? { kind: null };

  test("independent: the first non-writer target per distinct branch, in order", () => {
    expect(fixChains({ targets: [TARGET, SAME, B, WRITER] }, rowKind, true).map((chain) => chain.threadId)).toEqual(["W", "W2"]);
  });

  test("not independent: the first target alone", () => {
    expect(fixChains({ targets: [TARGET, B] }, rowKind, false)).toEqual([TARGET]);
  });

  test("independent: a first target that is a writer is no chain", () => {
    expect(fixChains({ targets: [WRITER, B] }, rowKind, true).map((chain) => chain.threadId)).toEqual(["W2"]);
  });

  test("independent: a writer on a branch does not hide a later code carrier of that branch", () => {
    expect(fixChains({ targets: [{ ...TARGET, threadId: "SW" }, SAME, B] }, rowKind, true).map((chain) => chain.threadId)).toEqual(["W3", "W2"]);
  });

  test("not independent: a first target that is a writer is the one chain", () => {
    expect(fixChains({ targets: [WRITER, B] }, rowKind, false).map((chain) => chain.threadId)).toEqual(["SW"]);
  });

  test("a message is matched against each chain's exact `[branch] ` prefix, whatever the branch holds", () => {
    const odd: GateTarget = { ...TARGET, threadId: "W4", branch: "feature/part]two" };
    const routed = routeFindings([{ ...finding("src/p.ts"), message: "[feature/part]two] Fix the parser" }], [TARGET, odd]);
    expect([...routed.keys()]).toEqual(["feature/part]two"]);
  });

  test("a finding lands on exactly one branch; only branches with findings are keys", () => {
    const tagged = { ...finding("src/b.ts"), message: "[feature/b] x" };
    const routed = routeFindings([tagged, finding("src/a.ts")], [TARGET, B]);
    expect([...routed.keys()]).toEqual(["feature/b", "feature/a"]);
    expect(routed.get("feature/b")).toEqual([tagged]);
    expect([...routeFindings([tagged], [TARGET, B]).keys()]).toEqual(["feature/b"]);
  });
});
