import { isEpicPlan, parseEpic } from "../plan/epic";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { ReviewTarget, createReviewLedger } from "../review/reviewLedger";
import { planAdmissions, type Role } from "../core/roles";
import { ACTION_ROOM, FINDING_FILE_MAX, FINDING_FIX_MAX, FINDING_MESSAGE_MAX, MAX_CARRIED_FAILS, MAX_CHAIN_HEADS, MAX_FINDINGS, MAX_PLAN_LENGTH, MAX_REPORT_FAILS, MAX_WAVES, REPORT_TEXT_MAX, SUMMARY_MAX } from "../reportLimits";
import { type FailEntry, type ManagedRow, type ReportFinding, type ReportParams, terminal } from "../types";
import type { ThreadInsert, ThreadStore } from "../db/threadStore";
import { ALERT_MARKER_ROOM, COMMAND_EXCERPT, MAX_ALERT_LENGTH, clip, failedCommand, fitLines, recordedLines, type RecordedCommand } from "../core/text";
import { scrub } from "../observe/scrub";
import { briefGaps } from "./briefGaps";
import { LENSES, lensPicks } from "../review/lenses";
import { simplifyWaves, waveTitle } from "../plan/waveSchedule";
import type { createPlanReview } from "../plan/planReview";
import type { HostCommands } from "../host/port";

/** What the report intake needs from the server; the server owns each adapter's implementation. */
export interface ReportIntakeAdapters {
  commands: HostCommands;
  store: ThreadStore<ManagedRow>;
  ledger: Pick<ReturnType<typeof createReviewLedger<ManagedRow>>, "recordVerdict" | "targets">;
  planReview: Pick<ReturnType<typeof createPlanReview<ManagedRow>>, "reportGuard" | "reportRefusal" | "clearsReview" | "completesOriginal">;
  lookupRow(threadId: string, callerProjectId: string): Promise<{ row?: ManagedRow; pending?: ThreadInsert<ManagedRow["role"], ManagedRow["state"]> }>;
  writePlan(threadId: string, projectId: string, plan: string | { body: string }[], mirrorFor?: string): Promise<{ path: string }[]>;
  writeArtifact(threadId: string, projectId: string, name: string, content: string): Promise<string>;
  /** In-batch outbox write (server.ts writeAlert). */
  writeAlert(row: ManagedRow, key: string, message: string): void;
  /** In-batch: closes the escalations opened while a planner waited on the user, once its report clears that marker. */
  resolvePlannerWaitingEscalations?(threadId: string, now: number): void;
  /** Enqueue and deliver (server.ts alertChief). */
  alertChief(row: ManagedRow, key: string, message: string): Promise<boolean>;
  /** In-batch forge comment content builders; they stay in server.ts (docs/specs/forge-comments.md names server.ts as their owner). */
  enqueueVerdictComments(row: ManagedRow, seq: number, verdict: string, findings: ReportFinding[] | undefined, result: string | undefined, recommendation: string | undefined): void;
  enqueueBlockedComment(row: ManagedRow, seq: number, blocker: string | undefined, recommendation: string | undefined): void;
  /** In-batch plan log append (server.ts appendPlanLog). */
  appendPlanLog(row: ManagedRow, entries: (FailEntry & { kind: "FAIL" })[]): void;
  /** The alert's Next line for the row as committed: nextAction(row, true) ?? waveWaitLine(row) ?? the researcher line ?? the inspect line, word for word as today. */
  actionLine(row: ManagedRow): string;
  recordedCommands(threadId: string): Promise<RecordedCommand[] | null>;
  reportStamp(threadId: string): Promise<string | null>;
  /** An epic planner's live epic.md, or null when it is missing or unreadable. */
  readEpic(threadId: string): Promise<string | null>;
  /** A fresh planner's facts.md; throws when it is missing, empty or over 40,000 characters. */
  readFacts(threadId: string): Promise<string>;
  /** Write-once artifact: an existing file is kept. */
  snapshot(threadId: string, projectId: string, name: string, source: () => Promise<string>): Promise<unknown>;
  warn(message: string): void;
  /** One chief_events row, in the caller's transaction (observe.event); unset, nothing is ledgered. */
  event?(kind: string, row: Partial<ManagedRow>, detail?: string | null): void;
}

/** contracts: intake takes it from the body; its Simplify passes bring their own, whose fenced literals the section scan would cut. */
type WaveInput = { body: string; contracts?: string; dependsOn?: number[]; stackOn?: number; design?: boolean; spec?: boolean; feature?: boolean; reshape?: boolean };

/** A ruled-out approach's identity: the same scope and text is the same dead end. */
export const failKey = (entry: Pick<FailEntry, "scope" | "text">) => `${entry.scope}\u0000${entry.text}`;

const num = (n: number) => n.toLocaleString("en-US");

/** Whether `text` has a Markdown heading (any level) starting with `name`, a regex source. */
const hasHeading = (text: string, name: string) => new RegExp(`^[ \\t]*#{1,6}[ \\t]+${name}`, "im").test(text);

const reportFrom = (role: Role, title: string, threadId: string) => `${role[0]!.toUpperCase()}${role.slice(1)} report from ${title} (${threadId})`;

/** A JSON-encoded string decoded; anything else, or a string that does not parse, as it is (checkReport refuses it). */
function decodeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}

/** Allowed finding `source` values. */
const SOURCES: string[] = ["reviewer", ...LENSES.map((lens) => lens.id)];

/** One Markdown bullet per finding of the given severity, never clipped. */
export function findingLines(list: ReportFinding[], severity: ReportFinding["severity"]) {
  return list.filter((entry) => entry.severity === severity)
    .map((entry) => `- ${entry.file}${entry.line ? `:${entry.line}` : ""}${LENSES.some((lens) => lens.id === entry.source) ? ` [${entry.source}]` : ""} — ${entry.message}${entry.fix ? ` (fix: ${entry.fix})` : ""}`);
}

/** The untrimmed text under the first heading named `name` (any level), up to the next heading of the same or higher level. Undefined without the heading. */
export function sectionOf(body: string, name: string): string | undefined {
  const heading = new RegExp(`^[ \\t]*(#{1,6})[ \\t]+${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b.*$`, "im").exec(body);
  if (!heading) return undefined;
  const start = heading.index + heading[0].length;
  const skip = /^\r?\n/.exec(body.slice(start))?.[0].length ?? 0;
  const end = new RegExp(`^[ \\t]*#{1,${heading[1]!.length}}[ \\t]`, "m").exec(body.slice(start + skip));
  return body.slice(start + skip, end ? start + skip + end.index : undefined);
}

/** A wave body's `Contracts to verify` section, trimmed. */
export function contractsOf(body: string): string | undefined {
  return sectionOf(body, "contracts to verify")?.trim() || undefined;
}

/** A wave body's `Success criteria` section, trimmed; else its Automated and Manual Verification sections with their headings; else undefined. */
export function criteriaOf(body: string): string | undefined {
  const criteria = sectionOf(body, "success criteria")?.trim();
  if (criteria) return criteria;
  const parts = ["Automated Verification", "Manual Verification"].flatMap((name) => { const text = sectionOf(body, name)?.trim(); return text ? [`${name}:\n${text}`] : []; });
  return parts.length ? parts.join("\n\n") : undefined;
}

/** Whether a spec wave body has a `## Spec baseline` heading (any level). Read at intake only. */
export function hasSpecBaseline(body: string): boolean {
  return hasHeading(body, "spec baseline\\b");
}

/** Every reason a report cannot be saved, one line per failing field: the field, its actual size or value, the limit, and the fix. */
export function checkReport(row: Pick<ManagedRow, "role" | "plan_thread_id"> & { plan_mode?: string | null }, params: Omit<ReportParams, "fails" | "findings"> & { fails?: unknown; findings?: unknown }, plan: string | unknown[] | undefined): string[] {
  const errors: string[] = [];
  const ready = params.state === "ready";
  const tooLong = (field: string, value: string | undefined, max: number, fix: string) => {
    if (value !== undefined && value.length > max) errors.push(`${field} is ${num(value.length)} characters; max ${num(max)}. ${fix}`);
  };
  const onlyWhenReady = (field: string, value: unknown) => {
    if (value !== undefined && !ready) errors.push(`${field} is only allowed when state is ready (state is "${params.state}"); remove it.`);
  };

  if (params.summary !== undefined) {
    if (!params.summary) errors.push("summary is empty; send text or omit it.");
    else tooLong("summary", params.summary, SUMMARY_MAX, "Shorten summary, or leave it unset and keep detail in result.");
  }
  if (params.state === "blocked") {
    for (const field of ["blocker", "recommendation"] as const) {
      if (!params[field]) errors.push(`${field} is missing; state blocked needs a blocker and a recommendation.`);
    }
  } else if (params.blocker !== undefined) {
    errors.push(`blocker is only for state blocked (state is "${params.state}"); remove blocker or set state to blocked.`);
  }
  tooLong("blocker", params.blocker, REPORT_TEXT_MAX, "Shorten it and move detail into result.");
  tooLong("recommendation", params.recommendation, REPORT_TEXT_MAX, "Shorten it and move detail into result.");
  if (ready && !params.result) errors.push("result is empty; a ready report needs a non-empty result.");
  onlyWhenReady("verdict", params.verdict);
  onlyWhenReady("regression", params.regression);
  onlyWhenReady("plan", params.plan);
  onlyWhenReady("findings", params.findings);
  if (params.waitingOnUser !== undefined && !(row.role === "planner" && (params.state === "active" || params.state === "blocked"))) {
    errors.push(`waitingOnUser is only for a planner's active or blocked report (role ${row.role}, state "${params.state}"); remove it.`);
  }
  if (params.epicReview !== undefined && !(isEpicPlan(row) && params.state === "active")) {
    errors.push(`epicReview is only for an epic planner's active report (role ${row.role}, state "${params.state}"); remove it.`);
  }
  // Emptiness, length and role are independent of each other and of state: each failing one gets its own line.
  if (row.role === "reviewer" && ready && !params.verdict) {
    errors.push('verdict is missing; a reviewer\'s ready report must carry "approve" when the change can ship as it stands, or "request_changes" when the worker must fix something.');
  }
  if (row.role === "advisor" && row.plan_thread_id && ready && !params.verdict) {
    errors.push("verdict is missing; a plan review's ready report requires verdict: approve or request_changes.");
  }
  if (row.role === "worker" && row.plan_thread_id && ready
    && !hasHeading(params.result ?? "", "deviations from plan")) {
    errors.push('result lacks a "## Deviations from plan" Markdown heading; a plan worker\'s ready report must list each departure from the plan and why, or "None".');
  }

  // The report intake decodes a JSON string first, so a string left here is not an array.
  if (params.fails !== undefined && !Array.isArray(params.fails)) {
    errors.push("fails: send an array of {text, scope, basis}.");
  } else if (Array.isArray(params.fails) && params.fails.length) {
    if (row.role !== "worker" && row.role !== "reviewer") errors.push(`fails is only for a worker's or reviewer's report (role is ${row.role}); remove it.`);
    if (params.fails.length > MAX_REPORT_FAILS) errors.push(`fails has ${params.fails.length} entries; max ${MAX_REPORT_FAILS}. Keep the ${MAX_REPORT_FAILS} most useful dead ends.`);
    params.fails.forEach((entry, index) => {
      for (const [field, max] of [["text", 400], ["scope", 120], ["basis", 200]] as const) {
        const name = `fails[${index}].${field}`;
        if (typeof entry?.[field] !== "string" || !entry[field]) errors.push(`${name} is empty; send text or drop the entry.`);
        else tooLong(name, entry[field], max, "Shorten it.");
      }
    });
  }

  // The report intake decodes a JSON string first, so a string left here is not an array.
  if (params.findings !== undefined) {
    if (row.role !== "reviewer") errors.push(`findings is only for a reviewer's ready report (role is ${row.role}); remove it.`);
    if (!Array.isArray(params.findings)) errors.push("findings: send an array of {file, line?, severity, message, fix?}.");
    else {
      const list = params.findings as unknown[];
      if (list.length > MAX_FINDINGS) errors.push(`findings has ${list.length} entries; max ${MAX_FINDINGS}. Keep the blocking ones and the most useful nits.`);
      list.forEach((item, index) => {
        const entry = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
        const text = (field: string, min: number, max: number) => {
          const value = entry[field];
          const name = `findings[${index}].${field}`;
          if (value === undefined && min === 0) return;
          if (typeof value !== "string" || value.trim().length < min) errors.push(`${name} is missing or empty; send text.`);
          else tooLong(name, value.trim(), max, "Shorten it.");
        };
        text("file", 1, FINDING_FILE_MAX);
        text("message", 1, FINDING_MESSAGE_MAX);
        text("fix", 0, FINDING_FIX_MAX);
        if (entry.line !== undefined && !(Number.isInteger(entry.line) && (entry.line as number) >= 1)) errors.push(`findings[${index}].line is ${JSON.stringify(entry.line)}; send a 1-based integer or omit it.`);
        if (entry.source !== undefined && !(typeof entry.source === "string" && SOURCES.includes(entry.source.trim()))) errors.push(`findings[${index}].source is ${JSON.stringify(entry.source)}; allowed ${SOURCES.join(", ")}, or omit it.`);
        if (entry.severity !== "blocking" && entry.severity !== "nit") errors.push(`findings[${index}].severity is ${JSON.stringify(entry.severity)}; allowed "blocking" or "nit".`);
      });
      const blocking = list.filter((item) => (item as { severity?: unknown } | null)?.severity === "blocking").length;
      if (params.verdict === "request_changes" && !blocking) errors.push('verdict is request_changes but findings has no "blocking" entry; add the blocking finding or send approve.');
      if (params.verdict === "approve" && blocking) errors.push(`verdict is approve but findings has ${blocking} "blocking" ${blocking > 1 ? "entries" : "entry"}; send request_changes or mark them "nit".`);
    }
  } else if (row.role === "reviewer" && ready) {
    errors.push("findings is missing; send [] when there are none.");
  }

  // The plan's own shape and rules are checked whatever the state and role; those two have their own lines.
  if (plan !== undefined) {
    if (row.role !== "planner") errors.push(`plan is only for a planner's ready report (role is ${row.role}); remove it.`);
    else if (isEpicPlan(row)) errors.push("plan is not for an epic planner: its epic.md becomes issues through chief_epic; remove plan.");
    else errors.push(...checkPlan(plan));
  } else if (row.role === "planner" && ready && !isEpicPlan(row)) {
    errors.push("plan is missing; a planner's ready report requires the full plan body, as a string or an array of {body, dependsOn, design?}.");
  }
  return errors;
}

/** The plan-shape and planner-rule lines for checkReport. Each wave is inspected
 * on its own, so one bad wave never hides another's failures; a check is skipped only when its own input is invalid. */
export function checkPlan(plan: string | unknown[]): string[] {
  const errors: string[] = [];
  const kind = (value: unknown) => value === null ? "null" : Array.isArray(value) ? "an array" : typeof value === "object" ? "an object" : `a ${typeof value}`;
  if (Array.isArray(plan) && !plan.length) return [`plan is an empty array; pass a string or an array of {body, dependsOn, design?} with 1 to ${MAX_WAVES} waves.`];
  const multi = typeof plan !== "string";
  const items: unknown[] = multi ? plan : [{ body: plan }];
  if (items.length > MAX_WAVES) errors.push(`plan has ${items.length} waves; max ${MAX_WAVES}. Merge waves.`);
  // Per wave: its trimmed body (undefined when missing or not a string), the legal earlier waves it may build on
  // ("any" when dependsOn is not an array), its parent when dependsOn passed every check (null = chain head), and whether design is true.
  const bodies: (string | undefined)[] = [];
  const maybeParents: (number[] | "any")[] = [];
  const parents: (number | null | undefined)[] = [];
  const designs: boolean[] = [];
  items.forEach((item, index) => {
    const n = index + 1;
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      errors.push(`plan wave ${n} is ${kind(item)}, not an object; use {body, dependsOn, design?}.`);
      bodies.push(undefined); maybeParents.push("any"); parents.push(undefined); designs.push(false);
      return;
    }
    const wave = item as { body?: unknown; dependsOn?: unknown; design?: unknown; spec?: unknown; feature?: unknown; reshape?: unknown };
    const name = multi ? `plan wave ${n} body` : "plan";
    const body = typeof wave.body === "string" ? wave.body.trim() : undefined;
    bodies.push(body);
    if (body === undefined) errors.push(`${name} is ${wave.body === undefined ? "missing" : kind(wave.body)}; send the wave's Markdown text as a string, with its own "## Contracts to verify" heading.`);
    else if (!body) errors.push(`${name} is empty; send the plan text.`);
    else if (body.length > MAX_PLAN_LENGTH) errors.push(`${name} is ${num(body.length)} characters; max ${num(MAX_PLAN_LENGTH)}. ${multi ? "Split the wave." : "Split it into waves."}`);
    const checkBoolean = (field: "design" | "spec" | "feature" | "reshape") => {
      const value = wave[field];
      if (value !== undefined && typeof value !== "boolean") errors.push(`plan wave ${n} ${field} is ${JSON.stringify(value)} (${typeof value}); allowed true or false. Send a boolean, or drop ${field}.`);
    };
    checkBoolean("design");
    designs.push(wave.design === true);
    if ("test" in wave) errors.push(`plan wave ${n}: test waves are gone; a wave carries its own tests and Verify command. Drop test.`);
    checkBoolean("spec");
    if (wave.spec === true && wave.design === true) {
      errors.push(`plan wave ${n} is spec: true and design: true; spec marks an implementation wave only.`);
    } else if (wave.spec === true && body && !hasHeading(body, "spec delta")) {
      errors.push(`plan wave ${n} is spec: true but lacks a "## Spec delta" Markdown heading naming the docs the Spec Writer changes; add one, or drop spec.`);
    }
    for (const flag of ["feature", "reshape"] as const) {
      checkBoolean(flag);
      if (wave[flag] === true && wave.design === true) {
        errors.push(`plan wave ${n} is ${flag}: true and design: true; feature and reshape mark an implementation wave only.`);
      }
    }
    if (body && hasSpecBaseline(body) && wave.spec !== true) {
      errors.push(`plan wave ${n} has a "## Spec baseline" heading but is not spec: true; a baseline belongs to the spec wave that creates a new docs/specs file. Mark the wave spec: true, or drop the heading.`);
    }
    const deps = wave.dependsOn;
    const bad = (what: string, fix: string) => errors.push(`plan wave ${n} dependsOn is ${JSON.stringify(deps)}, ${what}; ${fix}`);
    if (deps === undefined) {
      if (multi) errors.push(`plan wave ${n} dependsOn is missing; every wave states it: [] for an independent chain head (its own branch and PR), or [k] for the one earlier wave it builds on.${n === 1 ? " Wave 1: use []." : ""}`);
      // A string plan is one head; a missing array-plan link blocks the follow-on checks like an invalid one.
      if (multi) { maybeParents.push("any"); parents.push(undefined); } else { maybeParents.push([]); parents.push(null); }
      return;
    }
    if (!Array.isArray(deps)) {
      bad(`${kind(deps)}, not an array`, "use [] or [k] with k the 1-based earlier wave.");
      maybeParents.push("any"); parents.push(undefined);
      return;
    }
    // Type, count and range are independent: report each that fails, so one fix pass clears them all.
    const nonIntegers = deps.filter((k) => !Number.isInteger(k));
    const outOfRange = deps.filter((k) => Number.isInteger(k) && (k < 1 || k >= n));
    if (nonIntegers.length) bad(`entries ${JSON.stringify(nonIntegers)} are not integers`, "use 1-based wave numbers.");
    if (deps.length > 1) bad(`${deps.length} entries but max is 1`, "name only the wave it builds on.");
    if (outOfRange.length) bad(`${JSON.stringify(outOfRange)} ${outOfRange.length > 1 ? "are not earlier waves" : "is not an earlier wave"}`, n === 1 ? "wave 1 depends on nothing; use []." : `use [] or one wave from 1 to ${n - 1}.`);
    maybeParents.push(deps.filter((k) => Number.isInteger(k) && k >= 1 && k < n));
    parents.push(nonIntegers.length || outOfRange.length || deps.length > 1 ? undefined : deps[0] ?? null);
  });
  // ponytail: headings inside code blocks are deliberately out of scope (user decision).
  // The heading must be in some wave, so it is demanded whenever no readable body has it, even if another body is unreadable.
  if (!bodies.some((body) => body !== undefined && hasHeading(body, "what we(?:'re|’re| are) not doing"))) {
    errors.push(`plan lacks a "## What we're NOT doing" Markdown heading (any level, not bold text) in some wave; add one.${typeof plan === "string" && plan.startsWith("[")
      ? " If you meant to send several waves, pass plan as an actual array of {body, dependsOn}, not a JSON string: dependsOn [] for a chain head, [k] for a wave that continues wave k." : ""}`);
  }
  bodies.forEach((body, index) => {
    if (body !== undefined && !contractsOf(body)) errors.push(`plan wave ${index + 1} lacks a "## Contracts to verify" Markdown heading listing the invariants its worker must keep and its reviewer will check (a heading, not bold text); add one.`);
  });
  // A design wave is a chain tip when no later wave could build on it; a later wave whose dependsOn is not an array might, so it blocks the check.
  designs.forEach((design, index) => {
    const n = index + 1;
    if (design && maybeParents.every((candidates, other) => other <= index || (candidates !== "any" && !candidates.includes(n)))) {
      errors.push(`plan wave ${n} is design: true but no wave builds on it; follow it with the wave that implements it (dependsOn [${n}] or the next wave), or drop design.`);
    }
  });
  // stackOn: an earlier implementation wave, on another chain, that a chain head builds on. Skipped on a wave whose dependsOn is invalid.
  items.forEach((item, index) => {
    const stackOn = typeof item === "object" && item !== null ? (item as { stackOn?: unknown }).stackOn : undefined;
    if (stackOn === undefined) return;
    const n = index + 1;
    const bad = (what: string, fix: string) => errors.push(`plan wave ${n} stackOn is ${JSON.stringify(stackOn)}, ${what}; ${fix}`);
    if (typeof stackOn !== "number" || !Number.isInteger(stackOn)) bad(`${kind(stackOn)}, not an integer`, "use the 1-based earlier wave number.");
    else if (stackOn < 1 || stackOn >= n) bad("not an earlier wave", n === 1 ? "wave 1 stacks on nothing; drop stackOn." : `use one wave from 1 to ${n - 1}.`);
    else {
      if (parents[index] !== undefined && parents[index] !== null) bad("but wave " + n + " is not a chain head", "stackOn goes on a wave with dependsOn [].");
      if (designs[stackOn - 1]) bad(`design wave ${stackOn}`, "stack on an implementation wave.");
    }
  });
  const taken = new Set<number>();
  parents.forEach((parent, index) => {
    if (parent === undefined || parent === null) return;
    if (taken.has(parent)) errors.push(`plan wave ${index + 1} and another wave both build on wave ${parent}; waves form chains only, so mark one of them dependsOn [] or chain it after the other.`);
    taken.add(parent);
  });
  const heads = parents.filter((parent, index) => parent === null && (items[index] as { stackOn?: unknown }).stackOn === undefined).length;
  if (heads > MAX_CHAIN_HEADS) errors.push(`plan has ${heads} independent chain heads (dependsOn [] without stackOn); max ${MAX_CHAIN_HEADS}. Make a part its own chain only when it owns separate modules or files, is worth its own PR and review, and uses none of another part's new code; chain or merge the rest.`);
  return errors;
}

export type Pointer = { line: string; name: string | null };

/** Everything the alert layout reads. All of it is decided before the first pass, so layout is pure. */
export type ReportAlertInput = {
  commands: HostCommands;
  role: Role;
  title: string;
  threadId: string;
  params: ReportParams;
  action: string;
  /** null means the event-log read failed, undefined means none was requested. */
  recorded: RecordedCommand[] | null | undefined;
  failList: readonly unknown[] | undefined;
  verdict: string | null;
  verdictPath: string | null;
  waveLines: string[];
  inlinePlans: string[];
  preview: boolean;
  /** `Read at <sha>…` for a researcher or planner report, else null. */
  stamp: string | null;
};

/** The first `<label>: text` line with text, and its line break; a list marker and bold around the label are allowed. */
const labelLine = (label: string) => new RegExp(`^[ \\t]*(?:(?:[-*+]|\\d+[.)])[ \\t]+)?(?:\\*\\*|__)?${label}(?:\\*\\*|__)?[ \\t]*:(?:\\*\\*|__)?[ \\t]*(?!(?:\\*\\*|__)?[ \\t]*$)(\\S.*)$(?:\\r?\\n)?`, "im");

/**
 * The alert is built in two tiers. The required lines, each with its own hard budget (header, a planner's lifted Goal
 * and Not doing, State, stamp, the Full report pointer, Fails, Verdict and Verdict file, action, Blocker,
 * Recommendation), have their total reserved out of the alert. Only what is left goes to optional detail: planner
 * wave paths and inline-vis lines, Recorded commands, then Result or Summary. The wave block sits after the action,
 * so the escalation banner insertAlert may prepend never pushes the next call past the cut. Whatever is cut lives unabridged in the full file:
 * report-<seq>.md, or for a reviewer's verdict its verdict-<seq>.md. Both names carry the report number,
 * so no file an earlier alert pointed at is ever overwritten.
 */
export function reportAlert(input: ReportAlertInput) {
  const { commands: cmd, role, title, threadId, params, action, recorded, failList, verdict, verdictPath, waveLines, inlinePlans, preview, stamp } = input;
  const FIELD_ROOM = 600;
  const LIFT_ROOM = 200;
  const MIN_RESULT_ROOM = 200;
  const alertRoom = MAX_ALERT_LENGTH - "[Chief lifecycle alert]\n".length - ALERT_MARKER_ROOM;
  const longLabel = "Result (clipped, full text in the report file): ";
  const inlineIntro = "Plan files, wave 1 first. To show the plan to the user, put each line below alone on its own line in your reply (not in a code block):";
  const cost = (lines: string[]) => lines.reduce((total, line) => total + line.length + 1, 0);
  let result = params.result ?? "";
  const lifted: { label: string; value: string }[] = [];
  if (role === "planner" && params.state === "ready" && waveLines.length) {
    for (const label of ["Goal", "Not doing"]) {
      const found = labelLine(label).exec(result);
      if (!found) continue;
      lifted.push({ label, value: found[1]!.trim() });
      result = (result.slice(0, found.index) + result.slice(found.index + found[0].length)).trim();
    }
  }
  return (pointer: Pointer | null) => {
    const stored = !!pointer?.name;
    const summaryLine = !!params.summary && (preview || stored || !params.result);
    const resultText = summaryLine ? params.summary! : result || null;
    // A file-bearing report (first pass long or clipped) labels its Result as clipped, and is sized for that longer
    // label; only a short, unclipped one stays plain.
    const filed = stored && !summaryLine && !preview;
    const label = filed ? longLabel : summaryLine ? "Summary: " : "Result: ";
    // A reviewer's fallback preview keeps the legacy 300; a supplied summary is budgeted like any Result.
    const cap = preview && !summaryLine ? 300 : Infinity;
    // ponytail: the pointer and Verdict file lines carry absolute storage paths unclipped; BB keeps the root short
    // (~/.bb/chief/<projectId>/<threadId>/), so the budget assumes roots well under ~1600 characters. Bound them if that changes.
    const top = [
      clip(reportFrom(role, title, threadId), 200),
      ...lifted.map(({ label, value }) => `${label}: ${clip(value, LIFT_ROOM)}`),
      `State: ${params.state}`,
      ...(stamp ? [clip(stamp, 160)] : []),
      ...(pointer ? [pointer.line] : []),
      ...(failList?.length ? [`Fails: ${failList.length} ruled out (carried to any replaces: successor)`] : []),
    ];
    const planHead = waveLines.length ? [`Plan: ${waveLines.length} wave(s)`] : [];
    const verdictLines = [...(verdict ? [`Verdict: ${verdict}`] : []), ...(verdictPath ? [`Verdict file: ${verdictPath}`] : [])];
    const actionLine = clip(action, ACTION_ROOM);
    const inspectLine = preview ? [`Full report and last output: ${cmd.chief("inspect", threadId)}`] : [];
    const recordedHead = recorded === undefined ? [] : recordedLines(recorded, 0);
    const blocker = params.state === "blocked" ? params.blocker! : null;
    const fieldCount = (blocker === null ? 0 : 1) + (params.recommendation ? 1 : 0);
    const fixedCost = cost([...top, ...planHead, ...verdictLines, actionLine, ...inspectLine, ...recordedHead]);
    const fieldRoom = Math.min(FIELD_ROOM, Math.max(100, Math.floor((alertRoom - fixedCost) / Math.max(fieldCount, 1)) - 20));
    const suffix = pointer?.name ? ` (clipped; full text in ${pointer.name})` : " (clipped)";
    const field = (name: string, value: string) => `${name}: ${value.length <= fieldRoom ? value : `${clip(value, fieldRoom - suffix.length)}${suffix}`}`;
    const fields = [...(blocker === null ? [] : [field("Blocker", blocker)]), ...(params.recommendation ? [field("Recommendation", params.recommendation)] : [])];
    const remaining = alertRoom - fixedCost - cost(fields);
    // Optional detail gets what the required lines leave, minus a floor for Result.
    let room = remaining - (resultText ? label.length + Math.min(resultText.length, cap, MIN_RESULT_ROOM) + 1 : 0);
    const waveFit = fitLines(inlinePlans.length ? [] : waveLines, room);
    room -= cost(waveFit.lines);
    const inlineFit = fitLines(inlinePlans, room - inlineIntro.length - 1, false);
    const inlineBlock = inlineFit.lines.length ? [inlineIntro, ...inlineFit.lines] : [];
    room -= cost(inlineBlock);
    const commands = recorded ? recordedLines(recorded.filter(failedCommand), room).slice(1) : [];
    const resultRoom = Math.min(cap, remaining - cost(waveFit.lines) - cost(inlineBlock) - cost(commands) - label.length - 1);
    const resultCut = !!resultText && resultText.length > resultRoom;
    const text = [
      ...top, ...planHead, ...verdictLines, actionLine, ...waveFit.lines, ...inlineBlock, ...fields, ...inspectLine,
      ...recordedHead, ...commands,
      ...(resultText && resultRoom > 0 ? [`${label}${clip(resultText, resultRoom)}`] : []),
    ].join("\n");
    const clipped = text.length > alertRoom
      || action.length > ACTION_ROOM
      || lifted.some(({ value }) => value.length > LIFT_ROOM)
      || (blocker !== null && blocker.length > fieldRoom)
      || (params.recommendation?.length ?? 0) > fieldRoom
      || waveFit.cut || inlineFit.cut
      || (!!recorded && (commands.filter((line) => !line.startsWith("  …and ")).length < recorded.length
        || recorded.some((entry) => entry.command.length > COMMAND_EXCERPT)))
      || resultCut;
    return { text, clipped };
  };
}

/** The body of verdict-<seq>.md. */
export function verdictFileBody(input: {
  threadId: string;
  verdict: string | null;
  regressionFlag: boolean;
  reviewedTargets: ReviewTarget[];
  workerThreadId: string | null | undefined;
  reviewedHeadSha: string | null | undefined;
  findingList: ReportFinding[] | undefined;
  result: string | undefined;
  recommendation: string | undefined;
}) {
  const { threadId, verdict, regressionFlag, reviewedTargets, workerThreadId, reviewedHeadSha, findingList, result, recommendation } = input;
  return [
    `# Review verdict (${threadId})`, "",
    `Verdict: ${verdict}`, ...(regressionFlag ? ["Regression: yes"] : []),
    ...(reviewedTargets.length > 1
      ? reviewedTargets.map((target) => `Reviewed worker: ${target.worker_thread_id}${target.head_sha ? ` at head ${target.head_sha}` : ""}`)
      : [`Reviewed worker: ${workerThreadId ?? "none"}`, ...(reviewedHeadSha ? [`Reviewed head: ${reviewedHeadSha}`] : [])]),
    ...(findingList?.some((entry) => entry.severity === "blocking") ? ["", "## Blocking findings", "", ...findingLines(findingList, "blocking")] : []),
    ...(findingList?.some((entry) => entry.severity === "nit") ? ["", "## Nits", "", ...findingLines(findingList, "nit")] : []),
    "", "## Findings", "", result ?? "",
    ...(recommendation ? ["", "## Recommendation", "", recommendation] : []),
  ].join("\n") + "\n";
}

/** The body of report-<seq>.md. */
export function reportFileBody(input: {
  role: Role;
  title: string;
  threadId: string;
  params: ReportParams;
  verdict: string | null;
  action: string;
  waveLines: string[];
  inlinePlans: string[];
  recorded: RecordedCommand[] | null | undefined;
  stamp?: string | null;
}) {
  const { role, title, threadId, params, verdict, action, waveLines, inlinePlans, recorded, stamp } = input;
  return [
    `# ${reportFrom(role, title, threadId)}`, "",
    `State: ${params.state}`, ...(stamp ? [clip(stamp, 160)] : []), ...(verdict ? [`Verdict: ${verdict}`] : []), `Next: ${action}`,
    ...(waveLines.length ? ["", "## Plan files", "", ...waveLines, ...inlinePlans] : []),
    ...(params.state === "blocked" ? ["", "## Blocker", "", params.blocker!] : []),
    ...(params.recommendation ? ["", "## Recommendation", "", params.recommendation] : []),
    ...(recorded === undefined ? [] : ["", "## Recorded", "", ...recordedLines(recorded, Infinity, true)]),
    ...(params.summary ? ["", "## Summary", "", params.summary] : []),
    ...(params.result ? ["", "## Result", "", params.result] : []),
  ].join("\n") + "\n";
}

/** The one owner of chief_report acceptance and publication: required state commits first, then the optional files and the alert. */
export function createReportIntake(adapters: ReportIntakeAdapters): { report(threadId: string, params: ReportParams, callerProjectId: string): Promise<boolean> } {
  const { store, ledger, planReview, lookupRow, writePlan, writeArtifact, writeAlert, resolvePlannerWaitingEscalations, alertChief, enqueueVerdictComments, enqueueBlockedComment, appendPlanLog, actionLine, recordedCommands, reportStamp, readEpic, readFacts, snapshot, warn, event } = adapters;
  async function report(threadId: string, params: ReportParams, callerProjectId: string) {
    const found = await lookupRow(threadId, callerProjectId);
    // A row recovered from spawn metadata is only a candidate until the report validates: a rejection writes nothing.
    const candidate = found.row ?? (found.pending && { role: found.pending.role, plan_thread_id: null, plan_mode: found.pending.planMode ?? null,
      research_thread_id: null, replaces_thread_id: found.pending.replacesThreadId ?? null });
    if (!candidate || candidate.role === "chief") throw new Error("chief_report is available only in managed worker, planner, reviewer, and advisor threads.");
    if (found.row && terminal(found.row.state)) {
      throw new Error(`Managed thread ${threadId} is ${found.row.state} and can no longer report.`);
    }
    // Some planners send the wave array JSON-encoded; the string branch would take it as one flat wave.
    const decoded: unknown = typeof params.plan === "string" && params.plan.startsWith("[") ? decodeJson(params.plan) : undefined;
    const plan: string | unknown[] | undefined = Array.isArray(decoded) ? decoded : params.plan;
    const reportFails = decodeJson(params.fails);
    const reportFindings = decodeJson(params.findings);
    const errors = checkReport(candidate, { ...params, fails: reportFails, findings: reportFindings }, plan);
    if (errors.length) throw new Error(`chief_report was not saved; fix all of these and call it once more:\n${errors.map((line) => `- ${line}`).join("\n")}`);
    // A fresh planner (not a revision) binds its plan to its own write-once fact report: read it before a recovered row is inserted, so a refusal writes nothing.
    const selfBind = candidate.role === "planner" && params.state === "ready" && !!plan
      && (candidate.research_thread_id === null || candidate.research_thread_id === threadId) && candidate.replaces_thread_id === null;
    let facts: string | null = null;
    if (selfBind) {
      try { facts = await readFacts(threadId); } catch (error) { throw new Error(`chief_report was not saved: ${(error as Error).message}`); }
    }
    // The launch row may have landed while the lookup awaited; keep it, as a recovery candidate has no PR or branch.
    if (found.pending && !store.get(threadId)) store.insert(found.pending);
    const row = store.get(threadId)!;
    if (isEpicPlan(row) && params.state === "ready") {
      // The epic's one advisor round must have reported, and the epic.md chief_epic will snapshot must parse.
      if (row.plan_review !== "approved" && row.plan_review !== "changes") {
        throw new Error(`chief_report was not saved: epic.md has not had its advisor review (review ${row.plan_review ?? "not requested"}). Report active with epicReview: true when epic.md is complete, wait for Chief to relay the advisor's report, correct epic.md, get the user's approval, then report ready.`);
      }
      const text = await readEpic(threadId);
      const parsed = text?.trim() ? parseEpic(text) : { errors: ["epic.md is missing or empty."] };
      if ("errors" in parsed) throw new Error(`chief_report was not saved: epic.md does not parse; fix it and report ready again:\n${parsed.errors.map((line) => `- ${line}`).join("\n")}`);
    }
    // checkReport proved the shape: a wave array here is {body, dependsOn, design?, spec?, feature?, reshape?}[], with bodies not yet trimmed if JSON-decoded.
    // Project onto the validated planner fields: a JSON-decoded wave may carry unknown keys (e.g. `absent`) the graph would obey; `contracts` always comes from the body.
    const waveList: WaveInput[] | undefined = Array.isArray(plan)
      ? (plan as WaveInput[]).map(({ body, dependsOn, stackOn, design, spec, feature, reshape }) => {
          const text = body.trim();
          return Object.fromEntries(Object.entries({ body: text, contracts: contractsOf(text), dependsOn, stackOn, design, spec, feature, reshape }).filter(([, value]) => value !== undefined)) as WaveInput;
        })
      : undefined;
    // checkPlan has capped the planner's waves at MAX_WAVES; the Simplify passes follow them, so the stored list holds up to MAX_STORED_WAVES.
    const extras = waveList ? simplifyWaves(waveList, row.branch ? `origin/${row.branch}` : "origin/HEAD") : [];
    const firstSimplify = extras.length ? waveList!.length + 1 : null;
    waveList?.push(...extras);
    const planInput: string | WaveInput[] | undefined = waveList ?? (plan as string | undefined);
    const verdict = params.state === "ready" ? params.verdict ?? null : null;
    const plannerReady = row.role === "planner" && params.state === "ready";
    // A replacement plan would drop the live advisor's gate: refuse it before the plan files or the state change.
    const guarded = planReview.reportGuard(row, plannerReady && !!planInput);
    const advisorBusy = () => {
      const refusal = guarded ? planReview.reportRefusal(threadId) : null;
      if (refusal) throw new Error(`chief_report was not saved: plan ${threadId} is in its one advisor review (${refusal.advisor.thread_id}); wait for its report before submitting a new plan.`);
    };
    advisorBusy();
    if (guarded && planAdmissions.has(threadId)) throw new Error(`chief_report was not saved: an advisor review of plan ${threadId} is starting; wait for its report before submitting a new plan.`);
    if (guarded) planAdmissions.add(threadId);
    try {
      const planWaves = plannerReady && planInput ? await writePlan(threadId, row.project_id, planInput) : null;
      // A string plan is one wave with only a body; only an array plan records feature and reshape.
      const authored: WaveInput[] = typeof planInput === "string" ? [{ body: planInput }] : planInput ?? [];
      const scheduledWaves = planWaves && planInput
        ? planWaves.map((wave, index) => {
          const { body, contracts, dependsOn, stackOn, design, spec, feature, reshape } = authored[index]!;
          const criteria = criteriaOf(body);
          return { ...wave, contracts: contracts ?? contractsOf(body)!,
            title: waveTitle(body),
            ...(criteria ? { criteria } : {}),
            ...(dependsOn ? { dependsOn } : {}),
            ...(stackOn !== undefined ? { stackOn } : {}),
            ...(design ? { design: true } : {}),
            ...(spec ? { spec: true } : {}),
            ...(typeof planInput !== "string" ? { feature: feature === true, reshape: reshape === true } : {}),
            ...(spec && hasSpecBaseline(body) ? { baseline: true } : {}) };
        })
        : null;
      // Best-effort mirror into Chief's storage: inline-vis resolves paths against the rendering thread.
      let inlinePlans: string[] = [];
      if (planWaves && planInput && row.chief_thread_id) {
        try {
          await writePlan(threadId, row.project_id, planInput, row.chief_thread_id);
          inlinePlans = planWaves.map((wave) => `::inline-vis{source="thread-storage" file="plans/${threadId}/${basename(wave.path)}"}`);
        } catch (error) {
          warn(`Could not mirror ${threadId}'s plan into Chief's storage: ${String(error)}`);
        }
      }
      // checkReport proved the shape: reportFails is an array of {text, scope, basis} or unset.
      const failList = reportFails as FailEntry[] | undefined;
      let fails: string | null = null;
      if (failList?.length) {
        const fresh = new Set(failList.map(failKey));
        const kept = (row.fails ? JSON.parse(row.fails) as FailEntry[] : []).filter((entry) => !fresh.has(failKey(entry)));
        const at = Date.now();
        const incoming = failList.filter((entry, index) => failList.findIndex((other) => failKey(other) === failKey(entry)) === index)
          .map((entry) => ({ ...entry, at }));
        fails = JSON.stringify([...kept, ...incoming].slice(-MAX_CARRIED_FAILS));
      }
      // checkReport proved the shape; only a reviewer's ready report carries findings.
      const findingList = (reportFindings as ReportFinding[] | undefined)?.map((entry) => ({ ...entry, file: entry.file.trim(), message: entry.message.trim(), ...(entry.fix !== undefined ? { fix: entry.fix.trim() } : {}), ...(entry.source !== undefined ? { source: entry.source.trim() } : {}) }));
      const regressionFlag = params.regression === true && verdict === "request_changes";
      const now = Date.now();
      // A reviewer's active_cycle counts every resume, not rejection rounds — a
      // reviewer resumed for an unrelated reason must not read as a deadlock.
      // report_seq is reserved here, so the per-report file names below never collide.
      const { report_seq: seq, result_rev: resultRev } = store.batch(() => {
        advisorBusy(); // again at the state write: an advisor may have launched while the plan files were written
        const reserved = store.reserveReport({
          threadId, state: params.state, result: params.result ?? null, summary: params.summary ?? null,
          blocker: params.state === "blocked" ? params.blocker ?? null : null,
          recommendation: params.recommendation ?? null, verdict,
          planWaves: scheduledWaves ? JSON.stringify(scheduledWaves) : null, firstSimplifyWave: firstSimplify, regression: regressionFlag ? 1 : 0, fails,
          findings: row.role === "reviewer" && findingList ? JSON.stringify(findingList) : null,
          waitingOnUser: params.waitingOnUser ? 1 : 0, now,
        });
        if (!reserved) throw new Error(`Managed thread ${threadId} is already finished and can no longer report.`);
        // The owner answered in the planner's own thread and it resumed: the Need you it waited on is answered.
        if (row.role === "planner" && row.waiting_on_user === 1 && !params.waitingOnUser) resolvePlannerWaitingEscalations?.(threadId, now);
        // An epic planner asks for its one advisor round; a decided or running round is never reset.
        if (params.epicReview) store.requestEpicReview(threadId);
        if (row.role === "advisor" && (params.state === "ready" || params.state === "blocked")) {
          store.markAdvised(threadId, now);
          // The plan's one review: the first advice from any of its advisors decides it.
          if (row.plan_thread_id) store.resolvePlanReview(row.plan_thread_id, params.state === "ready" && verdict === "approve" ? "approved" : "changes");
          if (params.state === "ready" && verdict === "request_changes") event?.("plan_review_changes", row);
        }
        if (selfBind) store.bindResearch(threadId, threadId, reserved.report_seq);
        if (plannerReady && scheduledWaves) {
          // Keep a decided review (approved/changes); reset only an unset or stale required one.
          if (planReview.clearsReview(row)) store.setPlanReview(threadId, null);
          const revised = row.replaces_thread_id ? store.get(row.replaces_thread_id) : undefined;
          if (revised && planReview.completesOriginal(revised)) store.completeSuperseded(revised.thread_id, now);
        }
        ledger.recordVerdict(row, verdict, reserved.report_seq, now);
        if (params.state === "blocked") event?.("blocked", row, clip(params.blocker?.split("\n")[0] ?? "", 160));
        if (row.role === "worker" && params.state === "ready") {
          // Scrub before the cut: a cut credential no longer matches its pattern.
          for (const gap of briefGaps(sectionOf(params.result ?? "", "brief gaps"))) event?.("brief_gap", row, clip(scrub(gap), 300));
        }
        if (event && row.role === "reviewer" && verdict === "request_changes") {
          // One row per covered worker.
          const covered = ledger.targets(threadId).map((target) => target.worker_thread_id);
          for (const workerId of covered.length ? covered : row.worker_thread_id ? [row.worker_thread_id] : []) {
            event("request_changes", store.get(workerId) ?? { thread_id: workerId, project_id: row.project_id });
          }
        }
        if (row.role === "reviewer" && verdict) {
          const picks = event && lensPicks(params.result ?? "");
          if (picks) event!("review_lenses", row, JSON.stringify(picks));
          enqueueVerdictComments(row, reserved.report_seq, verdict, findingList, params.result, params.recommendation);
        } else if (row.role === "worker" && params.state === "blocked") {
          enqueueBlockedComment(row, reserved.report_seq, params.blocker, params.recommendation);
        }
        // Same transaction as the state commit: a crash before the full alert below still leaves Chief a pointer.
        // The final alert's key shares the report: kind, so it evicts this row while undelivered.
        if (row.chief_thread_id) {
          const body = clip(params.summary ?? params.result ?? "", 300);
          writeAlert(row, `report:${row.active_cycle}:pending-${reserved.report_seq}`, [
            `${row.title} (${threadId}) reported ${params.state} (report ${reserved.report_seq}).`,
            ...(body ? [body] : []),
            `The full alert could not be built; run chief_inspect ${threadId}.`,
          ].join("\n"));
        }
        // A plan worker's fails also reach its peer waves through chief_log, so it need not post them twice.
        if (row.role === "worker" && row.plan_thread_id && failList?.length) {
          appendPlanLog(row, failList.map((entry) => ({ ...entry, kind: "FAIL" as const })));
        }
        return reserved;
      });
      if (facts !== null) {
        // On failure boundFacts recreates it from facts.md on its next read.
        await snapshot(threadId, row.project_id, `facts-approved-r${seq}.md`, async () => facts!).catch((error) => warn(`Could not write ${threadId}'s fact snapshot: ${String(error)}`));
      }
      const current = store.get(threadId)!;
      const action = actionLine(current);
      const recorded = row.role === "worker" && params.state === "ready" ? await recordedCommands(threadId) : undefined;
      const verdictName = `verdict-${seq}.md`;
      const reportName = `report-${seq}.md`;
      const reviewerVerdict = row.role === "reviewer" && !!verdict;
      // Best-effort: the verdict is in the DB either way, so a failed write only loses the file.
      let verdictPath: string | null = null;
      const reviewedTargets = reviewerVerdict ? ledger.targets(threadId) : [];
      if (reviewerVerdict) {
        try {
          const verdictBody = verdictFileBody({
            threadId, verdict, regressionFlag, reviewedTargets, workerThreadId: row.worker_thread_id, reviewedHeadSha: row.reviewed_head_sha,
            findingList, result: params.result, recommendation: params.recommendation,
          });
          verdictPath = await writeArtifact(threadId, row.project_id, verdictName, verdictBody);
        } catch (error) {
          warn(`Could not write ${threadId}'s verdict file: ${String(error)}`);
        }
      }
      const longResult = (params.result?.length ?? 0) > SUMMARY_MAX;
      // A reviewer's full findings live in the verdict file: the alert carries a preview and where to read the rest.
      const preview = reviewerVerdict && !!verdictPath && !!params.result;
      const waveLines = plannerReady && planWaves ? planWaves.map((wave, index) => `Wave ${index + 1} of ${planWaves.length}: ${wave.path}`) : [];
      // Optional enrichment: the state, seq and pending alert are already committed above.
      const stamp = row.role === "researcher" || row.role === "planner" ? await reportStamp(threadId) : null;
      const layout = reportAlert({ commands: adapters.commands, role: row.role, title: row.title, threadId, params, action, recorded, failList, verdict, verdictPath, waveLines, inlinePlans, preview, stamp });
      // Long-or-clipped is decided from this first pass; the pass that follows only adds the pointer.
      const first = layout(null);
      let alert = first.text;
      let reportPath: string | null = null;
      if (reviewerVerdict) {
        // A reviewer with a verdict never gets a report file: its verdict file is the full report.
        if (!verdictPath) alert = layout({ line: `Full report: could not write ${verdictName} (see the plugin log)`, name: null }).text;
        else if (longResult || first.clipped) alert = layout({ line: `Full report: ${verdictPath}`, name: verdictName }).text;
      } else if (longResult || first.clipped) {
        let pointer: Pointer;
        try {
          reportPath = await writeArtifact(threadId, row.project_id, reportName, reportFileBody({
            role: row.role, title: row.title, threadId, params, verdict, action, waveLines, inlinePlans, recorded, stamp,
          }));
          pointer = { line: `Full report: ${reportPath}`, name: reportName };
        } catch (error) {
          warn(`Could not write ${threadId}'s report file: ${String(error)}`);
          pointer = { line: `Full report: could not write ${reportName} (see the plugin log)`, name: null };
        }
        alert = layout(pointer).text;
      }
      // Guarded by report_seq, and report_path also by result_rev: a slow write never attaches its path to a
      // newer report, nor to a result chief_complete replaced meanwhile (even with identical text). Always runs, so a
      // report without a verdict still clears the previous verdict_path as the main UPDATE used to.
      store.attachReportFiles(threadId, seq, resultRev, verdictPath, reportPath);
      const contentKey = createHash("sha1").update(alert).digest("hex").slice(0, 16);
      return alertChief(store.get(threadId) ?? current, `report:${current.active_cycle}:${contentKey}`, alert);
    } finally { if (guarded) planAdmissions.delete(threadId); }
  }
  return { report };
}
