'use strict';

const postOrigin = 'https://av19t.com';
const playerOrigin = 'https://p.nnvivi.site';
const postPath = /^\/etc_trn\/\d+\/?$/;
const playerPath = '/player.php';
const observedEncryption = new WeakSet();
const playbackSessions = new WeakMap();

function mediaFormat(raw, contentType = '') {
  const mime = contentType.toLowerCase().split(';')[0].trim();
  const mimeFormats = {
    'video/mp4': 'MP4', 'audio/mp4': 'MP4 audio', 'video/webm': 'WebM',
    'audio/webm': 'WebM audio', 'application/vnd.apple.mpegurl': 'HLS',
    'application/x-mpegurl': 'HLS', 'application/dash+xml': 'DASH',
    'video/mp2t': 'MPEG-TS'
  };
  if (Object.hasOwn(mimeFormats, mime)) return mimeFormats[mime];
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    const ext = /\.([a-z0-9]+)$/i.exec(url.pathname)?.[1]?.toLowerCase();
    const formats = {mp4: 'MP4', webm: 'WebM', m3u8: 'HLS', mpd: 'DASH', m4s: 'fMP4 segment', ts: 'MPEG-TS', m4a: 'MP4 audio', aac: 'AAC'};
    return Object.hasOwn(formats, ext) ? formats[ext] : null;
  } catch {
    return null;
  }
}

function declaredCodecs(video) {
  const families = {
    avc1: 'H.264', avc3: 'H.264', hev1: 'HEVC', hvc1: 'HEVC', av01: 'AV1',
    vp09: 'VP9', vp9: 'VP9', vp8: 'VP8', mp4a: 'MPEG-4 audio', opus: 'Opus',
    vorbis: 'Vorbis', 'ac-3': 'AC-3', 'ec-3': 'E-AC-3'
  };
  const selected = video.currentSrc || video.src;
  const codecs = new Set();
  for (const source of video.querySelectorAll('source[type]')) {
    if (!selected || selected !== source.src) continue;
    const declaration = /\bcodecs\s*=\s*"([^"]+)"/i.exec(source.type)?.[1] || '';
    for (const value of declaration.split(',')) {
      const prefix = value.trim().toLowerCase().split('.')[0];
      if (Object.hasOwn(families, prefix)) codecs.add(families[prefix]);
    }
  }
  return [...codecs];
}

function inspectPlayer(video, entries, encryptedEvent, currentDocument) {
  const formats = new Set();
  let workerObserved = false;
  let wasmObserved = false;
  let p2pScriptObserved = false;
  for (const entry of entries) {
    if (entry.responseStatus >= 400) continue;
    const format = mediaFormat(entry.name, entry.contentType);
    if (format) {
      formats.add(format);
      workerObserved ||= entry.workerStart > 0;
    }
    let pathname;
    try { pathname = new URL(entry.name).pathname; }
    catch { continue; }
    wasmObserved ||= entry.contentType === 'application/wasm' || /\.wasm$/i.test(pathname);
    p2pScriptObserved ||= entry.initiatorType === 'script' &&
      /\/(?:av19p2p|p2p-media-loader)[\w.-]*\.js$/i.test(pathname);
  }
  const direct = video.currentSrc || video.src || '';
  const directFormat = mediaFormat(direct);
  if (directFormat) formats.add(directFormat);
  const mediaKeysAttached = Boolean(video.mediaKeys);
  const protectedSignal = mediaKeysAttached || encryptedEvent;
  const duration = Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration * 100) / 100 : null;
  const audioTracks = video.audioTracks?.length || 0;
  const sourceObject = video.srcObject;
  return {
    status: protectedSignal ? 'PROTECTED_CONTENT' : 'INSUFFICIENT_EVIDENCE',
    formats: [...formats],
    codecs: declaredCodecs(video),
    duration,
    width: video.videoWidth || null,
    height: video.videoHeight || null,
    audioObserved: audioTracks > 0 || video.webkitAudioDecodedByteCount > 0 ||
      Boolean(sourceObject?.getAudioTracks?.().length),
    source: sourceObject ? 'media-object' : direct.startsWith('blob:') ? 'blob' : directFormat || (direct ? 'network' : 'unknown'),
    metadataReady: video.readyState >= 1,
    mediaKeysAttached,
    encryptedEvent,
    workerObserved,
    wasmObserved: wasmObserved || Array.from(currentDocument.scripts).some(script =>
      !script.src && script.textContent.includes('wasmBin:') && script.textContent.includes('Level5Player.play')),
    p2pScriptObserved
  };
}

if (typeof chrome !== 'undefined' && typeof document !== 'undefined') {
  const isPost = location.origin === postOrigin && postPath.test(location.pathname) && window.top === window;
  const isPlayer = location.origin === playerOrigin && location.pathname === playerPath &&
    window.top !== window && window.parent === window.top && location.ancestorOrigins?.[0] === postOrigin;

  if (isPlayer) document.addEventListener('encrypted', event => {
    if (event.target instanceof HTMLMediaElement) observedEncryption.add(event.target);
  }, true);
  if (isPlayer) document.addEventListener('loadstart', event => {
    if (event.target instanceof HTMLVideoElement) {
      playbackSessions.set(event.target, crypto.randomUUID());
      observedEncryption.delete(event.target);
    }
  }, true);

  if (isPost || isPlayer) chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (isPost && message?.type === 'diagnose-main-post') {
      const frames = [...document.querySelectorAll('iframe[src]')].filter(frame => {
        try {
          const url = new URL(frame.src);
          return url.origin === playerOrigin && url.pathname === playerPath;
        } catch { return false; }
      });
      const identified = frames.length === 1 && frames[0].id === 'videoIframe';
      respond({identified, postId: location.pathname.match(/\d+/)?.[0],
        pageVideoCount: document.querySelectorAll('video').length});
    }
    if (isPlayer && message?.type === 'diagnose-main-player') {
      const videos = document.querySelectorAll('#player video#vid');
      const video = videos.length === 1 ? videos[0] : null;
      if (!video) {
        respond({status: 'INSUFFICIENT_EVIDENCE', playerReady: false});
        return;
      }
      const entries = performance.getEntriesByType('resource');
      const report = inspectPlayer(video, entries, observedEncryption.has(video), document);
      if (!playbackSessions.has(video)) playbackSessions.set(video, crypto.randomUUID());
      report.playbackSession = playbackSessions.get(video);
      inspectHls(video, entries, report.status === 'PROTECTED_CONTENT').then(hls => {
        respond({playerReady: true, ...report, hls,
          status: hls.encryption?.length ? 'PROTECTED_CONTENT' : report.status});
      }, () => respond({playerReady: true, ...report, hls: {state: 'HLS 정밀 진단 실패'}}));
      return true;
    }
  });
}

if (typeof module !== 'undefined') module.exports = {mediaFormat, inspectPlayer};
