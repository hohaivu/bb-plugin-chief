import { prompt } from "../prompts";
import { chainOf, tips } from "./waveSchedule";

/** The Simplify pass wave intake appends to a plan with 2+ implementation waves, on the highest-numbered chain tip; null otherwise.
 * `contracts` are already parsed by the caller, so this module needs no reportIntake import. */
export function simplifyWave(waves: { dependsOn?: number[]; design?: boolean; contracts?: string }[], base: string): { body: string; dependsOn: number[]; feature: false; reshape: false } | null {
  if (waves.filter((wave) => wave.design !== true).length < 2) return null;
  const tip = Math.max(...tips(waves));
  // An artboard contract does not apply to a code pass.
  const contracts = chainOf(waves, tip).map((n) => waves[n - 1]!).filter((wave) => wave.design !== true && wave.contracts).map((wave) => wave.contracts).join("\n");
  return { body: prompt("roles/simplify-wave.md", { base, contracts }), dependsOn: [tip], feature: false, reshape: false };
}
