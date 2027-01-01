import {tsImport} from 'tsx/esm/api';
import {servePrivateStudio} from '../../skills/se-widget-studio/scripts/private-studio.mjs';

// Drive the same route functions against the same local store and real detached job worker in the
// browser suite, which runs before Next's production build in the gate.
const load = path => tsImport(`../../app/api/${path}/route.ts`, import.meta.url);
const routes = await Promise.all([
  ['GET', /^\/api\/v1\/version$/, 'v1/version'],
  ['GET', /^\/api\/v1\/active-jobs$/, 'v1/active-jobs'],
  ['POST', /^\/api\/v1\/projects$/, 'v1/projects'],
  ['GET', /^\/api\/studio\/projects\/(?<id>[^/]+)\/jobs$/, 'studio/projects/[id]/jobs'],
  ['POST', /^\/api\/studio\/projects\/(?<id>[^/]+)\/jobs$/, 'studio/projects/[id]/jobs'],
  ['GET', /^\/api\/studio\/projects\/(?<id>[^/]+)\/jobs\/(?<jobId>[^/]+)$/, 'studio/projects/[id]/jobs/[jobId]'],
  ['GET', /^\/api\/studio\/projects\/(?<id>[^/]+)\/artifacts\/(?<artifactId>[^/]+)$/, 'studio/projects/[id]/artifacts/[artifactId]']
].map(async ([method, pattern, route]) => ({method, pattern, handle: (await load(route))[method]})));

await servePrivateStudio(async ({port}) => ({async handle(request, response) {
  const url = new URL(request.url, `http://127.0.0.1:${port}`);
  for (const {method, pattern, handle} of routes) {
    const match = pattern.exec(url.pathname);
    if (!match || method !== request.method) continue;
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const result = await handle(new Request(url, {method, headers: request.headers, ...(method === 'POST' ? {body: Buffer.concat(chunks)} : {})}), {params: Promise.resolve(match.groups ?? {})});
    response.writeHead(result.status, Object.fromEntries(result.headers)).end(Buffer.from(await result.arrayBuffer()));
    return;
  }
  response.writeHead(404, {'Content-Type': 'application/json'}).end('{}');
}}));
