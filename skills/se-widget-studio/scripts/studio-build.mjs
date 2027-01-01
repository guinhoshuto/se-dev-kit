import {createHash} from 'node:crypto';
import {open, readdir, readFile, writeFile} from 'node:fs/promises';
import {join, relative} from 'node:path';

const MARKER = '.next/studio-build.json';

export async function nextBuild(root) {
  const file = await open(join(root, '.next/BUILD_ID')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!file) return;
  try {
    // A fixed NEXT_DEPLOYMENT_ID can produce identical bytes in successive builds.
    const {ino, ctimeNs} = await file.stat({bigint: true});
    return {nextBuildId: (await file.readFile('utf8')).trim(), nextGeneration: `${ino}:${ctimeNs}`};
  } finally {
    await file.close();
  }
}

export async function engineDigest(root) {
  const dist = join(root, 'dist');
  const entries = await readdir(dist, {recursive: true, withFileTypes: true});
  const files = entries.filter(entry => entry.isFile()).map(entry => relative(dist, join(entry.parentPath, entry.name))).sort();
  const hash = createHash('sha256');
  for (const file of files) {
    const bytes = await readFile(join(dist, file));
    // Include paths and lengths so the hash also detects files being renamed, added, or removed.
    hash.update(JSON.stringify([file, bytes.length])).update(bytes);
  }
  return hash.digest('hex');
}

async function studioBuild(root) {
  const next = await nextBuild(root);
  if (!next?.nextBuildId) throw new Error('The Next.js build ID is missing.');
  return {...next, engineDigest: await engineDigest(root)};
}

/** Called after Next.js has successfully built the app. An identical engine rebuild keeps the pair valid. */
export async function writeStudioBuild(root, expectedEngine) {
  const build = await studioBuild(root);
  if (build.engineDigest !== expectedEngine) throw new Error('The engine changed while Next.js was building. Run npm run build again.');
  await writeFile(join(root, MARKER), JSON.stringify(build) + '\n');
}

export async function readStudioBuild(root) {
  const recorded = JSON.parse(await readFile(join(root, MARKER), 'utf8'));
  const current = await studioBuild(root);
  if (recorded.nextBuildId !== current.nextBuildId || recorded.nextGeneration !== current.nextGeneration || recorded.engineDigest !== current.engineDigest) {
    throw new Error('The Next.js app and the engine came from different builds.');
  }
  return current;
}
