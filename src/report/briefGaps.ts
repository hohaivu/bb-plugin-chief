// shortcut: at most 20 gaps per report, raise it when a real report lists more.
const MAX_GAPS = 20;
const MARKER = /^(?:[-*+]|\d+[.)])(?:[ \t]+|$)/m;

/** The items of a worker result's `Brief gaps` section, each on one line; `none` and an empty section give []. */
export function briefGaps(section: string | undefined): string[] {
  const parts = (section ?? "").trim().split(/^(?=(?:[-*+]|\d+[.)])(?:[ \t]|$))/m);
  const items = parts.filter((part) => part.search(MARKER) === 0);
  return (items.length ? items : parts)
    .map((item) => item.replace(MARKER, "").replace(/\s+/g, " ").trim())
    .filter((item) => item && !/^[`*_.!\s]*none[`*_.!\s]*$/i.test(item))
    .slice(0, MAX_GAPS);
}
