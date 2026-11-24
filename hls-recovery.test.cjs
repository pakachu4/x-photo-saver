'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {execFileSync, spawn} = require('node:child_process');
const {createHash, randomUUID} = require('node:crypto');
const {once} = require('node:events');
const {Readable} = require('node:stream');
const {setTimeout: sleep} = require('node:timers/promises');
const {downloadPublic} = require('./public-download.cjs');
const {startPublicManager} = require('./public-manager.cjs');

const hlsUrl = 'https://media.example.com/clip.m3u8';
const job = {url: hlsUrl, name: 'HLS restart'};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function makeHls(root, color) {
  await fs.mkdir(root, {recursive: true});
  execFileSync(process.env.XPS_FFMPEG || 'ffmpeg.exe', ['-hide_banner', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=' + color + ':size=320x180:rate=8', '-f', 'lavfi',
    '-i', 'sine=frequency=500', '-t', '3', '-c:v', 'libx264', '-c:a', 'aac', '-g', '8',
    '-hls_time', '1', '-hls_list_size', '0', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4', 'clip.m3u8'],
  {cwd: root, windowsHide: true, timeout: 30000});
}

function response(status, content = Buffer.alloc(0), headers = {}) {
  return Object.assign(Readable.from([content]), {statusCode: status,
    headers: {'content-length': String(content.length), ...headers}});
}

function hlsRequest(root, calls) {
  return async (url, {headers} = {}) => {
    const name = path.posix.basename(new URL(url).pathname);
    const body = await fs.readFile(path.join(root, name));
    const etag = '"' + hash(body) + '"';
    const conditional = headers?.['If-None-Match'];
    if (calls) calls.push({name, conditional});
    return conditional === etag ? response(304, undefined, {etag}) : response(200, body, {etag});
  };
}

function startChild(assets, storageRoot, destination, profileId) {
  const code = [
    "const fs = require('node:fs/promises'), path = require('node:path'), {Readable} = require('node:stream');",
    "const {startPublicManager} = require('./public-manager.cjs');",
    "const {downloadPublic} = require('./public-download.cjs');",
    "const {openQueueStore} = require('./queue-store.cjs');",
    "const [assets, storageRoot, destination, profileId, url] = process.argv.slice(1);",
    "process.on('message', () => {});",
    "const manager = startPublicManager({storageRoot, profileId, chooseDestination: async () => destination,",
    "  respond(event) { if (event.error) process.send(event); },",
    "  openStore: async (...args) => {",
    "    const store = await openQueueStore(...args);",
    "    return {...store, async save(jobs) {",
    "      const completed = jobs.find(job => job.state === 'done');",
    "      if (completed) { process.send({published: completed}); await new Promise(() => {}); }",
    "      else await store.save(jobs);",
    "    }};",
    "  },",
    "  run: (job, options) => downloadPublic(job, {...options, async request(url) {",
    "    const file = await fs.readFile(path.join(assets, path.posix.basename(new URL(url).pathname)));",
    "    return Object.assign(Readable.from([file]), {statusCode: 200, headers: {'content-length': String(file.length)}});",
    "  }})",
    "});",
    "manager.receive({command: 'add', requestId: 1, url, name: 'HLS restart', authorized: true});"
  ].join('\n');
  return spawn(process.execPath, ['-e', code, assets, storageRoot, destination, profileId, hlsUrl],
    {cwd: __dirname, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc']});
}

async function restoreAfterKill(root, assets, mode) {
  const destination = path.join(root, mode);
  await fs.mkdir(destination);
  const profileId = randomUUID();
  const child = startChild(assets, root, destination, profileId);
  const exit = once(child, 'exit');
  let message;
  try {
    const timeout = AbortSignal.timeout(15000);
    message = await Promise.race([
      once(child, 'message', {signal: timeout}).then(([event]) => event),
      exit.then(() => { throw new Error('Publisher exited before the crash boundary'); })
    ]);
    assert(message.published, JSON.stringify(message));
  } finally {
    child.kill();
    await exit;
  }
  const {id, result} = message.published;
  const journal = path.join(root, profileId, 'queue.json');
  assert.equal(JSON.parse(await fs.readFile(journal, 'utf8')).jobs[0].state, 'running');
  const workspace = path.join(root, profileId, id);
  const receipt = JSON.parse(await fs.readFile(path.join(workspace, 'publish.json'), 'utf8'));
  const {name: publishedName, ...integrity} = result;
  assert.equal(receipt.name, publishedName);
  assert.deepEqual(receipt.integrity, integrity);
  assert.equal(hash(await fs.readFile(path.join(destination, result.name))), result.sha256);
  // Ensure the completed destination is sufficient even without work files.
  await fs.rm(path.join(workspace, 'result.mp4'));
  let requests = 0;
  let rows = [];
  let payloadId = 0;
  const replies = new Map();
  const manager = startPublicManager({profileId, storageRoot: root,
    chooseDestination: async () => destination, respond(event) {
      if (event.type === 'queue') rows = event.jobs;
      if (event.type === 'reply') replies.get(event.requestId)?.(event);
    },
    run: (job, options) => downloadPublic(job, {...options, async request() {
      requests++;
      if (mode === 'offline') throw new Error('offline');
      if (mode === 'missing') return response(404);
      return response(200, Buffer.from('#EXTM3U\n#EXTINF:1,\nnew.ts\n#EXT-X-ENDLIST'));
    }})
  });
  function send(command, fields) {
    const requestId = ++payloadId;
    return new Promise(resolve => {
      replies.set(requestId, resolve);
      manager.receive({command, requestId, ...fields});
    });
  }
  try {
    await send('state');
    assert.equal(rows[0].state, 'paused');
    await send('resume', {id});
    for (let tries = 0; tries < 200 && rows[0]?.state !== 'done'; tries++) await sleep(10);
    assert.equal(rows[0].state, 'done');
    assert.equal(rows[0].id, id);
    assert.deepEqual(rows[0].result, result);
    assert.equal(requests, 0);
    assert.deepEqual(await fs.readdir(destination), [result.name]);
  } finally { await manager.close(); }
}

test('a killed HLS publisher recovers the finished MP4 offline, after 404, and after playlist change', {timeout: 60000}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xps-hls-crash-'));
  try {
    const assets = path.join(root, 'assets');
    await makeHls(assets, 'red');
    for (const mode of ['offline', 'missing', 'changed']) await restoreAfterKill(root, assets, mode);
  } finally {
    if (path.dirname(root) === path.resolve(os.tmpdir())) await fs.rm(root, {recursive: true, force: true});
  }
});

test('HLS resume never mixes cached and replaced assets under an identical playlist', {timeout: 30000}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xps-hls-cache-'));
  try {
    const original = path.join(root, 'old');
    const replacement = path.join(root, 'new');
    await makeHls(original, 'red');
    await makeHls(replacement, 'blue');
    assert.deepEqual(await fs.readFile(path.join(original, 'clip.m3u8')), await fs.readFile(path.join(replacement, 'clip.m3u8')));
    const workspace = path.join(root, 'workspace');
    const stop = new AbortController();
    await assert.rejects(downloadPublic(job, {workspace, destination: root, signal: stop.signal,
      request: hlsRequest(original), report(event) {
        if (event.phase === 'merging') stop.abort();
      }}), {name: 'AbortError'});
    const calls = [];
    const resumed = await downloadPublic(job, {workspace, destination: root, signal: AbortSignal.timeout(20000),
      request: hlsRequest(replacement, calls), report() {}});
    const fresh = await downloadPublic({...job, name: 'Fresh'}, {workspace: path.join(root, 'fresh'), destination: root,
      signal: AbortSignal.timeout(20000), request: hlsRequest(replacement), report() {}});
    assert.equal(resumed.sha256, fresh.sha256);
    assert(calls.some(call => call.conditional));
    const required = (await fs.readdir(replacement)).filter(name => /\.(?:mp4|m4s)$/.test(name));
    assert.deepEqual(calls.filter(call => !call.conditional && call.name !== 'clip.m3u8').map(call => call.name).sort(), required);
  } finally {
    if (path.dirname(root) === path.resolve(os.tmpdir())) await fs.rm(root, {recursive: true, force: true});
  }
});

test('HLS cache reuse requires a matching strong validator for every completed asset', {timeout: 30000}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xps-hls-validators-'));
  try {
    const assets = path.join(root, 'assets');
    await makeHls(assets, 'red');
    const totalAssets = (await fs.readdir(assets)).filter(name => /\.(?:mp4|m4s)$/.test(name)).length;
    for (const validated of [true, false]) {
      const calls = [];
      const workspace = path.join(root, validated ? 'strong' : 'weak');
      const stop = new AbortController();
      const request = hlsRequest(assets, calls);
      await assert.rejects(downloadPublic(job, {workspace, destination: root, signal: stop.signal,
        async request(...args) {
          const reply = await request(...args);
          if (!validated) reply.headers.etag = 'W/' + reply.headers.etag;
          return reply;
        }, report(event) { if (event.phase === 'merging') stop.abort(); }}), {name: 'AbortError'});
      calls.length = 0;
      await downloadPublic(job, {workspace, destination: root, signal: AbortSignal.timeout(20000), request, report() {}});
      const mediaRequests = calls.filter(call => call.name !== 'clip.m3u8');
      assert.equal(mediaRequests.length, totalAssets);
      assert(mediaRequests.every(call => Boolean(call.conditional) === validated));
    }
  } finally {
    if (path.dirname(root) === path.resolve(os.tmpdir())) await fs.rm(root, {recursive: true, force: true});
  }
});
