'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {createHash} = require('node:crypto');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {runDownloadQueue} = require('./download-queue.cjs');

const execute = promisify(execFile);

async function runDownloadSelfTest(saveVideo, concurrency, onUpdate) {
  const ffmpeg = process.env.XPS_FFMPEG || 'ffmpeg.exe';
  const ffprobe = path.join(path.dirname(ffmpeg), 'ffprobe.exe');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xps-standard-hls-'));
  const settings = {cwd: root, windowsHide: true, timeout: 45000};
  try {
    for (const [name, size] of [['low', '320x180'], ['high', '640x360']]) {
      await execute(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=' + size + ':rate=24',
        '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000', '-t', '3',
        '-c:v', 'libx264', '-c:a', 'aac', '-g', '24', '-hls_time', '1',
        '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', name + '-init.mp4', '-f', 'hls', name + '.m3u8'], settings);
    }
    const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=320x180\nlow.m3u8\n' +
      '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=640x360\nhigh.m3u8\n';
    const assets = new Map([['master.m3u8', Buffer.from(master)]]);
    for (const file of await fs.readdir(root)) assets.set(file, await fs.readFile(path.join(root, file)));
    const expectedBytes = [...assets].filter(([name]) => !name.startsWith('low')).reduce((total, [, bytes]) => total + bytes.length, 0);
    const address = 'https://video.twimg.com/ext_tw_video/1/fixture/master.m3u8';
    const output = path.join(root, 'mp4');
    const attempts = new Map();
    const jobs = await runDownloadQueue(['1001', '1002', '1003', '1004'], async (id, progress) => {
      const attempt = (attempts.get(id) || 0) + 1;
      attempts.set(id, attempt);
      const fetchFixture = async url => {
        if (id === '1001' && attempt === 1) return new Response(null, {status: 503});
        const sample = assets.get(path.posix.basename(url.pathname));
        if (!sample) return new Response(null, {status: 404});
        progress(sample.length, expectedBytes);
        return new Response(sample);
      };
      let saved;
      try { saved = await saveVideo({id, kind: 'hls', index: 1, url: address}, fetchFixture, output); }
      catch (error) {
        if (id === '1001' && attempt === 1 && error.message === 'cdn_error') error.retryable = true;
        throw error;
      }
      const file = path.join(output, saved.name);
      const {stdout} = await execute(ffprobe, ['-v', 'error', '-show_entries',
        'format=duration:stream=codec_type,codec_name,width,height', '-of', 'json', file], settings);
      const {format, streams} = JSON.parse(stdout);
      const video = streams.find(stream => stream.codec_type === 'video');
      const audio = streams.find(stream => stream.codec_type === 'audio');
      const duration = Number(format.duration);
      if (video?.width !== 640 || video.height !== 360 || video.codec_name !== 'h264' ||
          audio?.codec_name !== 'aac' || Math.abs(duration - 3) > 0.1) throw new Error('fixture_verification_failed');
      await execute(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-xerror', '-i', file, '-f', 'null', '-'], settings);
      const hash = createHash('sha256').update(await fs.readFile(file)).digest('hex');
      return {width: video.width, height: video.height, duration, video: video.codec_name, audio: audio.codec_name, hash};
    }, {concurrency, onUpdate});
    const verified = jobs.every(job => job.state === 'done') &&
      jobs[0].attempts === 2 && new Set(jobs.map(job => job.result.hash)).size === 1;
    return {verified, jobs};
  } finally {
    if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('xps-standard-hls-')) {
      await fs.rm(root, {recursive: true, force: true});
    }
  }
}

module.exports = {runDownloadSelfTest};
