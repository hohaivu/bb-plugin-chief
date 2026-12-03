import { commandValues, fill, readPrompt, template } from "../prompts";
import type { HostCommands } from "../host/port";
import { FINDING_FILE_MAX, FINDING_FIX_MAX, FINDING_MESSAGE_MAX, MAX_FINDINGS } from "../reportLimits";
import type { ModelSelection } from "../types";
import { EVIDENCE_RULES, GUIDELINE_RULE, SLICE_RULE } from "./reviewBrief";


/** Read at load so a missing file stops the plugin from loading; filled per review. */
const HELPER_HEADER = template("review/helper-header.md");
const HELPER_RULES = template("review/helper-rules.md");
/** The review lenses a gate reviewer can offer to helpers, in fixed order. Their rules are `src/prompts/lenses/<id>.md`. */
export const LENSES = [
  { id: "ux", name: "UX" },
  { id: "simplicity", name: "Code Simplicity" },
  { id: "edge-cases", name: "Edge Cases" },
  { id: "security", name: "Security" },
] as const;

export type Lens = { id: string; name: string; text: string };

/** The lens rules, read at call time like `loadEpicRules`: dist/prompts/lenses/ (or src/prompts/lenses/ in a source run), else the source beside a dist bundle. A lens with no readable file is left out. */
export function loadLenses(): Lens[] {
  return LENSES.flatMap(({ id, name }) => {
    const text = readPrompt(`lenses/${id}.md`);
    return text === undefined ? [] : [{ id, name, text }];
  });
}

/** The content of `review-helper-<id>.md`, lens-only: the header (naming the other offered lenses), the shared evidence rules, the targets,
 * the lens rules, the guideline rule, then the slice rule and the helper context (impact slice and guideline files) when they exist. */
export function helperPrompt(input: { targets: string; context: string; lens: { name: string; text: string }; offered: { name: string }[] }): string {
  const { targets, context, lens } = input;
  const others = input.offered.map((offered) => offered.name).filter((name) => name !== lens.name).join(", ") || "none";
  const header = fill(HELPER_HEADER, {
    lens: lens.name, others,
    maxFindings: String(MAX_FINDINGS), fileMax: String(FINDING_FILE_MAX), messageMax: String(FINDING_MESSAGE_MAX), fixMax: String(FINDING_FIX_MAX),
  }, "review/helper-header.md");
  return [
    header, "", EVIDENCE_RULES, "", "## Targets", targets, "", `## Lens: ${lens.name}`, lens.text, "", GUIDELINE_RULE,
    ...(context.includes("## Impact slice") ? [SLICE_RULE] : []),
    ...(context ? ["", context] : []),
  ].join("\n");
}

/** The `## Review helpers` lines appended to a first gate review's prompt. `dir` is the absolute folder holding each offered lens's `review-helper-<id>.md`, rendered literally. */
export function lensSection(lenses: { id: string; name: string }[], dir: string, execution: Partial<ModelSelection>, cmd: HostCommands): string[] {
  const spawn = (lens: { id: string; name: string }) =>
    cmd.spawnHelper({ execution, parentNotificationsOff: true, title: `Review helper: ${lens.name}`, promptFile: `${dir}/review-helper-${lens.id}.md` });
  const id = "<helper id>";
  return fill(HELPER_RULES, {
    waitHelper: cmd.wait(id, 540), showHelper: cmd.show(id, true), stopHelper: cmd.stop(id), outputHelper: cmd.output(id), archiveHelper: cmd.archive(id),
    lenses: lenses.map((lens) => lens.name).join(", "), lensIds: lenses.map((lens) => lens.id).join(", "),
    spawnCommands: lenses.map(spawn).join("\n"),
    maxFindings: String(MAX_FINDINGS), fileMax: String(FINDING_FILE_MAX), messageMax: String(FINDING_MESSAGE_MAX), fixMax: String(FINDING_FIX_MAX),
  }, "review/helper-rules.md", commandValues(cmd)).split("\n");
}

/** The reviewer's lens picks from its result: the lines after the first `Lenses:` line that start `<lens name>: helper|reviewer`. Null without a `Lenses:` line. Ids in `LENSES` order, each once (first match wins). */
export function lensPicks(result: string): { helper: string[]; reviewer: string[] } | null {
  const lines = result.split("\n").map((line) => line.trim());
  const start = lines.findIndex((line) => line.startsWith("Lenses:"));
  if (start < 0) return null;
  const picked = new Map<string, "helper" | "reviewer">();
  for (const line of lines.slice(start + 1)) {
    const lens = LENSES.find(({ name }) => line.startsWith(`${name}: `));
    const kind = lens && /^(helper|reviewer)\b/.exec(line.slice(lens.name.length + 2))?.[1] as "helper" | "reviewer" | undefined;
    if (lens && kind && !picked.has(lens.id)) picked.set(lens.id, kind);
  }
  const of = (kind: string) => LENSES.filter(({ id }) => picked.get(id) === kind).map(({ id }) => id);
  return { helper: of("helper"), reviewer: of("reviewer") };
}
