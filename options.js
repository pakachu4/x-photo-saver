const folder = document.querySelector('#folder');
const choose = document.querySelector('#choose');
const reset = document.querySelector('#reset');
const feedback = document.querySelector('#feedback');
const check = document.querySelector('#check');
check.onclick = async () => {
  check.disabled = true;
  try {
    const result = await chrome.runtime.sendNativeMessage('com.xphotosaver.video', {action: 'check'});
    feedback.textContent = result?.ready ? '저장 도우미와 FFmpeg 연결 정상' : '저장 도우미가 FFmpeg를 실행하지 못했습니다.';
  } catch {
    feedback.textContent = 'Edge가 저장 도우미에 연결하지 못했습니다.';
  } finally {
    check.disabled = false;
  }
};

function showFolder(saveFolder) {
  folder.textContent = saveFolder || '다운로드\\X-photo';
  reset.disabled = !saveFolder;
}

async function readFolder() {
  const {saveFolder} = await chrome.storage.local.get('saveFolder');
  showFolder(saveFolder);
  choose.disabled = false;
}

choose.onclick = async () => {
  choose.disabled = true;
  reset.disabled = true;
  feedback.textContent = 'Windows 폴더 선택 창에서 위치를 골라 주세요.';
  try {
    const result = await chrome.runtime.sendNativeMessage('com.xphotosaver.video', {action: 'choose-folder'});
    if (result?.error === 'invalid_folder') {
      feedback.textContent = 'Windows 드라이브에서 접근할 수 있는 폴더를 선택해 주세요.';
    } else if (!result || result.error) {
      feedback.textContent = '폴더를 선택하지 못했습니다.';
    } else if (result.folder) {
      await chrome.storage.local.set({saveFolder: result.folder});
      feedback.textContent = '저장 위치를 변경했습니다.';
    } else {
      feedback.textContent = '폴더 선택을 취소했습니다.';
    }
  } catch {
    feedback.textContent = '저장 도우미에 연결하지 못했습니다. 확장을 다시 불러온 뒤 시도해 주세요.';
  } finally {
    await readFolder();
  }
};

reset.onclick = async () => {
  await chrome.storage.local.remove('saveFolder');
  await readFolder();
  feedback.textContent = '기본 저장 위치로 돌아갔습니다.';
};

const rules = document.querySelector('#rules');
const rulesFeedback = document.querySelector('#rules-feedback');
document.querySelector('#save-rules').onclick = async () => {
  try {
    const count = parsePersonRules(rules.value).length;
    await chrome.storage.local.set({personRules: rules.value});
    rulesFeedback.textContent = count ? count + '명의 규칙을 저장했습니다.' : '사람별로 나누지 않도록 저장했습니다.';
  } catch (error) {
    rulesFeedback.textContent = error.message + ' (폴더 이름에 \\ / : * ? " < > | 는 쓸 수 없습니다)';
  }
};
document.querySelector('#default-rules').onclick = () => {
  rules.value = defaultPersonRules;
  rulesFeedback.textContent = '기본 규칙을 넣었습니다. 규칙 저장을 눌러야 적용됩니다.';
};
const sortButton = document.querySelector('#sort-existing');
sortButton.onclick = async () => {
  sortButton.disabled = true;
  rulesFeedback.textContent = '저장 폴더의 파일을 규칙대로 옮기는 중…';
  try {
    const {saveFolder, personRules, useIdols} = await chrome.storage.local.get(['saveFolder', 'personRules', 'useIdols']);
    const result = await chrome.runtime.sendNativeMessage('com.xphotosaver.video',
      {action: 'sort-existing', folder: saveFolder, rules: personRules ?? defaultPersonRules, useIdols: useIdols !== false});
    const messages = {invalid_rules: '저장된 규칙이 올바르지 않습니다.', ENOENT: '저장 폴더가 아직 없습니다.',
      invalid_folder: '저장 폴더에 접근할 수 없습니다.'};
    rulesFeedback.textContent = result?.error ? messages[result.error] || '정리하지 못했습니다.'
      : result.moved ? result.moved + '개 옮김: ' +
        Object.entries(result.folders).map(([name, count]) => name + ' ' + count).join(', ')
      : '규칙에 맞는 파일이 없습니다.';
  } catch {
    rulesFeedback.textContent = '저장 도우미에 연결하지 못했습니다.';
  } finally {
    sortButton.disabled = false;
  }
};
const useIdolsBox = document.querySelector('#use-idols');
useIdolsBox.onchange = () => chrome.storage.local.set({useIdols: useIdolsBox.checked});
const useFacesBox = document.querySelector('#use-faces');
useFacesBox.onchange = () => chrome.storage.local.set({useFaces: useFacesBox.checked});
chrome.storage.local.get(['personRules', 'useIdols', 'useFaces']).then(({personRules, useIdols, useFaces}) => {
  useFacesBox.checked = useFaces !== false;
  rules.value = personRules ?? defaultPersonRules;
  useIdolsBox.checked = useIdols !== false;
});

readFolder().catch(() => {
  feedback.textContent = '저장 설정을 읽을 수 없습니다.';
});
