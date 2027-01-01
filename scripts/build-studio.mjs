import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {constants} from 'node:os';
import {resolve} from 'node:path';
import {engineDigest, nextBuild, writeStudioBuild} from '../skills/se-widget-studio/scripts/studio-build.mjs';

const root = resolve(import.meta.dirname, '..');
const engine = await engineDigest(root);
const previous = await nextBuild(root);
const next = fileURLToPath(import.meta.resolve('next/dist/bin/next'));
const args = process.argv.slice(2);
const result = spawnSync(process.execPath, [next, 'build', '--webpack', ...args], {cwd: root, stdio: 'inherit'});
if (result.error) throw result.error;
process.exitCode = result.status ?? 128 + (constants.signals[result.signal] ?? 15);
// Phase-only and selective builds can write BUILD_ID and exit successfully.
const incomplete = new Set(['-h', '--help', '--experimental-build-mode', '--debug-build-paths', '--experimental-app-only', '--experimental-analyze']);
if (!process.exitCode && !args.some(arg => incomplete.has(arg.split('=', 1)[0]))) {
  const built = await nextBuild(root);
  if (built && built.nextGeneration !== previous?.nextGeneration) await writeStudioBuild(root, engine);
}
