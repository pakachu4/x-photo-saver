'use strict';
const detectedSection = document.querySelector('#page-download');
const detectedSave = document.querySelector('#page-download-save');
const detectedPermission = document.querySelector('#page-download-permission');
const detectedStatus = document.querySelector('#page-download-status');

async function showPageDownload(tab) {
  const [response] = await chrome.scripting.executeScript({target: {tabId: tab.id}, func: detectPageDownload});
  const item = response?.result;
  if (!item) return false;
  detectedSection.hidden = false;
  detectedPermission.onchange = () => { detectedSave.disabled = !detectedPermission.checked; };
  detectedSave.onclick = async () => {
    if (!detectedPermission.checked) return;
    detectedSave.disabled = true;
    try {
      const [current] = await chrome.scripting.executeScript({target: {tabId: tab.id}, func: detectPageDownload});
      if (current?.result?.url !== item.url) {
        detectedStatus.textContent = '영상 또는 페이지가 바뀌었습니다. 팝업을 다시 열어 주세요.';
        return;
      }
      const result = await chrome.runtime.sendMessage({
        type: 'public-detected-add',
        payload: {url: item.url, name: item.name, quality: null, authorized: true}
      });
      if (result?.error === 'duplicate_download') {
        detectedStatus.textContent = '이미 다운로드 목록에 있습니다.';
      } else if (!result || result.error) {
        throw new Error('enqueue_failed');
      } else {
        detectedStatus.textContent = '다운로드 대기열에 추가했습니다.';
      }
    } catch {
      detectedStatus.textContent = '저장 도우미 연결 또는 주소 확인에 실패했습니다.';
      detectedSave.disabled = false;
    }
  };
  return true;
}
