import { test } from "node:test";
import assert from "node:assert/strict";
import { createGovernedToolkit } from "../src/toolkit.js";
import {
  GENESIS_HASH,
  InMemoryAuditLog,
  hashEntry,
  verifyChain,
  type AuditEntryBody,
} from "../src/audit.js";
import type { TrustedContext } from "../src/types.js";

const baseCtx: TrustedContext = {
  actor: { id: "a1", roles: ["agent"] },
  tenantId: "acme",
  scopes: ["customer:c-1"],
};

async function entryFor(ctx: TrustedContext, args: Record<string, unknown>) {
  const audit = new InMemoryAuditLog();
  const toolkit = createGovernedToolkit({ context: () => ctx, audit });
  const tool = toolkit.defineGovernedTool({
    name: "lookup",
    description: "look up a customer",
    execute: () => "ok",
  });
  await tool.execute(args);
  return (await audit.entries())[0]!;
}

test("an entry records the caller's roles and allowed scopes", async () => {
  const entry = await entryFor(baseCtx, { customerId: "c-1" });
  assert.deepEqual(entry.actorRoles, ["agent"]);
  assert.deepEqual(entry.scopes, ["customer:c-1"]);
  assert.equal(entry.replayInputs, "full");
});

const partialCases: Array<[string, TrustedContext, Record<string, unknown>]> = [
  [
    "an argument is not plain JSON",
    baseCtx,
    { ids: new Set(["c-1"]) },
  ],
  ["the redactor changed the arguments", baseCtx, { email: "a@b.co" }],
  ["the context has attributes", { ...baseCtx, attributes: { plan: "pro" } }, {}],
  [
    "the initiator has roles",
    { ...baseCtx, initiator: { id: "c9", roles: ["customer"] } },
    {},
  ],
  [
    "the initiator has its own tenant",
    { ...baseCtx, initiator: { id: "c9", tenantId: "other" } },
    {},
  ],
];

for (const [name, ctx, args] of partialCases) {
  test(`replayInputs is partial when ${name}`, async () => {
    assert.equal((await entryFor(ctx, args)).replayInputs, "partial");
  });
}

test("an initiator with only an id keeps replayInputs full", async () => {
  const entry = await entryFor({ ...baseCtx, initiator: { id: "c9" } }, {});
  assert.equal(entry.replayInputs, "full");
});

test("an entry written before these fields existed still verifies", async () => {
  const body: AuditEntryBody = {
    seq: 0,
    ts: "2026-11-01T00:00:00.000Z",
    prevHash: GENESIS_HASH,
    actorId: "a1",
    tenantId: "acme",
    tool: "lookup",
    decision: "allow",
    outcome: "success",
    requestedScopes: [],
    args: { customerId: "c-1" },
  };
  const old = { ...body, hash: await hashEntry(body) };
  assert.deepEqual(await verifyChain([old]), { valid: true });
});
