import { modelSelectionSchema } from "../research/researcher";
import { deduplicateSelections, drawFromShuffleBag, formatModelSelection, isPooledRole, selectionKey, type PooledRole } from "../core/modelPool";
import { MODEL_FALLBACK, type ModelRole } from "../core/roles";
import { POOL_WEIGHT_MAX, type ManagedRow, type ModelSelection, type PoolSelection } from "../types";
import type { PermissionMode } from "../host/port";
import { clip } from "../core/text";
import { BUILT_IN_RULES } from "./prompts";
import type { Ctx } from "./context";

const SECTION_NAME = "Chief";

const RULES_FILE = "chief.md";

const MODEL_DISCOVERY_TIMEOUT_MS = 5_000;

/** The project source marked default, else the first. */
export function defaultSource<S extends { isDefault?: boolean }>(project: { sources?: S[] }): S | undefined {
  return project.sources?.find((candidate) => candidate.isDefault) ?? project.sources?.[0];
}

export function createSettingsRuntime(ctx: Ctx) {
  const { activeChiefForProject, anyCooldown, bb, cooldownFor, db, roleModelPoolRows, roleModelRow, settings, store } = ctx;
  /** `stopped` is the abandoned supervisor tick's check: the flight it starts creates and records nothing once it reads true (a caller that joins that flight then gets the rejection). */
  async function ensureSection(stopped?: () => boolean): Promise<string | undefined> {
    const extras = ctx.host.extras;
    if (!extras) return undefined; // a host without sections files nothing
    const joined = ctx.state.sectionEnsuring;
    if (joined) {
      try { return await joined; }
      catch (error) {
        // A flight the abandoned tick owned is not this caller's: run its own, unless it is stopped too.
        if (!(error instanceof Error && error.message === "abandoned") || stopped?.()) throw error;
        if (ctx.state.sectionEnsuring === joined) ctx.state.sectionEnsuring = null;
        return ensureSection(stopped);
      }
    }
    const abandoned = () => { if (stopped?.()) throw new Error("abandoned"); };
    ctx.state.sectionEnsuring = (async () => {
      const sections = await extras.sections.list();
      abandoned();
      let section = sections.find((candidate) => candidate.name === SECTION_NAME);
      if (!section) { section = await extras.sections.create(SECTION_NAME); abandoned(); }
      db.prepare(`INSERT INTO plugin_meta (key, value) VALUES ('section_id', ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(section.id);
      return section.id;
    })();
    try {
      return await ctx.state.sectionEnsuring;
    } finally {
      ctx.state.sectionEnsuring = null;
    }
  }

  function metaValue(key: string): string | null {
    return (db.prepare(`SELECT value FROM plugin_meta WHERE key=?`).get(key) as { value: string } | undefined)?.value ?? null;
  }

  function storedSectionId() {
    return metaValue("section_id");
  }

  /** `stopped` is the abandoned supervisor tick's check: a read already dispatched writes no cache once it reads true. */
  async function readRules(projectId: string, stopped?: () => boolean) {
    try {
      const file = await ctx.host.projects.readFile(projectId, RULES_FILE);
      if (stopped?.()) return BUILT_IN_RULES;
      const content = file.contentEncoding === "base64"
        ? Buffer.from(file.content, "base64").toString("utf8")
        : file.content;
      const rules = clip(content.trim() || BUILT_IN_RULES, 32_000);
      ctx.state.rulesCache.set(projectId, rules);
      return rules;
    } catch {
      if (!stopped?.()) ctx.state.rulesCache.set(projectId, BUILT_IN_RULES);
      return BUILT_IN_RULES;
    }
  }

  async function projectName(projectId: string) {
    try { return (await ctx.host.projects.get(projectId)).name; }
    catch { return projectId; }
  }

  function parseSelectionRow(row: unknown): ModelSelection | null {
    const value = row as { provider_id: string; model: string; reasoning_level: string } | undefined;
    if (!value) return null;
    const parsed = modelSelectionSchema.safeParse({
      providerId: value.provider_id,
      model: value.model,
      reasoningLevel: value.reasoning_level,
    });
    return parsed.success ? parsed.data : null;
  }

  function readRoleModelPool(hostId: string, role: PooledRole): Array<PoolSelection & { picked: number }> {
    return (roleModelPoolRows.all(hostId, role) as Array<{ provider_id: string; model: string; reasoning_level: string; picked: number; weight: number }>)
      .flatMap((row) => {
        const parsed = parseSelectionRow(row);
        return parsed ? [{ ...parsed, weight: Math.min(POOL_WEIGHT_MAX, Math.max(1, Math.trunc(row.weight) || 1)), picked: row.picked }] : [];
      });
  }

  function writeRoleModelPool(hostId: string, role: PooledRole, selections: readonly PoolSelection[]) {
    const deduped = deduplicateSelections(selections);
    const now = Date.now();
    db.transaction(() => {
      const existingRows = roleModelPoolRows.all(hostId, role) as Array<{ provider_id: string; model: string; reasoning_level: string; picked: number; weight: number }>;
      const existingPicked = new Map<string, number>();
      for (const row of existingRows) {
        existingPicked.set(selectionKey({ providerId: row.provider_id, model: row.model, reasoningLevel: row.reasoning_level }), row.picked);
      }
      db.prepare(`DELETE FROM chief_model_pool WHERE host_id=? AND role=?`).run(hostId, role);
      const insert = db.prepare(
        `INSERT INTO chief_model_pool (host_id, role, provider_id, model, reasoning_level, picked, weight, position, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      deduped.forEach((selection, index) => {
        const picked = existingPicked.get(selectionKey(selection)) ?? 0;
        insert.run(hostId, role, selection.providerId, selection.model, selection.reasoningLevel, picked, selection.weight, index, now);
      });
    })();
  }

  function readRoleModel(hostId: string, role: ModelRole): ModelSelection | null {
    if (isPooledRole(role)) {
      const first = readRoleModelPool(hostId, role)[0];
      return first ? { providerId: first.providerId, model: first.model, reasoningLevel: first.reasoningLevel } : null;
    }
    return parseSelectionRow(roleModelRow.get(hostId, role));
  }

  function writeRoleModel(hostId: string, role: ModelRole, selection: ModelSelection | null) {
    if (isPooledRole(role)) {
      writeRoleModelPool(hostId, role, selection ? [{ ...selection, weight: 1 }] : []);
      return;
    }
    if (!selection) {
      db.prepare(`DELETE FROM chief_models WHERE host_id=? AND role=?`).run(hostId, role);
      return;
    }
    db.prepare(`INSERT INTO chief_models (host_id, role, provider_id, model, reasoning_level, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(host_id, role) DO UPDATE SET provider_id=excluded.provider_id, model=excluded.model,
        reasoning_level=excluded.reasoning_level, updated_at=excluded.updated_at`).run(
      hostId, role, selection.providerId, selection.model, selection.reasoningLevel, Date.now(),
    );
  }

  // Discovery must never outlive the plugin or hang a spawn behind an
  // unreachable machine, so every catalog read is aborted on both.
  const discoveryLifetime = new AbortController();
  bb.onDispose(() => discoveryLifetime.abort());

  function discover<T>(run: (signal: AbortSignal) => Promise<T>, label: string) {
    const controller = new AbortController();
    const stop = () => controller.abort();
    discoveryLifetime.signal.addEventListener("abort", stop, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      run(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          stop();
          reject(new Error(`${label} timed out after ${MODEL_DISCOVERY_TIMEOUT_MS / 1_000} seconds.`));
        }, MODEL_DISCOVERY_TIMEOUT_MS);
      }),
    ]).finally(() => {
      clearTimeout(timer);
      discoveryLifetime.signal.removeEventListener("abort", stop);
    });
  }

  async function chiefPermissionMode(chiefThreadId: string): Promise<PermissionMode | null> {
    return (await ctx.host.threads.defaults(chiefThreadId).catch(() => null))?.permissionMode ?? null;
  }

  /** Chief's thread permission mode when the provider (else the project default) explicitly declares it; null otherwise. Fails closed: an unresolved host or provider, failed discovery or an undeclared capability gives null.
   * `chiefMode`, when given, is a snapshot of Chief's mode already read for this launch: one read checks several providers. */
  async function permissionModeFor(chiefThreadId: string, hostId: string | null, projectId: string, providerId: string | undefined, chiefMode?: PermissionMode | null): Promise<PermissionMode | null> {
    const mode = chiefMode !== undefined ? chiefMode : await chiefPermissionMode(chiefThreadId);
    if (!mode) return null;
    const provider = providerId ?? (await ctx.host.projects.defaults(projectId).catch(() => null))?.providerId;
    if (!hostId || !provider) return null;
    const providers = await discover(async (signal) => ctx.host.catalog.providers(hostId, signal), "Provider discovery").catch(() => null);
    const modes = providers?.find((entry) => entry.id === provider)?.capabilities?.permissionModes as string[] | undefined;
    return modes?.includes(mode) ? mode : null;
  }

  function modelCatalog(hostId: string, providerId?: string) {
    return discover(
      (signal) => ctx.host.catalog.models(hostId, providerId, signal),
      "Model discovery",
    );
  }

  type Catalog = (providerId: string) => ReturnType<typeof modelCatalog>;

  /** One scan per provider per request: three roles on one provider must not cost three reads. */
  function catalogReader(hostId: string): Catalog {
    const pending = new Map<string, ReturnType<typeof modelCatalog>>();
    return (providerId) => {
      const started = pending.get(providerId) ?? modelCatalog(hostId, providerId);
      pending.set(providerId, started);
      return started;
    };
  }

  /** The first signed-in provider's default model: what the picker starts from. */
  async function hostFallback(
    hostId: string,
    read: Catalog = catalogReader(hostId),
  ): Promise<{ fallback: ModelSelection | null; error: string | null }> {
    try {
      const providers = await discover(
        (signal) => ctx.host.catalog.providers(hostId, signal),
        "Provider discovery",
      );
      const provider = providers.find((candidate) => candidate.available);
      if (!provider) return { fallback: null, error: "No signed-in provider on this machine." };
      const catalog = await read(provider.id);
      if (catalog.modelLoadError !== null) {
        return { fallback: null, error: `Model catalog is not available (${catalog.modelLoadError.code}).` };
      }
      const model = catalog.models.find((candidate) => candidate.isDefault) ?? catalog.models[0];
      if (!model) return { fallback: null, error: "This machine reported no models." };
      return {
        fallback: { providerId: provider.id, model: model.model, reasoningLevel: model.defaultReasoningEffort },
        error: null,
      };
    } catch (error) {
      return { fallback: null, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * The stored pick as the machine can serve it today, or null when it cannot.
   * Settings and the spawn sites share this so what the user sees is what runs.
   */
  async function usableSelection(
    hostId: string,
    selection: ModelSelection,
    read: Catalog = catalogReader(hostId),
  ): Promise<ModelSelection | null> {
    try {
      const catalog = await read(selection.providerId);
      if (catalog.modelLoadError !== null) {
        throw new Error(`model catalog is not available (${catalog.modelLoadError.code})`);
      }
      const model = catalog.models.find((candidate) => candidate.model === selection.model);
      if (!model) throw new Error("the machine no longer offers that model");
      const reasoningLevel = model.supportedReasoningEfforts.some(
        (effort) => effort.reasoningEffort === selection.reasoningLevel,
      ) ? selection.reasoningLevel : model.defaultReasoningEffort;
      return { ...selection, reasoningLevel };
    } catch (error) {
      bb.log.warn(
        `Chief model ${selection.providerId}/${selection.model} is unusable on ${hostId}; using the BB default instead: ${String(error)}`,
      );
      return null;
    }
  }

  // Spread into child spawns only; BB cascades archive/delete from the owner.
  async function lifecycleOwner(chiefThreadId: string | null) {
    return chiefThreadId && (await settings.get()).cascadeArchive ? { lifecycleOwnerThreadId: chiefThreadId } : {};
  }

  /**
   * Spawn arguments for a role. No selection, an unknown host, or a selection
   * the machine can no longer serve all fall through to BB's own defaults —
   * a stale pick must not block the work.
   */
  async function execution(role: ModelRole, hostId: string | null) {
    const fallback = MODEL_FALLBACK[role];
    const selection = hostId === null
      ? null
      // No Designer row inherits the Worker pick; a stored but unservable one goes to BB default.
      : readRoleModel(hostId, role) ?? (fallback ? readRoleModel(hostId, fallback) : null);
    if (!hostId || !selection) return {};
    return (await usableSelection(hostId, selection)) ?? {};
  }

  /** The project's default execution options, or null; the fake host lacks the method, so a sync throw must be caught too. */
  async function projectDefaults(projectId: string) {
    try {
      const options = await ctx.host.projects.defaults(projectId);
      return options?.providerId ? { providerId: options.providerId, model: options.model ?? "" } : null;
    } catch {
      return null;
    }
  }

  const poolDraws = new WeakMap<object, { hostId: string; role: PooledRole; stored: ModelSelection }>();

  /** Draws `count` models by weight (via shuffle-bag) from `role`'s pool on `hostId`, skipping unservable and cooling entries. */
  async function pickPoolModels(
    role: PooledRole,
    hostId: string | null,
    projectId: string,
    count: number,
    opts?: { read?: Catalog; random?: () => number },
  ): Promise<Array<Partial<ModelSelection>>> {
    if (count <= 0) return [];
    const fallbackDefault = async (): Promise<Array<Partial<ModelSelection>>> => {
      if (anyCooldown.get(Date.now())) refuseCooling(await projectDefaults(projectId));
      return Array.from({ length: count }, () => ({}));
    };
    if (!hostId) return fallbackDefault();
    const entries = readRoleModelPool(hostId, role);
    if (entries.length === 0) return fallbackDefault();

    const read = opts?.read ?? catalogReader(hostId);
    const checked = await Promise.all(entries.map(async (entry) => {
      const stored: ModelSelection = { providerId: entry.providerId, model: entry.model, reasoningLevel: entry.reasoningLevel };
      const resolved = await usableSelection(hostId, stored, read);
      return resolved ? { stored, resolved, weight: entry.weight } : null;
    }));
    const servable = checked.filter((item): item is { stored: ModelSelection; resolved: ModelSelection; weight: number } => item !== null);
    if (servable.length === 0) return fallbackDefault();

    const now = Date.now();
    const eligible: Array<{ stored: ModelSelection; resolved: ModelSelection; weight: number }> = [];
    const cooling: Array<{ stored: ModelSelection; untilAt: number }> = [];
    for (const item of servable) {
      const row = cooldownFor.get(item.stored.providerId, item.stored.model, now) as { until_at: number } | undefined;
      if (row) cooling.push({ stored: item.stored, untilAt: row.until_at });
      else eligible.push(item);
    }

    if (eligible.length === 0) {
      if (servable.length === 1) {
        throw cooldownError(servable[0]!.stored.providerId, servable[0]!.stored.model)!;
      }
      const earliest = Math.min(...cooling.map((entry) => entry.untilAt));
      const minutes = Math.max(1, Math.ceil((earliest - now) / 60_000));
      const names = cooling.map((entry) => `${entry.stored.providerId}/${entry.stored.model}`).join(", ");
      throw new Error(
        `All models in the ${role} pool (${names}) hit their usage limits and are cooling down until ${new Date(earliest).toISOString()} (about ${minutes} min). Starting new work on them now would fail the same way. Wait for the reset, retry the failed thread with ${ctx.host.commands.retry("<id>", `${minutes + 1}m`)}, or add another model for this role in Chief settings.`,
      );
    }

    const drawn = db.transaction(() => {
      // Weights and counts come from this snapshot; the earlier catalog check only decides eligibility.
      const snapshot = new Map(readRoleModelPool(hostId, role).map((row) => [selectionKey(row), row]));
      const pickedMap = new Map([...snapshot].map(([key, row]) => [key, row.picked]));
      const resetStmt = db.prepare(`UPDATE chief_model_pool SET picked=0 WHERE host_id=? AND role=?`);
      const markStmt = db.prepare(
        `UPDATE chief_model_pool SET picked=picked+1 WHERE host_id=? AND role=? AND provider_id=? AND model=? AND reasoning_level=?`,
      );
      const picks: ModelSelection[] = [];
      for (let i = 0; i < count; i++) {
        const candidates = eligible.flatMap((item) => {
          const key = selectionKey(item.stored);
          const row = snapshot.get(key);
          return row ? [{ key, entry: item, weight: row.weight, picked: pickedMap.get(key)! }] : [];
        });
        const draw = drawFromShuffleBag(candidates, opts?.random);
        if (!draw) break;
        if (draw.resetRound) {
          resetStmt.run(hostId, role);
          for (const key of pickedMap.keys()) pickedMap.set(key, 0);
        }
        const { stored, resolved } = draw.chosen.entry;
        markStmt.run(hostId, role, stored.providerId, stored.model, stored.reasoningLevel);
        pickedMap.set(draw.chosen.key, (pickedMap.get(draw.chosen.key) ?? 0) + 1);
        // A fresh object per draw: one entry drawn twice must refund twice.
        const pick = { ...resolved };
        poolDraws.set(pick, { hostId, role, stored });
        picks.push(pick);
      }
      return picks;
    })();

    bb.log.info(
      `Picked ${role} model(s) [${drawn.map(formatModelSelection).join(", ")}] from pool (${eligible.length}/${entries.length} eligible, ${cooling.length} cooling).`,
    );
    return drawn;
  }

  /** Gives back the pool slot of each pick from a launch that failed. A pick not drawn from a pool, or already refunded, is skipped. */
  function refundPoolModels(picks: readonly Partial<ModelSelection>[]): void {
    const draws = picks.flatMap((pick) => {
      const draw = poolDraws.get(pick);
      poolDraws.delete(pick);
      return draw ? [draw] : [];
    });
    if (draws.length === 0) return;
    // After a round reset, picked may go to -1: the row carries one extra pick into the new round.
    const stmt = db.prepare(
      `UPDATE chief_model_pool SET picked=picked-1 WHERE host_id=? AND role=? AND provider_id=? AND model=? AND reasoning_level=?`,
    );
    db.transaction(() => {
      for (const { hostId, role, stored } of draws) stmt.run(hostId, role, stored.providerId, stored.model, stored.reasoningLevel);
    })();
    bb.log.info(`Refunded pool model(s) [${draws.map((draw) => `${draw.role} ${formatModelSelection(draw.stored)}`).join(", ")}] after a failed launch.`);
  }

  /** Whether `role`'s pool on `hostId` has at least one non-cooling entry other than `exclude`. */
  function hasAlternatePoolModel(role: PooledRole, hostId: string | null, exclude: { providerId: string; model: string }): boolean {
    if (!hostId) return false;
    const now = Date.now();
    return readRoleModelPool(hostId, role).some(
      (entry) => (entry.providerId !== exclude.providerId || entry.model !== exclude.model)
        && !cooldownFor.get(entry.providerId, entry.model, now),
    );
  }

  /** execution(), refused while the provider/model it would run on cools down. Fails open when the target is unknown. */
  async function spawnExecution(role: ModelRole, hostId: string | null, projectId: string) {
    if (isPooledRole(role)) return (await pickPoolModels(role, hostId, projectId, 1))[0]!;
    const selection = await execution(role, hostId);
    if (!anyCooldown.get(Date.now())) return selection;
    refuseCooling("providerId" in selection ? selection as { providerId: string; model: string } : await projectDefaults(projectId));
    return selection;
  }

  function refuseCooling(target: { providerId: string; model: string } | null) {
    const cooling = target && cooldownError(target.providerId, target.model);
    if (cooling) throw cooling;
  }

  function cooldownError(providerId: string, model: string) {
    if (!model) return null;
    const row = cooldownFor.get(providerId, model, Date.now()) as { until_at: number } | undefined;
    if (!row) return null;
    const minutes = Math.max(1, Math.ceil((row.until_at - Date.now()) / 60_000));
    return new Error(`Provider ${providerId} model ${model} hit its usage limit and is cooling down until ${new Date(row.until_at).toISOString()} (about ${minutes} min). Starting new work on it now would fail the same way. Wait for the reset, retry the failed thread with ${ctx.host.commands.retry("<id>", `${minutes + 1}m`)}, or pick another model for this role in Chief settings.`);
  }

  async function defaultHostId() {
    const hosts = await ctx.host.machines.list();
    const host = hosts.find((candidate) => candidate.status === "connected") ?? hosts[0];
    if (!host) throw new Error("No BB host is registered; a host is required for a managed worktree.");
    return host.id;
  }

  /** The machine a role's thread will actually run on, or null when unknown. */
  async function projectHostId(projectId: string, stopped?: () => boolean) {
    try {
      const project = await ctx.host.projects.get(projectId);
      if (stopped?.()) return null; // an abandoned tick starts no host lookup
      return defaultSource(project)?.hostId ?? await defaultHostId();
    } catch (error) {
      bb.log.warn(`Could not resolve the machine for ${projectId}: ${String(error)}`);
      return null;
    }
  }

  /** The machine a fresh worktree for the project is created on: its own, else the default host. */
  async function projectHost(projectId: string) {
    return (await projectHostId(projectId)) ?? await defaultHostId();
  }

  /** The target project's own local checkout path, or null when unknown. */
  async function projectPath(projectId: string) {
    try {
      const project = await ctx.host.projects.get(projectId);
      return defaultSource(project)?.path ?? null;
    } catch (error) {
      bb.log.warn(`Could not resolve the checkout path for ${projectId}: ${String(error)}`);
      return null;
    }
  }

  async function environmentHostId(environmentId: string) {
    try {
      return (await ctx.host.environments.get(environmentId)).hostId;
    } catch (error) {
      bb.log.warn(`Could not resolve the machine for ${environmentId}: ${String(error)}`);
      return null;
    }
  }

  function chiefForProject(projectId: string) {
    return (activeChiefForProject.get(projectId) as ManagedRow | undefined) ?? null;
  }

  /** The Chief a spawn request belongs to: the calling Chief itself, or the active
   * one for the caller's project. Planning and delegation resolve it the same way. */
  async function owningChief(callerThreadId?: string | null) {
    const caller = callerThreadId ? store.get(callerThreadId) : undefined;
    const projectId = caller?.project_id ?? (await settings.get()).chiefProject;
    if (!projectId) throw new Error("No Chief project is configured.");
    const chief = caller?.role === "chief" ? caller : chiefForProject(projectId);
    if (!chief || chief.state === "complete") throw new Error("Start Chief for this project first.");
    return { chief, projectId };
  }

  return { catalogReader, chiefForProject, chiefPermissionMode, cooldownError, defaultHostId, discover, ensureSection, environmentHostId, execution, hasAlternatePoolModel, hostFallback, lifecycleOwner, metaValue, owningChief, permissionModeFor, pickPoolModels, projectHost, refundPoolModels, projectHostId, projectName, projectPath, readRoleModel, readRoleModelPool, readRules, spawnExecution, storedSectionId, usableSelection, writeRoleModel, writeRoleModelPool };
}

