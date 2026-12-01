import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { main } from "../src/cli.js";
import { createGovernedToolkit } from "../src/toolkit.js";
import { recordedWith } from "./fixtures/replay-tools.js";

const fixture = (name: string) =>
  path.join(import.meta.dirname, "fixtures", `${name}.js`);

async function recordedLog(): Promise<string> {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "flue-guard-cli-")), "audit.jsonl");
  const toolkit = createGovernedToolkit({
    audit: file,
    context: () => ({ actor: { id: "a1", roles: ["agent"] }, tenantId: "acme" }),
  });
  const tool = toolkit.defineGovernedTool({ ...recordedWith, toModelOutput: undefined });
  await tool.execute({ customerId: "c-1" });
  return file;
}

async function run(argv: string[]): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await main(argv, {}, (line) => lines.push(line));
  return { code, lines };
}

test("the command exits 0 when no past call would be refused", async () => {
  const { code, lines } = await run([
    "replay", await recordedLog(), "--tools", fixture("replay-tools"),
  ]);
  assert.equal(code, 0);
  assert.match(lines[0]!, /^1 call: 1 unchanged, 0 newly denied/);
});

test("the command exits 1 and names the call that would now be refused", async () => {
  const { code, lines } = await run([
    "replay", await recordedLog(), "--tools", fixture("replay-tools-stricter"),
  ]);
  assert.equal(code, 1);
  assert.match(lines.join("\n"), /newly denied\s+seq 0\s+lookup\s+a1\s+allowed -> access_denied/);
});

const failures: Array<[string, (log: string) => string[], RegExp]> = [
  ["wrong usage", () => ["replay"], /Usage: flue-guard replay/],
  [
    "a module with no tools export",
    (log) => ["replay", log, "--tools", fixture("../../src/dry-run")],
    /must export `tools`/,
  ],
  ["an unknown flag", (log) => ["replay", log, "--nope"], /Usage: flue-guard replay/],
  [
    "a missing log",
    () => ["replay", "/nonexistent/audit.jsonl", "--tools", fixture("replay-tools")],
    /ENOENT/,
  ],
  [
    "a log path that is a directory",
    (log) => ["replay", path.dirname(log), "--tools", fixture("replay-tools")],
    /EISDIR/,
  ],
  [
    "a tools module that cannot be loaded",
    (log) => ["replay", log, "--tools", fixture("replay-tools-none")],
    /Cannot find module/,
  ],
];

for (const [name, argv, message] of failures) {
  test(`the command exits 2 on ${name}`, async () => {
    const { code, lines } = await run(argv(await recordedLog()));
    assert.equal(code, 2);
    assert.match(lines.join("\n"), message);
  });
}

test("the command exits 2 on a log that was changed", async () => {
  const log = await recordedLog();
  appendFileSync(log, JSON.stringify({ seq: 1, tool: "lookup" }) + "\n");
  const { code, lines } = await run(["replay", log, "--tools", fixture("replay-tools")]);
  assert.equal(code, 2);
  assert.match(lines.join("\n"), /does not verify/);
});
