/**
 * `flue-guard/replay`: run recorded calls against changed tool specs and
 * report which decisions would change. Nothing is executed and nothing is
 * written. The checks are the pipeline's own, run through its dry-run switch.
 */

import { verifyChain, type AuditEntry } from "./audit.js";
import { DRY_RUN, type ReplayCheck } from "./dry-run.js";
import { GovernanceConfigError, GovernanceError } from "./errors.js";
import type { RbacAdapter } from "./rbac.js";
import type { GovernedToolSpec, TrustedSource } from "./spec.js";
import { createGovernedToolkit } from "./toolkit.js";
import type { FlueCompatibleTool, TrustedContext } from "./types.js";

export type { ReplayCheck } from "./dry-run.js";

/**
 * Any governed tool spec, whatever its argument and result types. Replay never
 * shapes a result, so `toModelOutput` is accepted and ignored.
 */
export type ReplayToolSpec = Omit<
  GovernedToolSpec<never, unknown>,
  "toModelOutput"
> & { toModelOutput?: unknown };

export interface ReplayOptions {
  /** The recorded log, in order. Its hash chain is verified first. */
  entries: AuditEntry[];
  /** The specs to replay against. Calls to other tools are only counted. */
  tools: ReplayToolSpec[];
  /**
   * Also run `authorize`. Off by default, because it reads today's data, not
   * the data the recorded call saw.
   */
  authorize?: boolean;
  /** The key the log was written with, if any. */
  hmacKey?: string;
  rbac?: RbacAdapter;
  trustedSources?: Record<string, TrustedSource>;
}

export interface ReplayChange {
  seq: number;
  tool: string;
  actorId: string;
  /** The recorded error code, or `"allowed"`. */
  was: string;
  /** The replayed error code, or `"allowed"`. */
  now: string;
  /**
   * The checks that ran, up to the one that refused the call. `authorize` here
   * means today's data.
   */
  checked: ReplayCheck[];
}

export interface ReplayReport {
  /** Every recorded call, including those in `noSpec` and `notReplayed`. */
  total: number;
  unchanged: number;
  newlyDenied: ReplayChange[];
  newlyAllowed: ReplayChange[];
  notReplayed: { seq: number; tool: string; reason: string }[];
  /** Calls per tool that had no spec. Removed or just not passed: replay cannot tell. */
  noSpec: Record<string, number>;
}

/** The check a recorded denial came from, for the denials replay can redo. */
const REFUSED_BY = new Map<string, ReplayCheck>([
  ["access_denied", "roles"],
  ["scope_violation", "scope"],
  ["authorization_denied", "authorize"],
]);

function whyNotReplayable(entry: AuditEntry): string | undefined {
  if (!entry.actorRoles) {
    // A refusal for a missing context records the actor as "unknown".
    return entry.actorId === "unknown"
      ? "no caller was recorded"
      : "recorded before replay support";
  }
  // Only a denial carries these codes. A handler may throw any message.
  if (entry.decision !== "deny") return undefined;
  if (entry.error?.startsWith("invalid_arguments")) return "arguments were invalid";
  if (entry.error?.startsWith("governance_error")) {
    return "a check crashed when recorded";
  }
  return undefined;
}

export async function replay(options: ReplayOptions): Promise<ReplayReport> {
  const chain = await verifyChain(options.entries, options.hmacKey);
  if (!chain.valid) {
    throw new GovernanceConfigError(
      "replay",
      `The audit log does not verify (${chain.reason}). A replay of a log ` +
        "that was changed, or read with the wrong hmacKey, proves nothing.",
    );
  }

  const runAuthorize = options.authorize === true;
  let current: { ctx: TrustedContext; checks: ReplayCheck[] } | undefined;
  const toolkit = createGovernedToolkit({
    audit: false,
    context: () => current!.ctx,
    rbac: options.rbac,
    trustedSources: options.trustedSources,
    [DRY_RUN]: { checks: () => current!.checks },
  });

  const tools = new Map<string, { spec: ReplayToolSpec; tool: FlueCompatibleTool }>();
  for (const spec of options.tools) {
    if (tools.has(spec.name)) {
      throw new GovernanceConfigError(
        spec.name,
        `replay got two specs named "${spec.name}".`,
      );
    }
    tools.set(spec.name, {
      spec,
      tool: toolkit.defineGovernedTool({ ...spec, toModelOutput: undefined }),
    });
  }

  const noSpec = new Map<string, number>();
  const report: ReplayReport = {
    total: 0,
    unchanged: 0,
    newlyDenied: [],
    newlyAllowed: [],
    notReplayed: [],
    noSpec: {},
  };

  for (const entry of options.entries) {
    // The first half of a side-effecting call; its outcome entry follows.
    if (entry.outcome === "executing") continue;
    report.total += 1;

    const known = tools.get(entry.tool);
    if (!known) {
      noSpec.set(entry.tool, (noSpec.get(entry.tool) ?? 0) + 1);
      continue;
    }
    const skip = (reason: string) =>
      report.notReplayed.push({ seq: entry.seq, tool: entry.tool, reason });
    const reason = whyNotReplayable(entry);
    if (reason) {
      skip(reason);
      continue;
    }

    const full = entry.replayInputs === "full";
    // A custom adapter may read context the log does not hold.
    if (!full && options.rbac) {
      skip("inputs not fully recorded");
      continue;
    }
    const asked: ReplayCheck[] = full
      ? ["roles", "scope", ...(runAuthorize ? (["authorize"] as const) : [])]
      : ["roles"];
    const has: Record<ReplayCheck, boolean> = {
      roles: true,
      scope: known.spec.scope !== undefined,
      authorize: known.spec.authorize !== undefined,
    };
    current = {
      checks: asked,
      ctx: {
        actor: { id: entry.actorId, roles: entry.actorRoles ?? [] },
        tenantId: entry.tenantId,
        scopes: entry.scopes ?? [],
        ...(entry.initiatorId ? { initiator: { id: entry.initiatorId } } : {}),
        ...(entry.requestId ? { requestId: entry.requestId } : {}),
      },
    };

    let now = "allowed";
    try {
      // A copy: a check that changes its arguments must not change the log.
      await known.tool.execute(
        structuredClone(entry.args),
        undefined,
        undefined,
        entry.toolCallId ? { toolCallId: entry.toolCallId } : undefined,
      );
    } catch (err) {
      // A check that throws refuses the call in production too.
      now =
        err instanceof GovernanceError
          ? err.code
          : `governance_error: ${err instanceof Error ? err.message : String(err)}`;
    }

    const refusedBy =
      entry.decision === "deny" ? REFUSED_BY.get(entry.error ?? "") : undefined;
    // What ran: the checks the spec has, up to the one that refused the call.
    const stoppedAt = REFUSED_BY.get(now);
    const ran = asked.filter((check) => has[check]);
    const checked = stoppedAt ? ran.slice(0, ran.indexOf(stoppedAt) + 1) : ran;
    const change: ReplayChange = {
      seq: entry.seq,
      tool: entry.tool,
      actorId: entry.actorId,
      was: refusedBy ? entry.error! : "allowed",
      now,
      checked,
    };

    if (now !== "allowed") {
      if (refusedBy) report.unchanged += 1;
      else report.newlyDenied.push(change);
      continue;
    }

    const unchecked =
      (has.scope && !asked.includes("scope")) ||
      (runAuthorize && has.authorize && !asked.includes("authorize"));
    if (unchecked) {
      skip("inputs not fully recorded");
    } else if (refusedBy && (asked.includes(refusedBy) || !has[refusedBy])) {
      report.newlyAllowed.push(change);
    } else {
      report.unchanged += 1;
    }
  }

  report.noSpec = Object.fromEntries(noSpec);
  return report;
}
