'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {setTimeout: sleep, setImmediate: yieldTurn} = require('node:timers/promises');
const {startPublicManager} = require('./public-manager.cjs');
const {openQueueStore} = require('./queue-store.cjs');

async function fixture(blocked, beforeSave = async () => {}) {
  const storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'xps-checkpoint-test-'));
  const profileId = randomUUID();
  const root = path.join(storageRoot, profileId);
  const replies = new Map();
  const events = [];
  let fail = true;
  let requestId = 0;
  let manager;
  let rows = [];
  return {
    root, events,
    allow() { fail = false; },
    connect(run) {
      rows = [];
      manager = startPublicManager({
        profileId, storageRoot, run, chooseDestination: async () => path.join(storageRoot, 'output'),
        openStore: async (...args) => {
          const store = await openQueueStore(...args);
          return {...store, async save(records) {
            await beforeSave(records);
            if (fail && records.some(record => record.state === blocked)) throw new Error('injected_write_failure');
            await store.save(records);
          }};
        },
        respond(event) {
          events.push(event);
          if (event.type === 'queue') rows = event.jobs;
          if (event.type === 'reply') replies.get(event.requestId)?.(event);
        }
      });
    },
    command(command, fields = {}) {
      const id = ++requestId;
      return new Promise(resolve => {
        replies.set(id, result => { replies.delete(id); resolve(result); });
        manager.receive({command, requestId: id, ...fields});
      });
    },
    async wait(state, waitNext = () => sleep(10)) {
      const deadline = performance.now() + 2000;
      while (performance.now() < deadline) {
        if (rows[0]?.state === state) return rows[0];
        await waitNext();
      }
      assert.fail('Queue did not reach ' + state + ': ' + JSON.stringify(rows));
    },
    async journal() { return JSON.parse(await fs.readFile(path.join(root, 'queue.json'), 'utf8')).jobs[0]; },
    async close() { await manager.close(); manager = undefined; },
    async cleanup() {
      await manager?.close();
      if (path.dirname(storageRoot) === path.resolve(os.tmpdir())) {
        await fs.rm(storageRoot, {recursive: true, force: true});
      }
    }
  };
}

const add = {authorized: true, name: 'test', url: 'https://media.example.com/test.mp4'};

test('a failed completion checkpoint never reports success or removes the receipt, and can be retried', async () => {
  const queue = await fixture('done');
  try {
    queue.connect(async (_job, {workspace}) => {
      await fs.mkdir(workspace, {recursive: true});
      await fs.writeFile(path.join(workspace, 'publish.json'), 'fixture receipt');
      return {name: 'verified.mp4'};
    });
    await queue.command('add', add);
    const pending = await queue.wait('checkpoint-pending');
    assert.equal(pending.error, 'queue_checkpoint_failed');
    assert.notEqual(pending.percent, 100);
    assert.equal(pending.result, undefined);
    assert(!queue.events.some(event => event.type === 'completed' || event.jobs?.some(job => job.state === 'done')));
    assert.equal((await queue.journal()).state, 'running');
    assert.equal(await fs.readFile(path.join(queue.root, pending.id, 'publish.json'), 'utf8'), 'fixture receipt');
    assert.equal((await queue.command('retry-checkpoint', {id: pending.id})).error, 'queue_checkpoint_failed');
    queue.allow();
    assert.equal((await queue.command('retry-checkpoint', {id: pending.id})).error, undefined);
    await queue.wait('done');
    assert.equal((await queue.journal()).state, 'done');
    assert.equal(queue.events.filter(event => event.type === 'completed').length, 1);
    await assert.rejects(fs.stat(path.join(queue.root, pending.id)), /ENOENT/);
    await queue.close();
    queue.connect(() => assert.fail('completed job must not run after restart'));
    await queue.command('state');
    assert.equal((await queue.wait('done')).id, pending.id);
  } finally { await queue.cleanup(); }
});

test('a failed cancellation checkpoint preserves durable intent and workspace across restart', async () => {
  const queue = await fixture('canceled');
  try {
    let started;
    const start = new Promise(resolve => { started = resolve; });
    queue.connect(async (_job, {workspace, signal}) => {
      await fs.mkdir(workspace, {recursive: true});
      await fs.writeFile(path.join(workspace, 'asset.part'), 'incomplete');
      started();
      await sleep(15000, null, {signal});
    });
    await queue.command('add', add);
    await start;
    const running = await queue.wait('running');
    assert.equal((await queue.command('cancel', {id: running.id})).error, undefined);
    const pending = await queue.wait('checkpoint-pending');
    assert.equal(pending.error, 'queue_checkpoint_failed');
    assert(!queue.events.some(event => event.jobs?.some(job => job.state === 'canceled')));
    assert.equal((await queue.journal()).state, 'canceling');
    const workspace = path.join(queue.root, running.id);
    assert.equal(await fs.readFile(path.join(workspace, 'asset.part'), 'utf8'), 'incomplete');
    await queue.close();
    queue.connect(() => assert.fail('canceled work must never restart the transfer'));
    await queue.command('state');
    assert.equal((await queue.wait('checkpoint-pending')).id, running.id);
    assert.equal(await fs.readFile(path.join(workspace, 'asset.part'), 'utf8'), 'incomplete');
    queue.allow();
    assert.equal((await queue.command('retry-checkpoint', {id: running.id})).error, undefined);
    await queue.wait('canceled');
    assert.equal((await queue.journal()).state, 'canceled');
    await assert.rejects(fs.stat(workspace), /ENOENT/);
  } finally { await queue.cleanup(); }
});

test('a transfer failure during a competing cancellation cannot put the canceled job back in the queue', async () => {
  let releaseSave;
  let saving;
  let failTransfer;
  let started;
  const gate = new Promise(resolve => { releaseSave = resolve; });
  const writeStarted = new Promise(resolve => { saving = resolve; });
  const transferStarted = new Promise(resolve => { started = resolve; });
  const transferResult = new Promise((_resolve, reject) => { failTransfer = reject; });
  const queue = await fixture(null, async records => {
    if (records.some(record => record.state === 'canceling')) {
      saving();
      await gate;
    }
  });
  try {
    queue.connect(async () => {
      started();
      return transferResult;
    });
    await queue.command('add', add);
    await transferStarted;
    const running = await queue.wait('running');
    const cancel = queue.command('cancel', {id: running.id});
    await writeStarted;
    failTransfer(Object.assign(new Error('http_503'), {retryable: true}));
    await sleep(15);
    releaseSave();
    assert.equal((await cancel).error, undefined);
    await queue.wait('canceled');
    assert.equal((await queue.journal()).state, 'canceled');
    assert(!queue.events.some(event => event.jobs?.some(job => job.state === 'retry-wait')));
  } finally {
    releaseSave();
    await queue.cleanup();
  }
});

for (const failSave of [false, true]) {
  test('an expired retry cannot restart a job while cancellation storage ' + (failSave ? 'fails' : 'is delayed'), async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let releaseSave;
    let writing;
    const gate = new Promise(resolve => { releaseSave = resolve; });
    const writeStarted = new Promise(resolve => { writing = resolve; });
    const queue = await fixture(failSave ? 'canceling' : null, async records => {
      if (records.some(record => record.state === 'canceling')) {
        writing();
        await gate;
      }
    });
    const output = path.join(path.dirname(queue.root), 'output');
    let runs = 0;
    const run = async (_job, {destination, workspace}) => {
      if (++runs === 1) {
        await fs.mkdir(workspace, {recursive: true});
        await fs.writeFile(path.join(workspace, 'asset.part'), 'partial');
        throw Object.assign(new Error('http_503'), {retryable: true});
      }
      await fs.writeFile(path.join(destination, 'unexpected.mp4'), 'retry ran after cancel');
      return {name: 'unexpected.mp4'};
    };
    try {
      await fs.mkdir(output);
      queue.connect(run);
      assert.equal((await queue.command('add', add)).error, undefined);
      const retry = await queue.wait('retry-wait', yieldTurn);
      const afterRetry = queue.events.length;
      const cancel = queue.command('cancel', {id: retry.id});
      await writeStarted;
      // Advance beyond the original 1-second timer while the disk write is blocked.
      t.mock.timers.tick(1100);
      await yieldTurn();
      releaseSave();
      assert.equal((await cancel).error, failSave ? 'queue_checkpoint_failed' : undefined);
      const expected = failSave ? 'paused' : 'canceled';
      await queue.wait(expected, yieldTurn);
      t.mock.timers.tick(60000);
      await yieldTurn();
      assert(!queue.events.slice(afterRetry).some(event =>
        event.jobs?.some(job => ['queued', 'running', 'retry-wait', 'done'].includes(job.state))));
      assert.equal(runs, 1);
      assert.deepEqual(await fs.readdir(output), []);
      const workspace = path.join(queue.root, retry.id);
      if (failSave) assert.equal(await fs.readFile(path.join(workspace, 'asset.part'), 'utf8'), 'partial');
      else await assert.rejects(fs.stat(workspace), /ENOENT/);
      await queue.close();
      queue.connect(run);
      assert.equal((await queue.command('state')).error, undefined);
      assert.equal((await queue.wait(expected, yieldTurn)).id, retry.id);
      t.mock.timers.tick(60000);
      await yieldTurn();
      assert.equal(runs, 1);
      assert.deepEqual(await fs.readdir(output), []);
    } finally {
      releaseSave();
      await queue.cleanup();
    }
  });
}
