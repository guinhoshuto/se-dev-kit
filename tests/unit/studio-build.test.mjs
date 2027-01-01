import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cp, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {readStudioBuild} from '../../skills/se-widget-studio/scripts/studio-build.mjs';

test('a fixed Next deployment ID works across complete builds but cannot bless partial builds', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sws-studio-build-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  for (const path of ['scripts/build-studio.mjs', 'skills/se-widget-studio/scripts/studio-build.mjs']) {
    await cp(path, join(root, path));
  }
  await mkdir(join(root, 'dist'));
  const engine = join(root, 'dist/engine.js');
  await writeFile(engine, 'export const generation = 1;');
  const cli = join(root, 'node_modules/next/dist/bin/next');
  await mkdir(join(cli, '..'), {recursive: true});
  await writeFile(cli, `
    const fs = require('node:fs');
    const [command, bundler, mode] = process.argv.slice(2);
    if (command !== 'build' || bundler !== '--webpack') process.exit(2);
    if (mode === '--help' || mode === 'another-directory') process.exit(0);
    // Full builds clean .next. A partial build may instead rewrite BUILD_ID in place.
    if (!mode) fs.rmSync('.next', {recursive: true, force: true});
    fs.mkdirSync('.next', {recursive: true});
    fs.writeFileSync('.next/BUILD_ID', 'fixed');
    if (mode === 'failure') process.exit(5);
  `);
  const build = (...args) => {
    const result = spawnSync(process.execPath, [join(root, 'scripts/build-studio.mjs'), ...args], {encoding: 'utf8'});
    assert.equal(result.status, args[0] === 'failure' ? 5 : 0, result.stderr);
  };

  build();
  const first = await readStudioBuild(root);
  await writeFile(engine, 'export const generation = 2;');
  for (const option of ['--help', 'another-directory']) {
    build(option);
    await assert.rejects(readStudioBuild(root), /different builds/);
  }
  build();
  const second = await readStudioBuild(root);
  assert.equal(second.nextBuildId, first.nextBuildId);
  assert.notEqual(second.nextGeneration, first.nextGeneration);
  for (const args of [['--experimental-build-mode', 'compile'], ['--experimental-build-mode=generate'],
    ['--debug-build-paths=app/page.tsx'], ['--experimental-app-only'], ['failure']]) {
    build(...args);
    await assert.rejects(readStudioBuild(root), /different builds/, args.join(' '));
  }
});
