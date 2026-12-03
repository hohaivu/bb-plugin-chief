// The forge pre-flight Chief runs before delegating: tracking issue, task branch,
// draft pull request. The server runs the script in the project checkout when it
// can; Chief runs it only on fallback. Every value is substituted and quoted here,
// once, instead of being re-derived by a model on every delegation.

import { createHash } from "node:crypto";
import { clip } from "../core/text";
import { execFileAsync } from "../runtime/exec";
import { sanitizeForge } from "./forgeComments";
import type { Epic } from "../architect/epic";

/** POSIX single-quoting: the only interpolation this script does. */
export function quote(value: string) {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function slug(title: string) {
  // NFKD splits "é" into "e" plus a combining mark, so accented titles keep their letters.
  const ascii = title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const full = ascii.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  // Two titles that differ only in letters the slug drops (a non-Latin title) or in what
  // the length cut drops would share one branch; a hash of the whole title keeps them apart.
  const lossy = full.length > 60 || /[\p{L}\p{N}]/u.test(ascii.replace(/[a-z0-9]/g, ""));
  if (!lossy) return full || "task";
  const hash = createHash("sha256").update(title).digest("hex").slice(0, 8);
  return `${full.slice(0, 51).replace(/-+$/, "") || "task"}-${hash}`;
}

/** The URL of the GitHub issue whose title is exactly `title` (a shell word), else empty: a bare term search returns near matches. */
const ghIssueByTitle = (title: string) => `$(TITLE=${title} gh issue list --search ${title} --state all --json title,url --jq '[.[] | select(.title == env.TITLE)][0].url // ""' 2>/dev/null || true)`;

/** issueUrl reuses a plan's shared tracking issue; issueTitle and issueBody replace the task's own title and body on a newly created issue (the pull request keeps title and body). */
export function forgeInitScript(input: { title: string; base?: string; body?: string; issueUrl?: string; issueTitle?: string; issueBody?: string; designMarker?: string }) {
  const branch = `feature/${slug(input.title)}`;
  const script = [
    "set -u",
    `TITLE=${quote(input.title)}`,
    `BRANCH=${quote(branch)}`,
    `BODY=${quote(input.body ?? `Tracking work for ${input.title}.`)}`,
    `ISSUE_TITLE=${quote(input.issueTitle ?? input.title)}`,
    `ISSUE_BODY=${quote(input.issueBody ?? input.body ?? `Tracking work for ${input.title}.`)}`,
    `BASE=${quote(input.base ?? "")}`,
    `ISSUE_URL=${quote(input.issueUrl ?? "")}`,
    "PR_URL=''",
    `DESIGN_MARKER=${quote(input.designMarker ?? "")}`,
    "PR_CREATED=''",
    `DESIGN=${input.designMarker ? "ok" : "''"}`,
    "",
    "git fetch origin --quiet 2>/dev/null || true",
    "",
    "# The project default branch. Never `git rev-parse HEAD`: Chief runs on its own BB",
    "# thread branch, so reading HEAD would cut every task branch — and point every draft",
    "# pull request — at a throwaway branch.",
    'if [ -z "$BASE" ]; then',
    "  BASE=$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##')",
    "fi",
    "# origin/HEAD is unset in some clones; `git remote set-head origin -a` repairs it.",
    'if [ -z "$BASE" ]; then',
    '  if git rev-parse --verify -q origin/main >/dev/null 2>&1; then BASE=main; else BASE=master; fi',
    "fi",
    "",
    "# Every forge step below is best-effort: a missing or unauthenticated CLI, or a",
    "# repository with issues disabled, leaves a value empty and never stops the branch",
    "# from being created.",
    "FORGE=''",
    "# https://host/..., ssh://git@host:port/... and git@host:org/repo all reduce to host.",
    "HOST=$(git remote get-url origin 2>/dev/null | sed -E 's#^[a-z+]+://##; s#^[^@/]*@##; s#[:/].*##')",
    'case "$HOST" in',
    "  *github*) command -v gh >/dev/null 2>&1 && FORGE=gh ;;",
    "  *gitlab*) command -v glab >/dev/null 2>&1 && FORGE=glab ;;",
    "  # A self-hosted forge under another name belongs to whichever CLI is logged in to it.",
    '  ?*) if command -v gh >/dev/null 2>&1 && gh auth status --hostname "$HOST" >/dev/null 2>&1; then FORGE=gh',
    "      elif command -v glab >/dev/null 2>&1; then FORGE=glab; fi ;;",
    "esac",
    "",
    "# Reuse an issue whose title matches exactly. A bare term search returns near",
    "# matches, so comparing titles is what stops a second issue opening every time the",
    "# same task is re-delegated.",
    "# A plan's shared issue arrives preset in ISSUE_URL; then none of this runs.",
    'if [ -n "$ISSUE_URL" ]; then :',
    'elif [ "$FORGE" = gh ]; then',
    `  ISSUE_URL=${ghIssueByTitle('"$ISSUE_TITLE"')}`,
    '  if [ -z "$ISSUE_URL" ]; then',
    '    ISSUE_URL=$(gh issue create --title "$ISSUE_TITLE" --body "$ISSUE_BODY" 2>/dev/null | grep -o "https://[^ ]*" | tail -1 || true)',
    "  fi",
    'elif [ "$FORGE" = glab ] && command -v jq >/dev/null 2>&1; then',
    '  ISSUE_URL=$(glab issue list --all --search "$ISSUE_TITLE" --in title -O json 2>/dev/null \\',
    "    | TITLE=\"$ISSUE_TITLE\" jq -r '[.[] | select(.title == env.TITLE)][0].web_url // \"\"' 2>/dev/null || true)",
    '  if [ -z "$ISSUE_URL" ]; then',
    '    ISSUE_URL=$(glab issue create -t "$ISSUE_TITLE" -d "$ISSUE_BODY" --yes 2>/dev/null | grep -o "https://[^ ]*" | tail -1 || true)',
    "  fi",
    "fi",
    "",
    "# Plumbing, deliberately: the checkout never moves, so the branch the worker is",
    "# about to take is never held by another worktree, and no failure here can strand",
    "# Chief on the task branch. `git switch -c` breaks every delegation.",
    "# The empty starting commit exists because a draft pull request cannot open from a",
    "# branch identical to its base.",
    'if ! git rev-parse --verify -q "refs/heads/$BRANCH" >/dev/null 2>&1; then',
    '  TREE=$(git rev-parse -q --verify "origin/$BASE^{tree}" 2>/dev/null || git rev-parse -q --verify "$BASE^{tree}")',
    '  PARENT=$(git rev-parse -q --verify "origin/$BASE" 2>/dev/null || git rev-parse -q --verify "$BASE")',
    '  START=$(git commit-tree "$TREE" -p "$PARENT" -m "Start: $TITLE")',
    '  git branch "$BRANCH" "$START"',
    "fi",
    '# A failed push is survivable: the worker still commits to the right local branch.',
    'git push -u origin "$BRANCH" 2>/dev/null || true',
    "",
    "# The tracking line goes in only when there is an issue to track.",
    'PR_BODY="$BODY"',
    'if [ -n "$ISSUE_URL" ]; then PR_BODY="$PR_BODY',
    "",
    'Tracking: $ISSUE_URL"; fi',
    "",
    'if [ "$FORGE" = gh ]; then',
    '  PR_URL=$(gh pr list --head "$BRANCH" --state open --json url --jq \'.[0].url // ""\' 2>/dev/null || true)',
    '  if [ -z "$PR_URL" ]; then',
    '    PR_URL=$(gh pr create --draft --base "$BASE" --head "$BRANCH" --title "$TITLE" --body "$PR_BODY" 2>/dev/null \\',
    '      | grep -o "https://[^ ]*" | tail -1 || true)',
    '    [ -n "$PR_URL" ] && PR_CREATED=1',
    "  fi",
    "  # A reused pull request must carry the approved design block: rewrite its body when the marker is missing.",
    '  if [ -n "$DESIGN_MARKER" ] && [ -n "$PR_URL" ] && [ -z "$PR_CREATED" ]; then',
    '    gh pr view "$PR_URL" --json body --jq .body 2>/dev/null | grep -qF "$DESIGN_MARKER" || gh pr edit "$PR_URL" --body "$PR_BODY" >/dev/null 2>&1 || true',
    '    if gh pr view "$PR_URL" --json body --jq .body 2>/dev/null | grep -qF "$DESIGN_MARKER"; then DESIGN=ok; else DESIGN=missing; fi',
    "  fi",
    'elif [ "$FORGE" = glab ]; then',
    "  # Reuse the open merge request a partial earlier run left; glab mr list lists open ones.",
    '  if command -v jq >/dev/null 2>&1; then',
    '    PR_URL=$(glab mr list --source-branch "$BRANCH" -F json 2>/dev/null | jq -r \'.[0].web_url // ""\' 2>/dev/null || true)',
    "  fi",
    '  if [ -z "$PR_URL" ]; then',
    '    PR_URL=$(glab mr create --draft --source-branch "$BRANCH" --target-branch "$BASE" -t "$TITLE" -d "$PR_BODY" --yes 2>/dev/null \\',
    '      | grep -o "https://[^ ]*" | tail -1 || true)',
    '    [ -n "$PR_URL" ] && PR_CREATED=1',
    "  fi",
    '  if [ -n "$DESIGN_MARKER" ] && [ -n "$PR_URL" ] && [ -z "$PR_CREATED" ]; then',
    '    glab mr view "$PR_URL" -F json 2>/dev/null | grep -qF "$DESIGN_MARKER" || glab mr update "$PR_URL" --description "$PR_BODY" >/dev/null 2>&1 || true',
    '    if glab mr view "$PR_URL" -F json 2>/dev/null | grep -qF "$DESIGN_MARKER"; then DESIGN=ok; else DESIGN=missing; fi',
    "  fi",
    "fi",
    "",
    "# A branch that could not be cut at all is reported empty rather than handed to a",
    "# worktree that would fail to check it out.",
    'git rev-parse --verify -q "refs/heads/$BRANCH" >/dev/null 2>&1 || BRANCH=\'\'',
    "",
    "printf 'CHIEF_FORGE branch=%s base=%s issue_url=%s pr_url=%s forge=%s design=%s\\n' \"$BRANCH\" \"$BASE\" \"$ISSUE_URL\" \"$PR_URL\" \"$FORGE\" \"$DESIGN\"",
  ].join("\n");
  return { branch, script };
}

export const FORGE_CLI_TIMEOUT_MS = 10_000;

/** Homebrew bins appended to the server's PATH.
 * ponytail: heuristic for GUI-launched servers whose PATH lacks Homebrew; upgrade path is a configured PATH. */
export function serverPath() {
  return `${process.env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin`;
}

/** The environment every forge CLI call runs with: the server's PATH plus Homebrew, so a GUI-launched server still finds gh and glab. */
export const forgeEnv = () => ({ ...process.env, PATH: serverPath() });

export const FORGE_SCRIPT_TIMEOUT_MS = 120_000;

/** Runs a forge script in the project checkout, serialized behind every other forge script run on this server (one gh/glab writer at a time).
 * `script` is built inside the queue so it sees what the previous run recorded; `after` records this run's result before the next one starts. */
export function runForgeScript(state: { forgeRuns: Promise<unknown> }, cwd: string, script: () => string, after?: (stdout: string) => void) {
  const run = state.forgeRuns.then(async () => {
    const stdout = String((await execFileAsync("sh", ["-c", script()], { cwd, timeout: FORGE_SCRIPT_TIMEOUT_MS, env: forgeEnv() })).stdout);
    after?.(stdout);
    return stdout;
  });
  state.forgeRuns = run.catch(() => undefined);
  return run;
}

/** The fallback a forge tool returns when the server could not run its script: Chief runs it from the project checkout. */
export const scriptFallback = (lead: string, script: string, tail: string) => [lead, "", "```sh", script, "```", "", tail].join("\n");

export type Forge = "github" | "gitlab";

/** Pulls the forge target (and, when the reference names its own repo, the repo
 * to pass alongside it) out of a PR number, an owner/repo#123 reference, or a
 * PR/MR URL. An explicit URL also names its forge, so callers don't need to
 * re-derive it from a repo checkout that may not even be the right one. */
export function parsePullRequestRef(input: string): { target: string; repo: string | null; forge: Forge | null } {
  const dash = () => new Error(`pull request reference ${input} starts with "-" and would be read as a forge CLI option`);
  // Raw check first: the URL patterns are unanchored, so "- https://…/pull/1" would otherwise parse.
  if (input.trim().startsWith("-")) throw dash();
  const githubUrl = input.match(/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/);
  if (githubUrl) return { target: githubUrl[3], repo: `${githubUrl[1]}/${githubUrl[2]}`, forge: "github" };
  const gitlabUrl = input.match(/\/([^/\s]+)\/([^/\s]+)\/-\/merge_requests\/(\d+)/);
  if (gitlabUrl) return { target: gitlabUrl[3], repo: `${gitlabUrl[1]}/${gitlabUrl[2]}`, forge: "gitlab" };
  const shortRef = input.match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
  if (shortRef) return { target: shortRef[2], repo: shortRef[1], forge: null };
  const target = input.replace(/^#/, "");
  // Checked after normalization: "#-x" would otherwise reach the forge CLI as an option.
  if (target.trim().startsWith("-")) throw dash();
  return { target, repo: null, forge: null };
}

/** The checkout's origin URL, or empty when it has none or git fails. */
export const originUrl = (cwd: string) => execFileAsync("git", ["remote", "get-url", "origin"], { cwd, timeout: FORGE_CLI_TIMEOUT_MS, env: forgeEnv() })
  .then((result) => result.stdout.trim(), () => "");

/** The forge targets a pull request reference could live on, with its number and repo. */
export async function pullRequestForges(pullRequest: string, cwd: string | null, signal?: AbortSignal) {
  const { target, repo, forge } = parsePullRequestRef(pullRequest);
  let forges: Forge[] = forge ? [forge] : [];
  if (!forges.length) {
    const remote = cwd && !signal?.aborted ? await originUrl(cwd) : "";
    // A self-hosted forge under another name could be either; ask gh, then glab.
    forges = remote.includes("github") ? ["github"] : remote.includes("gitlab") ? ["gitlab"] : ["github", "gitlab"];
  }
  return { target, repo, forges };
}

/** Best-effort live head of a pull request: its branch, the commit the forge says
 * the branch is at right now, and the branch it targets. Any failure returns null
 * (callers either fall back or fail closed, as their contract says). */
export async function prHead(pullRequest: string, cwd: string | null): Promise<{ branch: string; sha: string; base: string } | null> {
  try {
    const { target, repo, forges } = await pullRequestForges(pullRequest, cwd);
    for (const candidate of forges) {
      const head = await (candidate === "github" ? githubHead : gitlabHead)(target, repo, cwd).catch(() => null);
      if (head) return head;
    }
    return null;
  } catch {
    return null;
  }
}

export const SHA_PATTERN = /^[0-9a-f]{7,64}$/i;

export async function githubHead(target: string, repo: string | null, cwd: string | null) {
  const args = ["pr", "view", target, "--json", "headRefName,headRefOid,baseRefName", ...(repo ? ["--repo", repo] : [])];
  const { stdout } = await execFileAsync("gh", args, { cwd: cwd ?? undefined, timeout: FORGE_CLI_TIMEOUT_MS, env: forgeEnv() });
  const parsed = JSON.parse(stdout) as { headRefName?: string; headRefOid?: string; baseRefName?: string };
  return headOf(parsed.headRefName, parsed.headRefOid, parsed.baseRefName);
}

export async function gitlabHead(target: string, repo: string | null, cwd: string | null) {
  const args = ["mr", "view", target, "-F", "json", ...(repo ? ["--repo", repo] : [])];
  const { stdout } = await execFileAsync("glab", args, { cwd: cwd ?? undefined, timeout: FORGE_CLI_TIMEOUT_MS, env: forgeEnv() });
  const parsed = JSON.parse(stdout) as { source_branch?: string; sha?: string; diff_refs?: { head_sha?: string }; target_branch?: string };
  return headOf(parsed.source_branch, parsed.sha ?? parsed.diff_refs?.head_sha, parsed.target_branch);
}

export function headOf(branch?: string, sha?: string, base?: string) {
  const head = { branch: branch?.trim() ?? "", sha: sha?.trim().toLowerCase() ?? "", base: base?.trim() ?? "" };
  return head.branch && head.base && SHA_PATTERN.test(head.sha) ? head : null;
}

/** Best-effort: flips a draft pull request to ready for review with whichever forge
 * CLI hosts it. Never throws: the result says whether it worked, with the error text when not. */
export async function markPrReady(pullRequest: string, cwd: string | null): Promise<{ ready: boolean; error?: string }> {
  let error = "no forge CLI could mark it ready";
  try {
    const { target, repo, forges } = await pullRequestForges(pullRequest, cwd);
    for (const candidate of forges) {
      const [cli, args] = candidate === "github"
        ? ["gh", ["pr", "ready", target, ...(repo ? ["--repo", repo] : [])]]
        : ["glab", ["mr", "update", target, "--ready", "--yes", ...(repo ? ["--repo", repo] : [])]];
      try {
        await execFileAsync(cli as string, args as string[], { cwd: cwd ?? undefined, timeout: FORGE_CLI_TIMEOUT_MS, env: forgeEnv() });
        return { ready: true };
      } catch (failure) {
        error = clip(String((failure as { stderr?: unknown }).stderr || failure).trim(), 200);
      }
    }
  } catch (failure) {
    error = clip(String(failure), 200);
  }
  return { ready: false, error };
}

/** Best-effort: flips the draft pull request of a branch to ready. A branch name a forge CLI would read as a pull request
 * reference (a bare number, #number, owner/repo#number or a URL) is refused rather than risk flipping another pull request. */
export async function markBranchReady(branch: string, cwd: string): Promise<{ ready: boolean; error?: string }> {
  if (/^\d+$/.test(branch) || branch.trim().startsWith("-") || branch.startsWith("#") || parsePullRequestRef(branch).target !== branch) return { ready: false, error: `branch ${branch} reads as a pull request reference; record the pull request URL to flip it` };
  return markPrReady(branch, cwd);
}

/** Whether a pull request is merged and its head commit (null when the forge gave no valid sha), with whichever forge CLI hosts it. Null when no forge CLI could say. */
export async function prMerged(pullRequest: string, cwd: string | null, signal?: AbortSignal): Promise<{ merged: boolean; open: boolean; head: string | null } | null> {
  try {
    const { target, repo, forges } = await pullRequestForges(pullRequest, cwd, signal);
    for (const candidate of forges) {
      if (signal?.aborted) return null; // an abandoned lookup starts no further forge command
      const [cli, args] = candidate === "github"
        ? ["gh", ["pr", "view", target, "--json", "state,headRefOid", ...(repo ? ["--repo", repo] : [])]]
        : ["glab", ["mr", "view", target, "-F", "json", ...(repo ? ["--repo", repo] : [])]];
      try {
        const { stdout } = await execFileAsync(cli as string, args as string[], { cwd: cwd ?? undefined, timeout: FORGE_CLI_TIMEOUT_MS, env: forgeEnv() });
        if (signal?.aborted) return null; // a lookup abandoned while its command ran accepts no answer
        const parsed = JSON.parse(stdout) as { state?: unknown; headRefOid?: unknown; sha?: unknown; diff_refs?: { head_sha?: unknown } };
        const sha = String((candidate === "github" ? parsed.headRefOid : parsed.sha ?? parsed.diff_refs?.head_sha) ?? "").trim().toLowerCase();
        return { merged: String(parsed.state).toLowerCase() === "merged", open: /^open(ed)?$/i.test(String(parsed.state)), head: SHA_PATTERN.test(sha) ? sha : null };
      } catch {
        // Try the next forge.
      }
    }
  } catch {
    // Unknown: the caller changes nothing.
  }
  return null;
}

/** A GitHub origin URL: https (optionally with user info), scp-style or ssh; group 4 is owner/repo with any `.git`. Shared by githubRepo and epicScript's shell check. */
const GITHUB_REMOTE = "^(https://([^@/]+@)?github\\.com/|(ssh://)?git@github\\.com[:/])([^/]+/[^/]+)$";

/** The owner/repo of a GitHub origin URL, else null: the host is checked, never a substring of the URL. */
export function githubRepo(remote: string) {
  return new RegExp(GITHUB_REMOTE).exec(remote.trim().replace(/\/$/, ""))?.[4]?.replace(/\.git$/, "") ?? null;
}

/** chief_epic's script: one GitHub epic issue, one sub-issue per slice, then the sub-issue and blocked_by links, all on origin's repository.
 * An issue is reused by exact title after one complete, paginated scan of the repository's issues; a failed scan fails the script before any create.
 * A failed link write passes only when GitHub lists that link as present. So a rerun creates nothing new. Every value is sanitized and quoted here. */
export function epicScript(epic: Epic) {
  const oneLine = (text: string) => sanitizeForge(text).replace(/\s+/g, " ").trim();
  const epicTitle = oneLine(epic.title);
  const name = (id: string) => id.replace(/[^A-Za-z0-9]/g, "_");
  return [
    "set -u",
    "command -v gh >/dev/null 2>&1 || { echo 'gh is not installed' >&2; exit 1; }",
    `REPO=$(git remote get-url origin 2>/dev/null | sed -E 's#/$##' | sed -nE ${quote(`s#${GITHUB_REMOTE}#\\4#p`)} | sed 's/[.]git$//')`,
    '[ -n "$REPO" ] || { echo \'origin is not a GitHub repository\' >&2; exit 1; }',
    "# GITHUB_REMOTE admits only github.com, so that is origin's host: every gh call names it, whatever GH_HOST says.",
    "HOST=github.com",
    "# Every issue of the repository (pull requests left out), one `number id url title` line each, tab-separated.",
    'ISSUES=$(gh api --hostname "$HOST" --paginate "repos/$REPO/issues?state=all&per_page=100" --jq \'.[] | select(.pull_request == null) | "\\(.number)\\t\\(.id)\\t\\(.html_url)\\t\\(.title)"\') || { echo "could not list the issues of $REPO" >&2; exit 1; }',
    "TAB=$(printf '\\t')",
    "# issue TITLE BODY: reuse the issue with exactly this title, else create it; sets URL, NUM and ID (the REST id the link APIs take).",
    "issue() {",
    '  HIT=$(printf \'%s\\n\' "$ISSUES" | T="$1" awk -F "$TAB" \'{ t = $0; sub(/^[^\\t]*\\t[^\\t]*\\t[^\\t]*\\t/, "", t) } t == ENVIRON["T"] { print $1 " " $2 " " $3; exit }\')',
    '  if [ -n "$HIT" ]; then NUM=${HIT%% *}; URL=${HIT##* }; ID=${HIT#* }; ID=${ID% *}; else',
    '    URL=$(gh issue create -R "$HOST/$REPO" --title "$1" --body "$2") || { echo "could not create issue: $1" >&2; exit 1; }',
    "    NUM=${URL##*/}",
    '    ID=$(gh api --hostname "$HOST" "repos/$REPO/issues/$NUM" --jq .id) || { echo "could not read issue $URL" >&2; exit 1; }',
    '    ISSUES=$(printf \'%s\\n%s\\t%s\\t%s\\t%s\' "$ISSUES" "$NUM" "$ID" "$URL" "$1")',
    "  fi",
    '  case "$URL" in "https://$HOST/$REPO/issues/$NUM") ;; *) echo "issue $URL is not on $HOST/$REPO" >&2; exit 1 ;; esac',
    "}",
    "# link PATH FIELD ID: write the link, or confirm GitHub already lists it; any other outcome fails the script.",
    "link() {",
    '  gh api --hostname "$HOST" "repos/$REPO/$1" -F "$2=$3" >/dev/null 2>&1 && return',
    '  gh api --hostname "$HOST" --paginate "repos/$REPO/$1" --jq \'.[].id\' 2>/dev/null | grep -qx "$3" || { echo "could not link $1 to $3" >&2; exit 1; }',
    "}",
    `issue ${quote(`Epic: ${epicTitle}`)} ${quote(sanitizeForge(["## Summary", epic.summary, "", "## Decisions", epic.decisions].join("\n")))}`,
    "EPIC_URL=$URL; EPIC_NUM=$NUM",
    ...epic.slices.flatMap((slice) => [
      `issue ${quote(`${epicTitle} — ${slice.id}: ${oneLine(slice.title)}`)} ${quote(sanitizeForge([slice.body, "", `Demo: ${slice.demo}`].join("\n")))}`,
      `${name(slice.id)}_NUM=$NUM; ${name(slice.id)}_ID=$ID`,
      'link "issues/$EPIC_NUM/sub_issues" sub_issue_id "$ID"',
    ]),
    ...epic.slices.flatMap((slice) => slice.blockedBy.map((blocker) =>
      `link "issues/$${name(slice.id)}_NUM/dependencies/blocked_by" issue_id "$${name(blocker)}_ID"`)),
    "printf 'CHIEF_EPIC %s\\n' \"$EPIC_URL\"",
  ].join("\n");
}
