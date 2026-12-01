import type { ReplayToolSpec } from "../../src/replay.js";

const lookup = (requireRoles: string[]): ReplayToolSpec => ({
  name: "lookup",
  description: "look up a customer",
  requireRoles,
  execute: () => "ok",
});

/** The spec the fixture log was recorded with. */
export const recordedWith = lookup(["agent"]);
/** The same rule: nothing changes. */
export const tools = [recordedWith];
/** A stricter rule: the recorded call would now be refused. */
export const stricter = [lookup(["admin"])];
