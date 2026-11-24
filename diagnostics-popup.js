'use strict';

const diagnostics = document.querySelector('#diagnostics');
const diagnose = document.querySelector('#diagnose');
const diagnosticStatus = document.querySelector('#diagnostic-status');
const diagnosticResult = document.querySelector('#diagnostic-result');
const copyDiagnostic = document.querySelector('#copy-diagnostic');
const runDownloadTest = document.querySelector('#run-download-test');
const testConcurrency = document.querySelector('#self-test-concurrency');
const testStatus = document.querySelector('#download-test-status');
const testJobs = document.querySelector('#download-test-jobs');
let diagnosticReportKey;

function showDownloadTest(result) {
  if (!result) return;
  const states = {
    running: '표준 HLS 테스트 진행 중',
    passed: '표준 HLS MP4 검사 통과 · 대상 본편은 별도 검증 필요',
    failed: '표준 HLS MP4 검사 실패',
    disconnected: '저장 도우미 연결 종료 · 검사 실패'
  };
  runDownloadTest.disabled = result.state === 'running';
  testStatus.textContent = states[result.state] || '';
  testJobs.replaceChildren();
  for (const job of result.jobs) {
    const item = document.createElement('li');
    const label = {queued: '대기', running: '진행', retrying: '재시도 대기', done: '검증 완료', failed: '실패'}[job.state];
    const fields = [label, job.progress != null ? job.progress + '%' : '', job.speed ? (job.speed / 1024).toFixed(0) + ' KiB/s' : ''];
    if (job.attempts > 1) fields.push(job.attempts + '회 시도');
    if (job.result) fields.push(job.result.width + '×' + job.result.height + ', ' + job.result.duration.toFixed(2) + '초');
    item.textContent = (job.index + 1) + '번 · ' + fields.filter(Boolean).join(' · ');
    testJobs.append(item);
  }
}

runDownloadTest.onclick = async () => {
  if (!testConcurrency.reportValidity()) return;
  runDownloadTest.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({type: 'start-download-self-test', concurrency: testConcurrency.valueAsNumber});
    if (!result?.started) showDownloadTest({state: 'disconnected', jobs: []});
  } catch {
    showDownloadTest({state: 'disconnected', jobs: []});
  }
};

function hlsRows(hls) {
  if (!hls) return [];
  const rows = [
    ['HLS 감지 근거', hls.evidence?.join(' · ') || '미관측'],
    ['본편과 HLS 요청 연결', hls.source || '미확인'],
    ['공개 재생 목록', hls.state + (hls.count ? ' · 후보 ' + hls.count + '개' : '')]
  ];
  if (hls.accessErrors) rows.push(['기존 요청 접근 제한', hls.accessErrors + '개']);
  if (hls.reasons?.length) rows.push(['요청 조건', hls.reasons.join(' · ')]);
  if (!hls.type) return rows;
  rows.push(['검사한 목록', hls.inspected.join(' · ')]);
  if (hls.variantState) rows.push(['최고 화질 목록', hls.variantState]);
  if (hls.audioState) rows.push(['기본 오디오 목록', hls.audioState]);
  if (hls.variantCount) rows.push(['제공 화질 · 표기 대역폭', hls.variants.map(variant =>
    (variant.width && variant.height ? variant.width + '×' + variant.height : '해상도 미표기') +
    (variant.bandwidth ? ' / ' + (variant.bandwidth / 1000000).toFixed(2) + ' Mbps' : '') +
    (variant.codecs.length ? ' / ' + variant.codecs.join(', ') : '')
  ).join(' · ') + (hls.variantCount > hls.variants.length ? ' · 총 ' + hls.variantCount + '개' : '')]);
  if (hls.type === 'master') rows.push(['오디오 선언',
    hls.audioRenditions + '개 · 별도 재생 목록 ' + hls.externalAudioRenditions + '개']);
  rows.push(
    ['스트림 유형', hls.mode || '미확인'],
    ['목록 길이', hls.duration != null ? hls.duration + '초' : '미확인'],
    ['세그먼트 형식 단서', hls.formats.join(' · ') || '미확인'],
    ['HLS 암호화 선언', hls.encryption.join(', ') || '검사한 목록에서 미관측 · 보호 여부 미확정']
  );
  return rows;
}

function showDiagnostic(resultStatus, rows = [], remember = true) {
  diagnosticStatus.textContent = resultStatus;
  diagnosticResult.replaceChildren();
  for (const [label, value] of rows) {
    const term = document.createElement('dt');
    const data = document.createElement('dd');
    term.textContent = label;
    data.textContent = value;
    diagnosticResult.append(term, data);
  }
  copyDiagnostic.hidden = false;
  if (remember && diagnosticReportKey) {
    chrome.storage.session.set({[diagnosticReportKey]: {resultStatus, rows}}).catch(() => {});
  }
}

async function comparePlayback(tabId, postId, player) {
  if (!/^\d+$/.test(postId || '') || !player.metadataReady || !(player.duration > 0)) return null;
  const key = 'diagnostic-playback-' + tabId;
  const current = {postId, session: player.playbackSession, duration: player.duration,
    width: player.width, height: player.height};
  const storage = chrome.storage.session;
  const previous = (await storage.get(key))[key];
  await storage.set({[key]: current});
  if (!previous) return '이 탭의 첫 재생 표본';
  if (previous.postId !== postId) return '게시물 번호 변경';
  const sizesChanged = previous.width !== current.width || previous.height !== current.height;
  const lengthsChanged = Math.abs(previous.duration - current.duration) > 1;
  const before = previous.width + '×' + previous.height + ' · ' + previous.duration + '초';
  if (lengthsChanged) return before + '에서 길이 변경 · 화질 변경만으로 보기 어려움';
  if (previous.session !== current.session) return before + ' · 플레이어 로드 변경, 원본 동일 여부 미확인';
  return before + (sizesChanged ? ' · 동일 재생 세션에서 해상도 변경' : ' · 동일 재생 세션에서 크기와 길이 유사');
}

async function runDiagnostic(tabId) {
  diagnosticResult.replaceChildren();
  copyDiagnostic.hidden = true;
  diagnose.disabled = true;
  diagnosticStatus.textContent = '본편 재생 상태 확인 중…';
  try {
    const top = await chrome.tabs.sendMessage(tabId, {type: 'diagnose-main-post'}, {frameId: 0});
    if (!top?.identified) {
      showDiagnostic('INSUFFICIENT_EVIDENCE', [['본편', '게시물에서 지정된 본편 플레이어를 확인하지 못했습니다.']]);
      return;
    }
    const rows = [['게시물 내 별도 영상', top.pageVideoCount + '개 · 본편 판정에서 제외']];
    let player;
    try { player = await chrome.tabs.sendMessage(tabId, {type: 'diagnose-main-player'}); }
    catch {}
    if (!player?.playerReady) {
      showDiagnostic('INSUFFICIENT_EVIDENCE', [...rows, ['본편', '플레이어 응답이 없습니다. 페이지를 새로고침하고 본편을 재생한 뒤 다시 진단해 주세요.']]);
      return;
    }
    const duration = player.duration == null ? '미확인' : player.duration + '초';
    const size = player.width && player.height ? player.width + ' × ' + player.height : '미확인';
    const comparison = await comparePlayback(tabId, top.postId, player).catch(() => null);
    rows.push(
      ['본편', player.metadataReady ? size + ' · ' + duration : '재생 전 또는 메타데이터 로드 중'],
      ...(comparison ? [['이전 재생과 비교', comparison]] : []),
      ['미디어 요청·소스 형식', player.formats.join(', ') || '표준 파일 형식 미관측'],
      ['재생 소스', player.source === 'blob' ? 'blob · MSE 가능성, 사용 확정 전' : player.source === 'media-object' ? '미디어 객체 · WebRTC 여부 미확인' : player.source === 'network' ? '네트워크 소스 · 형식 미확인' : player.source === 'unknown' ? '미확인' : player.source],
      ['코덱 선언', player.codecs.join(', ') || '미확인'],
      ['오디오', player.audioObserved ? '트랙 또는 디코딩 관측' : '미확인'],
      ['콘텐츠 보호', player.mediaKeysAttached ? 'EME MediaKeys 연결 확인' : player.encryptedEvent ? 'encrypted 이벤트 관측' : 'EME 신호 미관측 · 보호 여부 미확정'],
      ['WebAssembly', player.wasmObserved ? '로드 또는 플레이어 설정 관측 · 용도 미확인' : '미관측'],
      ['P2P / 서비스 워커', (player.p2pScriptObserved ? 'P2P 스크립트 관측' : 'P2P 스크립트 미관측') + ' · ' + (player.workerObserved ? '표준 형식 후보 요청에 서비스 워커 관측' : '서비스 워커 경유 미확인')],
      ['WebSocket / WebCodecs / 캐시', '이 진단에서 확인할 수 없음'],
      ...hlsRows(player.hls),
      ...(player.duration != null && player.hls?.duration != null
        ? [['재생 길이와 목록 차이', Math.abs(player.duration - player.hls.duration).toFixed(2) + '초']]
        : []),
      ['저장 권한과 실제 파일 검증', player.status === 'PROTECTED_CONTENT'
        ? '보호 신호가 관측됐습니다.'
        : '표준 목록을 읽을 수 있어도 저장 권한과 본편 파일 생성은 별도 검증이 필요합니다.']
    );
    showDiagnostic(player.status, rows);
  } catch {
    showDiagnostic('INSUFFICIENT_EVIDENCE', [['연결', '진단 스크립트 응답이 없습니다. 확장을 새로고침한 후 게시물 탭도 새로고침해 주세요.']]);
  } finally {
    diagnose.disabled = false;
  }
}

copyDiagnostic.onclick = async () => {
  const pairs = [...diagnosticResult.querySelectorAll('dt')].map(label =>
    label.textContent + ' — ' + label.nextElementSibling.textContent);
  const report = [diagnosticStatus.textContent, ...pairs].join('\n');
  try {
    await navigator.clipboard.writeText(report);
    copyDiagnostic.textContent = '복사됨';
  } catch {
    copyDiagnostic.textContent = '복사 실패 · 다시 시도';
  }
};

chrome.tabs.query({active: true, currentWindow: true}).then(([tab]) => {
  if (tab?.id == null || !/^https:\/\/av19t\.com\/etc_trn\/\d+\/?(?:[?#]|$)/.test(tab.url || '')) return;
  diagnostics.hidden = false;
  const postId = /\/etc_trn\/(\d+)/.exec(tab.url)[1];
  diagnosticReportKey = 'diagnostic-report-' + tab.id;
  chrome.storage.session.get(['diagnostic-playback-' + tab.id, diagnosticReportKey]).then(values => {
    const previous = values['diagnostic-playback-' + tab.id];
    const report = values[diagnosticReportKey];
    if (!diagnose.disabled && previous?.postId === postId && report) {
      showDiagnostic(report.resultStatus, report.rows, false);
    }
  }).catch(() => {});
  chrome.storage.session.get('downloadSelfTest').then(values => showDownloadTest(values.downloadSelfTest)).catch(() => {});
  chrome.storage.session.onChanged.addListener(changes => {
    if (changes.downloadSelfTest) showDownloadTest(changes.downloadSelfTest.newValue);
  });
  diagnose.onclick = () => {
    copyDiagnostic.textContent = '진단 결과 복사';
    runDiagnostic(tab.id);
  };
}).catch(() => {});
