import { commandValues, fill, prompt, readPrompt, template } from "../prompts";
import type { HostCommands } from "../host/port";
import { FINDING_FILE_MAX, FINDING_FIX_MAX, FINDING_MESSAGE_MAX, MAX_FINDINGS } from "../reportLimits";
import type { ModelSelection } from "../types";


/** Read at load so a missing file stops the plugin from loading; filled per review. */
const HELPER_HEADER = template("review/helper-header.md");
const HELPER_CONTEXT = prompt("review/helper-context.md");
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

/** The content of `review-helper-<id>.md`: a header, the reviewer prompt byte for byte, the lens rules, and the context under `## review-context.md`. */
export function helperPrompt(reviewerPrompt: string, context: string | null, lens: { name: string; text: string }): string {
  const header = fill(HELPER_HEADER, { lens: lens.name, context: context !== null ? HELPER_CONTEXT : "" }, "review/helper-header.md");
  return [header, "", reviewerPrompt, "", `## Lens: ${lens.name}`, lens.text, ...(context !== null ? ["", "## review-context.md", context] : [])].join("\n");
}

/** The `## Review helpers` lines appended to a first gate review's prompt. `dir` is the absolute folder holding each offered lens's `review-helper-<id>.md`, rendered literally. */
export function lensSection(lenses: { id: string; name: string }[], dir: string, execution: Partial<ModelSelection>, cmd: HostCommands): string[] {
  const spawn = (lens: { id: string; name: string }) =>
    cmd.spawnHelper({ execution, parentNotificationsOff: true, title: `Review helper: ${lens.name}`, promptFile: `${dir}/review-helper-${lens.id}.md` });
  const id = "<helper id>";
  return fill(HELPER_RULES, {
    waitHelper: cmd.wait(id, 540), showHelper: cmd.show(id, true), stopHelper: cmd.stop(id), outputHelper: cmd.output(id), archiveHelper: cmd.archive(id),
    lenses: lenses.map((lens) => lens.name).join(", "),
    spawnCommands: lenses.map(spawn).join("\n"),
    maxFindings: String(MAX_FINDINGS), fileMax: String(FINDING_FILE_MAX), messageMax: String(FINDING_MESSAGE_MAX), fixMax: String(FINDING_FIX_MAX),
  }, "review/helper-rules.md", commandValues(cmd)).split("\n");
}
