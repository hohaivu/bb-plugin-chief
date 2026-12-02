# Host Port

## Purpose

The host port lets Chief call the agent host through one interface. A second host needs one adapter file. No module needs a change.

## Dependency State

This spec covers three stacked waves. At the #324 head (63f48a3), `ChiefHost` holds the read members and `commands`. The adapter calls `bb.sdk` only in those read members. Members and rules marked "Contingent on #322" land with PR #322. Members and rules marked "Contingent on #323" land with PR #323. Until they land, those parts describe the target, not the current code.

## Domain Terms

- **Agent host**: the system that runs threads, stores their files and reports their state. In this plugin the agent host is BB.
- **Port**: the interface that Chief calls, `ChiefHost` in `src/host/port.ts`. It holds types only.
- **Adapter**: the code that implements the port for one host. `src/host/bb.ts` is the BB adapter.
- **SDK**: the BB plugin SDK, read as `bb.sdk`. Contingent on #323, only the adapter calls it. Until then, other files call it too. See [Invariants](#invariants).
- **Narrow type**: a type that holds only the fields Chief reads from a host result.
- **Host command**: a shell command line that Chief writes into prompts, alerts or tool replies. Example: `bb thread tell <id>`.
- **Inbound side**: the calls that the host makes into Chief. Examples: events, agent configuration, tool registration, RPC and CLI.
- **Plugin container**: the objects that the host gives the plugin. They are storage, settings, background work, log and disposal.
- **Extras**: optional port members. A host may lack them, and Chief skips the step that needs one.

## Ownership and Entry Points

| Entry point | File | Role |
| --- | --- | --- |
| `ChiefHost` | `src/host/port.ts` | The outbound interface. Its groups are listed in [Port groups](#port-groups). |
| `createBbHost(bb)` | `src/host/bb.ts` | Builds the BB adapter. Each SDK-backed member makes one `bb.sdk` call. |
| `bbCommands` | `src/host/bb.ts` | The BB values of `HostCommands`. |
| `modelFlags(execution)` | `src/host/bb.ts` | Returns the model flags of a `bb thread spawn` line. |
| `ctx.host` | `src/runtime/context.ts` (`Ctx`) | The port that the factories read. |
| `ReviewHost` | `src/review/reviewStart.ts` | A separate narrow port for one review attempt. It carries `commands`. |
| `plugin` | `server.ts` | Builds `ctx.host` once, right after `createObserve`. |

## Baseline: Plugin Wiring

This section describes the code at the base commit of this spec. It covers `server.ts`, `src/observe/events.ts`, `src/runtime/context.ts` and `src/review/reviewStart.ts`.

### Factory order

`plugin` in `server.ts` builds the context in this order:

1. It creates `ctx` with `bb` and the shared state.
2. It runs `createCore(ctx)`.
3. It runs `createObserve(ctx)`. The result replaces `ctx.bb` with the observed handle.
4. It sets `ctx.host` to `createBbHost(ctx.bb)`.
5. It runs the other factories, then the tool registrations, then `registerHost` and `registerCli`.
6. It sets `pendingReady`, unpins the pending tab of each active Chief, and reloads the store.

Reason: the code comment says the observed handle feeds Sentry for every module built after `createObserve`. Step 4 keeps the same rule for the adapter.

### Observed handle

- `createObserve` returns a Proxy over `bb`. The Proxy replaces `log` with the observed log. Every other property reads from the SDK object.
- Functions read through the Proxy bind to the SDK object, except `sdk`. Reason: the code comment says `sdk` is a namespace, and binding it breaks it.
- The Sentry mirror uses the original `bb.log.warn`. Reason: the code comment says the wrapped log would recurse.

### Shared context

- `Ctx` in `src/runtime/context.ts` is one object. Each factory returns its functions into it.
- A function from a later factory is read at call time. A factory that needs one at construction takes a thunk. Reason: the code comment states this rule.
- `Ctx` is an interface with lazy members. Reason: an intersection of the factory return types would be circular.
- `host: ChiefHost` is one member. `server.ts` sets it, and no factory does.

### Review host

- `ReviewHost<Row>` in `src/review/reviewStart.ts` holds what one review attempt asks of the host and the plugin server.
- Its members are `settledLive`, `projectPath`, `projectHost`, `environmentHost`, `localPath`, `checkoutSkip`, `recordedCommands`, `writeFile`, `writeArtifact`, `alertChief`, `logError` and `commands`.
- `ReviewHost` stays a separate narrow port. Its host reads go through `ctx.host`. Reason: not stated in the code.

## Port Groups

`ChiefHost` has these groups:

| Group | Members | Used for |
| --- | --- | --- |
| `threads` | `get`, `list`, `childSummary`, `output`, `queued`, `defaults`. Contingent on #322: `spawn`, `send`, `stop`, `archive`, `metadata`. Contingent on #323: `events`, `storageDir`. | Thread reads and writes, thread events, and the thread storage location. |
| `projects` | `get`, `defaults`, `readFile` | The project name, its defaults and its `chief.md`. |
| `environments` | `get` | The state of an environment and its checkout. |
| `machines` | `primaryId`, `list`. Contingent on #323: `dataDir`. | The primary machine, the machine list and the BB data folder. |
| `files` (contingent on #323) | `read`, `write`, `move`, `remove` | Files on a named machine. |
| `catalog` (contingent on #323) | `providers`, `models`, `usageLimits` | Providers, models and usage limits. |
| `commands` | `HostCommands` | The command lines for prompts, alerts and tool replies. See [Host commands](#host-commands). |
| `extras` (optional, contingent on #323) | `sections`, `tabs`, `file`, `clearStorage` | Sections, pending tabs, thread filing and storage clearing. |

Rules for the groups:

- The port uses narrow types. Each type holds only the fields Chief reads. Reason: a new host or an SDK rename touches one adapter file.
- `threads.get` returns `HostThread`. Its `status` keeps the BB value. Reason: callers compare it with busy statuses.
- `machines.dataDir(hostId)` returns `null` when the host gives no thread-storage root. Observe then shows its existing not-available text. Reason: not stated in the code.

### Spawn metadata trust (contingent on #322)

At the #324 head, `src/runtime/lifecycle.ts` and `src/runtime/roster.ts` still call `bb.sdk.threads.getPluginMetadata` directly.

- `threads.metadata(thread)` returns spawn metadata only for a thread that this plugin created. Reason: a thread from another source must not grant a managed role.
- For any other thread, it returns `null` and makes no host read. Reason: the check needs no read for a foreign thread.
- The adapter sets `HostThread.createdByChief` from the origin plugin id. Reason: callers then compare no plugin ids.
- `lookupRow` and `resolveTarget` read the thread once, then call `metadata` with it. Reason: each lookup makes one `threads.get` call.
- `spawn` takes `metadata`, and BB stores it as `pluginMetadata`. Reason: the field name belongs to the host.
- Inbound `configure` still checks `context.origin.pluginId` itself. Reason: not stated in the code.

### Extras (contingent on #323)

- `extras` is optional. The BB adapter always provides it.
- Each caller skips its own step when `extras` is absent. The steps are the section, the tab unpin, the rename or filing, and the storage clear on cleanup. Cleanup keeps the storage when the clear is skipped. Reason: not stated in the code.

### Review idle wait

- `waitIdleAfterReport` in `src/runtime/nextAction.ts` stays in Chief. It reads `threads.get` every 2 seconds, for up to 60 seconds. Reason: the code comment says the ready alert arrives while the worker's turn still ends.
- The port has no wait member.

## Host Commands

`HostCommands` in `src/host/port.ts` holds one member for each command line. Each member returns one line. A member called with no id returns the bare command, for use in prose.

`bbCommands` in `src/host/bb.ts` holds the BB values:

| Member | BB value |
| --- | --- |
| `spawnHelper(...)` | `bb thread spawn --project "$BB_PROJECT_ID" --parent-self --lifecycle-owner-thread "$BB_THREAD_ID" --environment "$BB_ENVIRONMENT_ID"`, then the model and permission flags, the title, the prompt file and `--json` |
| `wait(id, timeout)` | `bb thread wait <id> --status idle`, with `--timeout <t>s` when a timeout is given |
| `show(id, json)` | `bb thread show <id>`, with `--json` when asked |
| `tell(id)` | `bb thread tell <id>` |
| `output`, `stop`, `archive`, `unarchive` | `bb thread output`, `stop`, `archive` or `unarchive <id>` |
| `retry(id, at, reason)` | `bb thread retry <id> --send-at <at>`, with `--reason` when given |
| `envShow(id)` | `bb environment show <id>` |
| `clearStorage(id)` | `bb storage clear-thread --thread <id> --yes` |
| `chief(sub, ...args)` | `bb chief <sub> <args>` |
| `status()` | `bb status` |
| `pluginConfig(key, value)` | `bb plugin config chief set <key> <value>` |

The values are `storageDir` (`$BB_THREAD_STORAGE`), `threadIdVar` (`$BB_THREAD_ID`), `toolPrefix` (`mcp__bb-bridge__`), `hostName` (`BB`) and `cli` (`bb`).

Rules for host commands:

- A prompt file names a command with a placeholder, such as `{{tell}}`. Reason: the file holds no host command text.
- A line with an id or flags is a value. Its caller renders it from `ctx.host.commands`. Reason: the code comment in `src/prompts.ts` states this rule.
- A host without a CLI for a command is out of scope until a second host exists. Reason: only one host exists.

## Invariants

- Contingent on #323: `src/host/bb.ts` is the only file that calls `bb.sdk`. At the #324 head, other files still call it, for example `src/research/managedSpawn.ts:86`, `src/runtime/chiefs.ts:45` and `src/observe/sources.ts:101`. Reason: a new host or an SDK rename touches one adapter file.
- Contingent on #323: `test/hostBoundary.test.ts` fails when another file under `src/`, `server.ts` or `app.tsx` contains `.sdk.` or `["sdk"]`. Reason: the package has no lint script, and the test runs in `npm test`.
- Each SDK-backed adapter member makes one SDK call with the caller's arguments. The adapter adds no timeout and no catch. Reason: callers own their `bounded` wrappers and their failure messages.
  - `commands` makes no SDK call. Reason: its members return strings.
  - Contingent on #322: `threads.metadata` makes no SDK call for a thread that this plugin did not create. It returns `null`. Reason: a foreign thread grants no managed role, and the check needs no read.
- The adapter copies result fields to the narrow type. It adds no default and renames no value. Reason: a default changes what the caller reads.
- Every host command line that Chief renders comes from `ctx.host.commands`. Reason: a fix to a command line touches one place, and a second host supplies one vocabulary.
  - The brief and report builders receive `commands` through their input objects: `WorkerBriefInput` and `AdvisorBriefInput` in `src/research/delegationBrief.ts`, `ReviewBriefInput` in `src/review/reviewBrief.ts`, and `ReportAlertInput` and `ReportIntakeAdapters` in `src/report/reportIntake.ts`. Reason: the builders stay independent of the BB module.
- The exceptions are these. Code comments are exempt. Chief's own inbound CLI usage and refusal text in `src/runtime/cli.ts` is exempt. Reason: not stated in the code.
- The shell scripts that Chief installs are exempt. They are `src/research/commandGuard.ts` and `src/research/heavySlots.ts`. Reason: the scripts read `$BB_` variables.
- The `verifyCommand` example in `src/tools/shapes.ts` is exempt. The `bb/` branch prefix in the cleanup text of `src/runtime/cleanup.ts` is exempt. Reason: not stated in the code.
- Rendered text keeps the current BB wording. Reason: this design changes where the text comes from, not its words.
- `ctx.bb` keeps the plugin container: storage, settings, background work, log and disposal. It also keeps the inbound side: `events.on`, `agents.configure`, `agents.registerTool`, `rpc.register` and `cli.register`. Reason: they are the entry wiring that a later standalone service replaces as one unit.
- Tool gating reads `configure` and `context.threadId`, which are inbound. Reason: they describe the call that the host makes into Chief.

## Related Decisions

- [Outbound host port](../decisions/2026-12-02-outbound-host-port.md)
- [Role rules live in instructions](../decisions/2026-11-19-role-rules-in-instructions.md)
