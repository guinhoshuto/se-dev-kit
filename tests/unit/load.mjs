// A fixed deadline that passes on an idle machine misses on a loaded one: on 2026-11-20 the gate stopped at `unit`
// (issue #50) while the machine ran at load 100 to 200 on 8 cores, with nothing wrong in the change. A test that waits
// for a process it spawned takes its deadline from here, or grows it by observation (tests/unit/mutate.test.mjs).
import {availableParallelism, loadavg} from "node:os";

/** The 1-minute load average and the cores it is shared by. */
const machineLoad = () => ({load: loadavg()[0], cores: availableParallelism()});

/**
 * `ms` stretched by the machine's load per core, never shortened: at or below one runnable process per core it is
 * `ms`; at the machine check's limit (3 per core) it is 3x; at load 200 on 8 cores, 25x.
 */
export function underLoad(ms, {load = loadavg()[0], cores = availableParallelism()} = {}) {
  return Math.ceil(ms * Math.max(1, load / cores));
}

/**
 * The value of `promise`, or an error once `ms` stretched by the load is over. The load is read when the wait begins,
 * and again each time the timer fires: a load that rose meanwhile moves the limit further (issue #91), and one that
 * fell never brings it closer. `read` simulates the machine's load.
 */
export async function withinLoad(promise, label, ms, {read = machineLoad} = {}) {
  const began = read();
  let granted = underLoad(ms, began);
  let timer;
  const expired = new Promise((_, reject) => {
    const fire = () => {
      const now = read();
      const limit = underLoad(ms, now);
      if (limit > granted) {
        timer = setTimeout(fire, limit - granted);
        granted = limit;
        return;
      }
      const load = `load ${began.load.toFixed(1)} when the wait began, ${now.load.toFixed(1)} when it ended, ${now.cores} cores`;
      reject(new Error(`${label} timed out after ${granted}ms (${load})`));
    };
    timer = setTimeout(fire, granted);
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs `check` until it stops throwing, for `ms` stretched by the highest load read between its turns. */
export async function eventually(check, label, ms, {read = machineLoad} = {}) {
  const started = Date.now();
  for (let limit = ms; ;) {
    try {
      return await check();
    } catch (error) {
      limit = Math.max(limit, underLoad(ms, read()));
      if (Date.now() - started > limit) throw new Error(`${label} timed out after ${limit}ms: ${error.message}`, {cause: error});
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

/**
 * The machine's load, counted as at least 3 per core, the machine check's limit for starting a suite. As the `read` of
 * `withinLoad` or `eventually` it gives a wait never less than 3x its `ms`: the load average misses many a stall (a wait
 * of 5 s ran out at load 10 on 8 cores, issue #117).
 */
export function busyLoad({load = loadavg()[0], cores = availableParallelism()} = {}) {
  return {load: Math.max(load, 3 * cores), cores};
}

/**
 * The node:test `timeout` of a test that waits for Chrome: `ms` under `busyLoad`, so never less than 3x. node:test takes
 * it when the file registers its tests, minutes before a late one runs, and cannot move it; and the load average does
 * not show every stall (on 2026-12-20 a test of 4 s took 151.8 s at load 9.6 on 8 cores, issue #91). It only has to end
 * a test that hangs. A limit the product takes as a number, such as a launch's, comes from here too, read as it begins.
 */
export function chromeTimeout(ms, at) {
  return underLoad(ms, busyLoad(at));
}

/**
 * Moves this process's clock on when told to, as a stall of the machine does to every deadline read from it: a test
 * forces a delay past an old limit without waiting for it. `t.after` puts the clock back.
 */
export function stallableClock(t) {
  const now = Date.now;
  let stalledMs = 0;
  Date.now = () => now() + stalledMs;
  t.after(() => { Date.now = now; });
  return {stall: (ms) => { stalledMs += ms; }};
}

/**
 * Takes this process's `setTimeout` over. Every timer loses `stallMs`, as if the machine had stopped for that long right
 * after it was set: a limit of `stallMs` or less runs out before anything can happen, without the test waiting for it.
 * `fired` lists, in order, the delay that each timer that ran out was set with, so a test reads which limit ended a wait
 * from there, not from a clock that a stall moves. `onFired` gets each delay before the timer's own callback runs.
 * `t.after` puts `setTimeout` back; its hooks run in the order they were added, so a test calls this once.
 */
export function watchTimers(t, {stallMs = 0, onFired = () => {}} = {}) {
  const set = globalThis.setTimeout;
  const fired = [];
  globalThis.setTimeout = Object.defineProperties((callback, delay = 0, ...args) => set((...given) => {
    fired.push(delay);
    onFired(delay);
    callback(...given);
  }, Math.max(0, delay - stallMs), ...args), Object.getOwnPropertyDescriptors(set));
  t.after(() => { globalThis.setTimeout = set; });
  return {fired};
}

/**
 * Runs `attempt(limitMs)` until it answers true. For a limit of the product that has to run out, but only once a process
 * the test started has done its part: the attempt answers false when the process had not by then, as it proved nothing,
 * and asserts only after that check. The limit starts at `chromeTimeout(ms)` and doubles with each attempt, because no
 * load average shows a stall: on 2026-12-31, at load 7.4 on 8 cores, tests of under 1 s took 8 to 14 s (issue #133).
 */
export async function growingLimit(attempt, label, ms, {attempts = 4, at} = {}) {
  const limits = Array.from({length: attempts}, (_, turn) => chromeTimeout(ms, at) * 2 ** turn);
  for (const limitMs of limits) if (await attempt(limitMs)) return;
  throw new Error(`${label} in none of ${attempts} attempts, with limits of ${limits.join(", ")} ms`);
}
