import {availableParallelism, loadavg} from "node:os";

/** The 1-minute load average and the cores it is shared by. */
export interface MachineLoad {
  load: number;
  cores: number;
}

const machineLoad = (): MachineLoad => ({load: loadavg()[0]!, cores: availableParallelism()});

// The same rule as tests/unit/load.mjs, kept apart on purpose: a test's deadline must not depend on the build it tests.
/** `ms` stretched by the load per core, never shortened. */
const stretched = (ms: number, {load, cores}: MachineLoad): number => Math.ceil(ms * Math.max(1, load / cores));

export interface LoadDeadlineOptions {
  /** The error of a wait that ran out: the milliseconds it was given, and the load when it began and when it ended. */
  expired: (grantedMs: number, began: MachineLoad, now: MachineLoad) => Error;
  /** Simulates the machine's load, for tests. */
  read?: (() => MachineLoad) | undefined;
}

/**
 * The value of `promise`, or the error `expired` builds once `ms` stretched by the load is over. The load is read when
 * the wait begins and again each time the timer fires: a load that rose meanwhile moves the limit further, and one
 * that fell never brings it closer. The promise is only abandoned, not cancelled; its later rejection is handled.
 */
export async function withinLoad<T>(promise: Promise<T>, ms: number, {expired, read = machineLoad}: LoadDeadlineOptions): Promise<T> {
  const began = read();
  let granted = stretched(ms, began);
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    const fire = (): void => {
      const now = read();
      const limit = stretched(ms, now);
      if (limit > granted) {
        timer = setTimeout(fire, limit - granted);
        granted = limit;
        return;
      }
      reject(expired(granted, began, now));
    };
    timer = setTimeout(fire, granted);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
