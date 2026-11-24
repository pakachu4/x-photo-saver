'use strict';
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const {createHash, randomUUID} = require('node:crypto');

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

async function replaceJson(file, data) {
  const temporary = file + '.' + randomUUID() + '.part';
  try {
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(data));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, {force: true});
  }
}

async function lockProfile(profileKey) {
  // Windows releases the named pipe even if Edge kills the native host.
  const hash = createHash('sha256').update(profileKey).digest();
  const socket = net.createServer(connection => connection.destroy());
  const address = process.platform === 'win32'
    ? {path: '\\\\.\\pipe\\xps-queue-' + hash.toString('hex').slice(0, 32), exclusive: true}
    : {port: 49152 + (hash.readUInt16BE() % 16384), host: '127.0.0.1', exclusive: true};
  await new Promise((resolve, reject) => {
    socket.once('error', error => reject(error.code === 'EADDRINUSE' ? new Error('queue_in_use') : error));
    socket.listen(address, resolve);
  });
  socket.unref();
  return () => new Promise(resolve => socket.close(resolve));
}

async function openQueueStore(profileId, storageRoot) {
  if (profileId == null) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xps-manager-'));
    return {root, records: [], save: async () => {}, close: async () => {
      if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('xps-manager-')) {
        await fs.rm(root, {recursive: true, force: true, maxRetries: 2});
      }
    }};
  }
  if (typeof profileId !== 'string' || !uuid.test(profileId)) throw new Error('invalid_profile_id');
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const root = path.resolve(storageRoot || path.join(local, 'XPhotoSaver', 'download-queues'), profileId);
  const release = await lockProfile(root.toLowerCase());
  const file = path.join(root, 'queue.json');
  try {
    await fs.mkdir(root, {recursive: true, mode: 0o700});
    const text = await fs.readFile(file, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    let state;
    try {
      state = text === null ? {version: 1, jobs: []} : JSON.parse(text);
    } catch {
      throw new Error('queue_corrupt');
    }
    if (state?.version !== 1 || !Array.isArray(state.jobs) || state.jobs.length > 200) throw new Error('queue_corrupt');
    return {
      root, records: state.jobs,
      save: jobs => replaceJson(file, {version: 1, jobs}),
      close: release
    };
  } catch (error) {
    await release();
    throw error;
  }
}

module.exports = {openQueueStore, replaceJson, uuid};
