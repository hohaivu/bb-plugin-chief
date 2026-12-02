import { bbCommands } from "../src/host/bb";

// Helper spawn lines found through the vocabulary, never BB's spelling: the start every spawnHelper line shares, and the
// segment parentNotificationsOff adds, both read off two renders that differ only in that option.
const plain = bbCommands.spawnHelper({});
const quiet = bbCommands.spawnHelper({ parentNotificationsOff: true });
let shared = 0;
while (plain[shared] === quiet[shared]) shared += 1;
shared = plain.lastIndexOf(" ", shared) + 1;
/** The fixed start of every helper spawn line: the spawn command with its parent and lifecycle-owner flags. */
export const SPAWN_PREFIX = plain.slice(0, shared);
/** What parentNotificationsOff adds to a helper spawn line. */
export const NOTIFICATIONS_OFF = quiet.slice(shared, shared + quiet.length - plain.length);
export const isSpawnLine = (line: string) => line.startsWith(SPAWN_PREFIX);
/** Whether `line` holds a helper spawn command, at its start or inline in prose. */
export const hasSpawn = (line: string) => line.includes(SPAWN_PREFIX);
/** The model flags spawnHelper renders for `execution`: the words it adds to a plain render. */
export function executionFlags(execution: { providerId?: string; model?: string; reasoningLevel?: string }) {
  const [base, pinned] = [plain, bbCommands.spawnHelper({ execution })].map((line) => line.split(" "));
  let start = 0;
  while (base[start] === pinned[start]) start += 1;
  let end = 0;
  while (end < base.length - start && base.at(-1 - end) === pinned.at(-1 - end)) end += 1;
  return pinned.slice(start, pinned.length - end).join(" ");
}
