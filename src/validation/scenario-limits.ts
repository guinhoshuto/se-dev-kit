import type {Diagnostic, ResolvedProject, ScenarioStep} from "../types.js";

// The Studio import's limits for one scenario. `parseSnapshot` (lib/schema.ts) refuses a scenario over either with
// HTTP 422, and `validate` reports it before that: both read these constants.
export const SCENARIO_MAX_STEPS = 100;
export const SCENARIO_MAX_WAIT_MS = 30_000;

/** The time the scenario's `wait` steps take together, in milliseconds. */
export function scenarioWaitMs(steps: readonly ScenarioStep[]): number {
  return steps.reduce((sum, step) => sum + (step.action === "wait" ? step.ms : 0), 0);
}

/** One error per scenario and per import limit it exceeds, in catalog order, steps before waits. */
export function scenarioLimitDiagnostics(project: ResolvedProject): Diagnostic[] {
  return project.scenarios.flatMap(({id, value}) => {
    const found: Diagnostic[] = [];
    if (value.steps.length > SCENARIO_MAX_STEPS) {
      found.push({
        status: "error",
        code: "SCENARIO_STEPS_LIMIT",
        detail: `Scenario "${id}" has ${value.steps.length} steps; the Studio import takes at most ${SCENARIO_MAX_STEPS}.`,
        hint: `Split it into scenarios of ${SCENARIO_MAX_STEPS} steps or fewer.`
      });
    }
    const waitMs = scenarioWaitMs(value.steps);
    if (waitMs > SCENARIO_MAX_WAIT_MS) {
      found.push({
        status: "error",
        code: "SCENARIO_WAIT_LIMIT",
        detail: `Scenario "${id}" waits ${waitMs} ms in all; the Studio import takes at most ${SCENARIO_MAX_WAIT_MS} ms.`,
        hint: `Shorten its waits, or split it into scenarios that wait ${SCENARIO_MAX_WAIT_MS} ms or less each.`
      });
    }
    return found;
  });
}
