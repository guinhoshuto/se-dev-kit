import assert from 'node:assert/strict';
import {symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {getStore, LocalStore} from '../../lib/storage';
import {temporaryDirectory} from './temporary';

test('local batches share only the fonts namespace across disposable project stores', async () => {
  const previous = {...process.env};
  try {
    delete process.env.VERCEL;
    process.env.STUDIO_STORAGE = 'local';
    const directory = await temporaryDirectory('batch-fonts-');
    const shared = join(directory, 'shared');
    process.env.STUDIO_BATCH_FONT_DIR = shared;
    process.env.STUDIO_DATA_DIR = join(directory, 'first');
    const first = getStore();
    const persistent = new LocalStore(shared);
    const key = 'fonts/v1/objects/item';
    const body = Buffer.from('immutable');
    await first.put(key, body);
    assert.deepEqual((await persistent.get(key))?.body, body);
    assert.equal(await new LocalStore(process.env.STUDIO_DATA_DIR).get(key), null);
    const privateKeys = ['projects/a/fonts/lock.json', 'fonts-other/data.json'];
    for (const name of privateKeys) {
      await first.put(name, body);
      assert.equal(await persistent.get(name), null);
    }

    process.env.STUDIO_DATA_DIR = join(directory, 'second');
    const second = getStore();
    assert.deepEqual(await second.list('fonts/'), [key]);
    assert.deepEqual((await second.get(key))?.body, body);
    await assert.rejects(second.put(key, Buffer.from('replacement')), /changed elsewhere/);
    for (const name of privateKeys) assert.equal(await second.get(name), null);
    await symlink(directory, join(shared, 'fonts', 'escape'));
    await assert.rejects(second.get('fonts/escape/file'), /symlinks/);
    await assert.rejects(second.get('fonts/../other'), /Invalid storage path/);
    process.env.STUDIO_BATCH_FONT_DIR = process.cwd();
    assert.throws(getStore, /dedicated directory/);
    process.env.VERCEL = '1';
    assert.throws(getStore, /fallback/);
  } finally {
    process.env = previous;
  }
});
