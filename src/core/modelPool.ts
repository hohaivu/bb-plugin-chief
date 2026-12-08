import { z } from "zod";
import type { ModelRole } from "./roles";
import type { ModelSelection } from "../types";

/** Roles whose model selection uses a weighted shuffle-bag pool instead of a single row in chief_models. */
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
export function deduplicateSelections<T extends ModelSelection>(selections: readonly T[]): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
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
  weight: number;
  /** Picks this round. */
  picked: number;
}

/**
 * Weighted shuffle bag: draws one entry with probability proportional to its remaining picks
 * (`weight - picked`, floored at 0). When no eligible entry has picks left, resets the round
 * (`resetRound: true`) and draws by full weight. With every weight 1 this picks exactly as the
 * old equal-share bag. Returns null when `eligible` is empty.
 */
export function drawFromShuffleBag<T>(
  eligible: readonly PoolCandidate<T>[],
  random: () => number = Math.random,
): { chosen: PoolCandidate<T>; resetRound: boolean } | null {
  if (eligible.length === 0) return null;
  const remaining = (candidate: PoolCandidate<T>) => Math.max(0, candidate.weight - candidate.picked);
  let left = eligible.map(remaining);
  let total = left.reduce((sum, n) => sum + n, 0);
  const resetRound = total === 0;
  if (resetRound) {
    left = eligible.map((candidate) => Math.max(1, candidate.weight));
    total = left.reduce((sum, n) => sum + n, 0);
  }
  const raw = random();
  const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(0.999999999999, raw)) : 0;
  let target = Math.min(total - 1, Math.floor(clamped * total));
  for (let i = 0; i < eligible.length; i++) {
    if (target < left[i]!) return { chosen: eligible[i]!, resetRound };
    target -= left[i]!;
  }
  return { chosen: eligible[eligible.length - 1]!, resetRound };
}
