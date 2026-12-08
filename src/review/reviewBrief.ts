import { REVIEW_ONLY } from "../core/roles";
import { recordedLines } from "../core/text";
import { isWriter } from "../plan/waveSchedule";
import { commandValues, fill, prompt, template } from "../prompts";
import type { HostCommands } from "../host/port";

/** Read at load so a missing file stops the plugin from loading; the templates are filled per review. */
const REVIEWER_RULES = template("review/reviewer-rules.md");
const NATIVE_DESIGN = template("review/native-design.md");
const RESHAPE_NIT = prompt("review/native-design-reshape-nit.md");
const RESHAPE_JUDGE = prompt("review/native-design-reshape-judge.md");
const CONTEXT_FILE = prompt("review/reviewer-context-file.md");
const GATE_RULE = prompt("review/gate-rule.md");
const DOCS_OWNERSHIP = prompt("review/docs-ownership.md");
/** Shared with the lens helper files (src/review/lenses.ts): one source for each rule. */
export const EVIDENCE_RULES = prompt("review/evidence-rules.md");
export const GUIDELINE_RULE = prompt("review/guideline-rule.md");
export const SLICE_RULE = "Use the impact slice only as reference for contract mismatches (a callee's real signature or contract, a caller's expectations); never report a finding on a slice line.";


/** Shared reviewer prompt: REVIEW_ONLY and the chief_report/verdict contract are
 * identical for a worker's reviewer and a branch/PR reviewer. Invariant rules come
 * first so the prefix caches; every per-run line sits under `## This review`. */
export function reviewerPrompt(opts: {
  subject: string;
  chiefThreadId: string | null;
  focus?: string;
  provenance: string[];
  /** True when the review is pinned to a head commit instead of a worktree. */
  pinned?: boolean;
  /** True when a reviewed target is a pull request (its description is a brief). */
  pullRequest?: boolean;
  /** Verification gaps Chief accepted before the review; rendered as Manual Verification, never a finding alone. */
  acceptedGaps?: string;
  /** The native-design check applies (a feature wave, unplanned work or a branch review). Default true. */
  feature?: boolean;
  /** A reshape wave is reviewed (adds the reshape sentences to the native-design check). Default false. */
  reshape?: boolean;
  /** The brief names a review-context file (adds the read-in-full policy to the prefix). Default false. */
  contextFile?: boolean;
  /** A managed-work review gate (adds the gate rule). Default false. */
  gate?: boolean;
  commands: HostCommands;
}) {
  const { feature = true, reshape = false } = opts;
  return [
    fill(REVIEWER_RULES, {
      reviewOnly: REVIEW_ONLY,
      evidenceRules: EVIDENCE_RULES,
      guidelineRule: GUIDELINE_RULE,
      nativeDesign: feature ? fill(NATIVE_DESIGN, { reshapeNit: reshape ? RESHAPE_NIT : "", reshapeJudge: reshape ? RESHAPE_JUDGE : "" }, "review/native-design.md") : "",
      contextFile: opts.contextFile ? CONTEXT_FILE : "",
      gateRule: opts.gate ? GATE_RULE : "",
    }, "review/reviewer-rules.md", commandValues(opts.commands)),
    "## This review",
    opts.subject,
    `Report your findings to ${opts.chiefThreadId ? `Chief thread ${opts.chiefThreadId}` : "Chief"} with chief_report, state ready, and a verdict.`,
    ...(opts.focus ? [`Review focus: ${opts.focus}`] : []),
    ...(opts.acceptedGaps ? [
      "## Accepted gaps (Manual Verification)",
      opts.acceptedGaps,
      "Chief accepted these gaps before this review. They are not missing verification evidence: list each under Manual Verification in result, and never make a finding of a listed gap alone.",
    ] : []),
    opts.pinned
      ? opts.pullRequest
        ? "Inspect the pinned pull request commit and the pull request description; do not rely only on the worker's claims."
        : "Inspect the pinned commit; do not rely only on the worker's claims."
      : "Inspect the actual worktree and evidence; do not rely only on the worker's claims.",
    ...opts.provenance,
  ].join("\n");
}

/** The forge's head for a pull request, read when the review starts. */
export interface PinnedHead { branch: string; sha: string; base: string }

/** One worker a review covers, with the head the forge reported for it (null: not readable, not pinned). */
export interface BriefTarget {
  threadId: string;
  title: string;
  prUrl: string | null;
  branch: string | null;
  reportSeq: number;
  /** Whether the worker has reported a result. */
  hasResult: boolean;
  reportPath: string | null;
  /** Short excerpts of its report (Deviations from plan, Automated Verification), each already cut to fit. Optional: older callers omit it. */
  excerpts?: string[];
  head: PinnedHead | null;
  /** Not pinned only: the target's plan base (stacked or branch-based wave), `skipped` while unresolved; absent = the project default branch. */
  planBase?: { base: string } | { skipped: string } | null;
  kind?: "designer" | "spec-writer" | null;
  /** side: a Spec Writer that works in its own side worktree and folds docs/ onto the chain branch; its own commits are its Fold base..Fold head range.
   * Absent or implementation: every other worker, checked from its Base commit. */
  lane?: "side" | "implementation";
  /** The earlier implementation-lane workers of its replaces: chain that reported, newest first (at most 4); a side-lane writer is a target of its own and
   * is never listed here (a side writer's own target lists its replaced writers). recorded is set for a single-target review. */
  earlier?: { threadId: string; kind: "designer" | "spec-writer" | null; reportPath: string | null; lane?: "side" | "implementation"; recorded?: string[] }[];
}

export interface ReviewBriefInput {
  commands: HostCommands;
  /** The worker chief_review named; its head is `head`, and it is one of `targets` unless a plan review reaches it through another. */
  worker: BriefTarget & {
    kind: "designer" | "spec-writer" | null;
    /** Its brief, already cut to fit; null when it has none. */
    brief: string | null;
    /** What it reported, already cut to fit: its summary, else the start of its result. */
    reported: string;
  };
  targets: BriefTarget[];
  /** The plan's wave files, and the 1-based waves this review's branch carries. */
  wavePaths: string[];
  chain: number[];
  /** The waves' contract text, already cut to fit. */
  contractLines: string[];
  /** The same waves' success criteria, already cut to fit, and the chain waves with none stored. Optional: older callers omit them. */
  criteriaLines?: string[];
  criteriaMissing?: number[];
  /** Chief's bypassed Spec Writer steps (chief_skip_specs), one line each with the reason, already cut to fit. Optional: older callers omit it. */
  specWaiverLines?: string[];
  /** The chain's spec: true implementation waves Chief did not bypass: a Spec Writer committed docs/ from each one's Spec delta in parallel with its worker. Optional: older callers omit it. */
  specWaves?: number[];
  /** Every side-lane Spec Writer of those waves in any state, newest last: each report names its Fold base..Fold head range. Optional: older callers omit it. */
  sideWriters?: { threadId: string; wave: number; reportPath: string | null }[];
  /** The Spec Writers of this task (taskWriters, any lane, any state) across the covered targets, with where to read each report. Optional: older callers omit it. */
  writers?: { threadId: string; reportPath: string | null }[];
  /** Unplanned work whose task chain holds a Spec Writer. Optional: older callers omit it. */
  specUnplanned?: boolean;
  /** A reviewed, unbypassed spec wave has a `## Spec baseline`. Optional: older callers omit it. */
  specBaseline?: boolean;
  /** The recorded-commands lines (BB's own event log), already rendered. */
  recordedLines: string[];
  /** The newest open reviewer with a result, its verdict already rendered; null when none. */
  previous: { threadId: string; preview: string[]; recommendation: string | null } | null;
  focus?: string;
  /** Verification gaps Chief accepted before the review (chief_review acceptedGaps). Optional. */
  acceptedGaps?: string;
  chiefThreadId: string | null;
  /** The absolute path review-context.md was written to before the launch; null or absent: the prompt inlines the context. */
  contextPath?: string | null;
  /** Rule blocks: the native-design check (default true), its reshape sentences (default false) and `## Docs ownership` (default true). */
  feature?: boolean;
  reshape?: boolean;
  docs?: boolean;
  /** Per target: file:line pointers outside its diff, or why they could not be computed; `changed` and `docsHistory` are the slice's Git listings (null: unknown). Optional: older callers omit it. */
  impactSlices?: { threadId: string; branch: string | null; lines?: string[]; entries?: number; guidelines?: string[]; changed?: string[] | null; docsHistory?: boolean | null; skipped?: string }[];
}

/** The sections review-context.md holds, with the parts of them the prompt refers to. Pure. */
function contextSections(input: ReviewBriefInput) {
  const { worker, targets, wavePaths, chain, previous, specWaiverLines = [], sideWriters = [] } = input;
  // A pinned pull request's description is its brief; a branch-only pin (no prUrl) keeps the worker brief and report.
  const head = worker.prUrl ? worker.head : null;
  const many = targets.length > 1;
  // In a plan review only a branch-only named worker keeps its brief and report: a pull request's description stands in for them.
  const own = !worker.prUrl;
  const briefSection = worker.brief && (many ? own : !head) ? ["## The brief this work was given", worker.brief] : [];
  const recordedSection = many ? [] : ["## Recorded commands (from the worker's event log)", ...input.recordedLines];
  const reportSection = many
    ? targets.flatMap((target) => target.hasResult ? [
      `## The report of worker ${target.threadId}`,
      ...(own && target.threadId === worker.threadId ? [worker.reported] : []),
      ...(target.excerpts ?? []),
      ...(target.reportPath ? [`Full report: ${target.reportPath}`] : []),
      `Full report and last output: ${input.commands.chief("inspect", target.threadId)}`, "",
    ] : [])
    : worker.hasResult ? [
      head ? "## The worker's report file" : "## What the worker reported",
      ...(head ? [] : [worker.reported]),
      ...(worker.excerpts ?? []),
      ...(worker.reportPath ? [`Full report: ${worker.reportPath}`] : []),
      `Full report and last output: ${input.commands.chief("inspect", worker.threadId)}`,
    ] : [];
  const previousSection = previous ? [
    `## The previous review (${previous.threadId})`,
    ...previous.preview,
    ...(previous.recommendation ? [`Recommendation: ${previous.recommendation}`] : []),
  ] : [];
  const planSection = wavePaths.length ? [
    many
      ? `## Plan: ${wavePaths.length} wave${wavePaths.length > 1 ? "s" : ""}, one branch per chain`
      : `## Plan: this branch carries wave${chain.length > 1 ? "s" : ""} ${chain.join(", ")} of ${wavePaths.length}`,
    ...chain.map((n) => `Wave ${n} of ${wavePaths.length}: ${wavePaths[n - 1]}`),
  ] : [];
  const slices = input.impactSlices ?? [];
  const sliceSection = slices.length ? [
    "## Impact slice",
    ...slices.flatMap((slice) => [
      ...(many ? [`### ${slice.branch ?? "no branch"} (worker ${slice.threadId})`] : []),
      ...(slice.lines ?? [`Skipped: ${slice.skipped}.`]),
    ]),
  ] : [];
  const listed = slices.filter((slice) => slice.guidelines);
  const guidelineSection = listed.length ? [
    "## Guideline files",
    ...listed.flatMap((slice) => [
      ...(many ? [`### ${slice.branch ?? "no branch"} (worker ${slice.threadId})`] : []),
      ...slice.guidelines!,
    ]),
  ] : [];
  const withEarlier = (many ? targets : [worker]).filter((target) => target.earlier?.length);
  const earlierSection = withEarlier.length ? [
    "## Earlier workers on this branch",
    ...withEarlier.flatMap((target) => [
      ...(many ? [`### Before worker ${target.threadId}`] : []),
      ...target.earlier!.flatMap((earlier) => [
        `- ${earlier.kind ?? "worker"} ${earlier.threadId}: ${earlier.reportPath ? `Full report: ${earlier.reportPath}; ` : ""}${input.commands.chief("inspect", earlier.threadId)}`,
        ...(earlier.recorded ?? []).map((line) => `  ${line}`),
      ]),
    ]),
  ] : [];
  const specWaiverSection = specWaiverLines.length ? ["## Bypassed Spec Writer steps", ...specWaiverLines] : [];
  const sideWriterSection = sideWriters.length ? [
    "## Side-lane Spec Writers",
    ...sideWriters.map((writer) => `- wave ${writer.wave} Spec Writer ${writer.threadId}: ${writer.reportPath ? `Full report: ${writer.reportPath}; ` : ""}${input.commands.chief("inspect", writer.threadId)}`),
  ] : [];
  const sections = [briefSection, recordedSection, reportSection, earlierSection, previousSection, planSection, sideWriterSection, specWaiverSection, sliceSection, guidelineSection].filter((lines) => lines.length);
  return { briefSection, recordedSection, reportSection, earlierSection, withEarlier, helperSlice: sliceSection.length > 0,
    context: sections.map((lines) => lines.join("\n")).join("\n\n"),
    // A lens helper gets only the slice and the guideline files; helperPrompt adds the slice rule when the slice section exists.
    helperContext: [sliceSection, guidelineSection].filter((lines) => lines.length).map((lines) => lines.join("\n")).join("\n\n"),
  };
}

/** The long provenance a reviewer reads from review-context.md. Pure: it renders what startReview gathered and reads nothing else. */
export function reviewContext(input: ReviewBriefInput): string {
  return contextSections(input).context;
}

/** The prompt a worker's reviewer starts from, plus the context it names (review-context.md, written before the launch),
 * and the lens helper parts: `targets` (one line per pull request or branch, without fetch/checkout steps) and `helperContext` (the impact slice and guideline files only) and `helperSlice` (whether that holds an impact slice section). Pure. */
export function reviewBrief(input: ReviewBriefInput): { prompt: string; context: string; targets: string; helperContext: string; helperSlice: boolean } {
  const { worker, targets, wavePaths, chain, contractLines, criteriaLines = [], criteriaMissing = [], previous, specWaiverLines = [], specWaves = [], sideWriters = [], writers = [], specUnplanned = false, specBaseline = false, contextPath = null, docs = true } = input;
  const specGate = specWaves.length > 0 || specUnplanned;
  const head = worker.head;
  const many = targets.length > 1;
  const plural = many ? "s" : "";
  const pinnedAll = targets.every((target) => target.head);
  const { briefSection, recordedSection, reportSection, earlierSection, withEarlier, context, helperContext, helperSlice } = contextSections(input);
  const slices = input.impactSlices ?? [];
  const scopeText = (pinned: PinnedHead) => `\`git diff origin/${pinned.base}...${pinned.sha}\``;
  const kindName = (target: BriefTarget) => target.kind === "spec-writer" ? (target.lane === "side" ? "side-lane Spec Writer" : "Spec Writer") : target.kind ?? "worker";
  // One line per pull request (pinned) or per branch (not pinned), naming every worker under it.
  const groups = new Map<string, BriefTarget[]>();
  for (const target of targets) {
    const key = target.head ? `pr ${target.prUrl ?? target.head.branch}` : `branch ${target.branch ?? target.threadId}`;
    groups.set(key, [...groups.get(key) ?? [], target]);
  }
  // steps false: the same line without the fetch/checkout clause, for a helper that inspects through explicit refs.
  const groupLine = (group: BriefTarget[], steps: boolean) => {
    const first = group[0]!;
    const pinned = first.head;
    if (pinned) {
      return `- ${first.prUrl ? `${first.prUrl} (branch ${pinned.branch}, ` : `branch ${pinned.branch} (`}targeting ${pinned.base}), pinned to ${pinned.sha}: ${steps ? `\`git fetch origin ${pinned.base} ${pinned.branch} && git checkout --detach ${pinned.sha}\`, then review` : "review"} ${scopeText(pinned)}. Workers: ${group.map((target) => `${kindName(target)} ${target.threadId} “${target.title}”`).join("; ")}.`;
    }
    const prUrl = group.find((target) => target.prUrl)?.prUrl;
    const pb = first.planBase;
    const range = pb && "skipped" in pb
      ? `its plan base is unresolved (${pb.skipped}), so the base-dependent diff is unavailable: review only what you can read from \`origin/${first.branch}\` itself and say the range could not be checked, never diff against the default branch`
      : `review \`git diff ${pb ? `origin/${pb.base}` : "<the project's default branch>"}...origin/${first.branch}\``;
    return `- branch ${first.branch}${prUrl ? ` (${prUrl})` : ""}, head not readable, not pinned: ${steps ? `\`git fetch origin ${first.branch}\`, then ` : ""}${range}. Workers: ${group.map((target) => `${kindName(target)} ${target.threadId} “${target.title}” (the verdict binds to its report ${target.reportSeq})`).join("; ")}.`;
  };
  // PR wording follows prUrl; pin status only selects checkout and diff scope.
  const pinnedGroups = [...groups.values()].filter((group) => group[0]!.head && group[0]!.prUrl).length;
  const branchGroups = groups.size - pinnedGroups;
  const anyPr = Boolean(worker.prUrl) || targets.some((target) => target.prUrl);
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const groupCount = !branchGroups ? count(pinnedGroups, "pull request", "pull requests")
    : !pinnedGroups ? count(branchGroups, "branch", "branches")
      : `${count(pinnedGroups, "pull request", "pull requests")} and ${count(branchGroups, "branch", "branches")} without a pinned pull request`;
  const specWriterTargets = (many ? targets : [worker]).filter((target) => isWriter(target.kind) && target.lane !== "side");
  const sideWriterTargets = (many ? targets : [worker]).filter((target) => isWriter(target.kind) && target.lane === "side");
  // On a spec-bearing chain every earlier worker is checked on its own interval: a docs/ path outside a Spec Writer's is scope drift.
  const earlierScoped = withEarlier.flatMap((target) => target.earlier!.filter((earlier) => earlier.lane !== "side" && (specGate || isWriter(earlier.kind))));
  const readsReports = reportSection.length > 0 || earlierSection.length > 0;
  const prompt = reviewerPrompt({
    commands: input.commands,
    pinned: pinnedAll,
    pullRequest: anyPr,
    feature: input.feature,
    reshape: input.reshape,
    contextFile: Boolean(context && contextPath),
    gate: true,
    acceptedGaps: input.acceptedGaps,
    subject: many
      ? `Independently review the whole plan: ${groupCount}, started after every wave was ready. Review each target below, then give one verdict for all of them; request_changes if any target has a blocking finding, and name the branch each finding belongs to. ${anyPr ? "Read each pull request description (gh pr view <url> --json title,body, or glab mr view <url>) as its brief, and treat" : "Treat"} nothing outside a target's pinned commit as part of its change.\n${[...groups.values()].map((group) => groupLine(group, true)).join("\n")}`
      : head && !worker.prUrl
        ? `Independently review branch ${head.branch} (worker thread ${worker.threadId}: “${worker.title}”), pinned to its head commit ${head.sha} (targeting ${head.base}). First run \`git fetch origin ${head.base} ${head.branch} && git checkout --detach ${head.sha}\`, then review the diff of ${head.sha} against origin/${head.base}. Treat nothing outside that commit as part of the change.`
      : head
        ? `Independently review pull request ${worker.prUrl} (worker thread ${worker.threadId}: “${worker.title}”), pinned to its head commit ${head.sha} (branch ${head.branch}, targeting ${head.base}). First run \`git fetch origin ${head.base} ${head.branch} && git checkout --detach ${head.sha}\`. The pull request description is the brief: read it (gh pr view ${worker.prUrl} --json title,body, or glab mr view ${worker.prUrl}), then review the diff of ${head.sha} against origin/${head.base}. Treat nothing outside that commit as part of the change.`
        : `Independently review the work owned by worker thread ${worker.threadId}: “${worker.title}”.`,
    chiefThreadId: input.chiefThreadId,
    focus: input.focus,
    provenance: [
      ...(context && contextPath ? ["", `Read \`${contextPath}\` in full before reviewing.`] : []),
      ...(briefSection.length ? [
        "", "Judge the change against that brief. A trade-off the brief mandates is not a defect — say so rather than filing it as one.",
      ] : []),
      ...(anyPr ? ["", NO_COMMENTS_RULE] : []),
      ...(contractLines.length ? [
        "", "## Contracts to verify", ...contractLines,
        `Check every item against ${pinnedAll ? "the pinned commit" : "the worktree"}${plural}. An unmet item means request_changes naming it; say which items you confirmed.`,
        "An item you cannot check at the pinned commit is worker-reported: an unresolved `<…>` placeholder you cannot resolve from the reports, a fact about the worker's process (its starting HEAD, its pushes, branches it did not create), or a command that needs another repository's checkout. Confirm it from the worker's report and mark it worker-reported. It is unmet only when the report or the code contradicts it, never only because you cannot check it.",
      ] : []),
      ...(criteriaLines.length ? [
        "", "## Success criteria", ...criteriaLines,
        "Check each Automated Verification item against the recorded commands and the report excerpts: a claimed check with no record is missing evidence. List each Manual Verification item for a human to confirm.",
      ] : []),
      ...(slices.some((slice) => slice.entries) ? [SLICE_RULE] : []),
      ...(recordedSection.length ? [
        "Recorded commands are recorded by BB, not reported by the worker; a claimed check with no matching command is unverified.",
      ] : []),
      ...(worker.kind === "designer" ? [
        "", "This is design work (a Designer). Check it read-only against the brief's mode. Design tool: check the result with the tool's screenshots and confirm the worker called its finish call (e.g. `finish_working_on_nodes`). Design in code: read the artboard through the tool's MCP and compare the worker's golden or simulator PNGs against it; any visible mismatch the brief does not accept means request_changes. Never edit the design or the code.",
      ] : []),
      ...(specWriterTargets.length ? [
        `A Spec Writer changes only docs/: check its commits from the Base commit its report names to the reviewed head (git diff <base>..<head> --stat); any other path is scope drift.${many ? ` Spec Writers here: ${specWriterTargets.map((target) => target.threadId).join(", ")}.` : ""}`,
      ] : []),
      ...(sideWriterTargets.length ? [
        `A side-lane Spec Writer works in its own worktree and changes only docs/: check its Fold base..Fold head range (git diff <Fold base>..<Fold head> --stat); any path outside docs/ in it is scope drift.${many ? ` Side-lane Spec Writers here: ${sideWriterTargets.map((target) => target.threadId).join(", ")}.` : ""}`,
      ] : []),
      ...(earlierScoped.length ? [
        specGate
          ? `Check each earlier worker on its own commits only: from the Base commit its report names to the Head commit it names, else to the Base commit the next newer worker's report names. Never attribute a later worker's commits to it. A Spec Writer's path outside docs/ is scope drift. Earlier here: ${[...new Set(earlierScoped.map((earlier) => `${earlier.kind ?? "worker"} ${earlier.threadId}`))].join(", ")}.`
          : `Check each earlier Spec Writer on its own commits only: from the Base commit its report names to the Head commit it names, else to the Base commit the next newer worker's report names. Never attribute a later worker's commits to it. A Spec Writer's path outside docs/ is scope drift. Earlier here: ${[...new Set(earlierScoped.map((earlier) => `${earlier.kind} ${earlier.threadId}`))].join(", ")}.`,
      ] : []),
      ...(docs ? [
        "", "## Docs ownership",
        `The Spec Writers of this task: ${writers.map((writer) => writer.threadId).join(", ") || "none"}.`,
        DOCS_OWNERSHIP,
      ] : []),
      ...(specGate ? [
        "", `${specWaves.length ? `Wave${specWaves.length > 1 ? "s" : ""} ${specWaves.join(", ")} ${specWaves.length > 1 ? "are" : "is"} marked spec: true` : "This task ran a Spec Writer"}: ${specWaves.length ? "the plan's Spec Writer committed docs/ from each \`## Spec delta\` after the last wave was ready; the workers built from the plan. Judge the code and the tests against the plan's contracts and those docs" : "a Spec Writer committed docs/ from the Spec delta first, and the worker then implemented against them. Judge the code and the tests against those docs"}. Block only on:`,
        "(1) code that contradicts the plan's contracts or the committed docs (a conflict that stale pre-plan specs cause is a docs finding);",
        "(2) a test that contradicts them;",
        "(3) a named Spec delta item that is missing or wrong in the final docs;",
        "(4) a docs/ ownership violation (see Docs ownership);",
        "(5) in new or changed docs prose only: no lead sentence saying what the domain is for; a domain term used before it is defined (common words need no definition); sprint history, a wishlist or a code dump; a contract with no reason next to it.",
        ...(specBaseline ? ["(6) a baseline statement (current behaviour a wave's first Spec Writer documented for a new spec file, named in its report) that the Spec delta does not change and that contradicts the code at that Spec Writer's Base commit. Baseline prose is new docs prose for (5); a baseline contract marked \"Reason: not stated in the code\" meets (5)'s reason rule. Behaviour that a Spec Writer listed under Open questions is not a contract."] : []),
        "Content already correct needs no new commit. Unchanged existing docs are out of scope. ASD-STE100 sentence rules (Simplified Technical English) are nits, never blocking.",
      ] : []),
      ...(previous ? [
        "", `Check each finding of the previous review against ${pinnedAll ? "the pinned commit" : "the current worktree"}${plural}: say which were fixed and which remain. Do not re-open points it approved. A nit from the previous review that is still open never makes this round request_changes; list it as a nit again. Weigh every item under the worker's \`## Disputed findings\`. Drop a finding the evidence refutes. Keep it blocking only with a traced failure.`,
      ] : []),
      ...(wavePaths.length ? [
        "", `Review the change against the contracts, the success criteria${anyPr ? " and the pull request description" : ""}. The plan wave files in review-context.md are for lookup: open a wave file only when a finding or a scope question needs its text.`,
        ...(criteriaMissing.length ? [`Waves ${criteriaMissing.join(", ")} have no success criteria above: read only their Success criteria section in their plan file.`] : []),
      ] : []),
      ...(readsReports || wavePaths.length ? [
        [
          ...(readsReports ? ["The recorded commands and the report excerpts in review-context.md are the verification evidence and the stated deviations. Open a full report (its Full report path) only when a finding needs it: a claimed check with no recorded command, a deviation you must judge, a Base commit a scope check names, or `## Disputed findings` on a re-review. Judge each stated deviation on its merits."] : []),
          ...(wavePaths.length ? ["A change outside the plan, or a planned step skipped, that the worker did not state is scope drift: a blocking finding. Before filing it, read that wave's plan file to confirm."] : []),
        ].join(" "),
      ] : []),
      ...(specWaiverLines.length ? [
        "Chief bypassed the Spec Writer on the waves listed under `## Bypassed Spec Writer steps` in review-context.md (chief_skip_specs), each with its reason. Review those waves against their plan: missing docs/ for them is not a finding, and they get no spec gate. The bypass never covers tests, and it never excuses landed docs/ that contradict the code.",
      ] : []),
      ...(context && !contextPath ? ["", "## review-context.md", context] : []),
    ],
  });
  return { prompt, context, targets: [...groups.values()].map((group) => groupLine(group, false)).join("\n"), helperContext, helperSlice };
}

export const NO_COMMENTS_RULE = "Of the pull request, read only the description: it is the brief.";

/** The prompt of a branch or pull-request reviewer no managed worker owns. Pure. */
export function branchReviewBrief(input: { branch: string; pullRequestRef: string | null; focus?: string; acceptedGaps?: string; chiefThreadId: string; commands: HostCommands }): string {
  const { branch, pullRequestRef } = input;
  return reviewerPrompt({
    commands: input.commands,
    // This worktree is cut from the branch itself, so "its base" would be an empty diff.
    subject: pullRequestRef
      ? `Independently review pull request ${pullRequestRef} (branch ${branch}). No managed worker owns this change. This worktree is checked out on that branch: diff it against the pull request's target branch (gh pr view ${pullRequestRef} --json baseRefName, or glab mr view ${pullRequestRef}).`
      : `Independently review branch ${branch}. No managed worker owns this change. This worktree is checked out on that branch: diff it against the project's default branch (origin/HEAD).`,
    chiefThreadId: input.chiefThreadId,
    focus: input.focus,
    acceptedGaps: input.acceptedGaps,
    provenance: pullRequestRef ? ["", NO_COMMENTS_RULE] : [],
  });
}
