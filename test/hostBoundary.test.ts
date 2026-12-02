import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

// Contract (docs/specs/host-port.md): only src/host/bb.ts calls bb.sdk; everything else reaches the host through ChiefHost.
test("no file outside src/host/bb.ts touches bb.sdk", () => {
  const files = [...readdirSync("src", { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f)).map((f) => join("src", f)), "server.ts", "app.tsx"];
  const hits = files.filter((f) => f !== join("src", "host", "bb.ts")).flatMap((f) =>
    readFileSync(f, "utf8").split("\n").flatMap((line, i) => (line.includes(".sdk.") || line.includes('["sdk"]') ? [`${f}:${i + 1}`] : [])));
  expect(hits).toEqual([]);
});
