// shortcut: at most 20 gaps per report, raise it when a real report lists more.
const MAX_GAPS = 20;
const MARKER = /^(?:[-*+]|\d+[.)])(?:[ \t]+|$)/m;
const ITEM_START = new RegExp(`(?=${MARKER.source})`, "m");
/** `none` alone, or directly followed by punctuation or a separate paragraph; "None of the tests…" and "none.md" are gaps. */
const NONE = /^[`*_.!\s]*none(?:[`*_.!\s]*$|[`*_]*(?:[ \t]*(?:[–—]|-+\s)|[,:;.!][`*_.!]*\s|[ \t]*\r?\n[ \t]*\r?\n))/i;

/** The items of a worker result's `Brief gaps` section, each on one line; `none` and an empty section give []. */
export function briefGaps(section: string | undefined): string[] {
  const parts = (section ?? "").trim().split(ITEM_START);
  const items = parts.filter((part) => part.search(MARKER) === 0);
  return (items.length ? items : parts)
    .map((item) => item.replace(MARKER, ""))
    .filter((item) => !NONE.test(item))
    .map((item) => item.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, MAX_GAPS);
}
