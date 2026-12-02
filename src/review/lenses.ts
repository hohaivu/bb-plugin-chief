import { prompt, readPrompt } from "../prompts";
import { modelFlags } from "../research/managedSpawn";
import { FINDING_FILE_MAX, FINDING_FIX_MAX, FINDING_MESSAGE_MAX, MAX_FINDINGS } from "../reportLimits";
import type { ModelSelection } from "../types";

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
  const header = prompt("review/helper-header.md", { lens: lens.name, context: context !== null ? prompt("review/helper-context.md") : "" });
  return [header, "", reviewerPrompt, "", `## Lens: ${lens.name}`, lens.text, ...(context !== null ? ["", "## review-context.md", context] : [])].join("\n");
}

/** The `## Review helpers` lines appended to a first gate review's prompt. `dir` is the absolute folder holding each offered lens's `review-helper-<id>.md`, rendered literally. */
export function lensSection(lenses: { id: string; name: string }[], dir: string, execution: Partial<ModelSelection>): string[] {
  const spawn = (lens: { id: string; name: string }) => [
    `bb thread spawn --project "$BB_PROJECT_ID" --parent-self --lifecycle-owner-thread "$BB_THREAD_ID" --environment "$BB_ENVIRONMENT_ID"`,
    ...modelFlags(execution),
    `--parent-notifications off --title "Review helper: ${lens.name}" --prompt-file "${dir}/review-helper-${lens.id}.md" --json`,
  ].join(" ");
  return prompt("review/helper-rules.md", {
    lenses: lenses.map((lens) => lens.name).join(", "),
    spawnCommands: lenses.map(spawn).join("\n"),
    maxFindings: String(MAX_FINDINGS), fileMax: String(FINDING_FILE_MAX), messageMax: String(FINDING_MESSAGE_MAX), fixMax: String(FINDING_FIX_MAX),
  }).split("\n");
}
