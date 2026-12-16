import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { gitWithin } from "../review/impactSlice";

// Node built-ins only and erasable types only, so `node` can import this file directly.
// Nothing here races a git call: every call is awaited until its child exits, so a returned function leaves no git running.

export type FastForward = { from: string; to: string } | { skipped: string };

/** The merge starts only with a full per-try git timeout left, so a deadline never kills it halfway through the working tree. */
export const MERGE_MIN_MS = 10_000;

const oneLine = (value: unknown) => String(value instanceof Error ? value.message : value).replace(/\s+/g, " ").trim().slice(0, 200);

/** Moves the checkout at `cwd` to `origin/<branch>` with `git merge --ff-only`, or leaves it as it is. `deadline` is absolute (epoch ms). Never throws. */
export async function fastForward(opts: { cwd: string; env: NodeJS.ProcessEnv; branch: string; deadline: number }): Promise<FastForward> {
  const { branch, deadline } = opts;
  const git = gitWithin(opts.cwd, opts.env, deadline);
  const remote = `refs/remotes/origin/${branch}`;
  let step = "";
  try {
    // Local checks first. Untracked files do not count: one that would be overwritten fails the merge, which is reported.
    if ((await git(["status", "--porcelain", "--untracked-files=no"])).trim()) return { skipped: "it has uncommitted changes" };
    step = "git fetch failed";
    await git(["fetch", "--no-tags", "origin", `+refs/heads/${branch}:${remote}`]);
    step = "";
    const from = (await git(["rev-parse", "HEAD"])).trim();
    const to = (await git(["rev-parse", remote])).trim();
    const ahead = Number((await git(["rev-list", "--count", `${remote}..HEAD`])).trim());
    if (ahead > 0) return { skipped: `its branch has ${ahead} commit(s) not on origin/${branch}` };
    if (from === to) return { from, to };
    if (deadline - Date.now() < MERGE_MIN_MS) return { skipped: "timed out before the merge" };
    step = "git merge --ff-only failed";
    // --no-overwrite-ignore: an ignored untracked file that origin adds is never replaced. A retry, too, needs the full reserve.
    await git(["merge", "--ff-only", "--no-overwrite-ignore", "--quiet", remote], false, MERGE_MIN_MS);
    return { from, to };
  } catch (error) {
    if ((error as Error)?.message === "deadline") return { skipped: "timed out" };
    return { skipped: step ? `${step}: ${oneLine(error)}` : oneLine(error) };
  }
}

/** Whether `branch` is a valid literal Git branch name (never a refspec pattern, option flag, or malformed ref). */
export function isLiteralBranchName(branch: string): boolean {
  if (!branch || branch.startsWith("-") || branch === "@" || branch === "HEAD") return false;
  if (branch.startsWith("/") || branch.endsWith("/") || branch.endsWith(".") || branch.includes("//")) return false;
  if (branch.includes("..") || branch.includes("@{")) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(branch)) return false;
  return branch.split("/").every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));
}

const gitOk = (git: ReturnType<typeof gitWithin>, args: string[]) =>
  git(args).then(() => true, (error: Error) => { if (error.message === "deadline") throw error; return false; });

function fetchOriginBranch(git: ReturnType<typeof gitWithin>, branch: string) {
  // --refmap= ignores configured fetch mappings, so no other local ref (e.g. +refs/heads/*:refs/heads/*) is written by this fetch.
  return git(["fetch", "--no-tags", "--no-prune", "--no-recurse-submodules", "--refmap=", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
}

/** Whether any worktree has `local` checked out or is mid-rebase on it (the rebase state's head-name). A worktree whose state cannot be read counts as not using it. */
async function branchInUse(git: ReturnType<typeof gitWithin>, env: NodeJS.ProcessEnv, local: string, deadline: number): Promise<boolean> {
  const lines = (await git(["worktree", "list", "--porcelain"])).split("\n");
  if (lines.includes(`branch ${local}`)) return true;
  for (const path of lines.filter((line) => line.startsWith("worktree ")).map((line) => line.slice(9))) {
    const inWorktree = gitWithin(path, env, deadline);
    for (const dir of ["rebase-merge", "rebase-apply"]) {
      const file = (await inWorktree(["rev-parse", "--git-path", `${dir}/head-name`]).catch(() => "")).trim();
      if (file && (await readFile(resolve(path, file), "utf8").catch(() => "")).trim() === local) return true;
    }
  }
  return false;
}

/** Points the local `refs/heads/<branch>` at a freshly fetched `origin/<branch>`, because BB cuts a named-branch worktree from the local ref.
 * It creates a missing ref, and moves one that is behind or whose commits since the merge base leave the tree unchanged (the forge's empty `Start:` commit).
 * It leaves a ref whose tree differs, a symbolic ref, one that changed since it was validated, and any failure as `{ skipped }`.
 * Before the write it refuses a branch that any worktree has checked out or is rebasing (the rebase state names it in head-name), because `update-ref` does not check that.
 * The write is `git update-ref --no-deref <ref> <to> <from>`: atomic on the old value, never through a symbolic ref, and no submodule recursion (as `git branch` has).
 * The fetch writes only the remote-tracking ref and FETCH_HEAD. Never throws, never touches HEAD, the index or the working tree of `cwd`, never pushes. `deadline` is absolute (epoch ms). */
export async function pointBranchAtOrigin(opts: { cwd: string; env: NodeJS.ProcessEnv; branch: string; deadline: number }): Promise<FastForward> {
  const { branch, deadline } = opts;
  if (!isLiteralBranchName(branch)) return { skipped: `invalid branch name: ${oneLine(branch)}` };
  const git = gitWithin(opts.cwd, opts.env, deadline);
  const remote = `refs/remotes/origin/${branch}`;
  const local = `refs/heads/${branch}`;
  let step = "";
  try {
    step = "git fetch failed";
    await fetchOriginBranch(git, branch);
    step = "";
    // Exit 0 = symbolic: a move through it would change its target (e.g. main), so it is never touched.
    if (await gitOk(git, ["symbolic-ref", "-q", local])) return { skipped: `local ${branch} is a symbolic ref` };
    const to = (await git(["rev-parse", remote])).trim();
    const from = (await git(["rev-parse", "--verify", "-q", local], true)).trim();
    if (from === to) return { from, to };
    if (from && !(await gitOk(git, ["merge-base", "--is-ancestor", from, to]))) {
      // Tree IDs, not `git diff`: diff.ignoreSubmodules and similar config can hide a changed file or gitlink.
      const base = (await git(["merge-base", from, to])).trim();
      if ((await git(["rev-parse", `${base}^{tree}`])).trim() !== (await git(["rev-parse", `${from}^{tree}`])).trim()) return { skipped: `local ${branch} has file changes not on origin/${branch}` };
    }
    if (from && await branchInUse(git, opts.env, local, deadline)) return { skipped: `local ${branch} is checked out or being rebased in a worktree` };
    step = "git update-ref failed";
    // An empty old value means the ref must not exist yet. A ref that moved or became symbolic since validation fails the write and is left as the other writer set it.
    await git(["update-ref", "--no-deref", local, to, from]);
    return { from: from || to, to };
  } catch (error) {
    if ((error as Error)?.message === "deadline") return { skipped: "timed out" };
    return { skipped: step ? `${step}: ${oneLine(error)}` : oneLine(error) };
  }
}

export const RESEARCH_BASE_PREFIX = "chief-research/";
/** Reserve time after fetch so a timed-out fetch still reads cached `origin/<base>` and updates `chief-research/<base>`. */
export const RESEARCH_LOCAL_RESERVE_MS = 3_000;

export type ResearchBase = { ref: string; sha: string; fetchError?: string } | { skipped: string };

/** Fetches `origin/<base>` and points the Chief-owned local ref `refs/heads/chief-research/<base>` at `refs/remotes/origin/<base>`.
 * Enforces literal branch validation, a fetch sub-deadline reserving `RESEARCH_LOCAL_RESERVE_MS` for local fallback,
 * symbolic-ref / ownership / checked-out guards, and atomic CAS `update-ref` so unmanaged refs are never overwritten.
 * A failed fetch falls back to the last known `origin/<base>` with `fetchError` set instead of failing. Never throws, and never touches HEAD, the index, a working tree, or local `<base>`. */
export async function pointResearchBase(opts: { cwd: string; env: NodeJS.ProcessEnv; base: string; deadline: number }): Promise<ResearchBase> {
  const { base, deadline } = opts;
  if (!isLiteralBranchName(base)) return { skipped: `invalid branch name: ${oneLine(base)}` };
  if (deadline <= Date.now()) return { skipped: "timed out" };
  const git = gitWithin(opts.cwd, opts.env, deadline);
  const fetchGit = gitWithin(opts.cwd, opts.env, deadline - RESEARCH_LOCAL_RESERVE_MS);
  const remote = `refs/remotes/origin/${base}`;
  const ref = `${RESEARCH_BASE_PREFIX}${base}`;
  const local = `refs/heads/${ref}`;
  const ownerKey = `branch.${ref}.chiefManagedSha`;
  let step = "";
  try {
    let fetchError: string | undefined;
    try {
      await fetchOriginBranch(fetchGit, base);
    } catch (error) {
      fetchError = ((error as Error)?.message === "deadline" ? "timed out" : oneLine(error)) || "git fetch failed";
    }
    const sha = (await git(["rev-parse", "--verify", "-q", remote], true)).trim();
    if (!sha) return { skipped: `no origin/${base} ref` };
    if (await gitOk(git, ["symbolic-ref", "-q", local])) return { skipped: `local ${ref} is a symbolic ref` };
    const from = (await git(["rev-parse", "--verify", "-q", local], true)).trim();
    if (from) {
      const owners = (await git(["config", "--local", "--get-all", ownerKey], true)).split("\n").map((line) => line.trim()).filter(Boolean);
      if (!owners.includes(from)) return { skipped: `local ${ref} already exists and is not managed by Chief` };
      if (await branchInUse(git, opts.env, local, deadline)) return { skipped: `local ${ref} is checked out or being rebased in a worktree` };
      if (from === sha) return { ref, sha, ...(fetchError ? { fetchError } : {}) };
    }
    step = "git update-ref failed";
    await git(["update-ref", "--no-deref", local, sha, from]);
    step = "git config failed";
    await git(["config", "--local", "--replace-all", ownerKey, sha]);
    return { ref, sha, ...(fetchError ? { fetchError } : {}) };
  } catch (error) {
    if ((error as Error)?.message === "deadline") return { skipped: "timed out" };
    return { skipped: step ? `${step}: ${oneLine(error)}` : oneLine(error) };
  }
}

/** The commit the checkout is at and, when readable, the commit `origin/<branch>` points to now. Never throws, never changes a ref. */
export async function commitStamp(opts: { cwd: string; env: NodeJS.ProcessEnv; branch: string; deadline: number }): Promise<{ read: string; head: string | null } | null> {
  const git = gitWithin(opts.cwd, opts.env, opts.deadline);
  let read: string;
  try {
    read = (await git(["rev-parse", "HEAD"])).trim();
  } catch {
    return null;
  }
  if (!read) return null;
  // Separately caught: once `read` exists it is always returned, whatever the comparison does.
  let head: string | null = null;
  try {
    head = (await git(["ls-remote", "origin", `refs/heads/${opts.branch}`])).trim().split(/\s+/)[0] || null;
  } catch { /* the comparison clause is dropped */ }
  return { read, head };
}

/** `Read at <12 hex>`, plus the moved-branch clause when the remote head is a different commit (inequality, not ancestry). */
export function stampLine(stamp: { read: string; head: string | null }, branch: string): string {
  const base = `Read at ${stamp.read.slice(0, 12)}`;
  return stamp.head && stamp.head !== stamp.read ? `${base}; ${branch} is now ${stamp.head.slice(0, 12)}, so this answer may be stale` : base;
}
