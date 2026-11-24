'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {setTimeout: sleep} = require('node:timers/promises');
const {startPublicManager} = require('./public-manager.cjs');
const {openQueueStore} = require('./queue-store.cjs');
const {publicMediaUrl} = require('./public-transport.cjs');
const {probeMedia} = require('./public-download.cjs');
const {Readable} = require('node:stream');

test('public transport refuses private or credential-bearing addresses and encrypted playlists', async () => {
  for (const link of ['http://public.example/a.mp4', 'https://127.0.0.1/a.mp4',
    'https://media.example.com/a.mp4?token=secret', 'https://customer:password@media.example.com/a.mp4']) {
    assert.throws(() => publicMediaUrl(link), /unsupported_public_url/);
  }
  assert.throws(() => publicMediaUrl('https://different.example.com/a.ts', 'https://media.example.com/master.m3u8'), /cross_origin_media/);
  await assert.rejects(probeMedia('https://media.example.com/master.m3u8', async () => Object.assign(
    Readable.from([Buffer.from('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF:1,\na.ts\n#EXT-X-ENDLIST')]),
    {statusCode: 200, headers: {}}
  )), /protected_playlist/);
});

test('queue pauses, preserves workspace, resumes, retries and cancels with a job limit', async () => {
  let current = [];
  let nextId = 0;
  const replies = new Map();
  const workspaces = new Map();
  const steps = new Map();
  const ready = new Set();
  let maxRunning = 0;
  const manager = startPublicManager({chooseDestination: async () => 'test-destination', respond(event) {
    if (event.type === 'queue') {
      current = event.jobs;
      maxRunning = Math.max(maxRunning, current.filter(job => job.state === 'running').length);
    }
    if (event.type === 'reply') replies.get(event.requestId)?.(event);
  }, async run(job, {workspace, signal, report}) {
    const step = (steps.get(job.name) || 0) + 1;
    steps.set(job.name, step);
    workspaces.set(job.name, workspace);
    await fs.mkdir(workspace, {recursive: true});
    const marker = workspace + '/cache-marker';
    if (step === 1) await fs.writeFile(marker, 'retained');
    if (step > 1) assert.equal(await fs.readFile(marker, 'utf8'), 'retained');
    ready.add(job.name);
    report({bytes: 10, total: 100});
    if (job.name === 'pause' && step === 1) await sleep(5000, null, {signal});
    if (job.name === 'retry' && step === 1) throw Object.assign(new Error('http_503'), {retryable: true});
    return {name: job.name + '.mp4'};
  }});
  const command = (operation, args = {}) => new Promise(resolve => {
    const requestId = ++nextId;
    replies.set(requestId, resolve);
    manager.receive({command: operation, requestId, ...args});
  });
  async function until(name, state) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const job = current.find(item => item.name === name && item.state === state);
      if (job) return job;
      await sleep(15);
    }
    assert.fail(name + ' never reached ' + state);
  }
  const add = name => command('add', {name, authorized: true, url: 'https://media.example.com/' + name + '.mp4'});
  try {
    await command('concurrency', {value: 1});
    assert.equal((await command('add', {url: 'https://media.example.com/a.mp4'})).error, 'permission_required');
    await add('pause');
    const running = await until('pause', 'running');
    for (let attempt = 0; !ready.has('pause') && attempt < 200; attempt++) await sleep(15);
    assert(ready.has('pause'));
    assert.equal((await add('pause')).error, 'duplicate_download');
    await add('cancel');
    const canceled = await until('cancel', 'queued');
    await command('cancel', {id: canceled.id});
    await until('cancel', 'canceled');
    await command('pause', {id: running.id});
    const paused = await until('pause', 'paused');
    await command('resume', {id: paused.id});
    await until('pause', 'done');
    await add('retry');
    await until('retry', 'retry-wait');
    const retried = await until('retry', 'done');
    assert.equal(retried.attempts, 2);
    assert.equal(maxRunning, 1);
  } finally {
    await manager.close();
  }
  for (const workspace of workspaces.values()) await assert.rejects(fs.stat(workspace), /ENOENT/);
});

test('a restarted profile restores a paused job, reuses its workspace and records completion', async () => {
  const storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'xps-recovery-test-'));
  const profileId = randomUUID();
  const destination = path.join(storageRoot, 'output');
  const url = 'https://media.example.com/recovery.mp4';
  let manager;
  let requestId = 0;
  let current;
  let ready;
  let restoredId;
  const responses = new Map();
  let firstWorkspace;
  function connect(run) {
    current = [];
    return startPublicManager({profileId, storageRoot, chooseDestination: async () => destination, run,
      respond(event) {
        if (event.type === 'queue') current = event.jobs;
        if (event.type === 'reply') responses.get(event.requestId)?.(event);
      }});
  }
  const command = (command, extra = {}) => new Promise(resolve => {
    const id = ++requestId;
    responses.set(id, result => { responses.delete(id); resolve(result); });
    manager.receive({command, requestId: id, ...extra});
  });
  try {
    const transferring = new Promise(resolve => { ready = resolve; });
    manager = connect(async (_job, context) => {
      firstWorkspace = context.workspace;
      await fs.mkdir(firstWorkspace, {recursive: true});
      await fs.writeFile(path.join(firstWorkspace, 'asset.part'), 'checkpoint data');
      ready();
      await sleep(10000, null, {signal: context.signal});
      assert.fail('expected host shutdown');
    });
    assert.equal((await command('add', {authorized: true, name: 'recovery', url})).error, undefined);
    await transferring;
    restoredId = current[0].id;
    await manager.close();
    manager = connect(async (job, context) => {
      assert.equal(job.id, restoredId);
      assert.equal(job.url, url);
      assert.equal(context.workspace, firstWorkspace);
      assert.equal(await fs.readFile(path.join(firstWorkspace, 'asset.part'), 'utf8'), 'checkpoint data');
      return {name: 'completed.mp4'};
    });
    await command('state');
    assert.equal(current[0].state, 'paused');
    assert.equal((await command('add', {authorized: true, name: 'duplicate', url})).error, 'duplicate_download');
    await command('resume', {id: restoredId});
    for (let attempt = 0; current[0].state !== 'done' && attempt < 200; attempt++) await sleep(15);
    assert.equal(current[0].state, 'done');
    await manager.close();
    manager = connect(async () => assert.fail('completed work should not rerun'));
    await command('state');
    assert.equal(current[0].state, 'done');
    const journal = await fs.readFile(path.join(storageRoot, profileId, 'queue.json'), 'utf8');
    assert(!journal.includes(url));
    await assert.rejects(fs.stat(firstWorkspace), /ENOENT/);
  } finally {
    await manager?.close();
    if (path.dirname(storageRoot) === path.resolve(os.tmpdir())) {
      await fs.rm(storageRoot, {recursive: true, force: true});
    }
  }
});

test('one profile cannot open competing queue writers', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xps-lock-test-'));
  const profile = randomUUID();
  let first;
  try {
    first = await openQueueStore(profile, root);
    await assert.rejects(openQueueStore(profile, root), /queue_in_use/);
    await first.close();
    first = await openQueueStore(profile, root);
  } finally {
    await first?.close();
    if (path.dirname(root) === path.resolve(os.tmpdir())) await fs.rm(root, {recursive: true, force: true});
  }
});
