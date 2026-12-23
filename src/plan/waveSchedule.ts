import { prompt } from "../prompts";
import { terminal } from "../types";
/** spec: an implementation wave whose `## Spec delta` the plan's one Spec Writer turns into docs/ after the plan's last wave is ready, on a side branch folded onto the chain branch.
 * baseline: a spec wave whose `## Spec baseline` heading names new docs/specs files whose current behaviour its Spec Writer documents first; set at intake, never re-parsed.
 * specsSkipped: Chief's reason for going without the plan's Spec Writer (the plan-level chief_skip_specs, until it was delegated).
 * absent is never persisted: planWavesFor sets it on a legacy test wave (persisted `test: true`, waived or not) no worker was ever
 * delegated on, and the graph helpers then skip that wave.
 * stackOn: a chain head (dependsOn: []) whose chain builds on wave k's changes, which live on another chain: its branch and PR stack on that chain's branch. */
export type PlanWave = { path: string; contracts?: string; criteria?: string; dependsOn?: number[]; stackOn?: number; design?: boolean; spec?: boolean; baseline?: boolean; specsSkipped?: string; feature?: boolean; reshape?: boolean; title?: string; absent?: boolean };

/** The first heading, else the first non-empty line, of a wave body: what the wave is about, for the tracking issue's schedule. */
export function waveTitle(body: string): string | undefined {
  const line = body.split("\n").map((entry) => entry.replace(/^\s*(?:#+\s*|[-*]\s+)/, "").trim()).find(Boolean);
  return line ? line.slice(0, 120) : undefined;
}
export type WaveLink = { dependsOn?: number[]; absent?: boolean };

/** Wave n's parent (1-based): its dependsOn; null for a chain head. The previous-wave default only serves plans stored before intake required dependsOn. */
export function parentOf(waves: WaveLink[], n: number): number | null {
  const dependsOn = waves[n - 1]?.dependsOn;
  return dependsOn ? dependsOn[0] ?? null : n > 1 ? n - 1 : null;
}
/** The wave that builds on wave n, or null for a chain tip. */
export function successorOf(waves: WaveLink[], n: number): number | null {
  const index = waves.findIndex((wave, i) => !wave.absent && parentOf(waves, i + 1) === n);
  return index < 0 ? null : index + 1;
}
/** Wave n's whole chain, head to tip. */
export function chainOf(waves: WaveLink[], n: number): number[] {
  let head = n;
  for (let parent = parentOf(waves, head); parent !== null; parent = parentOf(waves, head)) head = parent;
  const chain = [head];
  for (let next = successorOf(waves, head); next !== null; next = successorOf(waves, next)) chain.push(next);
  return chain;
}
/** Every chain's tip. */
export function tips(waves: WaveLink[]): number[] {
  return waves.flatMap((wave, index) => !wave.absent && successorOf(waves, index + 1) === null ? [index + 1] : []);
}
/** The Simplify pass waves intake appends: one per chain with 2+ non-design waves, on that chain's tip, in ascending tip order; [] when no chain qualifies. */
export function simplifyWaves(waves: (WaveLink & Pick<PlanWave, "design" | "contracts">)[], base: string): { body: string; contracts: string; dependsOn: number[]; feature: false; reshape: false }[] {
  // An artboard contract does not apply to a code pass. Copied level-1/2 headings drop to level 3 so they cannot end this wave's level-2 contract section;
  // lines inside a fenced code block are literal content and stay as written.
  const demote = (text: string) => { let fence = false; return text.split("\n").map((line) => {
    if (/^[ \t]*(```|~~~)/.test(line)) fence = !fence;
    return fence ? line : line.replace(/^([ \t]*)#{1,2}(?=[ \t])/, "$1###");
  }).join("\n"); };
  return tips(waves).flatMap((tip) => {
    const implementation = chainOf(waves, tip).map((n) => waves[n - 1]!).filter((wave) => wave.design !== true);
    if (implementation.length < 2) return [];
    const contracts = implementation.filter((wave) => wave.contracts).map((wave) => demote(wave.contracts!)).join("\n");
    const body = prompt("roles/simplify-wave.md", { base, contracts });
    // Its stored contracts are everything under the template's one contracts heading, its last section; a section scan would stop at a fenced literal heading.
    const heading = "\n## Contracts to verify\n";
    return [{ body, contracts: body.slice(body.indexOf(heading) + heading.length).trim(), dependsOn: [tip], feature: false as const, reshape: false as const }];
  });
}
/** Every chain's head: the waves with no parent. */
export function heads(waves: WaveLink[]): number[] {
  return waves.flatMap((_, index) => parentOf(waves, index + 1) === null ? [index + 1] : []);
}

/** What the schedule reads of a managed_threads row; the server's ManagedRow satisfies it. */
interface WaveRow {
  thread_id: string;
  role: string;
  kind: string | null;
  state: string;
  last_report_state: string | null;
  created_at: number;
  plan_thread_id: string | null;
  plan_wave: number | null;
  plan_waves: string | null;
  plan_simplify_wave?: number | null;
  replaces_thread_id: string | null;
  branch: string | null;
}

/** What a chain head is based on. base: the branch it is cut from and targets, null while unresolved (unresolved says why);
 * waiting: why a fresh head may not start yet. null from planBase = the project default. */
export type PlanBase = { stacked: true; base: string | null; unresolved?: string; waiting?: string };

/** Ready, or idle after a ready report: a later non-report turn moves a row off ready, not its report. */
export const isReady = (row: { state: string; last_report_state: string | null }) => row.state === "ready" || (row.state === "idle" && row.last_report_state === "ready");
/** Ready or complete: a row its successor may build on. */
export const isSettled = (row: { state: string; last_report_state: string | null }) => isReady(row) || row.state === "complete";
/** The one place the Spec Writer kind is named. */
export const isWriter = (kind: string | null | undefined) => kind === "spec-writer";
export type Lane = "side" | "implementation";

/** One module owns the plan-wave graph and the state derived from it: which worker holds a wave, which waves are
 * still pending, which workers one review covers, and whether a worker ends its plan. It returns data and
 * decisions, never sentences. rows reads the server's live row cache, which is reloaded after writes.
 * gateActor: a review gate's fix run (or a legacy tester) row; wave scheduling never sees it. */
export function createWaveSchedule<Row extends WaveRow>(rows: () => ReadonlyMap<string, Row>, gateActor: (row: Row) => boolean = () => false) {
  /** A legacy test wave no worker was ever delegated on is marked absent, so the graph helpers skip it; one with rows is an ordinary wave. */
  function markAbsent(planThreadId: string | null, waves: PlanWave[]): PlanWave[] {
    return waves.map((wave, index) => {
      return (wave as { test?: boolean }).test && !laneRows(planThreadId!, index + 1).length ? { ...wave, absent: true } : wave;
    });
  }

  const storedText = (planThreadId: string | null) => planThreadId ? rows().get(planThreadId)?.plan_waves : undefined;

  /** The planner's persisted waves with absent never set (the graph helpers' raw input), or [] when unlinked. The caller owns them. */
  function rawWaves(planThreadId: string | null): PlanWave[] {
    const text = storedText(planThreadId);
    return text ? JSON.parse(text) as PlanWave[] : [];
  }

  /** A worker's linked planner's persisted wave schedule, or [] when unlinked. The caller owns it. */
  const planWavesFor = (planThreadId: string | null) => markAbsent(planThreadId, rawWaves(planThreadId));

  // Lane helpers ask once per row, so their parse is reused while the stored text is the same. Read-only: never return these from this module.
  const parsed = new Map<string, { text: string; waves: PlanWave[] }>();

  function cachedWaves(planThreadId: string | null): PlanWave[] {
    const text = storedText(planThreadId);
    if (!text) return [];
    let hit = parsed.get(planThreadId!);
    if (hit?.text !== text) parsed.set(planThreadId!, hit = { text, waves: JSON.parse(text) as PlanWave[] });
    return hit.waves;
  }

  const knownWaves = (planThreadId: string | null) => markAbsent(planThreadId, cachedWaves(planThreadId));

  /** True for a worker delegated on a plan wave marked design: true. */
  function isDesignWave(row: Row): boolean {
    return row.role === "worker" && !!row.plan_thread_id && row.plan_wave != null && !!knownWaves(row.plan_thread_id)[row.plan_wave - 1]?.design;
  }

  /** Wave n's Spec delta goes to docs: an implementation wave marked spec, not bypassed; the plan's one Spec Writer covers it after the last wave. */
  function specWave(waves: PlanWave[], n: number): boolean {
    const wave = waves[n - 1];
    return !!wave?.spec && !wave.design && !wave.specsSkipped;
  }

  /** The wave the plan's one Spec Writer runs on: the highest-numbered spec wave, or null when there is none. */
  function planWriterWave(waves: PlanWave[]): number | null {
    for (let n = waves.length; n > 0; n--) if (specWave(waves, n)) return n;
    return null;
  }

  /** The row and its whole replaces ancestry are spec-writers (a missing ancestor ends the walk): the writer never took over a worker's environment. */
  function writerAncestry(row: Row): boolean {
    const seen = new Set<string>();
    for (let current: Row | undefined = row; current; current = current.replaces_thread_id ? rows().get(current.replaces_thread_id) : undefined) {
      if (!isWriter(current.kind) || seen.has(current.thread_id)) return false;
      seen.add(current.thread_id);
    }
    return true;
  }

  /** The one lane rule. A side-lane Spec Writer is a spec-writer on a spec wave whose whole replaces ancestry is spec-writers
   * (prior: the row it replaces, if any): it works in its own worktree and never takes over the chain's. Every other worker-role row
   * is implementation lane. Admission asks it for a delegation not yet a row; sideLane and laneOf ask it for a row. */
  function laneFor(waves: PlanWave[], wave: number, kind: string | null, prior?: Row): Lane {
    return isWriter(kind) && specWave(waves, wave) && (!prior || writerAncestry(prior)) ? "side" : "implementation";
  }

  function laneOf(row: Row): Lane {
    if (row.role !== "worker" || !row.plan_thread_id || row.plan_wave == null) return "implementation";
    return laneFor(cachedWaves(row.plan_thread_id), row.plan_wave, row.kind, row.replaces_thread_id ? rows().get(row.replaces_thread_id) : undefined);
  }

  function sideLane(row: Row): boolean {
    return laneOf(row) === "side";
  }

  /** Whether a live row may sit on the branch of a new row of this lane on this plan wave: a side-lane Spec Writer has its own
   * worktree beside the chain's implementation row, and implementation rows share one. */
  function coexists(row: Row, planThreadId: string, wave: number | undefined, lane: Lane): boolean {
    return row.plan_thread_id === planThreadId && (lane === "side" ? !sideLane(row) || row.plan_wave !== wave : sideLane(row));
  }

  /** Every worker-role row of a planner in any lane, optionally for one wave, oldest first. */
  function laneRows(planThreadId: string, wave?: number): Row[] {
    return [...rows().values()]
      .filter((other) => other.role === "worker" && other.plan_thread_id === planThreadId && (wave === undefined || other.plan_wave === wave) && !gateActor(other))
      .sort((a, b) => a.created_at - b.created_at);
  }

  /** Linked implementation-lane workers of a planner, optionally for one wave, oldest first. */
  function waveWorkers(planThreadId: string, wave?: number): Row[] {
    return laneRows(planThreadId, wave).filter((row) => !sideLane(row));
  }

  /** Linked side-lane Spec Writers of a planner, optionally for one wave, oldest first. */
  function specWriters(planThreadId: string, wave?: number): Row[] {
    return laneRows(planThreadId, wave).filter(sideLane);
  }

  /** The non-writer implementation rows a side-lane Spec Writer on wave n owns docs for, oldest first per wave: every wave of the plan for
   * the plan's Spec Writer; for a legacy per-wave writer, wave n and the later waves of its chain before the next spec wave. */
  function ownedWorkers(planThreadId: string, n: number): Row[] {
    const waves = knownWaves(planThreadId);
    if (n === planWriterWave(waves)) return waves.flatMap((_, i) => waveWorkers(planThreadId, i + 1)).filter((row) => !isWriter(row.kind));
    const later = chainOf(waves, n).filter((m) => m > n);
    const end = later.findIndex((m) => waves[m - 1]?.spec);
    return [n, ...later.slice(0, end < 0 ? undefined : end)].flatMap((m) => waveWorkers(planThreadId, m)).filter((row) => !isWriter(row.kind));
  }

  /** Wave n's newest implementation-lane row. */
  function latestWorker(planThreadId: string, n: number): Row | undefined {
    return waveWorkers(planThreadId, n).at(-1);
  }

  /** Wave n's newest side-lane Spec Writer. */
  function latestSideWriter(planThreadId: string, n: number): Row | undefined {
    return specWriters(planThreadId, n).at(-1);
  }

  /** Wave n's Spec Writer rows of either lane: side-lane ones oldest first, then implementation-lane (legacy) ones. */
  function writersAt(planThreadId: string, n: number): Row[] {
    return [...specWriters(planThreadId, n), ...waveWorkers(planThreadId, n).filter((row) => isWriter(row.kind))];
  }

  /** Wave n's newest Spec Writer row of either lane. */
  function latestWriter(planThreadId: string, n: number): Row | undefined {
    return laneRows(planThreadId, n).filter((row) => isWriter(row.kind)).at(-1);
  }

  /** A writer is owed on spec wave n: its latest Spec Writer row (either lane) is not ready and not complete, or it is the plan's
   * Spec Writer wave and has none. A legacy per-wave writer still has to settle. */
  function writerPending(planThreadId: string, waves: PlanWave[], n: number): boolean {
    if (!specWave(waves, n)) return false;
    const latest = latestWriter(planThreadId, n);
    return latest ? !isSettled(latest) : n === planWriterWave(waves);
  }

  /** The Spec Writers of one task, the one provenance rule for docs/ commits: the writers in the task's replaces: chain (chainIds, from the
   * review ledger) that belong to the row's own plan and chain waves (or, unplanned, to no plan), plus the side-lane writers on the waves of the
   * row's plan chain, in any state. Never a writer of another plan, chain or task: a fresh plan's recovery replaces: chain reaches the old plan's writer, which stays excluded. */
  function taskWriters(row: Row, chainIds: string[]): Row[] {
    const planThreadId = row.plan_thread_id;
    const chainWaves = planThreadId && row.plan_wave != null ? chainOf(cachedWaves(planThreadId), row.plan_wave) : [];
    const found = [
      ...chainIds.flatMap((id) => rows().get(id) ?? []).filter((other) => isWriter(other.kind)
        && other.plan_thread_id === planThreadId && (!planThreadId || (other.plan_wave != null && chainWaves.includes(other.plan_wave)))),
      ...(planThreadId ? specWriters(planThreadId).filter((other) => other.plan_wave != null && chainWaves.includes(other.plan_wave)) : []),
    ];
    return [...new Map(found.map((other) => [other.thread_id, other])).values()];
  }

  /** The newest of a chain's rows, a live one before a finished one. */
  const newestLive = (chainRows: Row[]): Row | undefined => {
    const sorted = [...chainRows].sort((a, b) => a.created_at - b.created_at);
    return sorted.filter((row) => !terminal(row.state)).at(-1) ?? sorted.at(-1);
  };

  /** The newest implementation-lane row over every wave of wave n's chain, a live row before a finished one: the worker
   * the chain's next wave replaces. waves may be raw (absent cleared): an absent wave has no rows. */
  function chainOwner(planThreadId: string, waves: PlanWave[], n: number): Row | undefined {
    return newestLive(chainOf(waves, n).flatMap((m) => waveWorkers(planThreadId, m)));
  }

  /** The newest row of any lane over wave n's chain: the chain has been started. */
  function chainStarted(planThreadId: string, waves: PlanWave[], n: number): Row | undefined {
    return newestLive(chainOf(waves, n).flatMap((m) => laneRows(planThreadId, m)));
  }

  /** Wave n's chain is spec-bearing: some unbypassed spec wave on it has had a Spec Writer, in any lane. */
  function specChain(planThreadId: string, waves: PlanWave[], n: number): boolean {
    return chainOf(waves, n).some((m) => !!waves[m - 1]?.spec && !waves[m - 1]!.specsSkipped
      && laneRows(planThreadId, m).some((row) => isWriter(row.kind)));
  }

  /** The waves of a plan whose latest implementation row is not ready or complete (or does not exist yet). An idle worker
   * whose latest report was ready counts as ready. An absent wave is never pending. */
  function pendingWaves(planThreadId: string, waves: PlanWave[]): number[] {
    return waves.flatMap((wave, index) => {
      if (wave.absent) return [];
      const latest = latestWorker(planThreadId, index + 1);
      return latest && isSettled(latest) ? [] : [index + 1];
    });
  }

  /** The one owner of a chain's base, for the head of wave n's chain. Identity (durable): a stackOn head is based on the branch of
   * wave k's chain implementation owner (a side-lane Spec Writer alone does not count), else the planner's recorded branch, else null
   * (project default). Readiness (live): a stackOn head waits until wave k's latest implementation worker is ready or complete. */
  function planBase(planThreadId: string, n: number): PlanBase | null {
    const waves = cachedWaves(planThreadId);
    const head = chainOf(waves, n)[0]!;
    const k = waves[head - 1]?.stackOn;
    if (k !== undefined) {
      const base = chainOwner(planThreadId, waves, k)?.branch ?? null;
      const worker = latestWorker(planThreadId, k);
      return {
        stacked: true, base,
        ...(base ? {} : { unresolved: `wave ${k}'s chain has no task branch yet` }),
        ...(worker && isSettled(worker) ? {} : { waiting: `wave ${head} stacks on wave ${k}, whose worker has not reported ready yet` }),
      };
    }
    const branch = rows().get(planThreadId)?.branch;
    return branch ? { stacked: true, base: branch } : null;
  }

  /** The threads a stacked head's base is cut from: wave k's chain owner and latest worker. [] for a head that stacks on nothing. */
  function stackSources(planThreadId: string, n: number): string[] {
    const waves = cachedWaves(planThreadId);
    const k = waves[chainOf(waves, n)[0]! - 1]?.stackOn;
    return k === undefined ? [] : [chainOwner(planThreadId, waves, k)?.thread_id, latestWorker(planThreadId, k)?.thread_id].filter((id): id is string => !!id);
  }

  /** The base a plan row's branch is reviewed and docs-checked against: its plan base, `skipped` while that is unresolved, null for the
   * project default. The one place that rule lives: a stacked or branch-based chain is never read against origin/HEAD. */
  function planBaseOf(row: { plan_thread_id: string | null; plan_wave: number | null }): { base: string } | { skipped: string } | null {
    const pb = row.plan_thread_id && row.plan_wave != null ? planBase(row.plan_thread_id, row.plan_wave) : null;
    if (!pb) return null;
    return pb.base ? { base: pb.base } : { skipped: `stack base unresolved: ${pb.unresolved}` };
  }

  /** A planner's chain heads, and those of them still to delegate. One chain: any linked implementation worker counts as
   * delegated, as before parallel waves existed. waiting: undelegated heads on a plan base that cannot launch yet; not in undelegated. */
  function undelegatedHeads(planThreadId: string, waves: PlanWave[]) {
    const chainHeads = heads(waves);
    const open = chainHeads.length === 1
      ? (waveWorkers(planThreadId).length ? [] : chainHeads)
      : chainHeads.filter((head) => !waveWorkers(planThreadId, head).length);
    const blocked = (head: number) => { const pb = planBase(planThreadId, head); return !!pb && (!pb.base || !!pb.waiting); };
    return { heads: chainHeads, undelegated: open.filter((head) => !blocked(head)), waiting: open.filter(blocked) };
  }

  /** The rows one review of this chain tip covers, in wave order, except that a horizontal plan's integrate row leads: the latest implementation row of every wave,
   * minus design waves and rows already complete (the one passed in always stays), then the latest non-complete side-lane
   * Spec Writer of each spec wave. A replaces: chain's earlier waves are complete, so they drop out; a chain has one branch and PR
   * (only a legacy plan's stacked waves, each with its own PR, are covered wave by wave). A worker with no plan link covers
   * only itself. Assumes reviewRefusal passed. */
  function reviewTargetsFor(worker: Row): Row[] {
    const waves = knownWaves(worker.plan_thread_id);
    if (!waves.length || worker.plan_wave == null) return [worker];
    const keep = (latest: Row | undefined) => latest && !isDesignWave(latest) && (latest.thread_id === worker.thread_id || latest.state !== "complete") ? [latest] : [];
    const implementation = waves.flatMap((_, index) => keep(latestWorker(worker.plan_thread_id!, index + 1)));
    // The first row becomes the pinned gate's repair target (repairTarget). Only the horizontal shape leads with its integrate chain's tip worker (its head carries
    // its parent block's code): two or more heads stacked on one wave and every continuation of a stacked block on one chain. The lead is the highest continuation
    // with a row, so a Simplify pass worker that replaced the integrate worker leads. Any other plan keeps wave order.
    // The shape is read from the planner's waves: the Simplify pass intake recorded on the planner row must not make a plan horizontal.
    const generated = rows().get(worker.plan_thread_id!)?.plan_simplify_wave;
    const authored = generated ? waves.slice(0, generated - 1) : waves;
    const continuationsOf = (list: PlanWave[]) => list.flatMap((_, index) => {
      const [head] = chainOf(list, index + 1);
      return head !== index + 1 && list[head! - 1]?.stackOn !== undefined ? [index + 1] : [];
    });
    const stackedOn = heads(authored).flatMap((head) => authored[head - 1]?.stackOn ?? []);
    const integrateHeads = new Set(continuationsOf(authored).map((n) => chainOf(authored, n)[0]));
    const horizontal = stackedOn.some((target, index) => stackedOn.indexOf(target) !== index) && integrateHeads.size === 1;
    const lead = horizontal ? continuationsOf(waves).filter((n) => integrateHeads.has(chainOf(waves, n)[0])) : [];
    const owner = lead.reverse().map((n) => implementation.find((row) => row.plan_wave === n)).find(Boolean);
    return [
      ...(owner ? [owner, ...implementation.filter((row) => row !== owner)] : implementation),
      ...waves.flatMap((_, index) => keep(latestSideWriter(worker.plan_thread_id!, index + 1))),
    ];
  }

  /** Whether a worker ends its plan (always, unplanned): its wave is a chain tip and every
   * chain's tip has a ready or complete latest worker. */
  function onFinalWave(worker: Row): boolean {
    if (!worker.plan_thread_id) return true;
    if (sideLane(worker)) return false;
    const waves = knownWaves(worker.plan_thread_id);
    if (worker.plan_wave == null || !waves.length || successorOf(waves, worker.plan_wave) !== null) return false;
    return tips(waves).every((tip) => ["ready", "complete"].includes(latestWorker(worker.plan_thread_id!, tip)?.state ?? ""));
  }

  return { planWavesFor, rawWaves, isDesignWave, laneFor, laneOf, sideLane, coexists, waveWorkers, ownedWorkers, specWriters, taskWriters, specWave, planWriterWave, latestWorker, latestSideWriter, writersAt, latestWriter, writerPending, chainOwner, chainStarted, planBase, planBaseOf, stackSources, specChain, pendingWaves, undelegatedHeads, reviewTargetsFor, onFinalWave };
}
