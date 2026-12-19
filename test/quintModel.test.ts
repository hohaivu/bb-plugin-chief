import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";

// quint/chief.qnt models the plan chain; each check fails this test on a non-zero exit and shows quint's own output.
// The seed, sample count and step bound are fixed, so the simulation is the same run every time (typescript backend: no download).
const QUINT = "node_modules/.bin/quint";
const MODEL = "quint/chief.qnt";
const TIMEOUT_MS = 180_000;

function quint(...args: string[]) {
  const run = spawnSync(QUINT, args, { encoding: "utf8", timeout: TIMEOUT_MS });
  expect(run.status, `quint ${args.join(" ")}\n${run.stdout}\n${run.stderr}`).toBe(0);
}

test("quint typechecks the model", () => quint("typecheck", MODEL), TIMEOUT_MS);
test("quint tests pass", () => quint("test", MODEL), TIMEOUT_MS);
test("quint run finds no invariant violation", () => quint("run", MODEL, "--invariant=invariant", "--backend=typescript", "--seed=1", "--max-samples=2000", "--max-steps=30"), TIMEOUT_MS);
