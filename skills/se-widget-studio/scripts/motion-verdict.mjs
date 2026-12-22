#!/usr/bin/env node
/**
 * Judges the motion of a widget that recreates a reference video, phase by phase, from saved `track-diff --json`
 * outputs of video-extractor. BLOCKED holds the preview (references/studio-workflow.md, "Motion against a reference").
 *
 *   node motion-verdict.mjs <phase>:position=<track-diff.json> <phase>:scale=<track-diff.json> [...]
 *
 * Every phase needs both properties; one file may serve both. Prints a Markdown table.
 * Exit codes: 0 every row is OK, 1 at least one is BLOCKED, 2 usage or a file that cannot be read.
 */
import {readFileSync, realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const FLOOR = {position: 3, scale: 0.03};
export const MAX_OFFSET = 1;
const MIN_COMPARED = 0.5;
const PROPERTIES = Object.keys(FLOOR);
const USAGE = 'Usage: motion-verdict.mjs <phase>:position=<track-diff.json> <phase>:scale=<track-diff.json> [...]';

const isNumber = value => typeof value === 'number' && Number.isFinite(value);
const show = (property, value) => property === 'position' ? `${value.toFixed(2)} px` : value.toFixed(4);

/** The reference's largest move between two consecutive frames that both show the element. */
export function largestStep(frames, property) {
  const keys = property === 'position' ? ['x', 'y'] : ['scale'];
  const measured = frame => frame.present && keys.every(key => isNumber(frame[key]));
  let largest = 0;
  for (let index = 1; index < frames.length; index++) {
    const [before, after] = [frames[index - 1], frames[index]];
    if (measured(before) && measured(after)) largest = Math.max(largest, Math.hypot(...keys.map(key => after[key] - before[key])));
  }
  return largest;
}

/** One property of one track-diff against the reference's own frames; no reasons means OK. */
export function judge(diff, frames, property) {
  const measure = diff.properties[property];
  const total = diff.paired + diff.not_paired;
  const limit = Math.max(FLOOR[property], largestStep(frames, property));
  const residual = measure.residual?.max_error ?? null;
  const offset = measure.offset ?? null;
  const reasons = [];
  if (residual === null) reasons.push(`not measured: ${measure.reason ?? 'no reason given'}`);
  else if (residual > limit) reasons.push('residual over the limit');
  // An element that holds its position has no offset to read, so null is no failure.
  if (offset !== null && Math.abs(offset) > MAX_OFFSET) reasons.push(`${Math.abs(offset)} frames ${offset > 0 ? 'late' : 'early'}`);
  if (measure.frames < total * MIN_COMPARED) reasons.push('too few frames compared');
  return {property, residual, limit, offset, frames: measure.frames, total, reasons};
}

function readJson(path) {
  try {return JSON.parse(readFileSync(path, 'utf8'));}
  catch (error) {throw new Error(`Cannot read ${path}: ${error.message}`);}
}

function readDiff(path) {
  const diff = readJson(path);
  const valid = diff?.command === 'track-diff' && typeof diff.reference?.track === 'string' && isNumber(diff.paired)
    && isNumber(diff.not_paired) && PROPERTIES.every(property => isNumber(diff.properties?.[property]?.frames));
  if (!valid) throw new Error(`Not a track-diff output: ${path}`);
  const {frames} = readJson(diff.reference.track) ?? {};
  if (!Array.isArray(frames)) throw new Error(`Not a track: ${diff.reference.track}`);
  return {diff, frames};
}

function parseArgs(args) {
  const phases = new Map();
  for (const arg of args) {
    const [, phase, property, path] = /^([^:=|]+):(position|scale)=(.+)$/.exec(arg) ?? [];
    if (!phase) throw new Error(`Malformed argument: ${arg}\n${USAGE}`);
    const files = phases.get(phase) ?? {};
    if (files[property]) throw new Error(`${phase}:${property} is given twice.`);
    phases.set(phase, {...files, [property]: path});
  }
  if (!phases.size) throw new Error(USAGE);
  for (const [phase, files] of phases) {
    for (const property of PROPERTIES) if (!files[property]) throw new Error(`${phase} has no ${property}: every phase needs both.`);
  }
  return phases;
}

function main(args) {
  const lines = [
    '| Phase | Property | Largest residual | Limit | Offset (frames) | Frames compared | Verdict |',
    '| --- | --- | --- | --- | --- | --- | --- |'
  ];
  let blocked = false;
  for (const [phase, files] of parseArgs(args)) {
    for (const property of PROPERTIES) {
      const {diff, frames} = readDiff(files[property]);
      const row = judge(diff, frames, property);
      if (row.reasons.length) blocked = true;
      const verdict = row.reasons.length ? `BLOCKED: ${row.reasons.join('; ').replaceAll('|', '/')}` : 'OK';
      lines.push(`| ${[phase, property, row.residual === null ? 'none' : show(property, row.residual), show(property, row.limit),
        row.offset ?? 'none', `${row.frames}/${row.total}`, verdict].join(' | ')} |`);
    }
  }
  console.log(lines.join('\n'));
  return blocked ? 1 : 0;
}

// Node resolves symlinks for the ESM entry point, so import.meta.url is the real path while argv[1] keeps the linked
// one, and the skill is loaded through a symlink.
function isDirectRun() {
  if (!process.argv[1]) return false;
  try {return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));}
  catch {return false;}
}

if (isDirectRun()) {
  try {process.exitCode = main(process.argv.slice(2));}
  catch (error) {console.error(error.message); process.exitCode = 2;}
}
