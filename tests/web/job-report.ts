// What a test of local jobs says when one fails: on 2026-12-31 the gate's log had only "One or more browser checks failed.
// See the test report." for one job and "test timed out after 360000ms" for another (#133).
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {Job, ObjectStore} from '../../lib/model';
import type {ScenarioResult} from '../../src/scenarios/runner';
import {chromeTimeout} from '../unit/load.mjs';

const execFileAsync = promisify(execFile);

/** The checks a test job writes to its test-report.json (scripts/job-worker.mjs). */
interface TestReport {smoke?: ScenarioResult; scenarios: ScenarioResult[]}

/** Why `job` did not complete: its error and, from its test report, each check that failed with what it says. */
export async function jobFailure(job: Job, store: ObjectStore): Promise<string> {
  const lines = [`${job.kind} job ${job.id} ${job.status}: ${job.error ?? job.progress}`];
  const artifact = job.artifacts.find(item => item.name === 'test-report.json');
  const report = artifact && await store.get(artifact.key);
  if (report) {
    const {smoke, scenarios} = JSON.parse(Buffer.from(report.body).toString()) as TestReport;
    for (const check of [...(smoke ? [smoke] : []), ...scenarios]) {
      if (check.status !== 'passed') lines.push(`- ${check.id} (${check.name}) ${check.status} after ${check.durationMs} ms: ${check.errors.join('; ') || 'no error given'}`);
    }
  }
  return lines.join('\n');
}

/** This process's descendants, from `ps`: PID, time since each began, and command. */
async function descendants(): Promise<{pid: number; line: string}[]> {
  const {stdout} = await execFileAsync('ps', ['-axww', '-o', 'pid=,ppid=,etime=,command='], {maxBuffer: 32 * 1024 * 1024, timeout: chromeTimeout(5_000)});
  const all = stdout.split('\n').flatMap(text => {
    const [, pid, parent, elapsed, command] = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(text) ?? [];
    return pid && command && !/^(?:\/bin\/)?ps -axww/.test(command) ? [{pid: Number(pid), parent: Number(parent), line: `${pid} for ${elapsed}: ${command.slice(0, 200)}`}] : [];
  });
  const found: typeof all = [];
  for (let parents = [process.pid]; parents.length;) {
    const children = all.filter(item => parents.includes(item.parent));
    found.push(...children);
    parents = children.map(item => item.pid);
  }
  return found;
}

/**
 * Runs `work` with a store that notes each change of a job's progress. Past `limitMs`, which comes before the test's own
 * timeout, it fails with those steps, each with the second it came at, and the processes the jobs still run, and ends them,
 * so the next test does not wait for their render slot. A process that was there before, such as tsx's esbuild, is not theirs.
 */
export async function withJobSteps<T>(store: ObjectStore, limitMs: number, work: (store: ObjectStore) => Promise<T>): Promise<T> {
  const earlier = await descendants().then(all => new Set(all.map(({pid}) => pid)), () => undefined);
  const began = performance.now();
  const steps: string[] = [];
  const noted = new Map<string, string>();
  const noting: ObjectStore = {
    get: key => store.get(key), list: prefix => store.list(prefix), delete: key => store.delete(key),
    put: async (key, body, options) => {
      const result = await store.put(key, body, options);
      if (/\/jobs\/[^/]+\.json$/.test(key)) {
        const {id, status, progress} = JSON.parse(Buffer.from(body).toString()) as Job;
        const step = `${id} ${status}: ${progress}`;
        if (noted.get(id) !== step) steps.push(`${((performance.now() - began) / 1000).toFixed(1)} s ${step}`);
        noted.set(id, step);
      }
      return result;
    }
  };
  let limit: NodeJS.Timeout | undefined;
  const expired = new Promise<'expired'>(done => {limit = setTimeout(() => done('expired'), limitMs);});
  const working = work(noting);
  try {
    const first = await Promise.race([working.then(value => ({value})), expired]);
    if (first !== 'expired') return first.value;
  } finally {
    clearTimeout(limit);
  }
  working.catch(() => {});
  const left = await descendants().then(all => all.filter(({pid}) => !earlier?.has(pid)), (error: Error) => error);
  // Without the list from before, none is known to be a job's.
  if (earlier && !(left instanceof Error)) for (const {pid} of left) {try {process.kill(pid, 'SIGKILL');} catch { /* Already gone. */ }}
  const running = left instanceof Error ? [`ps failed: ${left.message}`] : left.map(item => item.line);
  throw new Error(['The jobs were still running after ' + `${limitMs} ms. Steps:`, ...(steps.length ? steps : ['none']), 'Processes:', ...(running.length ? running : ['none'])].join('\n'));
}
