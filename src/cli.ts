#!/usr/bin/env node
/**
 * The `flue-guard` command. One subcommand: `replay`, a thin wrapper around
 * `flue-guard/replay` whose exit code a CI job can act on.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { AuditEntry } from "./audit.js";
import { replay, type ReplayChange } from "./replay.js";

const USAGE =
  "Usage: flue-guard replay <audit.jsonl> --tools <module> [--authorize]\n" +
  "  <module> exports `tools`, an array of tool specs.\n" +
  "  A keyed log reads its key from FLUE_GUARD_AUDIT_HMAC_KEY.";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const changeLine = (label: string, c: ReplayChange) =>
  `${label}  seq ${c.seq}  ${c.tool}  ${c.actorId}  ${c.was} -> ${c.now}  [${c.checked.join(", ")}]`;

/** Returns the exit code: 0 nothing newly denied, 1 something is, 2 could not run. */
export async function main(
  argv: string[],
  env: NodeJS.ProcessEnv,
  out: (line: string) => void,
): Promise<number> {
  let logPath: string | undefined;
  let toolsPath: string | undefined;
  let authorize = false;
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { tools: { type: "string" }, authorize: { type: "boolean" } },
    });
    const [command, log, ...rest] = parsed.positionals;
    if (command === "replay" && rest.length === 0) logPath = log;
    toolsPath = parsed.values.tools;
    authorize = parsed.values.authorize === true;
  } catch (err) {
    out(err instanceof Error ? err.message : String(err));
  }
  if (!logPath || !toolsPath) {
    out(USAGE);
    return 2;
  }

  try {
    // Read here, not through HashChainAuditLog: it treats an unreadable file
    // as an empty log, and "0 calls" must never be the answer to a bad path.
    const entries = readFileSync(logPath, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as AuditEntry);
    const loaded: { tools?: unknown } = await import(
      pathToFileURL(path.resolve(toolsPath)).href
    );
    if (!Array.isArray(loaded.tools)) {
      throw new Error(`${toolsPath} must export \`tools\`, an array of tool specs.`);
    }
    const report = await replay({
      entries,
      tools: loaded.tools,
      authorize,
      hmacKey: env.FLUE_GUARD_AUDIT_HMAC_KEY,
    });

    const withoutSpec = Object.values(report.noSpec).reduce((a, b) => a + b, 0);
    out(
      `${plural(report.total, "call")}: ${report.unchanged} unchanged, ` +
        `${report.newlyDenied.length} newly denied, ` +
        `${report.newlyAllowed.length} newly allowed, ` +
        `${report.notReplayed.length} not replayed, ${withoutSpec} without a spec`,
    );
    for (const c of report.newlyDenied) out(changeLine("newly denied ", c));
    for (const c of report.newlyAllowed) out(changeLine("newly allowed", c));
    const reasons = new Map<string, number>();
    for (const n of report.notReplayed) {
      reasons.set(n.reason, (reasons.get(n.reason) ?? 0) + 1);
    }
    for (const [reason, count] of reasons) out(`not replayed   ${count}  ${reason}`);
    return report.newlyDenied.length > 0 ? 1 : 0;
  } catch (err) {
    out(err instanceof Error ? err.message : String(err));
    return 2;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), process.env, console.log);
}
