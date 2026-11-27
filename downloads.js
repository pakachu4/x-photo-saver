if (typeof importScripts === 'function') importScripts('idols.js', 'naming.js', 'manager-background.js');

async function queuePostDownloads(id, media, post, onlyKnown = false) {
  if (typeof id !== 'string' || !/^\d{1,24}$/.test(id) || !Array.isArray(media) || !media.length || media.length > 8) {
    throw new Error('저장할 파일 목록이 올바르지 않음');
  }
  let saveFolder, personRules, useIdols, useFaces;
  try {
    ({saveFolder, personRules, useIdols, useFaces} =
      await chrome.storage.local.get(['saveFolder', 'personRules', 'useIdols', 'useFaces']));
  } catch { throw new Error('저장 폴더 설정을 읽지 못함'); }
  const faces = useFaces !== false;
  let subfolder, byAccount;
  try {
    const rules = personRules ?? defaultPersonRules;
    subfolder = personFolder(post, rules, useIdols !== false);
    byAccount = useIdols !== false || parsePersonRules(rules).length > 0;
  } catch { throw new Error('사람별 폴더 규칙이 올바르지 않음'); }

  const results = await Promise.allSettled(media.map(async item => {
    let url;
    try { url = new URL(item?.url); }
    catch { throw new Error('미디어 주소를 읽지 못함'); }
    const isPhoto = item.kind === 'photo' && url.origin === 'https://pbs.twimg.com' &&
      /^\/media\/[\w-]+$/.test(url.pathname) && url.searchParams.get('name') === 'orig' &&
      /^(jpg|png|webp|gif)$/.test(item.extension);
    const isVideo = item.kind === 'video' && url.origin === 'https://video.twimg.com' &&
      /\.mp4$/i.test(url.pathname) && item.extension === 'mp4';
    const isHls = item.kind === 'hls' && url.origin === 'https://video.twimg.com' &&
      /^\/(?:ext_tw_video|amplify_video|tweet_video)\/[\w-]+\/.*\.m3u8$/i.test(url.pathname) &&
      item.extension === 'mp4';
    if ((!isPhoto && !isVideo && !isHls) || !Number.isInteger(item.index) || item.index < 1 || item.index > 4) {
      throw new Error('지원하지 않는 미디어 주소');
    }
    let result;
    try {
      result = await chrome.runtime.sendNativeMessage('com.xphotosaver.video', {
        id, index: item.index, url: url.href, kind: item.kind, extension: item.extension, folder: saveFolder, subfolder, byAccount,
        // With face sorting on, an unnamed post is saved first so its faces can be checked.
        onlyKnown: onlyKnown === true && !faces, post
      });
    } catch { throw new Error('저장 도우미 연결 실패'); }
    if (!result?.saved) {
      if (result?.error === 'unknown_person') throw Object.assign(new Error('사람을 알 수 없어 건너뜀'), {unknown: true});
      const messages = {
        protected_playlist: '보호된 영상', cdn_error: '미디어 서버 오류',
        invalid_folder: '저장 폴더에 접근할 수 없음', EACCES: '저장 폴더 쓰기 권한 없음',
        EPERM: '저장 폴더 쓰기 권한 없음', ENOSPC: '저장 공간 부족',
        conversion_failed: 'FFmpeg가 MP4를 만들지 못함', ENOENT: 'FFmpeg를 찾지 못함',
        unsupported_address: '지원하지 않는 스트리밍 주소', invalid_playlist: '스트리밍 목록 형식 오류',
        ABORT_ERR: '영상 저장 시간 초과'
      };
      throw new Error(messages[result?.error] || '파일 저장 실패');
    }
    return result;
  }));
  // With no name in the post, the helper may still pick a folder from the account's earlier posts.
  subfolder ||= results.find(result => result.status === 'fulfilled' && result.value.subfolder)?.value.subfolder || '';
  // "Only known people": the helper refused every file because nobody could be identified.
  if (results.every(result => result.status === 'rejected' && result.reason?.unknown)) {
    return {saved: 0, failed: [], skipped: true, detail: '사람을 알 수 없어 건너뜀', subfolder: '', names: []};
  }
  const failed = results.flatMap((result, index) => result.status === 'rejected' ? [index] : []);
  const saved = media.length - failed.length;
  const reason = results.find(result => result.status === 'rejected')?.reason?.message;
  const names = results.flatMap(result => result.status === 'fulfilled' ? [result.value.name] : []);
  let byFace = false;
  if (!subfolder && names.length && faces) {
    try {
      const sorted = await chrome.runtime.sendNativeMessage('com.xphotosaver.video',
        {action: 'face-sort', folder: saveFolder, names});
      if (sorted?.subfolder) [subfolder, byFace] = [sorted.subfolder, true];
    } catch {}
  }
  if (!subfolder && names.length && onlyKnown === true && faces) {
    try {
      await chrome.runtime.sendNativeMessage('com.xphotosaver.video', {action: 'discard-saved', folder: saveFolder, names});
      return {saved: 0, failed: [], skipped: true, detail: '사람을 알 수 없어 건너뜀', subfolder: '', names: []};
    } catch {}
  }
  const detail = [saved && saved + '개 저장 완료' + (subfolder ? ' (' + subfolder + ' 폴더' + (byFace ? ' · 얼굴' : '') + ')' : ''),
    failed.length && (reason || '저장 실패') + ' (' + failed.length + '개)'].filter(Boolean).join(' · ');
  return {saved, failed, detail, subfolder, names};
}

async function addPerson(name, names) {
  if (!validFolderName(name)) throw new Error('폴더 이름으로 쓸 수 없는 해시태그');
  const {saveFolder, personRules} = await chrome.storage.local.get(['saveFolder', 'personRules']);
  const rules = personRules ?? defaultPersonRules;
  if (!parsePersonRules(rules).some(rule => rule.folder === name)) {
    await chrome.storage.local.set({personRules: (rules.trim() ? rules.trimEnd() + '\n' : '') + name + ':'});
  }
  let result;
  try {
    result = await chrome.runtime.sendNativeMessage('com.xphotosaver.video',
      {action: 'move-saved', folder: saveFolder, subfolder: name, names});
  } catch { throw new Error('저장 도우미 연결 실패'); }
  if (result?.error) throw new Error('규칙은 추가했지만 파일을 옮기지 못함');
  return {detail: name + ' 규칙 추가 · ' + result.moved + '개 옮김'};
}

async function listSavedIds() {
  const {saveFolder} = await chrome.storage.local.get('saveFolder');
  let result;
  try {
    result = await chrome.runtime.sendNativeMessage('com.xphotosaver.video', {action: 'list-saved-ids', folder: saveFolder});
  } catch { throw new Error('저장 도우미 연결 실패'); }
  if (!Array.isArray(result?.ids)) throw new Error('받은 파일 목록을 읽지 못함');
  return {ids: result.ids};
}

if (typeof document === 'undefined') {
  let selfTestPort;
  chrome.tabs.onRemoved.addListener(tabId => {
    chrome.storage.session.remove(['diagnostic-playback-' + tabId, 'diagnostic-report-' + tabId]).catch(() => {});
  });
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== 'start-download-self-test' ||
        sender.url !== chrome.runtime.getURL('popup.html')) return;
    const {concurrency} = message;
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) {
      respond({started: false});
      return;
    }
    if (selfTestPort) {
      respond({started: true});
      return;
    }
    let finished = false;
    let writes = Promise.resolve();
    const update = value => {
      writes = writes.then(() => chrome.storage.session.set({downloadSelfTest: value})).catch(() => {});
    };
    try {
      const port = chrome.runtime.connectNative('com.xphotosaver.video');
      selfTestPort = port;
      update({state: 'running', jobs: []});
      port.onMessage.addListener(event => {
        if (event?.event === 'self-test-progress') {
          update({state: 'running', jobs: event.jobs});
        } else {
          finished = true;
          update({state: event?.verified ? 'passed' : 'failed', jobs: event?.jobs || []});
        }
      });
      port.onDisconnect.addListener(() => {
        if (chrome.runtime.lastError || !finished) {
          if (!finished) update({state: 'disconnected', jobs: []});
        }
        if (selfTestPort === port) selfTestPort = undefined;
      });
      port.postMessage({action: 'download-self-test', concurrency});
      respond({started: true});
    } catch {
      selfTestPort?.disconnect();
      selfTestPort = undefined;
      respond({started: false});
    }
  });
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (!['save-post-media', 'add-person', 'list-saved-ids'].includes(message?.type) || !sender.tab ||
        sender.frameId !== 0 || !/^https:\/\/(?:www\.)?(?:x|twitter)\.com\//.test(sender.url || '')) return;
    (message.type === 'add-person' ? addPerson(message.name, message.names)
      : message.type === 'list-saved-ids' ? listSavedIds()
      : queuePostDownloads(message.id, message.media, message.post, message.onlyKnown)).then(respond, error => respond({
      error: true,
      detail: error.message
    }));
    return true;
  });
  chrome.storage.local.setAccessLevel?.({accessLevel: 'TRUSTED_CONTEXTS'})?.catch(() => {});
}
