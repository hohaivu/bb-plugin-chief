import { commandValues, fill, readPrompt, template } from "../prompts";
import type { HostCommands } from "../host/port";
import { FINDING_FILE_MAX, FINDING_FIX_MAX, FINDING_MESSAGE_MAX, MAX_FINDINGS } from "../reportLimits";
import type { ModelSelection } from "../types";
import { EVIDENCE_RULES, GUIDELINE_RULE, SLICE_RULE } from "./reviewBrief";


/** Read at load so a missing file stops the plugin from loading; filled per review. */
const HELPER_HEADER = template("review/helper-header.md");
const HELPER_RULES = template("review/helper-rules.md");
const LIMITS = { maxFindings: String(MAX_FINDINGS), fileMax: String(FINDING_FILE_MAX), messageMax: String(FINDING_MESSAGE_MAX), fixMax: String(FINDING_FIX_MAX) };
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
 * the lens rules, the guideline rule, the slice rule when the context holds an impact slice, then the helper context (impact slice and guideline files) when it exists. */
export function helperPrompt(input: { targets: string; context: string; slice: boolean; lens: { name: string; text: string }; offered: { name: string }[] }): string {
  const { targets, context, lens } = input;
  const others = input.offered.map((offered) => offered.name).filter((name) => name !== lens.name).join(", ") || "none";
  const header = fill(HELPER_HEADER, {
    lens: lens.name, others, ...LIMITS,
  }, "review/helper-header.md");
  return [
    header, "", EVIDENCE_RULES, "", "## Targets", targets, "", `## Lens: ${lens.name}`, lens.text, "", GUIDELINE_RULE,
    ...(input.slice ? [SLICE_RULE] : []),
    ...(context ? ["", context] : []),
  ].join("\n");
}

export interface LensHelperTarget {
  execution: Partial<ModelSelection>;
  permissionMode?: string | null;
}

/** The `## Review helpers` lines appended to a first gate review's prompt. `dir` is the absolute folder holding each offered lens's `review-helper-<id>.md`, rendered literally. */
export function lensSection(
  lenses: Lens[],
  dir: string,
  execution: Partial<ModelSelection> | ((lens: Lens, index: number) => LensHelperTarget),
  cmd: HostCommands,
  permissionMode?: string | null,
): string[] {
  const spawn = (lens: Lens, index: number) => {
    const target = typeof execution === "function" ? execution(lens, index) : { execution, permissionMode };
    return cmd.spawnHelper({
      execution: target.execution,
      permissionMode: target.permissionMode,
      parentNotificationsOff: true,
      title: `Review helper: ${lens.name}`,
      promptFile: `${dir}/review-helper-${lens.id}.md`,
    });
  };
  const id = "<helper id>";
  return fill(HELPER_RULES, {
    waitHelper: cmd.wait(id, 540), showHelper: cmd.show(id, true), stopHelper: cmd.stop(id), outputHelper: cmd.output(id), archiveHelper: cmd.archive(id),
    lenses: lenses.map((lens) => `- ${lens.name}: Scope: ${bullets(lens.text, "Scope").join("; ")}. Not counted: ${bullets(lens.text, "Do not report").join("; ")}.`).join("\n"), lensIds: lenses.map((lens) => lens.id).join(", "),
    spawnCommands: lenses.map(spawn).join("\n"),
    ...LIMITS,
  }, "review/helper-rules.md", commandValues(cmd)).split("\n");
}

/** The `- ` bullets under `## <heading>` of a lens file, up to the next `## ` heading. */
function bullets(text: string, heading: string): string[] {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.trim() === `## ${heading}`);
  if (start < 0) return [];
  const end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  return lines.slice(start + 1, end < 0 ? undefined : end).filter((line) => line.startsWith("- ")).map((line) => line.slice(2).trim().replace(/\.$/, ""));
}

/** The reviewer's lens picks from its result: the lines after the first `Lenses:` line that start `<lens name>: helper|reviewer`. Null without a `Lenses:` line. Ids in `LENSES` order, each once (first match wins). */
export function lensPicks(result: string): { helper: string[]; reviewer: string[] } | null {
  // A leading `-`/`*` bullet and `**bold**` markup do not change a pick.
  const lines = result.split("\n").map((line) => line.trim().replace(/^[-*]\s+/, "").replace(/\*\*/g, ""));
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
