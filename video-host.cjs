const {randomUUID} = require('node:crypto');
const {execFile, spawn} = require('node:child_process');
const {constants, createWriteStream} = require('node:fs');
const fs = require('node:fs/promises');
const http = require('node:http');
const {homedir} = require('node:os');
const path = require('node:path');
const {Readable} = require('node:stream');
const {pipeline} = require('node:stream/promises');
const {promisify} = require('node:util');
const {mediaBasename, validFolderName, parsePersonRules, personFolder, multiplePeopleFolder} = require('./naming.js');

const cdn = 'https://video.twimg.com';
const mediaPath = /^\/(?:ext_tw_video|amplify_video|tweet_video)\/[\w-]+\//;
const uriTags = /^#EXT-X-(?:MAP|MEDIA|I-FRAME-STREAM-INF):/;
const plainTags = /^#(?:EXTINF:|EXT-X-(?:STREAM-INF:|PLAYLIST-TYPE:|TARGETDURATION:|VERSION:|MEDIA-SEQUENCE:|DISCONTINUITY(?:-SEQUENCE:|$)|INDEPENDENT-SEGMENTS$|ENDLIST$|BYTERANGE:|PROGRAM-DATE-TIME:|GAP$))/;

const defaultDestination = path.join(process.env.XPS_DOWNLOADS || path.join(homedir(), 'Downloads'), 'X-photo');

async function checkedFolder(folder) {
  if (typeof folder !== 'string' || !/^[a-z]:[\\/]/i.test(folder) ||
      /[<>:"|?*\u0000-\u001f]/.test(folder.slice(2)) || !(await fs.stat(folder).catch(() => null))?.isDirectory()) {
    throw new Error('invalid_folder');
  }
  return path.resolve(folder);
}

async function chooseFolder() {
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$picker = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$picker.Description = "X Photo Saver"',
    '$picker.ShowNewFolderButton = $true',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    'try { if ($picker.ShowDialog($owner) -eq "OK") {',
    '[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($picker.SelectedPath))',
    '} } finally { $picker.Dispose(); $owner.Dispose() }'
  ].join('\n');
  const {stdout} = await promisify(execFile)(powershell,
    ['-NoProfile', '-STA', '-NonInteractive', '-Command', command],
    {windowsHide: true, timeout: 240000});
  const selected = stdout.trim();
  return {folder: selected ? await checkedFolder(Buffer.from(selected, 'base64').toString('utf8')) : null};
}

function validateIdentity(request) {
  if (typeof request.id !== 'string' || !/^\d{1,24}$/.test(request.id) ||
      !Number.isInteger(request.index) || request.index < 1 || request.index > 4) {
    throw new Error('invalid_request');
  }
}

async function publishFile(temporary, folder, basename, extension) {
  for (let copy = 0; copy < 1000; copy++) {
    const name = basename + (copy ? ' (' + copy + ')' : '') + '.' + extension;
    const output = path.join(folder, name);
    try {
      try { await fs.link(temporary, output); }
      catch (error) {
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(error.code)) throw error;
        await fs.copyFile(temporary, output, constants.COPYFILE_EXCL);
      }
      return {saved: true, name};
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('output_exists');
}

// Matches only names mediaBasename() produced, so unrelated files in the folder are never touched.
const savedName = /^(@[A-Za-z0-9_]{1,32}|X)(?:_(.*?))?_(?:사진|영상)\d{2}(?:_\d{4}-\d{2}-\d{2})?_\d{1,24}(?: \(\d+\))?\.(jpg|png|webp|gif|mp4)$/;

function savedMatch(name) {
  return typeof name === 'string' && !/[\\/]/.test(name) && savedName.exec(name);
}

async function moveSaved(folder, name, subfolder) {
  const match = savedMatch(name);
  if (!match || !validFolderName(subfolder)) throw new Error('invalid_request');
  const target = path.join(folder, subfolder);
  await fs.mkdir(target, {recursive: true});
  const source = path.join(folder, name);
  await publishFile(source, target, name.slice(0, -match[3].length - 1).replace(/ \(\d+\)$/, ''), match[3]);
  await fs.rm(source);
}

async function moveSavedFiles(folder, names, subfolder) {
  if (!Array.isArray(names) || names.length > 8 || !names.every(savedMatch) || !validFolderName(subfolder)) {
    throw new Error('invalid_request');
  }
  let moved = 0;
  for (const name of names) {
    try {
      await moveSaved(folder, name, subfolder);
      moved++;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return {moved};
}

// This extension's files in the folder (subfolder '') and its person subfolders (one level deep).
async function scanSaved(folder) {
  const read = dir => fs.readdir(dir, {withFileTypes: true}).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const files = [];
  for (const entry of await read(folder)) {
    const children = entry.isDirectory()
      ? (await read(path.join(folder, entry.name))).filter(child => child.isFile()).map(child => [entry.name, child.name])
      : entry.isFile() ? [['', entry.name]] : [];
    for (const [subfolder, name] of children) {
      const match = savedMatch(name);
      if (match) files.push({subfolder, name, match, id: /_(\d{1,24})(?: \(\d+\))?\.\w+$/.exec(name)[1]});
    }
  }
  return files;
}

async function listSavedIds(folder) {
  return {ids: [...new Set((await scanSaved(folder)).map(file => file.id))]};
}

// A post with no name in it goes where most of the same account's earlier posts went:
// at least 2 posts, and at least 80% of that account's sorted posts in one person folder.
// Handles may end in underscores, so a file name cannot be split into handle and text exactly;
// a file counts for an account when its name starts with "@handle_".
function accountFolder(files, handle) {
  const owner = '@' + String(handle || '').toLowerCase() + '_';
  const posts = new Map();
  for (const file of files) {
    if (!file.subfolder || file.subfolder === multiplePeopleFolder || !file.name.toLowerCase().startsWith(owner)) continue;
    if (!posts.has(file.subfolder)) posts.set(file.subfolder, new Set());
    posts.get(file.subfolder).add(file.id);
  }
  const counts = [...posts].map(([folder, ids]) => [folder, ids.size]).sort((a, b) => b[1] - a[1]);
  const total = counts.reduce((sum, [, count]) => sum + count, 0);
  return counts[0] && counts[0][1] >= 2 && counts[0][1] / total >= 0.8 ? counts[0][0] : '';
}

// Tries each way of reading the account from the file name, longest first.
function accountFromName(files, name) {
  const head = /^@([A-Za-z0-9_]{1,32})/.exec(name)?.[1] || '';
  for (let end = head.length; end > 0; end--) {
    if (name[end + 1] !== '_') continue;
    const folder = accountFolder(files, head.slice(0, end));
    if (folder) return folder;
  }
  return '';
}

function checkedSavedNames(names) {
  if (!Array.isArray(names) || !names.length || names.length > 8 || !names.every(savedMatch)) {
    throw new Error('invalid_request');
  }
  return names;
}

// Runs face/face_sort.py with the Python that has OpenCV (XPS_FACE_PYTHON); null when it is not set up or fails.
async function runFaceClassifier(base, names) {
  const python = process.env.XPS_FACE_PYTHON;
  if (!python) return null;
  try {
    const {stdout} = await promisify(execFile)(python,
      [path.join(__dirname, 'face', 'face_sort.py'), 'classify', base, ...names],
      {windowsHide: true, timeout: 180000, maxBuffer: 1 << 20, env: {...process.env, PYTHONIOENCODING: 'utf-8'}});
    return JSON.parse(stdout.trim().split(/\r?\n/).pop());
  } catch {
    return null;
  }
}

// One post's just-saved files: let the faces pick a person folder and move them there.
async function faceSortSaved(base, names, classify = runFaceClassifier) {
  checkedSavedNames(names);
  const result = await classify(base, names);
  if (!result) return {subfolder: '', unavailable: true};
  if (typeof result.folder !== 'string' || !validFolderName(result.folder)) return {subfolder: ''};
  const {moved} = await moveSavedFiles(base, names, result.folder);
  return {subfolder: result.folder, moved};
}

// Removes files this extension just saved (an unidentified post under "only known people").
async function discardSaved(base, names) {
  let discarded = 0;
  for (const name of checkedSavedNames(names)) {
    try {
      await fs.rm(path.join(base, name));
      discarded++;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return {discarded};
}

async function sortExisting(folder, rulesText, useIdols = true) {
  try { parsePersonRules(rulesText); }
  catch { throw new Error('invalid_rules'); }
  const result = {moved: 0, folders: {}};
  const saved = await scanSaved(folder);
  for (const {subfolder: current, name, match} of saved) {
    if (current) continue;
    const subfolder = personFolder({handle: match[1].slice(1), text: match[2] || ''}, rulesText, useIdols) ||
      accountFromName(saved, name);
    if (!subfolder) continue;
    await moveSaved(folder, name, subfolder);
    result.moved++;
    result.folders[subfolder] = (result.folders[subfolder] || 0) + 1;
  }
  return result;
}

async function saveDirect(request, fetchMedia = fetch, destination = defaultDestination) {
  validateIdentity(request);
  const url = new URL(request.url);
  const isPhoto = request.kind === 'photo' && url.origin === 'https://pbs.twimg.com' &&
    /^\/media\/[\w-]+$/.test(url.pathname) && url.searchParams.get('name') === 'orig' &&
    /^(jpg|png|webp|gif)$/.test(request.extension);
  const isVideo = request.kind === 'video' && url.origin === cdn &&
    /\.mp4$/i.test(url.pathname) && request.extension === 'mp4';
  if ((!isPhoto && !isVideo) || url.username || url.password) throw new Error('unsupported_address');
  const response = await fetchMedia(url, {redirect: 'error', signal: AbortSignal.timeout(600000)});
  const mime = response.headers.get('content-type')?.split(';')[0];
  if (!response.ok || !response.body || !(
    mime === 'application/octet-stream' || (isPhoto ? mime?.startsWith('image/') : mime === 'video/mp4')
  )) throw new Error('cdn_error');
  const folder = destination;
  await fs.mkdir(folder, {recursive: true});
  const temporary = path.join(folder, '.' + randomUUID() + '.part');
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary, {flags: 'wx'}));
    return await publishFile(temporary, folder, mediaBasename(request.id, request, request.post), request.extension);
  } finally {
    await fs.rm(temporary, {force: true});
  }
}

function checkedUrl(raw, base) {
  const url = new URL(raw, base);
  if (url.origin !== cdn || url.username || url.password || !mediaPath.test(url.pathname) ||
      /%|\\/.test(url.pathname)) throw new Error('unsupported_address');
  return url;
}

// ffmpeg maps the first listed variant, so a master playlist keeps only its highest-bandwidth one.
function keepBestVariant(lines) {
  let best = -1;
  let bandwidth = -1;
  lines.forEach((line, i) => {
    const match = /^#EXT-X-STREAM-INF:(?:.*,)?BANDWIDTH=(\d+)/.exec(line);
    if (match && +match[1] > bandwidth) [best, bandwidth] = [i, +match[1]];
  });
  if (best < 0) return lines;
  const audio = /[:,]AUDIO="([^"]+)"/.exec(lines[best])?.[1];
  let skipUri = false;
  return lines.filter((line, i) => {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      skipUri = i !== best;
      return !skipUri;
    }
    if (skipUri && line && !line.startsWith('#')) {
      skipUri = false;
      return false;
    }
    if (audio && /^#EXT-X-MEDIA:(?:.*,)?TYPE=AUDIO(?:,|$)/.test(line)) {
      return /[:,]GROUP-ID="([^"]+)"/.exec(line)?.[1] === audio;
    }
    return true;
  });
}

function rewritePlaylist(body, source, proxyUrl) {
  const lines = body.trim().split(/\r?\n/).map(line => line.trim());
  if (lines.shift() !== '#EXTM3U') throw new Error('invalid_playlist');
  return ['#EXTM3U', ...keepBestVariant(lines).flatMap(line => {
    if (!line) return [];
    if (!line.startsWith('#')) return [proxyUrl(checkedUrl(line, source))];
    if (/^#EXT-X-(?:KEY|SESSION-KEY):/.test(line)) {
      if (line === '#EXT-X-KEY:METHOD=NONE') return [];
      throw new Error('protected_playlist');
    }
    if (uriTags.test(line)) {
      if (/\bURI\s*=(?!"[^"\r\n]+"(?:,|$))/.test(line)) throw new Error('invalid_playlist');
      return [line.replace(/\bURI="([^"]+)"/g, (_, uri) => 'URI="' + proxyUrl(checkedUrl(uri, source)) + '"')];
    }
    return plainTags.test(line) ? [line] : [];
  })].join('\n') + '\n';
}

async function runFfmpeg(input, output, signal) {
  const ffmpeg = spawn(process.env.XPS_FFMPEG || 'ffmpeg.exe', [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'http,tcp',
    '-f', 'hls', '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy',
    '-movflags', '+faststart', '-f', 'mp4', '-n', output
  ], {stdio: 'ignore', windowsHide: true, signal});
  await new Promise((resolve, reject) => {
    ffmpeg.on('error', reject);
    ffmpeg.on('close', code => code === 0 ? resolve() : reject(new Error('conversion_failed')));
  });
}

async function saveVideo(request, fetchMedia = fetch, destination = defaultDestination) {
  validateIdentity(request);
  const source = checkedUrl(request.url);
  if (!/\.m3u8$/i.test(source.pathname)) throw new Error('invalid_playlist');
  const mediaRoot = source.pathname.match(mediaPath)[0];
  const timeout = AbortSignal.timeout(10 * 60 * 1000);
  const routes = new Map();
  const ids = new Map();
  const token = randomUUID();
  let port;
  let upstreamError;
  function proxyUrl(url) {
    if (!url.pathname.startsWith(mediaRoot)) throw new Error('unsupported_address');
    if (routes.size >= 20000) throw new Error('playlist_too_large');
    if (!ids.has(url.href)) {
      const route = '/' + token + '/' + (ids.size + 1) + path.posix.extname(url.pathname);
      ids.set(url.href, route);
      routes.set(route, url);
    }
    return 'http://127.0.0.1:' + port + ids.get(url.href);
  }
  const server = http.createServer(async (req, res) => {
    const url = routes.get(req.url);
    if (req.method !== 'GET' || !url) {
      res.writeHead(404).end();
      return;
    }
    try {
      const headers = {};
      if (/^bytes=\d+-\d*$/.test(req.headers.range || '')) headers.Range = req.headers.range;
      const upstream = await fetchMedia(url, {headers, redirect: 'error', signal: timeout});
      if (!upstream.ok || !upstream.body) throw new Error('cdn_error');
      if (/\.m3u8$/i.test(url.pathname)) {
        const body = await upstream.text();
        if (body.length > 2_000_000) throw new Error('playlist_too_large');
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        res.end(rewritePlaylist(body, url, proxyUrl));
      } else {
        for (const header of ['content-length', 'content-range']) {
          const value = upstream.headers.get(header);
          if (value) res.setHeader(header, value);
        }
        res.statusCode = upstream.status;
        await pipeline(Readable.fromWeb(upstream.body), res);
      }
    } catch (error) {
      if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') upstreamError ||= error;
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    }
  });

  const folder = destination;
  await fs.mkdir(folder, {recursive: true});
  const temporary = path.join(folder, '.' + token + '.part');
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    port = server.address().port;
    try { await runFfmpeg(proxyUrl(source), temporary, timeout); }
    catch (error) { throw upstreamError || error; }
    if (upstreamError) throw upstreamError;
    return await publishFile(temporary, folder, mediaBasename(request.id, {...request, kind: 'hls'}, request.post), 'mp4');
  } finally {
    server.closeAllConnections();
    server.close();
    await fs.rm(temporary, {force: true});
  }
}

function respond(result) {
  const json = Buffer.from(JSON.stringify(result));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length);
  process.stdout.write(Buffer.concat([header, json]));
}

if (require.main === module) {
  let data = Buffer.alloc(0);
  let manager;
  let oneShot = false;
  process.stdin.on('data', chunk => {
    if (oneShot) return;
    data = Buffer.concat([data, chunk]);
    while (data.length >= 4) {
      const size = data.readUInt32LE(0);
      if (size > 16384) {
        respond({saved: false, error: 'invalid_request'});
        process.stdin.destroy();
        manager?.close().catch(() => {});
        return;
      }
      if (data.length < size + 4) return;
      let request;
      try { request = JSON.parse(data.subarray(4, size + 4)); }
      catch {
        respond({saved: false, error: 'invalid_request'});
        process.stdin.destroy();
        manager?.close().catch(() => {});
        return;
      }
      data = data.subarray(size + 4);
      if (manager) {
        if (request && typeof request === 'object') manager.receive(request);
        continue;
      }
      if (request?.action === 'public-manager') {
        const {startPublicManager} = require('./public-manager.cjs');
        manager = startPublicManager({respond, profileId: request.profileId, chooseDestination: async folder =>
          folder ? checkedFolder(folder) : fs.mkdir(defaultDestination, {recursive: true}).then(() => defaultDestination)});
        continue;
      }
      oneShot = true;
      process.stdin.pause();
      executeOneShot(request).then(respond, error => respond({saved: false, error: error.code || error.message}));
      return;
    }
  });
  process.stdin.on('end', () => manager?.close().catch(() => {}));

  async function executeOneShot(request) {
      if (request.action === 'download-self-test') {
        const {runDownloadSelfTest} = require('./download-self-test.cjs');
        const result = await runDownloadSelfTest(saveVideo, request.concurrency,
          jobs => respond({event: 'self-test-progress', jobs}));
        return {event: 'self-test-complete', ...result};
      }
      if (request.action === 'check') {
        const ffmpeg = process.env.XPS_FFMPEG || 'ffmpeg.exe';
        await promisify(execFile)(ffmpeg, ['-version'], {windowsHide: true, timeout: 5000});
        return {ready: true};
      }
      if (request.action === 'choose-folder') return chooseFolder();
      if (['sort-existing', 'move-saved', 'list-saved-ids', 'face-sort', 'discard-saved'].includes(request.action)) {
        const base = request.folder ? await checkedFolder(request.folder) : defaultDestination;
        if (request.action === 'list-saved-ids') return listSavedIds(base);
        if (request.action === 'face-sort') return faceSortSaved(base, request.names);
        if (request.action === 'discard-saved') return discardSaved(base, request.names);
        return request.action === 'move-saved' ? moveSavedFiles(base, request.names, request.subfolder)
          : sortExisting(base, request.rules, request.useIdols !== false);
      }
      const base = request.folder ? await checkedFolder(request.folder) : defaultDestination;
      let subfolder = request.subfolder || '';
      if (subfolder && !validFolderName(subfolder)) throw new Error('invalid_folder');
      const handle = request.post?.handle;
      if (!subfolder && request.byAccount && typeof handle === 'string' && /^[a-z0-9_]{1,32}$/i.test(handle)) {
        subfolder = accountFolder(await scanSaved(base), handle);
      }
      if (!subfolder && request.onlyKnown) throw new Error('unknown_person');
      const destination = subfolder ? path.join(base, subfolder) : base;
      const result = await (!request.kind || request.kind === 'hls'
        ? saveVideo(request, fetch, destination) : saveDirect(request, fetch, destination));
      return {...result, subfolder};
  }
}

module.exports = {saveVideo, saveDirect, rewritePlaylist, sortExisting, moveSavedFiles, listSavedIds, accountFolder, scanSaved,
  faceSortSaved, discardSaved};
