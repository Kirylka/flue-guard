import { test } from "node:test";
import assert from "node:assert/strict";
import { createGovernedToolkit } from "../src/toolkit.js";
import { InMemoryAuditLog, type AuditEntry } from "../src/audit.js";
import { GovernanceConfigError } from "../src/errors.js";
import { replay, type ReplayToolSpec } from "../src/replay.js";
import type { TrustedContext } from "../src/types.js";

const agent: TrustedContext = {
  actor: { id: "a1", roles: ["agent"] },
  tenantId: "acme",
  scopes: ["customer:c-1"],
};

const never = (what: string) => (): never => {
  throw new Error(`${what} must not run during a replay`);
};

type Args = { customerId: string; note?: string };

const lookup = (overrides: Partial<ReplayToolSpec> = {}): ReplayToolSpec => ({
  name: "lookup",
  description: "look up a customer",
  requireRoles: ["agent"],
  scope: (a: Args) => `customer:${a.customerId}`,
  execute: () => "ok",
  ...overrides,
});

/** Record calls with the old spec, the way production would have. */
async function record(
  spec: ReplayToolSpec,
  calls: Array<[TrustedContext, Args]>,
  hmacKey?: string,
): Promise<AuditEntry[]> {
  const audit = new InMemoryAuditLog({ hmacKey });
  let ctx = agent;
  const toolkit = createGovernedToolkit({ context: () => ctx, audit });
  const tool = toolkit.defineGovernedTool({ ...spec, toModelOutput: undefined });
  for (const [callCtx, args] of calls) {
    ctx = callCtx;
    await tool.execute(args).catch(() => undefined);
  }
  return audit.entries();
}

test("a stricter role requirement lists the past allowed call as newly denied", async () => {
  const entries = await record(lookup(), [[agent, { customerId: "c-1" }]]);
  const report = await replay({
    entries,
    tools: [lookup({ requireRoles: ["admin"] })],
  });
  assert.deepEqual(report.newlyDenied, [
    {
      seq: 0,
      tool: "lookup",
      actorId: "a1",
      was: "allowed",
      now: "access_denied",
      checked: ["roles"],
    },
  ]);
  assert.equal(report.unchanged, 0);
});

test("a looser scope lists the past scope violation as newly allowed", async () => {
  const entries = await record(lookup(), [[agent, { customerId: "c-2" }]]);
  const report = await replay({
    entries,
    tools: [lookup({ scope: () => "customer:c-1" })],
  });
  assert.deepEqual(
    report.newlyAllowed.map((c) => [c.was, c.now]),
    [["scope_violation", "allowed"]],
  );
});

test("an unchanged spec reports every call as unchanged", async () => {
  const entries = await record(lookup(), [
    [agent, { customerId: "c-1" }],
    [agent, { customerId: "c-2" }],
  ]);
  const report = await replay({ entries, tools: [lookup()] });
  assert.deepEqual(
    [report.total, report.unchanged, report.newlyDenied, report.newlyAllowed],
    [2, 2, [], []],
  );
});

test("a side-effecting call is one call, though it wrote two entries", async () => {
  const spec = lookup({ sideEffect: true });
  const entries = await record(spec, [[agent, { customerId: "c-1" }]]);
  assert.equal(entries.length, 2);
  assert.equal((await replay({ entries, tools: [spec] })).total, 1);
});

test("a replay runs no validator, guard, approval or handler", async () => {
  const entries = await record(lookup(), [[agent, { customerId: "c-1" }]]);
  const report = await replay({
    entries,
    tools: [
      lookup({
        parameters: never("validate"),
        guard: { evaluate: never("guard") },
        approval: never("approval"),
        idempotency: { key: never("idempotency key") },
        execute: never("execute"),
      }),
    ],
  });
  assert.equal(report.unchanged, 1);
});

test("authorize runs only when asked for", async () => {
  const entries = await record(lookup(), [[agent, { customerId: "c-1" }]]);
  const tools = [lookup({ authorize: () => false })];
  assert.equal((await replay({ entries, tools })).unchanged, 1);
  const withAuthorize = await replay({ entries, tools, authorize: true });
  assert.deepEqual(
    withAuthorize.newlyDenied.map((c) => [c.now, c.checked]),
    [["authorization_denied", ["roles", "scope", "authorize"]]],
  );
});

test("a recorded authorize refusal is unchanged when authorize is not replayed", async () => {
  const old = lookup({ authorize: () => false });
  const entries = await record(old, [[agent, { customerId: "c-1" }]]);
  const tools = [lookup({ authorize: () => true })];
  assert.equal((await replay({ entries, tools })).unchanged, 1);
  assert.equal(
    (await replay({ entries, tools, authorize: true })).newlyAllowed.length,
    1,
  );
});

test("a call with masked arguments gets the roles check only", async () => {
  const masked: Args = { customerId: "c-1", note: "mail a@b.co" };
  const entries = await record(lookup(), [[agent, masked]]);
  const kept = await replay({ entries, tools: [lookup()] });
  assert.deepEqual(kept.notReplayed, [
    { seq: 0, tool: "lookup", reason: "inputs not fully recorded" },
  ]);
  assert.equal(kept.unchanged, 0);

  const stricter = await replay({
    entries,
    tools: [lookup({ requireRoles: ["admin"] })],
  });
  assert.deepEqual(stricter.newlyDenied[0]?.checked, ["roles"]);
});

test("masked arguments do not matter for a tool gated by roles alone", async () => {
  const spec = lookup({ scope: undefined });
  const entries = await record(spec, [[agent, { customerId: "c-1", note: "a@b.co" }]]);
  assert.equal((await replay({ entries, tools: [spec] })).unchanged, 1);
});

test("a tool with no spec is counted and nothing else", async () => {
  const spec = lookup({ name: "__proto__" });
  const entries = await record(spec, [[agent, { customerId: "c-1" }]]);
  const report = await replay({ entries, tools: [lookup()] });
  assert.deepEqual(Object.entries(report.noSpec), [["__proto__", 1]]);
  assert.deepEqual(
    [report.total, report.unchanged, report.notReplayed.length],
    [1, 0, 0],
  );
});

test("entries that cannot be replayed say why", async () => {
  const strict = lookup({
    parameters: (input: unknown) => {
      if (typeof (input as Args).customerId !== "string") throw new Error("bad");
      return input as Args;
    },
  });
  const audit = new InMemoryAuditLog();
  let ctx: TrustedContext | undefined = agent;
  const toolkit = createGovernedToolkit({
    context: () => {
      if (!ctx) throw new Error("no caller");
      return ctx;
    },
    audit,
  });
  const tool = toolkit.defineGovernedTool({ ...strict, toModelOutput: undefined });
  await tool.execute({}).catch(() => undefined);
  ctx = undefined;
  await tool.execute({ customerId: "c-1" }).catch(() => undefined);
  const recorded = await audit.entries();
  // A 0.5.0 entry has none of the replay fields.
  const old = new InMemoryAuditLog();
  await old.append({
    actorId: "a1",
    tenantId: "acme",
    tool: "lookup",
    decision: "allow",
    outcome: "success",
    requestedScopes: [],
    args: { customerId: "c-1" },
  });

  const report = await replay({ entries: recorded, tools: [lookup()] });
  assert.deepEqual(
    report.notReplayed.map((n) => n.reason),
    ["arguments were invalid", "no caller was recorded"],
  );
  const oldReport = await replay({ entries: await old.entries(), tools: [lookup()] });
  assert.deepEqual(
    oldReport.notReplayed.map((n) => n.reason),
    ["recorded before replay support"],
  );
});

test("a caller whose id is the word unknown is still replayed", async () => {
  const unknown = { ...agent, actor: { id: "unknown", roles: ["agent"] } };
  const entries = await record(lookup(), [[unknown, { customerId: "c-1" }]]);
  assert.equal((await replay({ entries, tools: [lookup()] })).unchanged, 1);
});

test("a custom rbac adapter never sees a context the log did not fully record", async () => {
  const withAttributes = { ...agent, attributes: { enabled: true } };
  const spec = lookup({ scope: undefined });
  const entries = await record(spec, [[withAttributes, { customerId: "c-1" }]]);
  const report = await replay({
    entries,
    tools: [spec],
    rbac: { can: ({ ctx }) => ctx.attributes?.enabled === true },
  });
  assert.deepEqual(
    [report.newlyDenied.length, report.notReplayed.map((n) => n.reason)],
    [0, ["inputs not fully recorded"]],
  );
});

test("a handler error that looks like a governance code is still replayed", async () => {
  const old = lookup({
    execute: () => {
      throw new Error("governance_error: downstream");
    },
  });
  const entries = await record(old, [[agent, { customerId: "c-1" }]]);
  const report = await replay({
    entries,
    tools: [lookup({ requireRoles: ["admin"] })],
  });
  assert.equal(report.newlyDenied.length, 1);
});

test("a check that changes its arguments does not change the log", async () => {
  const entries = await record(lookup(), [[agent, { customerId: "c-1" }]]);
  await replay({
    entries,
    tools: [
      lookup({
        scope: (a: Args) => {
          a.customerId = "changed";
          return "customer:c-1";
        },
      }),
    ],
  });
  assert.deepEqual(entries[0]!.args, { customerId: "c-1" });
});

test("a check that throws during replay counts as a refusal and replay goes on", async () => {
  const entries = await record(lookup(), [
    [agent, { customerId: "c-1" }],
    [agent, { customerId: "c-1" }],
  ]);
  const report = await replay({
    entries,
    tools: [
      lookup({
        scope: () => {
          throw new Error("boom");
        },
      }),
    ],
  });
  assert.deepEqual(
    report.newlyDenied.map((c) => c.now),
    ["governance_error: boom", "governance_error: boom"],
  );
});

test("a broken chain is refused", async () => {
  const entries = await record(lookup(), [[agent, { customerId: "c-1" }]]);
  const tampered = [{ ...entries[0]!, actorId: "someone-else" }];
  await assert.rejects(
    replay({ entries: tampered, tools: [lookup()] }),
    GovernanceConfigError,
  );
});

test("a keyed log replays with its key and is refused without it", async () => {
  const entries = await record(lookup(), [[agent, { customerId: "c-1" }]], "k1");
  assert.equal(
    (await replay({ entries, tools: [lookup()], hmacKey: "k1" })).unchanged,
    1,
  );
  await assert.rejects(replay({ entries, tools: [lookup()] }), GovernanceConfigError);
});

test("two specs with the same name are refused", async () => {
  await assert.rejects(
    replay({ entries: [], tools: [lookup(), lookup()] }),
    GovernanceConfigError,
  );
});

test("an empty log gives an empty report", async () => {
  assert.deepEqual(await replay({ entries: [], tools: [lookup()] }), {
    total: 0,
    unchanged: 0,
    newlyDenied: [],
    newlyAllowed: [],
    notReplayed: [],
    noSpec: {},
  });
});
