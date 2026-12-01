# Replay recorded calls against changed rules

Status: approved 1 Dec 2026, built on branch `feat/replay`. First of three pieces. Order rules and the
sequence check follow, each with its own design.

## Why

You change a tool's `requireRoles`, `scope` or `authorize`. Today you learn what
that breaks only after real calls are refused. AWS Greenlight replays last
week's calls against a new policy before it goes live. flue-guard already has a
verified log of every call, so it can do the same.

## Goals

- Given an audit log and the new tool specs, list the past calls whose decision
  would change: newly denied and newly allowed.
- Run the real pipeline checks, not a copy of them.
- Change nothing: no handler runs, no approval is asked, nothing is written to
  the real log or the idempotency store.
- Say plainly which calls or checks could not be replayed, and why.

## Non-goals

- No log-only mode for live traffic.
- No session id and no order rules. Those come with the next piece.
- No replay of `validate`, `guard`, approval or idempotency.

## Anti-goals

- A replay that reports "no change" for a call it could not fully check.
- A replay that calls a model, a human or a handler.
- A CI failure caused by a masked value, not by a real rule change.

## Constraints found in the code

- The pipeline is one closure in `createGovernedToolkit` (`src/toolkit.ts`).
  Steps 3 to 5 are roles, scope, authorize. `spec.scope(args, ctx)` is called
  before the roles check (line 398).
- `AuditEntry` holds `actorId`, `tenantId`, `requestedScopes` and masked `args`.
  It does not hold the caller's roles or allowed scopes.
- The recorded `args` are the validator's output, then masked. The default
  redactor masks every email and long digit run, so masking is common.
- The context can also carry `attributes` and the initiator's roles and tenant.
  The log has none of them, and `attributes` may hold personal data.
- `authorize` usually queries live data. A replay sees today's data.
- A keyed log needs the same `hmacKey` to verify (`src/audit.ts`).

## Approaches

1. **Dry run through the real pipeline (picked).** Add an internal dry-run
   switch to the toolkit. Replay rebuilds the caller's context from the log
   entry and calls the governed tool. The pipeline runs only the checks the
   entry can support, then stops. One code path, so replay cannot drift from
   enforcement.
2. **A separate evaluator.** Pull roles, scope and authorize into pure
   functions and call them from both places. It means refactoring a 500-line
   closure for no user-visible gain.
3. **Compare logs only.** It cannot answer the question, so it is out.

## Design

### Log additions

New optional fields on `AuditEntry`, written by every new entry:

- `actorRoles: string[]`: the caller's roles at call time.
- `scopes: string[]`: the scopes the caller was allowed.
- `replayInputs: "full" | "partial"`: `partial` when the redactor changed the
  arguments, or the context had `attributes`, initiator roles or an initiator
  tenant. In those cases the log cannot rebuild what the checks saw.

They are part of the hashed body. Entries written before this change have none
of them and must still verify.

### Reading a log

No new reader. `new HashChainAuditLog({ path }).entries()` already reads a file
without writing to it.

### API

New entry point `flue-guard/replay`:

```ts
import { HashChainAuditLog } from "flue-guard/audit";
import { replay } from "flue-guard/replay";

const report = await replay({
  entries: await new HashChainAuditLog({ path: "audit.jsonl" }).entries(),
  tools: [resetPassword, issueRefund],   // GovernedToolSpec objects
  authorize: false,     // default; true also runs `authorize` on today's data
  // hmacKey, rbac, trustedSources: same meaning as in govern()
});
```

`replay` verifies the hash chain first and throws if it is broken. It defines
every tool first. A spec that cannot be defined (`GovernanceConfigError`)
aborts the replay, because it would not run in production either.

Which entries count as a call: every entry except `allow/executing`, which is
the first half of a call that has a second entry. A call that waited for
approval and ran later is two calls in the log, and replay counts both.

### What each call gets

| Entry | Result |
| --- | --- |
| No spec with that tool name | counted in `noSpec` |
| No `actorRoles` (written before this change) | `notReplayed`: `recorded before replay support` |
| Recorded `invalid_arguments`, `governance_error`, or no caller | `notReplayed`, with that reason |
| `replayInputs: "full"` | roles, scope, and `authorize` if the option is on |
| `replayInputs: "partial"` | roles only; nothing when a custom `rbac` adapter is passed |

A partial entry whose roles check passes is `notReplayed` with reason
`inputs not fully recorded`, unless the tool has no `scope` and no replayed
`authorize`. Then roles was the only check, and the result is exact.

Dry-run mode never runs `validate`. The recorded arguments already passed it.
It uses a throwaway in-memory log and no idempotency store.

### Classifying a change

The recorded side:

- **Passed**: any `allow`, any `defer`, and denials from a later step
  (`guard_denied`, `guard_unavailable`, `approval_denied`,
  `idempotency_conflict`).
- **Refused**: `access_denied`, `scope_violation`, `authorization_denied`.

The result:

- Passed before, a replayed check refuses now: `newlyDenied`. A check that
  throws during replay counts as a refusal, as it would in production.
- Refused before, every replayed check passes now: `newlyAllowed`. The replay
  must have run the check that refused it, or the new spec no longer has that
  check. So a recorded `authorization_denied` is `unchanged` when `authorize`
  is off and the spec still has an `authorize`.
- Refused before and refused now, even with another code: `unchanged`.

### Report

```ts
interface ReplayReport {
  total: number;                 // every call, including noSpec and notReplayed
  unchanged: number;
  newlyDenied: ReplayChange[];
  newlyAllowed: ReplayChange[];
  notReplayed: { seq: number; tool: string; reason: string }[];
  noSpec: Record<string, number>;  // tool name -> calls
}
interface ReplayChange {
  seq: number; tool: string; actorId: string;
  was: string;      // recorded error code, or "allowed"
  now: string;      // new error code, or "allowed"
  checked: ("roles" | "scope" | "authorize")[];
}
```

`checked` lists the checks that ran, up to the one that refused the call. A `newlyAllowed` call with
`checked: ["roles", "scope"]` on a tool that has `authorize` may still be
refused in production. `authorize` in `checked` always means today's data.

`noSpec` is a count, not a finding. Replay cannot tell a removed tool from one
you did not pass.

### Command

```bash
npx flue-guard replay audit.jsonl --tools ./dist/tools.js [--authorize]
```

The module exports `tools`, an array of specs. The key for a keyed log comes
from the environment variable `FLUE_GUARD_AUDIT_HMAC_KEY`, never from a flag.
The command prints the counts and one line per changed call.

Exit codes: 0 no newly denied calls, 1 at least one, 2 for a broken chain, a
failed import or wrong usage.

### What users must change

Specs passed to `replay` must be importable objects. A spec written inline in
`useTool(bound.tool({...}))` has to move to a constant first. The guide shows
this.

### Known limit

A call with an email or a long number in its arguments is `partial` under the
default redactor. Replay checks only its roles. The guide says so.

## Tests

- A stricter `requireRoles` puts a past allowed call in `newlyDenied`.
- A looser scope puts a past `scope_violation` in `newlyAllowed`.
- The handler, validator, approval adapter and guard are never called.
- The real log and idempotency store are untouched after a replay.
- A log written by 0.5.0 still verifies, and its calls land in `notReplayed`.
- `authorize` does not run by default, and runs with the option on.
- A partial entry gets the roles check only, and never lands in `unchanged`
  when the tool has a `scope`.
- A tool with no spec is counted in `noSpec` and nowhere else.
- A broken chain makes `replay` throw. A keyed log verifies with its key.
- The command returns 0, 1 and 2 in the three cases above.

## Docs

One guide, `docs/guides/replay-a-rule-change.md`, plus the new entry point in
the reference and the README table.

## Left to the builder

- Where the dry-run switch lives, as long as it is not public API.
- How `replayInputs` is computed.
- Output format of the command.
- Whether `docs/superpowers` is excluded from the published site. If not,
  exclude it.
