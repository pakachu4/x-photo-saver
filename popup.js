const status = document.querySelector('#status');
const save = document.querySelector('#save');
const rescan = document.querySelector('#rescan');
document.querySelector('#settings').onclick = () => chrome.runtime.openOptionsPage();
document.querySelector('#download-manager').onclick = () => chrome.tabs.create({url: chrome.runtime.getURL('manager.html')});
let post;

async function inspectTab() {
  post = undefined;
  save.disabled = true;
  rescan.disabled = true;
  save.textContent = '감지한 파일 저장';
  status.textContent = '현재 게시물 확인 중…';
  try {
    const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
    if (/^https:\/\/av19t\.com\/etc_trn\/\d+(?:\/|[?#]|$)/.test(tab?.url || '')) {
      status.textContent = '본편을 재생한 뒤 아래 진단 버튼을 눌러 주세요.';
      return;
    }
    if (tab?.id == null || !/^https:\/\/(?:www\.)?(?:x|twitter)\.com\//.test(tab.url || '')) {
      const detected = tab?.id != null && /^https:\/\//i.test(tab.url || '') &&
        await showPageDownload(tab).catch(() => false);
      status.textContent = detected ? '이 페이지의 본편 다운로드 링크를 확인했습니다.' : '이 페이지에서 연결된 영상 다운로드 링크를 찾지 못했습니다.';
      return;
    }
    const [execution] = await chrome.scripting.executeScript({
      target: {tabId: tab.id}, func: extractPostMedia
    });
    post = execution?.result;
    if (post?.error) {
      status.textContent = post.error;
      return;
    }
    const photos = post?.media?.filter(item => item.kind === 'photo').length || 0;
    const videos = (post?.media?.length || 0) - photos;
    const counts = [photos && '사진 ' + photos + '장', videos && '영상 ' + videos + '개'].filter(Boolean);
    const videoHint = '영상 주소가 아직 감지되지 않았습니다. 영상을 잠시 재생한 뒤 다시 감지해 보세요.';
    status.textContent = counts.length
      ? counts.join(' · ') + (post.streaming ? ' · ' + videoHint : ' 감지')
      : post?.streaming ? videoHint : '미디어를 찾지 못했습니다. 게시물 본문을 연 뒤 다시 감지해 주세요.';
    save.disabled = !counts.length;
  } catch {
    status.textContent = '이 탭의 미디어를 읽지 못했습니다. 게시물 탭에서 확장을 다시 열어 주세요.';
  } finally {
    rescan.disabled = false;
  }
}

save.onclick = async () => {
  save.disabled = true;
  rescan.disabled = true;
  status.textContent = '파일을 저장하는 중… 스트리밍 영상은 시간이 걸릴 수 있습니다.';
  try {
    const {detail, failed} = await queuePostDownloads(post.id, post.media, post.naming);
    status.textContent = detail;
    if (failed.length) {
      post = {...post, media: failed.map(index => post.media[index])};
      save.textContent = '추가 실패한 파일 다시 시도';
      save.disabled = false;
    }
  } catch (error) {
    status.textContent = error.message;
    save.disabled = false;
  } finally {
    rescan.disabled = false;
  }
};
rescan.onclick = inspectTab;
inspectTab();

async function setupAuto() {
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  if (tab?.id == null || !/^https:\/\/(?:www\.)?(?:x|twitter)\.com\//.test(tab.url || '')) return;
  const section = document.querySelector('#auto');
  const limit = document.querySelector('#auto-limit');
  const toggle = document.querySelector('#auto-toggle');
  const autoStatus = document.querySelector('#auto-status');
  section.hidden = false;
  let running = false;
  const show = state => {
    running = !!state?.running;
    toggle.textContent = running ? '자동 저장 멈춤' : '자동 저장 시작';
    if (running || state?.reason) {
      autoStatus.textContent = (running ? '진행 중' : '끝: ' + state.reason) +
        ' · 저장 ' + state.saved + ' · 건너뜀 ' + state.skipped +
        (state.onlyKnown ? ' · 모르는 사람 ' + state.unknown : '') + (state.ads ? ' · 광고 ' + state.ads : '') +
        ' · 실패 ' + state.failed;
    }
  };
  const send = async message => {
    try {
      show(await chrome.tabs.sendMessage(tab.id, message));
      return true;
    } catch {
      autoStatus.textContent = 'X 탭을 새로고침한 뒤 다시 열어 주세요.';
      toggle.disabled = true;
      return false;
    }
  };
  await send({type: 'auto-status'});
  toggle.onclick = async () => {
    if (running) {
      await send({type: 'auto-stop'});
      return;
    }
    const count = Number(limit.value);
    if (!Number.isInteger(count) || count < 1 || count > 1000) {
      autoStatus.textContent = '1부터 1000 사이의 숫자로 적어 주세요.';
      return;
    }
    const onlyKnown = document.querySelector('#auto-known').checked;
    if (await send({type: 'auto-start', limit: count, onlyKnown})) window.close();
  };
}
setupAuto();
