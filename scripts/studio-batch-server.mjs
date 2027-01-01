import next from 'next';
import {servePrivateStudio} from '../skills/se-widget-studio/scripts/private-studio.mjs';

if (!process.send) throw new Error('Start this server through studio-batch.mjs.');

await servePrivateStudio(async ({port, server}) => {
  const app = next({dev: false, dir: process.cwd(), hostname: '127.0.0.1', port, httpServer: server});
  await app.prepare();
  return {handle: app.getRequestHandler(), close: () => app.close()};
});
