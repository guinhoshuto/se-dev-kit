import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// Node's fetch calls Socket.setTypeOfService outside the promise it returns, and on macOS that throws EINVAL on a
// connection the server has just reset: an uncaught error, which ended `studio-client.mjs stop` (#107). A test runs the
// client with a preload that throws the same error on every request ("fails"), or takes the method away, as on a Node
// without it ("absent").
const PRELOAD = {
  fails: `import {Socket} from 'node:net';
import {appendFileSync} from 'node:fs';
const kill = process.kill; let signals = 0;
process.kill = (pid, signal) => {if (signal === 'SIGTERM') signals++; return kill.call(process, pid, signal);};
Socket.prototype.setTypeOfService = () => {
  appendFileSync(new URL('type-of-service.txt', import.meta.url), signals + ' ');
  throw Object.assign(new Error('setTypeOfService EINVAL'), {errno: -22, code: 'EINVAL', syscall: 'setTypeOfService'});
};
`,
  absent: `import {Socket} from 'node:net';
delete Socket.prototype.setTypeOfService;
`
};

/** The environment that preloads it, and, for each failure thrown, how many SIGTERMs the client had sent by then. */
export async function typeOfService(folder: string, kind: keyof typeof PRELOAD) {
  const preload = join(folder, `type-of-service-${kind}.mjs`);
  await writeFile(preload, PRELOAD[kind]);
  return {
    env: {NODE_OPTIONS: `--import=${pathToFileURL(preload)}`},
    failures: async () => (await readFile(join(folder, 'type-of-service.txt'), 'utf8')).trim().split(' ').map(Number)
  };
}
