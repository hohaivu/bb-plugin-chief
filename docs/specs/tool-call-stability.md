# Tool-Call Stability

## Purpose

The tool-call stability domain ensures that agents load tool schemas before tool calls and provides defaults for thread titles.

## Domain Terms

- **Tool search**: a mechanism where Claude Code defers MCP tool schemas and discovers tools on demand.
- **Preload line**: an instruction that prompts Claude Code to load deferred MCP tool schemas.
- **Managed thread**: a thread recorded in the Chief database store.
- **Seeded metadata**: initial thread metadata that Chief attaches at thread spawn time.

## Ownership and Entry Points

The file `server.ts` owns tool-call stability and title defaulting.

The domain exposes three entry points in `server.ts`:

1. `bb.agents.configure`: configures tools and prompt instructions for each thread.
2. Schema definitions (`delegateShape`, `delegateParams`, `planParams`, `consultParams`, `spawnParams`): validate tool inputs and default missing titles.
3. CLI commands (`delegate`, `plan`, `consult`): parse command arguments through the schema definitions.

## Flows and States

### Agent Configuration Flow

1. The platform invokes `bb.agents.configure` with thread context.
2. The function queries the store for the thread row.
3. If the row state is complete, archived, or deleted, the function returns empty tool lists.
4. If the row is missing, the function reads seeded metadata from the plugin origin.
5. If the role is missing, the function returns empty tool lists.
6. The function resolves tools for the active role.
7. For the `claude-code` provider, the function builds a schema-preload line from the resolved tools, for every role.
8. The function composes instructions with the preload line at the role position.
9. The function returns the tools, no skills, and the instructions.

### Instruction Order

The SDK cuts instructions at 32,768 characters. The order puts the rules that must arrive first.

Managed roles get this order: identity, compaction line, tool line, role rules, `chief.md`, lessons. The cut drops lessons and `chief.md` first. Reason: the role rules must always arrive.

A non-Coordinator Chief gets this order: identity, tool-schema line, roster, wait, planner, research, `# Chief core rules`, `# Chief procedure`, project rules, Chief lessons. `chiefProcedure` in `src/core/roleRules.ts` fills the procedure from `src/prompts/chief/procedure.md`. The cut drops lessons and the `chief.md` tail first. Core rules and procedure always arrive. Reason: the Chief skill reached Chief in 2 of 414 sessions.

### Prompt File Loading

`src/prompts.ts` reads the Markdown prompt files under `src/prompts/`. A placeholder is a name in double braces, such as `{{project}}`. Code fills each placeholder with a value.

The loader searches two roots, in this order:

1. `./prompts/<name>` beside the loaded module. This is `dist/prompts/` in the bundle and `src/prompts/` in a source run.
2. `../src/prompts/<name>`. This is the source folder beside a dist bundle.

The loader has two read kinds:

- **Required file**: `template()` and `prompt()` throw when neither root reads it. Code reads each required file once, at module load. A missing required file stops the plugin from loading.
- **Optional file**: `readPrompt()` returns `undefined` when neither root reads it. Code reads each optional file at call time. The optional files are `epic-rules.md` and the lens rules files.

The managed and Chief headers come from these files:

- The managed header is `roles/header.md`. `bb.agents.configure` fills it with the role and the Chief thread id on each call.
- The Chief identity is `chief/identity-chief.md` or `chief/identity-coordinator.md`. `bb.agents.configure` fills it with the project name on each call.
- Static Chief files, such as `chief/roster.md`, are read once at load with `prompt()`.
- The built-in rules are `chief/built-in-rules.md`. `src/runtime/prompts.ts` reads the file once at load with `prompt()`, as `BUILT_IN_RULES`. The project rules fall back to `BUILT_IN_RULES` when the project has no `chief.md` or the file is empty (`src/runtime/settings.ts`). Managed threads and Coordinators omit `BUILT_IN_RULES`, and get only a project's `chief.md`. Reason: the built-in rules tell a non-Coordinator Chief to continue and complete managed work.

Load and reload timing:

- A required file change takes effect after the plugin loads again (`bb plugin reload chief`). Reason: the module reads the file once.
- A bundle with a `dist/prompts/` copy needs `npm run build` before the reload. Reason: the copy is the first root, so a stale copy wins over the source.
- An optional file change takes effect on the next call in a source run. Reason: the optional files are read per call.

### Spawn metadata

`spawnMetadataSchema` in `src/tools/shapes.ts` parses the seed that `src/research/managedSpawn.ts` passes as `metadata`. Contingent on #322: the port path passes the seed to `ctx.host.threads.spawn`. At the #324 head, `src/research/managedSpawn.ts:86` calls `bb.sdk.threads.spawn` directly. The BB adapter writes the seed as `pluginMetadata`. Its `kind` accepts any string. Reason: `bb.agents.configure` may run before the row insert, so it reads the seed, and a stored `kind: "tester"` must still parse. `configure` gives such a row the worker rules.

`managed_threads.evidence_only` (`src/db/migrations.ts`) is a legacy column. No code writes or reads it. No `evidenceOnly` input or `--evidence-only` flag exists.

### Brief Title Defaulting Flow

1. A caller invokes a dispatch tool or CLI command with input arguments.
2. If the caller provides an explicit title, the schema trims and validates the text.
3. If the caller omits the title, the schema reads the first line of the mission or request.
4. The schema trims that line and clips it to 160 characters.
5. The schema emits the resolved title to downstream handlers.

## Contracts

### Agent Configuration and Terminal Filters

- `bb.agents.configure` returns empty tool lists when thread state is complete, archived, or deleted. Reason: finished threads require no tools.
- `bb.agents.configure` returns empty tool lists when the thread lacks a role. Reason: unmanaged threads require no Chief capabilities.
- `bb.agents.configure` trusts seeded role metadata only when `origin.pluginId` matches the Chief plugin identifier. Reason: external callers must not forge internal managed roles.
- `bb.agents.configure` places project rules at the end of Chief instructions. Reason: variable project rules may exceed the 32,768-character limit without truncating core rules.

### Schema Preload Line

- With provider `claude-code`, `bb.agents.configure` adds one schema-preload instruction line. Reason: agents must load schemas before calling deferred tools.
- `bb.agents.configure` derives the preload line directly from the returned tools array. Reason: prompt instructions must match the registered tools.
- For every role, the preload line is `select:` followed by the `mcp__bb-bridge__` name of each tool. The names appear in the order of the host's selected tools array, comma-joined, each name once. Reason: Claude Code selects MCP tools by their fully qualified names, and an exact list needs no keyword match.
- The preload line follows the host's selected order, not the SDK registration order. Reason: the SDK resolves tools in registration order, and the plugin does not reorder the registration.
- The preload line of a managed role is the same as before the Chief change. Reason: only the Chief line changed.
- For managed roles, `bb.agents.configure` places the preload line third in instructions, before research, project rules, and lessons. Reason: lessons can push later lines past the 32,768-character instruction limit.
- The Chief preload line has the same `select:` form. No Chief instruction line contains `+chief` or `max_results`. Reason: the full list is about 586 characters for a plain Chief and fits the 32,768-character cut.
- The Chief tool list depends on the row. A plain, unlinked Chief gets the base list plus `chief_coordinate` and `chief_attach`. A child Chief gets the base list. A Coordinator gets `chief_roster`, `chief_spawn` and `chief_attach`. See `coordinator.md`. Reason: BB applies tools only when it builds a session, so a Chief that `chief_coordinate` upgrades could not attach until a restart. The handler of `chief_attach` refuses a caller that is not a Coordinator.
- The Chief preload names follow the tool list of the row. A plain, unlinked Chief has two more than base: 19. A child Chief has 17. A Coordinator has 3. Reason: the preload line must match the returned tools.
- A planner and an Architect get no `chief_architect` tool, no `chief_epic` tool and no research instruction line. Reason: only Chief starts an Architect or creates an epic (see `architect.md`). The Chief counts above include `chief_epic`.
- `chief_epic` is offered to Chief, as `chief_architect` is. Coordinators refuse it: `COORDINATOR_REFUSED` lists it. Reason: `chief_epic` creates the issues of an Architect's epic, so it follows the Architect's exposure.
- For the Chief role, `bb.agents.configure` places the preload line immediately after the lead greeting line. Reason: Chief must load tool schemas before roster execution.
- `bb.agents.configure` omits the preload line for non-Claude providers. Reason: other providers do not defer tool schemas.
- `bb.agents.configure` omits the preload line for complete, archived, or deleted threads. Reason: finished threads receive no tools.
- `bb.agents.configure` omits the preload line for role-less threads. Reason: unmanaged threads receive no tools.

### No Provider Environment

- The plugin registers no `experimental_contributeEnv` handler. Chief contributes no provider environment for any thread. Reason: with an exact preload line, Chief can keep tool search, which defers built-in and MCP tool schemas that Chief never uses.
- The effective value of `ENABLE_TOOL_SEARCH` comes from another plugin, from user settings, or from the Claude Code default. Example: the account pooler contributes `true`. Reason: Chief does not own that value for any row.
- Chief never contributes `ENABLE_TOOL_SEARCH=true`. Reason: a proxy may not forward tool reference blocks.
- The preload line is the mechanism that loads `chief_*` schemas for every role. Reason: tool search stays on, and the exact `select:` line loads the tools of the row.
- The plugin SDK gives an agent plugin no per-thread `disallowedTools` and no MCP-server selection. Chief cannot remove built-in tools or MCP servers. Reason: the SDK configuration holds only `tools`, `skills` and `instructions`, so deferral is the only lever.

### Title Defaulting and Input Validation

- Parameter schemas make `title` optional for `chief_delegate`, `chief_plan`, `chief_consult`, and `chief_spawn`. Reason: task titles are display labels that can derive from missions.
- Parameter schemas make `title` optional for CLI `delegate`, `plan`, and `consult`. Reason: command line callers benefit from automatic title derivation.
- When the caller omits `title`, the schema clips the trimmed first line of `mission` to 160 characters. Reason: mission statements provide concise default thread titles.
- When the caller omits `title` in `chief_spawn`, the schema clips the trimmed first line of `request` to 160 characters. Reason: spawn handoffs receive owner requests instead of mission fields.
- The schema trims carriage return and newline characters from the default title source. Reason: multi-line strings must not corrupt single-line title fields.
- The schema keeps a valid explicit title between 1 and 160 characters without alterations. Reason: explicit user titles must persist verbatim.
- The schema refuses an explicit empty string, whitespace-only string, or string over 160 characters. Reason: invalid explicit titles indicate caller errors.
- The schema requires non-empty `mission` for `chief_delegate`, `chief_plan`, and `chief_consult`. Reason: workers and planners require task instructions.
- The schema requires non-empty `request` for `chief_spawn`. Reason: child Chief instances require explicit owner requests.
- `chief_spawn` has an optional `projectId`. Only a Coordinator may pass it. Reason: a Coordinator starts child Chiefs in any project.
- `chief_escalate` has an optional `threadId`. Reason: a child Chief can escalate before any managed thread exists.
- `delegateParams` refuses input that combines `unplannedReason` and `planThreadId`. Reason: planned tasks do not use unplanned justification reasons.
- `chief_forge_init` retains a required `title` parameter without default logic. Reason: pull requests and tracking issues require explicit forge titles.
- `planParams` and `consultParams` accept an optional `branch`, with no default. The schema trims it and allows 1 to 300 characters. Reason: the thread reads the project default unless the caller names a branch.

### Prompt Files

- `fill` replaces each placeholder with its value, once. Reason: a value that contains `{{name}}` or `$&` reaches the agent as written.
- `fill` throws when a placeholder has no value of its own. Reason: a missing value would reach the agent as literal braces.
- An inherited name, such as `constructor`, counts as no value. Reason: an inherited function would insert its source text.
- `fill` throws when a given value has no placeholder in the file. Reason: an unused value means a renamed or removed placeholder.
- Offered command values may stay unused. Reason: a file needs only the command lines it names.
- A given value wins over an offered value of the same name. Reason: not stated in the code.
- Host command placeholders, such as `{{tell}}`, take their text from `commandValues`. Reason: see [host-port.md](host-port.md#host-commands).
- No file under `src/prompts/` holds host command text. Reason: a second host changes one adapter, not the prompts.
- `createRoleRules(cmd)` and `chiefInstructions(cmd)` build the role text once at plugin load, from `ctx.host.commands`. Reason: not stated in the code.
- An empty value on a line of its own removes that line and one newline beside it. The newline before the line goes. On the first line, the newline after it goes. Reason: an optional block leaves no blank line.
- Other blank lines stay. Reason: the layout of each file survives the fill.
- An empty value inside a line leaves the rest of the line. Example: `a {{x}} b` with an empty `x` gives `a  b`. Reason: only a whole-line placeholder is optional.
- `template()` drops the file's final newline. Reason: the text joins into a prompt that adds its own separators.
- `prompt()` throws for a static file that holds a placeholder with no value, and the message names the file. Reason: a stray `{{typo}}` must fail at load, not reach the agent.
- A required file that neither root reads throws at load. The message names `dist/prompts/<name>` and `src/prompts/<name>`. Reason: the owner must find the missing file and rebuild or reinstall.
- `npm run build` copies the whole `src/prompts/` folder to `dist/prompts/` with `cp -R`. Reason: a new prompt file needs no build edit, and a `dist/` folder works without `src/`.
- `bb plugin build` alone copies no prompt files. A bundle beside its source checkout still loads, because `readPrompt` falls back to `../src/prompts/`. A standalone dist artifact, with no `src/` beside it, needs `npm run build` to populate `dist/prompts/`. Reason: the copy is a separate build step.
- Import fails only when neither root reads a required file. Reason: either the source folder or a full dist copy is enough to load.

## Invariants

- For non-Claude providers, `bb.agents.configure` returns byte-identical instructions and skills relative to the base implementation. Reason: stability changes target Claude Code deferral issues exclusively.
- For non-Claude providers, tool selection, names, and ordering remain identical to base behavior. Reason: provider changes must not alter tool catalogs.
- Parameter schemas alter input schemas only by removing `title` from required properties and updating its description. Reason: validation rules must stay strict for all other fields. The optional parameters `projectId`, `threadId`, and `branch` (on `planParams` and `consultParams`) and `architectThreadId` (on `consultParams`) are the only other schema changes. `consultParams` requires exactly one of `planThreadId` or `architectThreadId`, and refuses both or neither. Reason: one consult reviews one target, a plan or an epic Architect.
- Only threads with verified plugin origin metadata receive seeded roles during initial configuration. Reason: untrusted metadata must not grant elevated capabilities.
- Chief instructions place the preload line and core rules before the 32,768-character truncation boundary. Reason: truncation must never discard critical operational rules.

## Trade-offs

- Deferral is on for managed rows and for Chief, unless another plugin or user settings turn tool search off. Then the saving does not appear.
- A Chief or managed thread may call a deferred `chief_*` tool before it loads the schema, if it ignores the preload line. Chief accepts this risk for the token saving.
- Core built-in tools and MCP server instructions still load for every thread. A larger cut needs a per-thread tool lever in the plugin SDK.

## Related Decisions

- [Managed threads keep tool search](../decisions/2026-11-11-managed-threads-keep-tool-search.md)
- [Chief keeps tool search](../decisions/2026-11-13-chief-keeps-tool-search.md)
- [Coordinator stays a Chief row with two nullable columns](../decisions/2026-11-10-coordinator-stays-chief-row.md)
