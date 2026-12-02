import { readFileSync } from "node:fs";
import type { HostCommands } from "./host/port";

/** A prompt file under src/prompts/, read at call time: `./prompts/<name>` (src/prompts/ in a source run, dist/prompts/ in the bundle), else the source beside a dist bundle; undefined when neither reads. */
export function readPrompt(name: string): string | undefined {
  for (const path of [`./prompts/${name}`, `../src/prompts/${name}`]) {
    try { return readFileSync(new URL(path, import.meta.url), "utf8"); } catch { /* try the next path */ }
  }
  return undefined;
}

/** A required prompt file, unfilled, for a caller that fills it at call time; throws when it is missing. Drops the file's one trailing newline. */
export function template(name: string): string {
  const text = readPrompt(name);
  if (text === undefined) throw new Error(`Chief prompt file ${name} is missing: neither dist/prompts/${name} nor src/prompts/${name} reads. Reinstall or rebuild the plugin.`);
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

/** A required prompt file, filled with `values` now; with `cmd`, the host command values are offered too. */
export const prompt = (name: string, values: Record<string, string> = {}, cmd?: HostCommands) => fill(template(name), values, name, cmd && commandValues(cmd));

/** The command values every prompt file is offered: a file uses the few it needs. A line with an id or flags is a value its caller renders from `cmd`. */
export const commandValues = (cmd: HostCommands): Record<string, string> => ({
  storageDir: cmd.storageDir, threadIdVar: cmd.threadIdVar, toolPrefix: cmd.toolPrefix, hostName: cmd.hostName, cli: cmd.cli,
  tell: cmd.tell(), wait: cmd.wait(), show: cmd.show(), status: cmd.status(),
});

/** Fills each `{{key}}`; a line that is only `{{key}}` with an empty value is removed. Every used key needs a value in `values` or `offered`; every `values` key needs a use; an `offered` key may stay unused; `values` wins on a shared key. */
export function fill(text: string, values: Record<string, string>, name: string, offered: Record<string, string> = {}): string {
  const re = /\{\{([A-Za-z0-9_]+)\}\}/g;
  const used = new Set(Array.from(text.matchAll(re), (m) => m[1]));
  for (const key of Object.keys(values)) if (!used.has(key)) throw new Error(`Chief prompt file ${name} does not use the value ${key}.`);
  // A Map, not an object: a key like __proto__ must store its string, not hit Object.prototype's setter.
  const all = new Map<string, string>();
  for (const key of used) {
    const value = Object.hasOwn(values, key) ? values[key] : Object.hasOwn(offered, key) ? offered[key] : undefined;
    if (value === undefined) throw new Error(`Chief prompt file ${name} uses {{${key}}} but no value was given.`);
    all.set(key, value);
  }
  // Drop whole-line empty placeholders before substituting, so substituted text is never matched.
  text = text.split("\n").filter((line) => !/^\{\{([A-Za-z0-9_]+)\}\}$/.test(line) || all.get(line.slice(2, -2)) !== "").join("\n");
  return text.replace(re, (_, key: string) => all.get(key)!);
}
