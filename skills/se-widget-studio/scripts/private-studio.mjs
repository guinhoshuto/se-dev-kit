import {createServer} from 'node:http';

/** Serves only the owner's loopback batch, with an IPC shutdown that also drains background jobs. */
export async function servePrivateStudio(prepare) {
  const requests = new Set();
  const jobs = new Set();
  const trackJob = Symbol.for('se-widget-studio.trackLocalJob');
  globalThis[trackJob] = task => {
    jobs.add(task);
    task.then(() => jobs.delete(task), () => jobs.delete(task));
  };
  let closing = false;
  let app;
  const server = createServer((request, response) => {
    if (closing || !app) {
      response.writeHead(503, {Connection: 'close'}).end();
      return;
    }
    const handled = Promise.resolve().then(() => app.handle(request, response)).catch(() => {
      if (!response.headersSent) response.writeHead(500).end();
      else response.destroy();
    });
    requests.add(handled);
    handled.then(() => requests.delete(handled));
  });
  const opening = (async () => {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const {port} = server.address();
    if (port === 4310) throw new Error('The shared Studio port is reserved.');
    app = await prepare({port, server});
    if (!closing && process.connected) process.send({type: 'ready', port});
  })();
  let draining;
  const drain = () => {
    if (draining) return draining;
    closing = true;
    draining = (async () => {
      await opening.catch(() => {});
      const closed = new Promise(resolve => server.close(resolve));
      // A POST can still be preparing the job when its client disconnects. Drain requests first
      // so any job it accepted is registered even when the client never got a job ID.
      await Promise.allSettled(requests);
      await Promise.allSettled(jobs);
      server.closeAllConnections();
      await closed;
      await app?.close?.();
      delete globalThis[trackJob];
      if (process.connected) process.disconnect();
    })().catch(() => {
      process.exitCode = 1;
      if (process.connected) process.disconnect();
    });
    return draining;
  };
  process.on('message', message => {if (message?.type === 'drain') void drain();});
  process.on('disconnect', drain);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, drain);
  try {await opening;} catch {
    if (process.connected) process.send({type: 'startup-error'});
    process.exitCode = 1;
    await drain();
  }
}
