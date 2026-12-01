import { test } from "node:test";
import assert from "node:assert/strict";
import { createGovernedToolkit } from "../src/toolkit.js";
import { DRY_RUN, type ReplayCheck } from "../src/dry-run.js";
import {
  AccessDeniedError,
  AuthorizationDeniedError,
  ScopeViolationError,
} from "../src/errors.js";
import type { IdempotencyStore } from "../src/idempotency.js";
import type { TrustedContext } from "../src/types.js";

const fail = (what: string) => (): never => {
  throw new Error(`${what} must not run in a dry run`);
};

const failingStore: IdempotencyStore = {
  begin: fail("idempotency begin"),
  complete: fail("idempotency complete"),
  fail: fail("idempotency fail"),
  get: fail("idempotency get"),
};

function dryTool(
  checks: ReplayCheck[],
  roles: string[],
  overrides: { authorize?: () => boolean } = {},
) {
  const ctx: TrustedContext = {
    actor: { id: "a1", roles },
    tenantId: "acme",
    scopes: ["customer:c-1"],
  };
  const toolkit = createGovernedToolkit({
    context: () => ctx,
    audit: false,
    idempotencyStore: failingStore,
    approval: { request: fail("approval") },
    [DRY_RUN]: { checks: () => checks },
  });
  return toolkit.defineGovernedTool({
    name: "refund",
    description: "refund a customer",
    parameters: fail("validate"),
    sideEffect: true,
    requireRoles: ["agent"],
    scope: (a: { customerId: string }) => `customer:${a.customerId}`,
    authorize: overrides.authorize ?? fail("authorize"),
    guard: { evaluate: fail("guard") },
    approval: true,
    redact: fail("redact"),
    idempotency: { key: () => "k" },
    execute: fail("execute"),
  });
}

test("a dry run of the roles check runs nothing else", async () => {
  const tool = dryTool(["roles"], ["agent"]);
  assert.equal(await tool.execute({ customerId: "c-2" }), undefined);
});

test("a dry run refuses a caller without the role", async () => {
  const tool = dryTool(["roles"], ["viewer"]);
  await assert.rejects(tool.execute({ customerId: "c-1" }), AccessDeniedError);
});

test("a dry run with the scope check refuses an out-of-scope call", async () => {
  const tool = dryTool(["roles", "scope"], ["agent"]);
  await assert.rejects(tool.execute({ customerId: "c-2" }), ScopeViolationError);
});

test("a dry run with authorize refuses when authorize says no", async () => {
  const tool = dryTool(["roles", "scope", "authorize"], ["agent"], {
    authorize: () => false,
  });
  await assert.rejects(
    tool.execute({ customerId: "c-1" }),
    AuthorizationDeniedError,
  );
});

test("a dry run that passes every check stops before the guard", async () => {
  const tool = dryTool(["roles", "scope", "authorize"], ["agent"], {
    authorize: () => true,
  });
  assert.equal(await tool.execute({ customerId: "c-1" }), undefined);
});
