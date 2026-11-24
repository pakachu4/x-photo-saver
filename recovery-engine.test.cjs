'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {Readable} = require('node:stream');
const {execFileSync} = require('node:child_process');
const {createHash, randomUUID} = require('node:crypto');
const {setTimeout: sleep} = require('node:timers/promises');
const {downloadPublic} = require('./public-download.cjs');

test('FFmpeg verifies an ETag/Range resume and a published receipt prevents a duplicate file', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xps-engine-recovery-'));
  try {
    const fixture = path.join(root, 'fixture.mp4');
    const ffmpeg = process.env.XPS_FFMPEG || 'ffmpeg.exe';
    execFileSync(ffmpeg, ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12',
      '-f', 'lavfi', '-i', 'sine=frequency=500', '-t', '2', '-c:v', 'libx264', '-c:a', 'aac',
      '-movflags', '+faststart', fixture], {windowsHide: true, timeout: 30000});
    const source = await fs.readFile(fixture);
    const workspace = path.join(root, randomUUID());
    const destination = path.join(root, 'output');
    await fs.mkdir(destination);
    const starts = [];
    async function request(_url, {signal, headers}) {
      const start = headers.Range ? Number(/^bytes=(\d+)-$/.exec(headers.Range)[1]) : 0;
      starts.push(start);
      if (start) assert.equal(headers['If-Range'], '"test-fixture"');
      async function* chunks() {
        for (let offset = start; offset < source.length; offset += 2048) {
          signal.throwIfAborted();
          yield source.subarray(offset, offset + 2048);
          await sleep(1);
        }
      }
      const response = Readable.from(chunks());
      response.statusCode = start ? 206 : 200;
      response.headers = {'content-type': 'video/mp4', 'content-length': String(source.length - start),
        etag: '"test-fixture"'};
      if (start) response.headers['content-range'] = 'bytes ' + start + '-' + (source.length - 1) + '/' + source.length;
      return response;
    }
    const job = {url: 'https://media.example.com/video.mp4', name: 'Windows resume test'};
    const common = {workspace, destination, request, durable: true};
    const stop = new AbortController();
    let bytes = 0;
    await assert.rejects(downloadPublic(job, {...common, signal: stop.signal, report: event => {
      bytes += event.bytes || 0;
      if (bytes >= 8192) stop.abort();
    }}), {name: 'AbortError'});
    const continuation = {...common, signal: AbortSignal.timeout(30000), report() {}};
    const result = await downloadPublic(job, continuation);
    assert(starts[1] > 0 && starts[1] < source.length);
    assert.equal(result.sha256, createHash('sha256').update(source).digest('hex'));
    assert.deepEqual([result.width, result.height, result.audio], [320, 180, 'aac']);
    assert.equal((await downloadPublic(job, continuation)).name, result.name);
    assert.deepEqual(await fs.readdir(destination), [result.name]);
    assert.equal(starts.length, 2);
  } finally {
    if (path.dirname(root) === path.resolve(os.tmpdir())) await fs.rm(root, {recursive: true, force: true});
  }
});
