import { readFileSync } from "node:fs";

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

/** A required prompt file, filled with `values` now. */
export const prompt = (name: string, values: Record<string, string> = {}) => fill(template(name), values, name);

/** Fills each `{{key}}`; a line that is only `{{key}}` with an empty value is removed. Strict: every used key needs a value and every value a use. */
export function fill(text: string, values: Record<string, string>, name: string): string {
  const re = /\{\{([A-Za-z0-9_]+)\}\}/g;
  const used = new Set(Array.from(text.matchAll(re), (m) => m[1]));
  for (const key of used) if (!Object.hasOwn(values, key)) throw new Error(`Chief prompt file ${name} uses {{${key}}} but no value was given.`);
  for (const key of Object.keys(values)) if (!used.has(key)) throw new Error(`Chief prompt file ${name} does not use the value ${key}.`);
  for (const [key, value] of Object.entries(values)) {
    // A dropped line takes one adjoining newline with it: the one before, or after when it is the first line.
    if (value === "") text = text.replace(new RegExp(`\\n\\{\\{${key}\\}\\}(?=\\n|$)|^\\{\\{${key}\\}\\}(\\n|$)`, "g"), "");
  }
  return text.replace(re, (_, key: string) => values[key]);
}
