import {spawn} from 'node:child_process';
import {appendFile, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {servePrivateStudio} from '../../skills/se-widget-studio/scripts/private-studio.mjs';

const events = process.env.SWS_BATCH_TEST_EVENTS;
const mode = process.env.SWS_BATCH_TEST_MODE;

function waitForClosedResponse(response) {
  if (response.destroyed) return;
  return new Promise(resolve => {
    const timer = setTimeout(resolve, 3000);
    response.once('close', () => {clearTimeout(timer); resolve();});
  });
}

await appendFile(events, `server ${process.pid}\n`);
await servePrivateStudio(async () => {
  if (mode === 'startup') throw new Error('Synthetic startup error');
  const build = JSON.parse(await readFile('dist/build-info.json', 'utf8'));
  const token = 'synthetic-fixture-key-do-not-print';
  return {async handle(request, response) {
    const body = request.url === '/api/v1/version' ? {schemaVersion: 1, ...build}
      : request.url === '/api/v1/active-jobs' ? {schemaVersion: 1, activeJobs: 0}
        : request.url === '/api/v1/projects' ? {status: 'ready', projectId: 'fixture', revisionId: 'revision', token, editorUrl: `/p/fixture#key=${token}`}
          : undefined;
    for await (const chunk of request) void chunk;
    if (request.url === '/api/v1/active-jobs' && mode === 'active-jobs') {
      await appendFile(events, 'active-jobs started\n');
      await waitForClosedResponse(response);
      await appendFile(events, response.destroyed ? 'active-jobs aborted\n' : 'active-jobs answered\n');
      if (response.destroyed) return;
    }
    if (body) {
      response.writeHead(request.method === 'POST' ? 201 : 200, {'Content-Type': 'application/json'});
      response.end(JSON.stringify(body));
      return;
    }
    if (request.method === 'POST' && request.url === '/api/studio/projects/fixture/jobs') {
      await appendFile(events, 'post accepted\n');
      // The request is still executing after the connection goes away. A real Next route may
      // likewise create the job and spawn its detached worker after the client loses the POST.
      if (mode === 'post-in-flight') {
        await waitForClosedResponse(response);
        await appendFile(events, response.destroyed ? 'post response aborted\n' : 'post response timed out\n');
      }
      response.destroy();
      await sleep(250);
      const track = globalThis[Symbol.for('se-widget-studio.trackLocalJob')];
      if (!track) return;
      const worker = spawn(process.execPath, ['-e', String.raw`setTimeout(() => {
        process.kill(Number(process.argv[2]), 0);
        if (!process.env.RENDER_SLOT_HELD) process.exit(2);
        require('fs').appendFileSync(process.argv[1], 'worker finished\n');
      }, 600)`, events, String(process.pid), join(process.env.TMPDIR, 'fixture')], {detached: true, stdio: 'ignore'});
      const finished = new Promise(resolve => worker.once('close', resolve));
      worker.unref();
      track(finished);
      return;
    }
    response.writeHead(404, {'Content-Type': 'application/json'}).end('{}');
  }};
});
