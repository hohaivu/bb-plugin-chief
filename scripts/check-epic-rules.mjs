// Checks that the built plugin finds epic-rules.md: dist/prompts/epic-rules.md matches the source, and loadEpicRules() reads it,
// then falls back to the source when the dist copy is missing.
import { readFileSync, renameSync } from "node:fs";
import assert from "node:assert/strict";

const source = readFileSync(new URL("../src/prompts/epic-rules.md", import.meta.url), "utf8");
const dist = new URL("../dist/prompts/epic-rules.md", import.meta.url);
assert.equal(readFileSync(dist, "utf8"), source, "dist/prompts/epic-rules.md differs from the source");
const { loadEpicRules } = await import(new URL("../dist/server.js", import.meta.url).href);
assert.equal(loadEpicRules(), source, "loadEpicRules() did not read dist/prompts/epic-rules.md");
const aside = new URL("../dist/prompts/epic-rules.md.aside", import.meta.url);
renameSync(dist, aside);
try {
  assert.equal(loadEpicRules(), source, "loadEpicRules() has no source fallback");
} finally {
  renameSync(aside, dist);
}
console.log("epic-rules.md: dist copy and source fallback OK");
