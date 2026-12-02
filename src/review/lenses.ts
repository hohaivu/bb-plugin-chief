import { readPluginFile } from "../core/text";
import { modelFlags } from "../research/managedSpawn";
import { FINDING_FILE_MAX, FINDING_FIX_MAX, FINDING_MESSAGE_MAX, MAX_FINDINGS } from "../reportLimits";
import type { ModelSelection } from "../types";

/** The review lenses a gate reviewer can offer to helpers, in fixed order. Their rules are `src/review/lenses/<id>.md`. */
export const LENSES = [
  { id: "ux", name: "UX" },
  { id: "simplicity", name: "Code Simplicity" },
  { id: "edge-cases", name: "Edge Cases" },
  { id: "security", name: "Security" },
] as const;

export type Lens = { id: string; name: string; text: string };

/** The lens rules, read at call time like `loadEpicRules`: dist/lenses/ (or src/review/lenses/ in a source run), else the source beside a dist bundle. A lens with no readable file is left out. */
export function loadLenses(): Lens[] {
  return LENSES.flatMap(({ id, name }) => {
    const text = readPluginFile(import.meta.url, `lenses/${id}.md`, "review");
    return text === undefined ? [] : [{ id, name, text }];
  });
}

/** The content of `review-helper-<id>.md`: a header, the reviewer prompt byte for byte, the lens rules, and the context under `## review-context.md`. */
export function helperPrompt(reviewerPrompt: string, context: string | null, lens: { name: string; text: string }): string {
  const header = [
    `You are the ${lens.name} review helper for a Chief reviewer: you review the targets below in this checkout and hand the result back to it. Do not call chief_report or any chief_* tool, spawn threads, edit, commit or push files, or run git commands that change this checkout (it is shared). Report only findings inside the ${lens.name} lens below.`,
    "Wherever the brief below says to send chief_report, end your turn with a final response whose last block is a fenced `json` object `{\"verdict\", \"findings\", \"result\", \"regression\"?}` under the same verdict and finding rules. Wherever it says to report blocked, end with a fenced `json` object `{\"blocked\": \"<reason>\"}`.",
    ...(context !== null ? ["The review context is inline below under `## review-context.md`: it replaces the brief's instruction to read review-context.md."] : []),
    "Ignore the brief's summary and lesson fields.",
    "Skip every `git fetch` and `git checkout` step in the brief: your reviewer already fetched the pinned commits and base refs. Inspect each target only through explicit refs (`git diff <base>...<sha>`, `git show <sha>:<path>`, `git log <sha>`), and never read a target's source from the working tree.",
  ];
  return [...header, "", reviewerPrompt, "", `## Lens: ${lens.name}`, lens.text, ...(context !== null ? ["", "## review-context.md", context] : [])].join("\n");
}

/** The `## Review helpers` lines appended to a first gate review's prompt. `dir` is the absolute folder holding each offered lens's `review-helper-<id>.md`, rendered literally. */
export function lensSection(lenses: { id: string; name: string }[], dir: string, execution: Partial<ModelSelection>): string[] {
  const spawn = (lens: { id: string; name: string }) => [
    `bb thread spawn --project "$BB_PROJECT_ID" --parent-self --lifecycle-owner-thread "$BB_THREAD_ID" --environment "$BB_ENVIRONMENT_ID"`,
    ...modelFlags(execution),
    `--parent-notifications off --title "Review helper: ${lens.name}" --prompt-file "${dir}/review-helper-${lens.id}.md" --json`,
  ].join(" ");
  return [
    "## Review helpers",
    "This section adds to the review above: every rule above holds unless this section names an exception. You may also run the bb commands named here.",
    "Order: before any spawn, fetch every pinned commit and base ref the review names, check out the pinned head and read the diff. Then pick lenses, then spawn their helpers. After a spawn, run no git command that changes this checkout (fetch, checkout, reset) until every helper is idle, error or confirmed stopped: the helpers share the checkout.",
    `Offered lenses: ${lenses.map((lens) => lens.name).join(", ")}. Pick at most one helper per offered lens, by these rules:`,
    "- None: the diff is docs-only, test-only or config-only, or it has under about 50 changed lines.",
    "- UX: the diff changes UI files, user-facing text, CLI output or error messages.",
    "- Code Simplicity: the diff adds new modules, abstractions or options, or more than about 200 lines.",
    "- Edge Cases: the diff changes parsing, state, concurrency, limits, time, money or data migration.",
    "- Security: the diff touches auth, secrets, outside input, shell commands, file paths, network or permissions.",
    "Spawn each picked helper once with its command below. The helper id is `.id` of its output. A failed spawn or no id: that helper fails (`helper spawn failed: <reason>`).",
    ...lenses.map(spawn),
    "While the helpers run, do your own general review as described above.",
    "Per helper: run `bb thread wait <helper id> --status idle --timeout 540s` (tool timeout 570000 ms), then `bb thread show <helper id> --json` and read `.thread.status`. `idle`: read its result. `error`: the helper fails (`helper error`). Anything else: wait the same way once more, then read the status again. Still not idle or error: run `bb thread stop <helper id>`, then `bb thread show <helper id> --json`; `idle` or `error` confirms the stop (reason `helper timeout`), else wait 10 s and check once more. Never change the checkout before every helper is idle, error or confirmed stopped. If a stop cannot be confirmed, report blocked naming helper `<helper id>` (shared checkout): this is the only blocked path of this section.",
    `Read the result with \`bb thread output <helper id>\` and take the last fenced \`json\` block. It is valid only when: \`verdict\` is approve or request_changes; \`findings\` is an array of at most ${MAX_FINDINGS} items, each with file a string of 1-${FINDING_FILE_MAX} characters after trimming, message a string of 1-${FINDING_MESSAGE_MAX} characters after trimming, severity blocking or nit, line an integer of 1 or more or absent, and fix absent or a string of at most ${FINDING_FIX_MAX} characters after trimming; the verdict is request_changes if and only if a finding is blocking; \`result\` is a string; \`regression\`, when present, is a boolean. A \`{"blocked": …}\` block, no block, or any violation: the helper fails (\`helper result invalid: <what>\`).`,
    "A failed, invalid or stopped helper: review its lens yourself, only after the stop rule.",
    "Use valid helper findings as given. Do not re-verify them in the code: this overrides \"inspect the pinned commit\" for those findings only. Set `regression: true` when a helper or your own review found a regression.",
    `Aggregate once: findings are the union over your review and every helper. Merge two findings only when target, file, line and problem are all the same; never merge across targets. A merged finding keeps its target and is blocking if either was. Keep each finding's target until the end. The verdict is request_changes if and only if a blocking finding remains. Over ${MAX_FINDINGS} findings: keep every blocking finding, fill with nits, and name the dropped nit count in result; if blocking findings alone exceed ${MAX_FINDINGS}, fold the blocking findings of one target and file into one finding that names the lines in its message, until ${MAX_FINDINGS} fit. Never drop a blocking finding.`,
    `Then, with more than one target, start each final message with \`[<branch>] \` once (not again when it already starts so). Last, check every final finding against the limits above (message 1-${FINDING_MESSAGE_MAX} characters after trimming, file, fix): shorten an over-long message or fix after the prefix, keeping its problem, target and severity.`,
    "Result: the first line is `Lenses: <picked names or none>: <reason>`, then one line per picked lens: `<name>: helper` or `<name>: reviewer (<reason>)`.",
    "Send one chief_report. After it is accepted, run `bb thread archive <helper id>` for each helper; if one fails, say so in your final message. Never archive a helper before the report is accepted.",
  ];
}
