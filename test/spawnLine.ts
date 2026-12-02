import { bbCommands } from "../src/host/bb";

// Helper spawn lines found through the vocabulary, never BB's spelling: the start every spawnHelper line shares, and the
// segment parentNotificationsOff adds, both read off two renders that differ only in that option.
const plain = bbCommands.spawnHelper({});
const quiet = bbCommands.spawnHelper({ parentNotificationsOff: true });
if (plain === quiet) throw new Error("spawnHelper ignores parentNotificationsOff: plain and quiet renders are equal");
let shared = 0;
while (shared < plain.length && plain[shared] === quiet[shared]) shared += 1;
shared = plain.lastIndexOf(" ", shared) + 1;
/** The fixed start of every helper spawn line: the spawn command with its parent and lifecycle-owner flags. */
export const SPAWN_PREFIX = plain.slice(0, shared);
/** What parentNotificationsOff adds to a helper spawn line. */
export const NOTIFICATIONS_OFF = quiet.slice(shared, shared + quiet.length - plain.length);
export const isSpawnLine = (line: string) => line.startsWith(SPAWN_PREFIX);
/** Whether `line` holds a helper spawn command, at its start or inline in prose. */
export const hasSpawn = (line: string) => line.includes(SPAWN_PREFIX);
/** The words `options` adds to a plain spawnHelper render; throws when the render ignores them. */
export function addedWords(options: Parameters<typeof bbCommands.spawnHelper>[0]) {
  const [base, changed] = [plain, bbCommands.spawnHelper(options)].map((line) => line.split(" "));
  if (base.join(" ") === changed.join(" ")) throw new Error(`spawnHelper ignores ${JSON.stringify(options)}: both renders are equal`);
  let start = 0;
  while (start < base.length && base[start] === changed[start]) start += 1;
  let end = 0;
  while (end < base.length - start && base.at(-1 - end) === changed.at(-1 - end)) end += 1;
  return changed.slice(start, changed.length - end).join(" ");
}
/** The model flags spawnHelper renders for `execution`. */
export const executionFlags = (execution: { providerId?: string; model?: string; reasoningLevel?: string }) => addedWords({ execution });
