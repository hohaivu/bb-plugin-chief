import { type ManagedRow } from "../types";
import { type ThreadInsert } from "../db/threadStore";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { guardScript, guardShim, installScript, piExtension } from "../research/commandGuard";
import { heavyScript } from "../research/heavySlots";
import type { HostSpawnEnvironment } from "../host/port";
import type { Ctx } from "./context";

  export type ThreadInput = ThreadInsert<ManagedRow["role"], ManagedRow["state"]>;

// shortcut: the host's message text is how we detect a missing file (see cleanup.ts MISSING); upgrade when the SDK exposes a status.
const MISSING_FILE = /not found|404|ENOENT|no such file/i;
// Stricter, for files whose absence decides an overwrite: the message must open with the missing-file response, so a path like thr_404 in another error never matches.
const FILE_ABSENT = /^(HTTP 404\b|ENOENT\b)/;

export function createArtifacts(ctx: Ctx) {
  const { bb, db } = ctx;
  // A disposed instance's writes fail on a stale handle: its row stays for the next generation to replay.
  let disposed = false;
  bb.onDispose(() => { disposed = true; });
  /** The server, not the planner, owns writing the plan: the planner submits it
   * through chief_report and this lands it in the shared artifact folder (see artifactDir). */
  async function writePlan(threadId: string, projectId: string, plan: string | { body: string }[], mirrorFor?: string) {
    const bodies = typeof plan === "string" ? [{ name: "plan.md", body: plan }]
      : plan.map((wave, index) => ({ name: `plan-${index + 1}.md`, body: wave.body }));
    const paths = [];
    // mirrorFor writes a render copy under that thread's storage, in plans/<threadId>/: inline-vis only reads thread storage.
    for (const wave of bodies) {
      const content = `${wave.body}\n`;
      paths.push({ path: mirrorFor ? await writeStorageFile(mirrorFor, join("plans", threadId, wave.name), content)
        : await writeArtifact(threadId, projectId, wave.name, content) });
    }
    return paths;
  }
  /** The host's BB data dir (cached per process: a moved dir needs a plugin reload), or null with the reason it is unknown. */
  async function hostDataDir(hostId: string): Promise<{ dir: string | null; reason: string }> {
    let reason = "its thread storage root is unknown";
    const cached = ctx.state.dataDirs.get(hostId);
    if (cached) return { dir: cached, reason };
    const dataDir = await ctx.host.machines.dataDir(hostId)
      .catch((error) => { reason = `reading it failed: ${String(error)}`; return null; });
    if (dataDir) ctx.state.dataDirs.set(hostId, dataDir);
    return { dir: dataDir, reason }; // this call's own lookup: another call's cache fill never turns its failure into success
  }
  async function artifactDir(threadId: string, projectId: string, onHost?: string) {
    // A named host skips storageLocation, which answers HTTP 409 while a new environment provisions.
    const location = onHost ? null : await ctx.host.threads.storageDir(threadId);
    const hostId = onHost ?? location!.hostId;
    const { dir: dataDir, reason } = await hostDataDir(hostId);
    if (!dataDir) {
      if (onHost) throw new Error(`Host ${hostId}'s BB data dir is unavailable (${reason})`); // the thread's storage root is on another host
      bb.log.warn(`Host ${hostId}'s BB data dir is unavailable (${reason}); writing Chief artifacts to thread storage instead.`);
      // Recorded before the path is used, so a thread's storage that holds evidence is never cleared; if this throws, so does the artifact write.
      db.prepare(`INSERT OR IGNORE INTO artifact_fallbacks (thread_id, at) VALUES (?, ?)`).run(threadId, Date.now());
      return { hostId, dir: location!.path };
    }
    return { hostId, dir: join(dataDir, "chief", projectId, threadId) };
  }

  async function readFile(hostId: string, path: string) {
    const file = await ctx.host.files.read(hostId, path);
    return typeof file === "string" ? file : (file as { content?: string }).content ?? "";
  }

  /** Writes one of Chief's artifacts to its shared folder and returns the absolute path. */
  async function writeArtifact(threadId: string, projectId: string, name: string, content: string, onHost?: string) {
    const { hostId, dir } = await artifactDir(threadId, projectId, onHost);
    return atomicWrite(hostId, join(dir, name), content);
  }

  /** Writes a file under a thread's own storage root and returns its absolute path. */
  async function writeStorageFile(threadId: string, relPath: string, content: string) {
    const { hostId, path: storageRootPath } = await ctx.host.threads.storageDir(threadId);
    // Thread storage lives on the thread's host, which need not be this plugin server's machine.
    return atomicWrite(hostId, join(storageRootPath, relPath), content);
  }

  /** A file under a thread's own storage root, or null only when it is missing; any other failure (also the storage lookup) throws. */
  async function readStorageFileIfPresent(threadId: string, relPath: string) {
    const { hostId, path: storageRootPath } = await ctx.host.threads.storageDir(threadId);
    try {
      return await readFile(hostId, join(storageRootPath, relPath));
    } catch (error) {
      if (FILE_ABSENT.test(String((error as Error)?.message ?? error))) return null;
      throw error;
    }
  }

  /** A file under a thread's own storage root, or null when it is missing or unreadable. Never throws. */
  async function readStorageFile(threadId: string, relPath: string) {
    return readStorageFileIfPresent(threadId, relPath).catch(() => null);
  }

  /** The content lands under a temp name and is moved into place, so a failed write never leaves a partial file under
   * the final name. An existing file at the path is replaced (remove, then move): a reader may briefly see it missing,
   * and a failed second move loses the old version. */
  async function atomicWrite(hostId: string, path: string, content: string) {
    const tmp = `${path}.tmp-${randomUUID()}`;
    try {
      await ctx.host.files.write(hostId, tmp, content, { createParents: true });
      try {
        await ctx.host.files.move(hostId, tmp, path);
      } catch (error) {
        // shortcut: the host's message text is how we detect an existing destination; upgrade when FileMoveArgs gets an overwrite flag.
        if (!/already exists/i.test(String((error as Error)?.message ?? error))) throw error;
        await ctx.host.files.remove(hostId, path);
        await ctx.host.files.move(hostId, tmp, path);
      }
    } catch (error) {
      await ctx.host.files.remove(hostId, tmp).catch(() => undefined);
      throw error;
    }
    return path;
  }

  /** Prepares the host-wide heavy-command slots under <BB data dir>/chief/heavy/ and returns the wrapper's path. Writes the capacity
   * file `slots` when its text differs. The wrapper is immutable: an existing path is never removed or rewritten, a different
   * file there throws. Throws when the data dir is unknown. */
  async function publishHeavy(hostId: string, slots: number) {
    const { dir: dataDir, reason } = await hostDataDir(hostId);
    if (!dataDir) throw new Error(`Host ${hostId}'s BB data dir is unavailable (${reason})`);
    const heavy = join(dataDir, "chief", "heavy");
    const read = (path: string) => readFile(hostId, path).catch(() => null);
    if ((await read(join(heavy, "slots"))) !== `${slots}\n`) await atomicWrite(hostId, join(heavy, "slots"), `${slots}\n`);
    const content = heavyScript();
    const path = join(heavy, `chief-heavy-${createHash("sha256").update(content).digest("hex").slice(0, 12)}.sh`);
    const existing = await read(path);
    if (existing === content) return path;
    if (existing !== null) throw new Error(`${path} exists with other content; not overwriting it`);
    const tmp = `${path}.tmp-${randomUUID()}`;
    try {
      await ctx.host.files.write(hostId, tmp, content, { createParents: true });
      await ctx.host.files.move(hostId, tmp, path);
    } catch (error) {
      await ctx.host.files.remove(hostId, tmp).catch(() => undefined);
      // shortcut: the host's message text is how we detect an existing destination (a concurrent publish of the same script); see atomicWrite.
      if (/already exists/i.test(String((error as Error)?.message ?? error)) && (await read(path)) === content) return path;
      throw error;
    }
    return path;
  }

  /** Publishes the command guard under <BB data dir>/chief/guard/ and returns that folder. Stable names, overwritten when the text differs
   * (a guard runs for milliseconds, unlike the immutable heavy wrapper). Throws when the data dir is unknown. */
  async function publishGuard(hostId: string) {
    const { dir: dataDir, reason } = await hostDataDir(hostId);
    if (!dataDir) throw new Error(`Host ${hostId}'s BB data dir is unavailable (${reason})`);
    const guard = join(dataDir, "chief", "guard");
    const files = { "guard.sh": guardShim(), "guard.mjs": guardScript(), "pi-extension.ts": piExtension(join(guard, "guard.sh")), "install.sh": installScript(guard) };
    for (const [name, content] of Object.entries(files)) {
      if ((await readFile(hostId, join(guard, name)).catch(() => null)) !== content) await atomicWrite(hostId, join(guard, name), content);
    }
    return guard;
  }

  /** Marks a Chief worker thread for the command guard: the file `threads/<threadId>` beside guard.sh. Throws when the data dir is unknown. */
  async function markGuarded(hostId: string, threadId: string) {
    const { dir: dataDir, reason } = await hostDataDir(hostId);
    if (!dataDir) throw new Error(`Host ${hostId}'s BB data dir is unavailable (${reason})`);
    return atomicWrite(hostId, join(dataDir, "chief", "guard", "threads", threadId), `${threadId}\n`);
  }

  /** Marks a planner or Researcher thread read-only for the command guard: `read-only/threads/<threadId>` and, when `environmentId` is set,
   * `read-only/envs/<environmentId>` (helpers share the environment under their own thread ids). Throws when the data dir is unknown. */
  async function markReadOnly(hostId: string, threadId: string, environmentId: string | null) {
    const { dir: dataDir, reason } = await hostDataDir(hostId);
    if (!dataDir) throw new Error(`Host ${hostId}'s BB data dir is unavailable (${reason})`);
    const base = join(dataDir, "chief", "guard", "read-only");
    await atomicWrite(hostId, join(base, "threads", threadId), `${threadId}\n`);
    if (environmentId) await atomicWrite(hostId, join(base, "envs", environmentId), `${environmentId}\n`);
  }

  /** After a planner or Researcher launch: publishes the guard and marks the thread read-only. The environment is marked too only when this launch
   * created it as a worktree (never a `reuse` spawn, Chief's environment or a shared checkout). Never throws: a failure only warns. */
  async function guardReadOnly(hostId: string, thread: { id: string; environmentId: string | null }, spawned: HostSpawnEnvironment) {
    try {
      await publishGuard(hostId);
      const fresh = spawned.type !== "reuse" && thread.environmentId ? (await ctx.host.environments.get(thread.environmentId)).isWorktree : false;
      await markReadOnly(hostId, thread.id, fresh ? thread.environmentId : null);
    } catch (error) {
      ctx.bb.log.warn(`Could not mark ${thread.id} read-only for the command guard: ${String(error)}`);
    }
  }

  /** The artifact's path and text, or null only when the file is missing; any other read failure throws. */
  async function readArtifactIfPresent(threadId: string, projectId: string, name: string) {
    const { hostId, dir } = await artifactDir(threadId, projectId);
    const path = join(dir, name);
    try {
      return { path, text: await readFile(hostId, path) };
    } catch (error) {
      if (MISSING_FILE.test(String((error as Error)?.message ?? error))) return null;
      throw error;
    }
  }

  /** The artifact's path and text, or null when it is missing or unreadable. Never throws. */
  async function readArtifact(threadId: string, projectId: string, name: string) {
    return readArtifactIfPresent(threadId, projectId, name).catch(() => null);
  }

  /** Runs the write, retrying while bb answers HTTP 409 (the thread's environment is still provisioning): 7 tries,
   * about 60 s of waits. Any other error, or the last 409, propagates. */
  async function retryWhileProvisioning<T>(write: () => Promise<T>) {
    for (const seconds of [1, 2, 4, 8, 15, 30]) {
      try {
        return await write();
      } catch (error) {
        // shortcut: the SDK's BbHttpError is not exported, so the message text is how we detect the 409; upgrade when it is.
        if (!/HTTP 409/.test(String(error))) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    }
    return write();
  }

  /** Best-effort: keeps the exact spawn prompt in the thread's own storage so it can re-read its brief after a compaction,
   * and as the brief.md Chief artifact, which cleanup never clears. The two copies run independently, each retried while
   * a new environment provisions; the artifact copy goes to the project's host without asking for the thread's storage
   * location. The brief is held in pending_briefs until both copies settle, so a plugin reload does not lose it.
   * Each write fails alone, DB failures only warn, and persistBrief never throws. */
  async function persistBrief(threadId: string, projectId: string, prompt: string) {
    try {
      db.prepare(`INSERT OR REPLACE INTO pending_briefs (thread_id, project_id, prompt, at) VALUES (?, ?, ?, ?)`).run(threadId, projectId, prompt, Date.now());
    } catch (error) {
      bb.log.warn(`Could not record ${threadId}'s pending brief: ${String(error)}`);
    }
    try {
      await Promise.all([
        retryWhileProvisioning(() => writeStorageFile(threadId, "brief.md", prompt))
          .catch((error) => bb.log.warn(`Could not write ${threadId}'s brief: ${String(error)}`)),
        // The host lookup lives in this branch so a slow lookup never delays the storage copy.
        ctx.projectHostId(projectId)
          .then((hostId) => retryWhileProvisioning(() => writeArtifact(threadId, projectId, "brief.md", prompt, hostId ?? undefined)))
          .catch((error) => bb.log.warn(`Could not write ${threadId}'s brief artifact: ${String(error)}`)),
      ]);
    } finally {
      if (!disposed) {
        try {
          db.prepare(`DELETE FROM pending_briefs WHERE thread_id=?`).run(threadId);
        } catch (error) {
          bb.log.warn(`Could not clear ${threadId}'s pending brief: ${String(error)}`);
        }
      }
    }
  }

  /** Replays briefs a reload interrupted; called once per plugin generation by the brief-replay service. Returns at once. */
  function resumeBriefs() {
    let rows: { thread_id: string; project_id: string; prompt: string }[];
    try {
      rows = db.prepare(`SELECT thread_id, project_id, prompt FROM pending_briefs`).all() as typeof rows;
    } catch (error) {
      bb.log.warn(`Could not read pending briefs: ${String(error)}`);
      return;
    }
    for (const row of rows) void persistBrief(row.thread_id, row.project_id, row.prompt);
  }
  return { persistBrief, resumeBriefs, readArtifact, readArtifactIfPresent, writeArtifact, writePlan, writeStorageFile, readStorageFile, readStorageFileIfPresent, retryWhileProvisioning, publishHeavy, publishGuard, markGuarded, markReadOnly, guardReadOnly };
}

