'use strict';

const hlsProbeOrigins = new Set(['https://p.nnvivi.site', 'https://k.vdnext.com']);
const hlsMime = new Set(['application/vnd.apple.mpegurl', 'application/x-mpegurl',
  'application/mpegurl', 'audio/mpegurl', 'audio/x-mpegurl']);

function hlsUrl(value, base) {
  try { return new URL(value, base); }
  catch { return null; }
}

function classifyPlaylistUrl(url) {
  if (!url) return {allowed: false, reasons: ['기타 URL 검증 조건']};
  const reasons = new Set();
  if (!hlsProbeOrigins.has(url.origin)) reasons.add('허용 호스트 범위 불일치');
  const authName = /(?:^|[-_])(?:tok(?:en)?|sig(?:nature)?|auth(?:orization)?|expires?|exp|key|credential|session|policy|jwt|hash|hmac|hdnea|hdnts)(?:$|[-_])|^(?:x-amz-|x-goog-|key-pair-id|accesskey|apikey)/i;
  if (url.username || url.password || /(?:\/|[._-])(?:token|signature|auth|secure)(?:\/|[._-])/i.test(url.pathname)) {
    reasons.add('인증·서명 형태');
  }
  let ordinary = false;
  for (const [name, value] of url.searchParams) {
    if (authName.test(name) || /^(?:Bearer\s+|eyJ[\w-]+\.[\w-]+\.)/i.test(value)) {
      reasons.add('인증·서명 형태');
    } else {
      ordinary = true;
      if (!(/^(?:v|version|width|height|bitrate|quality|rate|format|type)$/i.test(name) &&
          /^(?:\d{1,10}p?|auto|hls|m3u8|mp4|fmp4|mpegts)$/i.test(value))) {
        reasons.add('기타 미분류 쿼리 값');
      }
    }
  }
  if (url.hash || /%/.test(url.pathname)) reasons.add('기타 URL 검증 조건');
  const allowed = !reasons.size;
  if (ordinary) reasons.add('일반 또는 미분류 쿼리 존재');
  return {allowed, reasons: [...reasons]};
}

function hlsAttributes(line) {
  const fields = Object.create(null);
  for (const match of line.matchAll(/(?:^|,)\s*([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
    fields[match[1]] = match[2].replace(/^"|"$/g, '').trim();
  }
  return fields;
}

function publicTrackDetails(tags, prefix) {
  return tags.filter(line => line.startsWith(prefix)).map(line => hlsAttributes(line.slice(prefix.length)));
}

function parseHlsPlaylist(source) {
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.shift() !== '#EXTM3U') return null;
  const keys = [
    ...publicTrackDetails(lines, '#EXT-X-KEY:'),
    ...publicTrackDetails(lines, '#EXT-X-SESSION-KEY:')
  ];
  const protection = keys.filter(key => key.METHOD !== 'NONE')
    .map(key => ['AES-128', 'SAMPLE-AES', 'SAMPLE-AES-CTR'].includes(key.METHOD) ? key.METHOD : 'UNKNOWN_KEY');
  const variants = [];
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const attr = hlsAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
    const resolution = /^(\d{1,5})x(\d{1,5})$/i.exec(attr.RESOLUTION || '');
    const bandwidth = /^\d{1,12}$/.test(attr.BANDWIDTH || '') ? Number(attr.BANDWIDTH) : null;
    const codecs = (attr.CODECS || '').split(',').map(value => value.trim())
      .filter(value => /^(?:avc[13]|he[v]1|hvc1|av01|vp09|vp8|mp4a|opus|ac-3|ec-3|flac)(?:\.[a-z0-9]+){0,8}$/i.test(value) && value.length < 55);
    const uri = lines[index + 1];
    variants.push({width: resolution ? Number(resolution[1]) : null, height: resolution ? Number(resolution[2]) : null,
      bandwidth, codecs, audioGroup: attr.AUDIO, uri: uri && !uri.startsWith('#') ? uri : null});
  }
  const audio = publicTrackDetails(lines, '#EXT-X-MEDIA:').filter(attr => attr.TYPE === 'AUDIO');
  const segments = lines.filter(line => !line.startsWith('#'));
  const end = lines.includes('#EXT-X-ENDLIST');
  const declaredVod = lines.includes('#EXT-X-PLAYLIST-TYPE:VOD');
  const durations = lines.filter(line => line.startsWith('#EXTINF:')).map(line => Number(line.slice(8).split(',')[0]));
  const hasMap = lines.some(line => line.startsWith('#EXT-X-MAP:'));
  const segmented = durations.length > 0;
  const type = variants.length || lines.some(line => line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) ? 'master'
    : segmented ? 'media' : 'unrecognized';
  const formats = new Set();
  if (type === 'media' && segments.some(segment => /\.m4s(?:[?#]|$)/i.test(segment))) formats.add('fMP4 조각');
  if (type === 'media' && segments.some(segment => /\.ts(?:[?#]|$)/i.test(segment))) formats.add('MPEG-TS');
  if (type === 'media' && hasMap && !formats.size) formats.add('초기화 구간 있음 · 컨테이너 미확정');
  return {
    type, variants, audio, protection: [...new Set(protection)],
    mode: type !== 'media' ? null : declaredVod && end ? 'VOD' : end ? '종료된 목록' : declaredVod ? 'VOD 선언 · 종료 표지 없음' : '라이브 또는 진행 중',
    duration: segmented && end && durations.every(value => Number.isFinite(value) && value >= 0)
      ? Math.round(durations.reduce((sum, value) => sum + value, 0) * 100) / 100 : null,
    formats: [...formats]
  };
}

async function readPublicPlaylist(url, request, signal) {
  const classification = classifyPlaylistUrl(url);
  if (!classification.allowed) return {state: classification.reasons.join(' · ')};
  try {
    const response = await request(url.href, {
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', mode: 'cors', signal
    });
    if ([401, 403, 451].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      return {state: '접근 제한 HTTP ' + response.status};
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      return {state: '재생 목록 응답 미확인'};
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let source = '';
    let size = 0;
    try {
      while (true) {
        const {value, done} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 1024 * 1024) return {state: '진단 크기 한도 초과'};
        source += decoder.decode(value, {stream: true});
      }
      source += decoder.decode();
    } finally {
      reader.cancel().catch(() => {});
    }
    const playlist = parseHlsPlaylist(source);
    return playlist?.type && playlist.type !== 'unrecognized'
      ? {state: '표준 목록 확인', playlist} : {state: '표준 목록 본문 미확인'};
  } catch {
    return {state: signal.aborted ? '요청 시간 초과' : '브라우저 읽기 실패 · CORS·정책·네트워크 원인 미확정'};
  }
}

async function inspectHls(video, entries, protectedSignal, request = fetch) {
  const candidates = new Map();
  const denied = new Set();
  const evidence = new Set();
  const selected = hlsUrl(video.currentSrc || video.src);
  function add(url, source) {
    if (!url || !['https:', 'http:'].includes(url.protocol)) return;
    evidence.add(source);
    candidates.set(url.href, url);
  }
  if (selected && /\.m3u8$/i.test(selected.pathname)) add(selected, '본편 video 소스의 .m3u8 확장자');
  for (const entry of entries) {
    const url = hlsUrl(entry.name);
    const mime = (entry.contentType || '').split(';')[0].trim().toLowerCase();
    const hasExtension = url && /\.m3u8$/i.test(url.pathname);
    if ([401, 403, 451].includes(entry.responseStatus) && url && (hasExtension || hlsMime.has(mime))) {
      denied.add(url.href);
    }
    if (entry.responseStatus >= 400) continue;
    if (hasExtension) add(url, '본편 프레임 리소스의 .m3u8 확장자');
    if (hlsMime.has(mime)) add(url, '본편 프레임 응답의 HLS MIME');
  }
  const count = candidates.size;
  const source = selected && candidates.has(selected.href) ? '본편 video 소스와 일치'
    : count ? '본편 프레임에서 관측 · video와 요청의 직접 연결 미확인' : '연결 근거 없음';
  const reasons = [...new Set([...candidates.values()].flatMap(url => classifyPlaylistUrl(url).reasons))];
  const common = {evidence: [...evidence], count, source, accessErrors: denied.size, reasons};
  if (protectedSignal) return {...common, state: 'EME 신호 관측 · 재생 목록 요청 생략'};
  if (!count) return {...common, state: 'HLS 후보 미관측'};
  const probeable = [...candidates.values()].filter(url => !denied.has(url.href) && classifyPlaylistUrl(url).allowed);
  if (!probeable.length) return {...common, state: '공개 요청 생략 · 표시된 원인 확인'};
  const primary = probeable.find(url => url.href === selected?.href)
    || probeable.find(url => /(?:master|manifest|index)[^/]*\.m3u8$/i.test(url.pathname)) || probeable[0];
  const signal = AbortSignal.timeout(7000);
  const result = await readPublicPlaylist(primary, request, signal);
  if (!result.playlist) return {...common, state: result.state};
  const root = result.playlist;
  const variants = [...root.variants].sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bandwidth || 0) - (a.bandwidth || 0));
  const details = {
    ...common, state: result.state, type: root.type, variantCount: variants.length,
    variants: variants.slice(0, 12).map(({width, height, bandwidth, codecs}) => ({width, height, bandwidth, codecs})),
    audioRenditions: root.audio.length,
    externalAudioRenditions: root.audio.filter(track => track.URI).length,
    encryption: root.protection, mode: root.mode, duration: root.duration, formats: root.formats,
    inspected: root.type === 'media' ? ['관측된 미디어 목록'] : ['관측된 마스터 목록']
  };
  if (root.type !== 'master' || root.protection.length || !variants[0]?.uri) return details;
  const variantUrl = hlsUrl(variants[0].uri, primary);
  if (!variantUrl || variantUrl.origin !== primary.origin || denied.has(variantUrl.href)) {
    return {...details, variantState: '교차 출처·잘못된 주소 또는 이전 접근 거절'};
  }
  const variant = await readPublicPlaylist(variantUrl, request, signal);
  if (variant.playlist?.type !== 'media') return {...details, variantState: variant.state};
  const media = variant.playlist;
  const checked = {...details, inspected: [...details.inspected, '가장 높은 화질의 영상 목록'],
    encryption: [...new Set([...details.encryption, ...media.protection])],
    mode: media.mode, duration: media.duration, formats: media.formats};
  if (checked.encryption.length) return checked;
  const audioTracks = root.audio.filter(track => track.URI && track['GROUP-ID'] === variants[0].audioGroup);
  const audio = audioTracks.find(track => track.DEFAULT === 'YES') || audioTracks[0];
  if (!audio) return checked;
  const audioUrl = hlsUrl(audio.URI, primary);
  if (!audioUrl || audioUrl.origin !== primary.origin || denied.has(audioUrl.href)) {
    return {...checked, audioState: '교차 출처·잘못된 주소 또는 이전 접근 거절'};
  }
  const audioResult = await readPublicPlaylist(audioUrl, request, signal);
  if (audioResult.playlist?.type !== 'media') return {...checked, audioState: audioResult.state};
  checked.inspected.push('선택 화질의 기본 오디오 목록');
  checked.encryption = [...new Set([...checked.encryption, ...audioResult.playlist.protection])];
  return checked;
}

if (typeof module !== 'undefined') module.exports = {parseHlsPlaylist, inspectHls, classifyPlaylistUrl};
