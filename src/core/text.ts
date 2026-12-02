import { readFileSync } from "node:fs";
export const MAX_ALERT_LENGTH = 3_000;
/** Room for the last line `insertAlert` adds to every stored alert. */
export const ALERT_MARKER_ROOM = "\n[alert 0123456789]".length;

export function clip(value: string, limit = MAX_ALERT_LENGTH) {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

/** The longest prefix of lines that fits budget characters (newlines included), then an "…and N more"
 * line when some were left out and the marker itself fits. cut says whether anything was left out. */
export function fitLines(lines: string[], budget: number, marker = true) {
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > budget) break;
    used += line.length + 1;
    kept.push(line);
  }
  const cut = kept.length < lines.length;
  const more = () => `  …and ${lines.length - kept.length} more`;
  if (cut && marker) while (kept.length && used + more().length + 1 > budget) used -= kept.pop()!.length + 1;
  return { lines: cut && marker && used + more().length + 1 <= budget ? [...kept, more()] : kept, cut };
}

export type RecordedCommand = { command: string; exitCode: number | null; status: string };

/** Longest command text an alert or prompt shows; the full report file keeps the whole command. */
export const COMMAND_EXCERPT = 120;

export const failedCommand = (c: RecordedCommand) => c.exitCode !== null && c.exitCode !== 0;

/** Lines for the commands BB recorded, failures first. recorded null means the read failed, [] means none ran.
 * The header always stays; command lines stop at `budget` characters with an "…and N more" line, and each
 * command shows at most COMMAND_EXCERPT characters unless full is set. */
export function recordedLines(recorded: RecordedCommand[] | null, budget = Infinity, full = false) {
  if (recorded === null) return ["Recorded: could not read the event log (see the plugin log)"];
  if (!recorded.length) return ["Recorded: none recorded"];
  const lines = [...recorded.filter(failedCommand), ...recorded.filter((c) => !failedCommand(c))]
    .map((c) => `  ${full ? c.command : clip(c.command, COMMAND_EXCERPT)} → exit ${c.exitCode ?? c.status}`);
  return [`Recorded (last ${recorded.length} commands): ${recorded.filter(failedCommand).length} non-zero exit`, ...fitLines(lines, budget).lines];
}

/** Like clip(), but elides the middle instead of the tail: a long brief's opening
 * (the mission) and its trailing sections (Context, where a plan file path now
 * lives) both survive the cut, instead of the tail-only clip() dropping whichever
 * section comes last. */
export function clipMiddle(value: string, limit: number) {
  const marker = "\n…\n";
  if (value.length <= limit || limit <= marker.length) return clip(value, limit);
  const room = limit - marker.length;
  const head = Math.ceil(room / 2);
  const tail = room - head;
  return `${value.slice(0, head)}${marker}${value.slice(value.length - tail)}`;
}

export function bullets(values?: string[]) {
  return values?.length ? values.map((value) => `- ${value}`).join("\n") : "- None stated.";
}

/** A plugin file read at call time, relative to the caller's `base` (its import.meta.url): `./<name>` (dist/, or the caller's own folder in a source run), else `../src/<sourceDir>/<name>` beside a dist bundle; undefined when neither reads. */
export function readPluginFile(base: string, name: string, sourceDir: string): string | undefined {
  for (const path of [`./${name}`, `../src/${sourceDir}/${name}`]) {
    try { return readFileSync(new URL(path, base), "utf8"); } catch { /* try the next path */ }
  }
  return undefined;
}
