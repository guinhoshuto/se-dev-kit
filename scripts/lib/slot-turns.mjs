// The turns of tests and mutations against a product render (HAR-817, the owner's decision of 2026-12-26):
// - what waits in the render slot's queue for a test cedes its turn to a product render for up to CEDE_LIMIT_MS (120 min)
//   from when it first came: the browser suites (cedeOptions), the gate's build and heavy plans (cedeEnv);
// - a mutation run whose tests open no Chrome, render nothing and call no ffmpeg waits in a queue of its own instead, one
//   run at a time on the machine, whatever the repo: the same render-slot.ts in another folder, ~/.cache/light-mutations.
import {spawn} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {machineCheckScript} from './machine.mjs';

/**
 * What makes acquireRenderSlot cede, from the render-slot module that takes the slot: nothing with a dist/ built before the
 * limit existed, which would cede with no end.
 */
export const cedeOptions = ({CEDE_LIMIT_MS}) => (CEDE_LIMIT_MS === undefined ? {} : {cede: true, cedeLimitMs: CEDE_LIMIT_MS});

/** The same for `render-slot.js run`, read when it is about to run: the environment that makes that file cede, or nothing. */
export function cedeEnv(script) {
  try {
    return /\bCEDE_LIMIT_MS\b/.test(readFileSync(script, 'utf8')) ? {RENDER_SLOT_CEDE: '1'} : {};
  } catch {
    return {};
  }
}

/** The light queue's folder: beside the render slot a test points RENDER_SLOT_DIR at, else the machine's one. */
export const lightSlotDir = (env = process.env) => (env.RENDER_SLOT_DIR ? `${env.RENDER_SLOT_DIR}-light` : join(homedir(), '.cache', 'light-mutations'));

/** The pid that holds the light turn, for a mutate that one of its tests starts: it runs in that turn, not behind it. */
const LIGHT_HELD = 'LIGHT_MUTATIONS_HELD';
/** How long a run in its turn waits for what the machine check asks outside the render slot. */
const OUTSIDE_LIMIT_MIN = 120;

/** The light turn did not come, or the machine is not free: nothing ran. */
export class TurnError extends Error {}

/**
 * Waits for what the render slot does not cover: the disk, the memory, the game, renders outside the slot. Goes on where the
 * check is missing, cannot run or does not know (exit 4); any other answer but free is a TurnError.
 */
export function waitOutsideSlot(script = machineCheckScript()) {
  if (!existsSync(script)) return Promise.resolve();
  return new Promise((done, fail) => {
    // Never spawnSync: it would hold this process's signals, and the file under mutation is restored by their handlers.
    const child = spawn('python3', [script, '--esperar', '--fora-da-trava', '--seguidas', '1', '--limite', String(OUTSIDE_LIMIT_MIN), '--familia', String(process.pid)], {stdio: ['ignore', 'ignore', 'pipe']});
    let said = '';
    const slow = setTimeout(() => console.log(`Light mutations: waiting for the machine check outside the render slot (disk, memory, the game), up to ${OUTSIDE_LIMIT_MIN} min.`), 5000);
    child.stderr.setEncoding('utf8').on('data', chunk => {said = (said + chunk).slice(-2000);});
    const stop = () => child.kill();
    process.once('exit', stop);
    const ended = () => {clearTimeout(slow); process.off('exit', stop);};
    child.on('error', () => {ended(); done();});
    child.on('close', code => {
      ended();
      if (code === 0 || code === 4) done();
      else fail(new TurnError(`No test ran and nothing was mutated: the machine check still says to wait after ${OUTSIDE_LIMIT_MIN} min, or failed (exit ${code}); python3 ${script} --fora-da-trava says why.${said ? `\n${said.trim()}` : ''}`));
    });
  });
}

/**
 * Runs `task` in the light queue, in the order the runs came, and answers what it answers. `outside` is what it waits for
 * once its turn came. The task's children do not inherit the turn as a render slot: a render that a test starts waits for the
 * render slot, as one started by hand does.
 */
export async function inLightTurn(task, {command, outside = waitOutsideSlot, ...options}) {
  // The source, not dist/: a worktree may have none, and a src/ mutant rebuilds it. Node 24 runs the file as it is.
  const {acquireRenderSlot} = await import('../../src/shared/render-slot.ts');
  let turn;
  try {
    if (process.env[LIGHT_HELD]) process.env.RENDER_SLOT_HELD = process.env[LIGHT_HELD];
    turn = await acquireRenderSlot({command, repo: 'se-dev-kit', dir: lightSlotDir(), log: message => console.log(`Light mutations, one run at a time: ${message}`), ...options});
  } catch (error) {
    throw new TurnError(`No test ran and nothing was mutated: the turn of the light mutations (${lightSlotDir()}) did not come: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    delete process.env.RENDER_SLOT_HELD;
  }
  try {
    if (!turn.inherited) {
      process.env[LIGHT_HELD] = String(process.pid);
      await outside();
    }
    return await task();
  } finally {
    if (!turn.inherited) delete process.env[LIGHT_HELD];
    turn.release();
  }
}
