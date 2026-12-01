/**
 * The switch `flue-guard/replay` uses to run the pipeline's checks without
 * anything else. Internal: no entry in the package `exports` map reaches this
 * module, so an application cannot turn enforcement into a dry run.
 */

export const DRY_RUN: unique symbol = Symbol("flue-guard.dryRun");

export type ReplayCheck = "roles" | "scope" | "authorize";

export interface DryRun {
  /** The checks to run for this call. The pipeline stops after them. */
  checks(hostContext: unknown): readonly ReplayCheck[];
}
