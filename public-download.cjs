'use strict';
const fs = require('node:fs/promises');
const {createReadStream, createWriteStream, constants} = require('node:fs');
const {createHash, randomUUID} = require('node:crypto');
const {execFile} = require('node:child_process');
const {Transform} = require('node:stream');
const {pipeline} = require('node:stream/promises');
const {promisify} = require('node:util');
const path = require('node:path');
const {parseHlsPlaylist} = require('./hls-diagnostics.js');
const {publicMediaUrl, requestPublic} = require('./public-transport.cjs');
const {replaceJson} = require('./queue-store.cjs');

const execute = promisify(execFile);
const playlistLimit = 2 * 1024 * 1024;
const allowedAssetExtensions = /\.(?:ts|m4s|mp4|aac|m4a|mp3|ac3|ec3|cmfv|cmfa)$/i;

function retryable(error) {
  return error?.retryable === true || ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error?.code);
}

function checkResponse(response, expected = 200) {
  if (response.statusCode === expected) return;
  response.destroy();
  const error = new Error([401, 403, 451].includes(response.statusCode) ? 'access_restricted'
    : response.statusCode >= 300 && response.statusCode < 400 ? 'redirect_unsupported' : 'http_' + response.statusCode);
  error.retryable = [408, 429, 500, 502, 503, 504].includes(response.statusCode);
  throw error;
}

function strongETag(value) {
  return typeof value === 'string' && value.length <= 512 && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value) ? value : null;
}

async function readPlaylist(url, request, signal) {
  const response = await request(url, {signal});
  checkResponse(response);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > playlistLimit) throw new Error('playlist_too_large');
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  const parsed = parseHlsPlaylist(body);
  if (!parsed || parsed.type === 'unrecognized') throw new Error('invalid_playlist');
  if (parsed.protection.length) throw new Error('protected_playlist');
  return {body, parsed};
}

async function probeMedia(raw, request = requestPublic, signal) {
  const url = publicMediaUrl(raw);
  if (/\.mp4$/i.test(url.pathname)) return {kind: 'mp4', variants: []};
  if (!/\.m3u8$/i.test(url.pathname)) throw new Error('unsupported_format');
  const {parsed} = await readPlaylist(url, request, signal);
  return {kind: 'hls', variants: parsed.variants.map(({width, height, bandwidth}, index) =>
    ({id: index, width, height, bandwidth}))};
}

async function chooseHls(url, quality, request, signal) {
  const master = await readPlaylist(url, request, signal);
  if (master.parsed.type === 'media') return {tracks: [{url, ...master}], width: null, height: null};
  const variants = master.parsed.variants;
  const selected = quality == null ? [...variants].sort((a, b) =>
    (b.height || 0) - (a.height || 0) || (b.width || 0) - (a.width || 0) || (b.bandwidth || 0) - (a.bandwidth || 0))[0]
    : variants[quality];
  if (!selected?.uri) throw new Error('variant_unavailable');
  const videoUrl = publicMediaUrl(selected.uri, url);
  const group = master.parsed.audio.filter(audio => audio['GROUP-ID'] === selected.audioGroup);
  const audio = group.find(track => track.DEFAULT === 'YES') || group[0];
  const tracks = [{url: videoUrl, ...await readPlaylist(videoUrl, request, signal)}];
  if (audio?.URI) {
    const audioUrl = publicMediaUrl(audio.URI, url);
    tracks.push({url: audioUrl, ...await readPlaylist(audioUrl, request, signal)});
  }
  return {tracks, width: selected.width, height: selected.height,
    audioExpected: Boolean(audio) || selected.codecs.some(codec => /^(?:mp4a|opus|ac-3|ec-3|flac)/i.test(codec))};
}

function localPlaylist(track, assets) {
  if (track.parsed.type !== 'media' || !(track.parsed.duration > 0)) throw new Error('vod_required');
  const assetName = raw => {
    const url = publicMediaUrl(raw, track.url);
    const extension = allowedAssetExtensions.exec(url.pathname)?.[0];
    if (!extension) throw new Error('unsupported_segment');
    if (!assets.has(url.href)) {
      const id = createHash('sha256').update(url.href).digest('hex');
      assets.set(url.href, 'media-' + id + extension.toLowerCase());
    }
    return assets.get(url.href);
  };
  return track.body.trim().split(/\r?\n/).map(line => line.trim()).flatMap(line => {
    if (!line) return [];
    if (!line.startsWith('#')) return [assetName(line)];
    if (line.startsWith('#EXT-X-MAP:')) {
      const map = /^#EXT-X-MAP:URI="([^"]+)"(?:,BYTERANGE="(\d+(?:@\d+)?)")?$/.exec(line);
      if (!map) throw new Error('invalid_init_segment');
      return ['#EXT-X-MAP:URI="' + assetName(map[1]) + '"' + (map[2] ? ',BYTERANGE="' + map[2] + '"' : '')];
    }
    if (/^#(?:EXTM3U$|EXT-X-(?:ENDLIST|DISCONTINUITY|INDEPENDENT-SEGMENTS)$|EXT-X-PLAYLIST-TYPE:(?:VOD|EVENT)$|EXT-X-(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY-SEQUENCE):\d+$|EXT-X-BYTERANGE:\d+(?:@\d+)?$)/.test(line)) return [line];
    const duration = /^#EXTINF:(\d+(?:\.\d+)?),/.exec(line);
    return duration ? ['#EXTINF:' + duration[1] + ','] : [];
  }).join('\n') + '\n';
}

async function saveAsset(url, target, request, signal, report, allowRange = false) {
  const part = target + '.part';
  const metadata = part + '.etag';
  const old = allowRange ? await fs.readFile(metadata, 'utf8').catch(() => '') : '';
  let size = old ? (await fs.stat(part).catch(() => null))?.size || 0 : 0;
  let response = await request(url, {signal, headers: size ? {Range: 'bytes=' + size + '-', 'If-Range': old} : {}});
  if (size && response.statusCode === 416) {
    response.destroy();
    await fs.rm(metadata, {force: true});
    await fs.rm(part, {force: true});
    size = 0;
    response = await request(url, {signal});
  }
  const ranged = response.statusCode === 206 && size > 0;
  checkResponse(response, ranged ? 206 : 200);
  const responseBytes = Number(response.headers['content-length']);
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers['content-range'] || '');
  if (ranged && (!range || Number(range[1]) !== size || Number(range[2]) + 1 !== Number(range[3]) ||
      response.headers.etag !== old || (Number.isFinite(responseBytes) && responseBytes !== Number(range[3]) - size))) {
    response.destroy();
    await fs.rm(metadata, {force: true});
    throw new Error('invalid_resume_response');
  }
  if (allowRange && !/^(video\/mp4|application\/octet-stream)(?:;|$)/i.test(response.headers['content-type'] || '')) {
    response.destroy();
    throw new Error('invalid_mp4_response');
  }
  const etag = strongETag(response.headers.etag);
  if (!ranged) {
    await fs.rm(metadata, {force: true});
    await fs.rm(part, {force: true});
  }
  if (allowRange && etag) await fs.writeFile(metadata, etag);
  const prefix = ranged ? size : 0;
  let bytes = 0;
  const hash = allowRange ? null : createHash('sha256');
  const meter = new Transform({transform(chunk, _encoding, callback) {
    bytes += chunk.length;
    hash?.update(chunk);
    report(chunk.length, responseBytes > 0 ? prefix + responseBytes : null, prefix);
    callback(null, chunk);
  }});
  await pipeline(response, meter, createWriteStream(part, {flags: ranged ? 'a' : 'w'}), {signal});
  if (!bytes || (responseBytes > 0 && bytes !== responseBytes)) {
    const error = new Error('incomplete_response');
    error.retryable = true;
    throw error;
  }
  await fs.rename(part, target);
  await fs.rm(metadata, {force: true});
  return {etag, bytes, sha256: hash?.digest('hex')};
}

async function verifyMp4(file, expected, signal) {
  const ffmpeg = process.env.XPS_FFMPEG || 'ffmpeg.exe';
  const ffprobe = path.join(path.dirname(ffmpeg), 'ffprobe.exe');
  const options = {signal, windowsHide: true, timeout: 600000};
  const {stdout} = await execute(ffprobe, ['-v', 'error', '-protocol_whitelist', 'file', '-show_entries',
    'format=format_name,duration:stream=codec_type,codec_name,codec_tag_string,width,height', '-of', 'json', file], options);
  const {format, streams} = JSON.parse(stdout);
  if (streams.some(stream => ['encv', 'enca'].includes(stream.codec_tag_string))) throw new Error('protected_playlist');
  const video = streams.find(stream => stream.codec_type === 'video');
  const audio = streams.find(stream => stream.codec_type === 'audio');
  const duration = Number(format?.duration);
  if (!format?.format_name?.split(',').includes('mp4') || !video || !(duration > 0) ||
      (expected.audio && !audio) ||
      (expected.width && expected.width !== video.width) || (expected.height && expected.height !== video.height) ||
      (expected.duration && Math.abs(duration - expected.duration) > Math.max(1, expected.duration * 0.001))) {
    throw new Error('integrity_mismatch');
  }
  await execute(ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist',
    'file', '-i', file, '-f', 'null', '-'], options);
  return {duration, width: video.width, height: video.height, video: video.codec_name,
    audio: audio?.codec_name || null, sha256: await fileDigest(file, signal)};
}

async function fileDigest(file, signal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, {signal})) hash.update(chunk);
  return hash.digest('hex');
}

async function readPublishedReceipt(receiptFile) {
  if (!receiptFile) return null;
  const contents = await fs.readFile(receiptFile, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (contents === null) return null;
  const saved = JSON.parse(contents);
  if (typeof saved?.name !== 'string' || !/^영상_[^<>:"/\\|?*\x00-\x1f]+\.mp4$/i.test(saved.name) ||
      !/^[a-f0-9]{64}$/.test(saved.sha256 || '')) throw new Error('publish_receipt_mismatch');
  if (saved.integrity) {
    const {duration, width, height, video, audio, sha256} = saved.integrity;
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isInteger(width) || width <= 0 ||
        !Number.isInteger(height) || height <= 0 || typeof video !== 'string' ||
        (audio !== null && typeof audio !== 'string') || sha256 !== saved.sha256) {
      throw new Error('publish_receipt_mismatch');
    }
  }
  return saved;
}

async function digestIfPresent(file, signal) {
  return fileDigest(file, signal).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function recoverPublished(receipt, destination, signal) {
  if (!receipt) return null;
  const file = path.join(destination, receipt.name);
  if (await digestIfPresent(file, signal) !== receipt.sha256) return null;
  const integrity = receipt.integrity || await verifyMp4(file, {}, signal);
  if (integrity.sha256 !== receipt.sha256) throw new Error('publish_receipt_mismatch');
  return {name: receipt.name, ...integrity};
}

async function revalidateSegments(assets, workspace, present, request, signal) {
  const cached = new Set();
  for (const [address, name] of assets) {
    if (!present.has(name)) continue;
    const target = path.join(workspace, name);
    const file = await fs.stat(target).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!file) continue;
    const validator = await fs.readFile(target + '.validator.json', 'utf8').then(JSON.parse).catch(() => null);
    if (!strongETag(validator?.etag) || validator.bytes !== file.size ||
        validator.sha256 !== await fileDigest(target, signal)) return new Set();
    const response = await request(address, {signal, headers: {'If-None-Match': validator.etag}});
    if (response.statusCode >= 400) checkResponse(response);
    const unchanged = response.statusCode === 304 && strongETag(response.headers.etag) === validator.etag;
    response.destroy();
    if (!unchanged) return new Set();
    cached.add(address);
  }
  return cached;
}

async function publishAcrossVolumes(file, target, signal, receiptFile) {
  if (!receiptFile || process.platform !== 'win32') {
    await fs.copyFile(file, target, constants.COPYFILE_EXCL);
    return;
  }
  const workspace = path.dirname(receiptFile);
  const staged = path.join(path.dirname(target), '.xps-' + path.basename(workspace) + '.part');
  try {
    // The staging file is on the destination volume. File.Move on Windows
    // moves it into place atomically and refuses an existing destination.
    await fs.copyFile(file, staged);
    signal.throwIfAborted();
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows',
      'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    try {
      await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command',
        '$ErrorActionPreference = "Stop"; [IO.File]::Move($env:XPS_PUBLISH_STAGE, $env:XPS_PUBLISH_TARGET)'],
      {windowsHide: true, timeout: 15000, env: {...process.env, XPS_PUBLISH_STAGE: staged, XPS_PUBLISH_TARGET: target}});
    } catch (error) {
      if (await fs.stat(target).catch(() => null)) throw Object.assign(new Error('output_exists'), {code: 'EEXIST'});
      throw error;
    }
  } finally {
    await fs.rm(staged, {force: true});
  }
}

async function publish(file, destination, name, integrity, signal, receiptFile) {
  for (let duplicate = 0; duplicate < 1000; duplicate++) {
    const filename = name + (duplicate ? ' (' + duplicate + ')' : '') + '.mp4';
    const target = path.join(destination, filename);
    try {
      signal.throwIfAborted();
      if (receiptFile) await replaceJson(receiptFile, {name: filename, sha256: integrity.sha256, integrity});
      try { await fs.link(file, target); }
      catch (error) {
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(error.code)) throw error;
        await publishAcrossVolumes(file, target, signal, receiptFile);
      }
      return filename;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (receiptFile) {
        const existing = await digestIfPresent(target, signal);
        if (existing === integrity.sha256) return filename;
      }
    }
  }
  throw new Error('output_exists');
}

async function downloadPublic(job, {workspace, destination, signal, report, request = requestPublic, durable = false}) {
  const url = publicMediaUrl(job.url);
  await fs.mkdir(workspace, {recursive: true});
  const receiptFile = durable ? path.join(workspace, 'publish.json') : null;
  const receipt = await readPublishedReceipt(receiptFile);
  const published = await recoverPublished(receipt, destination, signal);
  if (published) return published;
  let expected = {};
  const output = path.join(workspace, 'result.mp4');
  if (/\.mp4$/i.test(url.pathname)) {
    if (!(await fs.stat(output).catch(() => null))) {
      await saveAsset(url, output, request, signal, (bytes, total, offset) => report({bytes, total, offset}), true);
    }
  } else if (/\.m3u8$/i.test(url.pathname)) {
    const {tracks, width, height, audioExpected} = await chooseHls(url, job.quality, request, signal);
    const assets = new Map();
    const playlists = tracks.map((track, index) => ({file: path.join(workspace, 'track-' + index + '.m3u8'),
      text: localPlaylist(track, assets)}));
    if (!assets.size || assets.size > 40000) throw new Error('invalid_segment_count');
    const sourceDigest = createHash('sha256').update(JSON.stringify(tracks.map(track => [track.url.href, track.body]))).digest('hex');
    const fingerprint = path.join(workspace, 'source.sha256');
    const previous = await fs.readFile(fingerprint, 'utf8').catch(() => '');
    if (previous && previous !== sourceDigest) throw new Error('source_changed');
    if (!previous) await fs.writeFile(fingerprint, sourceDigest, {flag: 'wx'});
    const present = new Set(await fs.readdir(workspace));
    const cached = await revalidateSegments(assets, workspace, present, request, signal);
    // Invalidate the whole cache before fetching any replacement. Even a
    // crash during the new transfer cannot resurrect an older segment.
    for (const [address, name] of assets) {
      if (cached.has(address)) continue;
      if (present.has(name + '.validator.json')) await fs.rm(path.join(workspace, name + '.validator.json'), {force: true});
      if (present.has(name)) await fs.rm(path.join(workspace, name), {force: true});
    }
    let complete = 0;
    const remaining = assets.entries();
    const stopSegments = new AbortController();
    const segmentSignal = AbortSignal.any([signal, stopSegments.signal]);
    let segmentError;
    async function transferSegments() {
      try {
        for (const [address, name] of remaining) {
          segmentSignal.throwIfAborted();
          const target = path.join(workspace, name);
          if (!cached.has(address)) {
            const validator = await saveAsset(address, target, request, segmentSignal,
              bytes => report({bytes, complete, count: assets.size}));
            if (validator.etag) await replaceJson(target + '.validator.json', validator);
          }
          report({bytes: 0, complete: ++complete, count: assets.size});
        }
      } catch (error) {
        segmentError ||= error;
        stopSegments.abort();
      }
    }
    await Promise.all(Array.from({length: Math.min(3, assets.size)}, transferSegments));
    if (segmentError) throw segmentError;
    for (const playlist of playlists) await fs.writeFile(playlist.file, playlist.text);
    report({phase: 'merging'});
    const ffmpeg = process.env.XPS_FFMPEG || 'ffmpeg.exe';
    const inputs = playlists.flatMap(playlist => ['-protocol_whitelist', 'file', '-f', 'hls', '-i', playlist.file]);
    const intermediate = path.join(workspace, 'merge-' + randomUUID() + '.mp4');
    try {
      await execute(ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-xerror', ...inputs,
        '-map', '0:v:0', '-map', playlists.length > 1 ? '1:a:0' : '0:a:0?', '-c', 'copy',
        '-movflags', '+faststart', '-f', 'mp4', intermediate], {signal, windowsHide: true, timeout: 600000});
      await fs.rename(intermediate, output);
    } finally {
      await fs.rm(intermediate, {force: true});
    }
    expected = {width, height, audio: audioExpected || playlists.length > 1, duration: tracks[0].parsed.duration};
  } else throw new Error('unsupported_format');
  signal.throwIfAborted();
  report({phase: 'verifying'});
  const integrity = await verifyMp4(output, expected, signal);
  signal.throwIfAborted();
  const name = job.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').trim().slice(0, 80);
  return {name: await publish(output, destination, '영상_' + (name || '다운로드'), integrity, signal, receiptFile), ...integrity};
}

module.exports = {downloadPublic, probeMedia, retryable};
