import { z } from "zod";
import type { ModelRole } from "./roles";
import type { ModelSelection } from "../types";

/** Roles whose model selection uses an equal-share shuffle-bag pool instead of a single row in chief_models. */
export const POOLED_ROLES = ["reviewer"] as const;
export const pooledRoleSchema = z.enum(POOLED_ROLES);
export type PooledRole = z.infer<typeof pooledRoleSchema>;

/** Narrows a ModelRole to PooledRole when the role uses a model pool. */
export function isPooledRole(role: ModelRole): role is PooledRole {
  return (POOLED_ROLES as readonly string[]).includes(role);
}

/** Stable identity key for a provider/model/reasoningLevel triple. */
export function selectionKey(selection: Pick<ModelSelection, "providerId" | "model" | "reasoningLevel">): string {
  return `${selection.providerId}\u0000${selection.model}\u0000${selection.reasoningLevel}`;
}

/** Deduplicates model selections by (providerId, model, reasoningLevel), preserving first-seen order. */
export function deduplicateSelections(selections: readonly ModelSelection[]): ModelSelection[] {
  const seen = new Set<string>();
  const result: ModelSelection[] = [];
  for (const selection of selections) {
    const key = selectionKey(selection);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(selection);
  }
  return result;
}

/** Human-readable identifier for logs, replies, and inspect output. */
export function formatModelSelection(execution: Partial<ModelSelection>): string {
  if (!execution.providerId || !execution.model) return "default";
  return execution.reasoningLevel
    ? `${execution.providerId}/${execution.model}@${execution.reasoningLevel}`
    : `${execution.providerId}/${execution.model}`;
}

export interface PoolCandidate<T = ModelSelection> {
  key: string;
  entry: T;
  picked: boolean;
}

/**
 * Draws one entry uniformly at random from the unpicked subset of `eligible`.
 * When every eligible entry is already marked picked, resets the round (`resetRound: true`)
 * and draws uniformly from all `eligible` entries. Returns null when `eligible` is empty.
 */
export function drawFromShuffleBag<T>(
  eligible: readonly PoolCandidate<T>[],
  random: () => number = Math.random,
): { chosen: PoolCandidate<T>; resetRound: boolean } | null {
  if (eligible.length === 0) return null;
  const unpicked = eligible.filter((candidate) => !candidate.picked);
  const resetRound = unpicked.length === 0;
  const pool = resetRound ? eligible : unpicked;
  const raw = random();
  const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(0.999999999999, raw)) : 0;
  const index = Math.min(pool.length - 1, Math.floor(clamped * pool.length));
  return { chosen: pool[index]!, resetRound };
}
