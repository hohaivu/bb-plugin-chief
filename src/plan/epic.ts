import { readPrompt } from "../prompts";

/** The epic rules (src/prompts/epic-rules.md), read at call time like every prompt file; undefined when neither dist/prompts/ nor src/prompts/ has it. */
export function loadEpicRules(): string | undefined {
  return readPrompt("epic-rules.md");
}

/** One slice of an epic.md: `### S<n>: <title>`, a `Demo:` line, a `Blocked by:` line and its text. */
export interface EpicSlice { id: string; title: string; demo: string; blockedBy: string[]; body: string }
export interface Epic { title: string; summary: string; decisions: string; slices: EpicSlice[] }

/** Parses an epic.md written from the epic-rules template; any rule violation returns every error and no slices. */
export function parseEpic(text: string): Epic | { errors: string[] } {
  const errors: string[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const title = lines.find((line) => /^# Epic:/.test(line))?.slice("# Epic:".length).trim() ?? "";
  if (!title) errors.push("No `# Epic: <title>` line.");
  // The `## <name>` sections; slices are the `### ` headings inside `## Slices`.
  const sections = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of lines) {
    const heading = line.match(/^## (.+)$/);
    if (heading) {
      const name = heading[1]!.trim().toLowerCase();
      // A second copy would replace the first and silently drop its content.
      if (sections.has(name) && ["summary", "decisions", "slices"].includes(name)) errors.push(`Section \`## ${heading[1]!.trim()}\` appears more than once.`);
      sections.set(name, current = []);
    }
    else current?.push(line);
  }
  const section = (name: string) => (sections.get(name) ?? []).join("\n").trim();
  const slices: EpicSlice[] = [];
  let slice: { head: RegExpMatchArray | null; heading: string; lines: string[] } | undefined;
  const flush = () => {
    if (!slice) return;
    if (!slice.head) { errors.push(`Slice heading "${slice.heading}" is not \`### S<n>: <title>\`.`); return; }
    const [, id, sliceTitle] = slice.head;
    const field = (name: string) => slice!.lines.find((line) => line.toLowerCase().startsWith(`${name}:`))?.slice(name.length + 1).trim();
    const demo = field("demo");
    if (!demo) errors.push(`${id} has no \`Demo:\` line.`);
    const blocked = field("blocked by") ?? "none";
    const blockedBy = blocked.toLowerCase() === "none" ? [] : blocked.split(/[,\s]+/).filter(Boolean).map((b) => b.toUpperCase());
    const body = slice.lines.filter((line) => !/^(demo|blocked by):/i.test(line)).join("\n").trim();
    slices.push({ id: id!.toUpperCase(), title: sliceTitle!.trim(), demo: demo ?? "", blockedBy, body });
  };
  for (const line of sections.get("slices") ?? []) {
    if (line.startsWith("### ")) {
      flush();
      const heading = line.slice(4).trim();
      slice = { head: heading.match(/^(S\d+):\s*(.+)$/i), heading, lines: [] };
    } else slice?.lines.push(line);
  }
  flush();
  if (!slices.length && !errors.some((e) => e.startsWith("Slice heading"))) errors.push("No slices: `## Slices` needs at least one `### S<n>: <title>`.");
  const ids = new Set<string>();
  for (const { id } of slices) {
    if (ids.has(id)) errors.push(`Duplicate slice id ${id}.`);
    ids.add(id);
  }
  for (const s of slices) for (const b of s.blockedBy) if (!ids.has(b)) errors.push(`${s.id} is blocked by unknown slice ${b}.`);
  // Depth-first search over known blockers: a node met again while on the stack closes a cycle.
  const byId = new Map(slices.map((s) => [s.id, s]));
  const state = new Map<string, "open" | "done">();
  const cyclic = new Set<string>();
  const visit = (id: string): boolean => {
    if (state.get(id) === "done") return false;
    if (state.get(id) === "open") return true;
    state.set(id, "open");
    const found = (byId.get(id)?.blockedBy ?? []).some((b) => byId.has(b) && visit(b));
    state.set(id, "done");
    if (found) cyclic.add(id);
    return found;
  };
  for (const s of slices) visit(s.id);
  if (cyclic.size) errors.push(`Blocking cycle through ${[...cyclic].join(", ")}.`);
  if (errors.length) return { errors };
  return { title, summary: section("summary"), decisions: section("decisions"), slices };
}

/** A planner in epic mode: its result is an epic.md that becomes issues through chief_epic, never a plan. */
export const isEpicPlan = (row: { role: string; architect_mode?: string | null } | undefined) => row?.role === "planner" && row.architect_mode === "epic";
