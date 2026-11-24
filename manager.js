'use strict';
const form = document.querySelector('#add-job');
const url = document.querySelector('#url');
const fileName = document.querySelector('#name');
const authorized = document.querySelector('#authorized');
const quality = document.querySelector('#quality');
const concurrency = document.querySelector('#concurrency');
const feedback = document.querySelector('#feedback');
const jobs = document.querySelector('#jobs');
const empty = document.querySelector('#empty');

const errors = {
  unsupported_public_url: '인증정보나 쿼리가 없는 공개 HTTPS 주소를 사용해 주세요.',
  unsupported_format: 'MP4 또는 표준 HLS 재생 목록 주소를 입력해 주세요.',
  protected_playlist: '암호화된 재생 목록입니다.',
  access_restricted: '서버가 미디어 접근을 거절했습니다.',
  cross_origin_media: '재생 목록과 미디어가 서로 다른 서버에 있습니다.',
  non_public_address: '공개 네트워크에서 접근할 수 있는 주소가 필요합니다.',
  duplicate_download: '같은 주소와 화질이 이미 대기열에 있습니다.',
  manager_disconnected: '저장 도우미 연결이 끊겼습니다.',
  queue_in_use: '이 Edge 프로필의 이전 저장 도우미가 아직 종료 중입니다. 잠시 뒤 관리자를 다시 열어 주세요.',
  queue_corrupt: '저장된 대기열을 읽지 못했습니다.',
  queue_checkpoint_failed: '대기열 변경 사항을 디스크에 기록하지 못했습니다.',
  invalid_concurrency: '동시 다운로드는 1~8개로 설정해 주세요.',
  integrity_mismatch: 'MP4의 길이·형식·트랙 검증에 실패했습니다.',
  source_changed: '재생 목록이 바뀌었습니다. 주소와 화질을 다시 확인해 주세요.',
  vod_required: '다운로드하려면 종료된 표준 HLS 목록이 필요합니다.',
  invalid_resume_response: '서버가 이어받기 요청에 유효한 응답을 보내지 않았습니다.'
};
const states = {
  queued: '대기', running: '다운로드 중', pausing: '일시정지 중', paused: '일시정지',
  canceling: '취소 중', canceled: '취소됨', done: '저장 및 검증 완료', failed: '실패',
  interrupted: '연결 종료', 'retry-wait': '자동 재시도 대기', 'checkpoint-pending': '대기열 기록 확인 필요'
};

async function command(payload) {
  const result = await chrome.runtime.sendMessage({type: 'public-download-command', payload});
  if (!result || result.error) throw new Error(result?.error || 'manager_disconnected');
  return result.value;
}

function showError(error) {
  feedback.textContent = errors[error.message] || '처리 실패 (' + error.message + ')';
}

function render(queue) {
  if (!queue) return;
  if (queue.concurrency && document.activeElement !== concurrency) concurrency.value = queue.concurrency;
  const focusedAction = document.activeElement?.dataset.action;
  const focusedJob = document.activeElement?.dataset.job;
  const rows = [];
  for (const job of queue.jobs) {
    const row = document.createElement('article');
    row.className = 'job';
    const header = document.createElement('header');
    const title = document.createElement('h3');
    const state = document.createElement('span');
    title.textContent = job.name;
    state.textContent = job.state === 'running' && job.phase === 'merging' ? 'MP4 병합 중'
      : job.state === 'running' && job.phase === 'verifying' ? '파일 무결성 검사 중' : states[job.state];
    header.append(title, state);
    row.append(header);
    const metrics = document.createElement('p');
    const detail = [];
    if (job.percent != null) detail.push(job.percent + '%');
    if (job.speed > 0) detail.push((job.speed / 1024 / 1024).toFixed(2) + ' MiB/s');
    if (job.eta > 0 && job.phase === 'downloading') detail.push('약 ' + job.eta + '초 남음');
    if (job.attempts > 1) detail.push(job.attempts + '회 시도');
    if (job.result) detail.push(job.result.width + '×' + job.result.height, job.result.duration.toFixed(2) + '초',
      [job.result.video, job.result.audio].filter(Boolean).join(' / '), job.result.name, 'SHA-256 ' + job.result.sha256);
    if (job.error) detail.push(errors[job.error] || job.error);
    metrics.textContent = detail.join(' · ');
    if (detail.length) row.append(metrics);
    if (job.percent != null || job.state === 'running') {
      const progress = document.createElement('progress');
      progress.max = 100;
      if (job.percent != null) progress.value = job.percent;
      progress.setAttribute('aria-label', '다운로드 진행률');
      row.append(progress);
    }
    const buttons = document.createElement('div');
    buttons.className = 'actions';
    const actions = [];
    if (['queued', 'running', 'retry-wait'].includes(job.state)) actions.push(['pause', '일시정지']);
    if (job.state === 'paused') actions.push(['resume', '재개']);
    if (job.state === 'checkpoint-pending') actions.push(['retry-checkpoint', '기록 다시 저장']);
    if (['queued', 'running', 'paused', 'pausing', 'retry-wait'].includes(job.state)) actions.push(['cancel', '취소']);
    for (const [operation, label] of actions) {
      const button = document.createElement('button');
      button.textContent = label;
      button.dataset.action = operation;
      button.dataset.job = job.id;
      button.onclick = () => command({command: operation, id: job.id}).catch(showError);
      buttons.append(button);
    }
    if (actions.length) row.append(buttons);
    rows.push(row);
  }
  jobs.replaceChildren(...rows);
  if (focusedAction && focusedJob) {
    [...jobs.querySelectorAll('button')].find(button => button.dataset.action === focusedAction &&
      button.dataset.job === focusedJob)?.focus({preventScroll: true});
  }
  empty.hidden = rows.length > 0;
}

url.oninput = () => quality.replaceChildren(new Option('최고 화질', ''));
document.querySelector('#probe').onclick = async event => {
  if (!url.reportValidity() || !authorized.reportValidity()) return;
  const button = event.currentTarget;
  const target = url.value;
  button.disabled = true;
  feedback.textContent = '화질 확인 중…';
  try {
    const info = await command({command: 'probe', url: target, authorized: true});
    if (target !== url.value) return;
    const labels = info.variants.map(item => new Option((item.width ? item.width + '×' + item.height : '변형 ' + (item.id + 1)) +
      (item.bandwidth ? ' · ' + (item.bandwidth / 1e6).toFixed(2) + ' Mbps' : ''), item.id));
    quality.replaceChildren(new Option('최고 화질', ''), ...labels);
    feedback.textContent = labels.length ? '화질을 선택할 수 있습니다.' : '단일 화질입니다.';
  } catch (error) { showError(error); }
  finally { button.disabled = false; }
};

form.onsubmit = async event => {
  event.preventDefault();
  const submit = event.submitter;
  submit.disabled = true;
  try {
    await command({command: 'add', url: url.value, name: fileName.value,
      authorized: authorized.checked, quality: quality.value === '' ? null : Number(quality.value)});
    form.reset();
    url.oninput();
    feedback.textContent = '대기열에 추가했습니다.';
  } catch (error) { showError(error); }
  finally { submit.disabled = false; }
};

concurrency.onchange = () => {
  if (concurrency.reportValidity()) command({command: 'concurrency', value: concurrency.valueAsNumber}).catch(showError);
};
document.querySelector('#folder').onclick = () => chrome.runtime.openOptionsPage();
function showFolder() {
  chrome.storage.local.get('saveFolder').then(({saveFolder}) => {
    document.querySelector('#folder-path').textContent = '저장 위치 · ' + (saveFolder || '다운로드\\X-photo');
  }).catch(showError);
}
chrome.storage.session.onChanged.addListener(changes => render(changes.publicDownloadQueue?.newValue));
chrome.storage.local.onChanged.addListener(changes => { if (changes.saveFolder) showFolder(); });
showFolder();
chrome.storage.session.get('publicDownloadQueue').then(({publicDownloadQueue}) => render(publicDownloadQueue)).catch(showError);
command({command: 'state'}).catch(showError);
