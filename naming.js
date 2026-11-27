function mediaBasename(id, item, post = {}) {
  const handle = typeof post?.handle === 'string' && /^[a-z0-9_]{1,32}$/i.test(post.handle)
    ? '@' + post.handle : 'X';
  const excerpt = typeof post?.text === 'string' ? Array.from(post.text.slice(0, 512).normalize('NFC')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()).slice(0, 32).join('').replace(/[. ]+$/, '') : '';
  const date = typeof post?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(post.date) ? post.date : '';
  const type = item.kind === 'photo' ? '사진' : '영상';
  const number = String(item.index).padStart(2, '0');
  return [handle, excerpt, type + number, date, id].filter(Boolean).join('_');
}

const defaultPersonRules = '카리나: karina, 유지민\n윈터: winter, 김민정\n김채원: chaewon, 채원\n안나: anna';
const multiplePeopleFolder = '여러명';

function validFolderName(name) {
  return typeof name === 'string' && /^[^<>:"/\\|?*\u0000-\u001f]{1,64}$/.test(name) &&
    !/[. ]$/.test(name) && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name);
}

// Each line is "folder: word, word". The folder name itself also counts as a word.
function parsePersonRules(text) {
  return String(text ?? '').split(/\r?\n/).flatMap(line => {
    const [folder, words = ''] = line.split(/:(.*)/s).map(part => part.trim());
    if (!folder) return [];
    if (!validFolderName(folder)) throw new Error('잘못된 폴더 이름: ' + folder);
    return [{folder, words: [folder, ...words.split(',')].map(word => word.trim().toLowerCase()).filter(Boolean)}];
  });
}

const idolList = typeof idolGroups !== 'undefined' ? idolGroups : require('./idols.js');
// A "!" word that is another member's plain word (윤아) is left to that member without group context.
const strongWords = new Set(idolList.flatMap(entry => entry.members.flat()).filter(word => !word.startsWith('!')));

function hasWord(haystack, word) {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const left = /^[a-z0-9]/.test(word) ? '(?<![a-z0-9])' : '';
  const right = /[a-z0-9]$/.test(word) ? '(?![a-z0-9])' : '';
  return new RegExp(left + escaped + right).test(haystack);
}

function hasTag(haystack, word) {
  return new RegExp('#' + word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\p{L}\\p{N}_])', 'u').test(haystack);
}

// Members of groups the post names are checked first, with every word, and their matched words
// are not reused for other groups. A match on a shorter word inside a longer matched word of
// another member (채영 inside 박채영) is dropped. Account names glue words together
// (crimsonjisoo, meovvrated), so Latin words of 4+ letters also count anywhere inside the handle.
// A post that names a group but none of its members goes to that group's folder (several groups: 여러명).
function idolFolders(text, handle = '') {
  const inHandle = word => word.length >= 4 && /^[a-z0-9]/.test(word) && handle.includes(word);
  const named = word => hasWord(text, word) || inHandle(word);
  const mentioned = new Set(idolList.filter(entry => entry.group.some(named)));
  const matches = [];
  const claimed = new Set();
  for (const pass of [true, false]) {
    for (const entry of idolList) {
      if (mentioned.has(entry) !== pass) continue;
      for (const member of entry.members) {
        const folder = member[0].replace(/^!/, '');
        for (const raw of member) {
          const word = raw.replace(/^!/, '');
          const found = pass ? named(word)
            : !claimed.has(word) && (inHandle(word) || (raw.startsWith('!')
              ? !strongWords.has(word) && hasTag(text, word) : hasWord(text, word)));
          if (found) matches.push({folder, word});
          if (found && pass) claimed.add(word);
        }
      }
    }
  }
  const folders = matches.filter(match => !matches.some(other =>
    other.folder !== match.folder && other.word.length > match.word.length && other.word.includes(match.word)
  )).map(match => match.folder);
  const groups = [...mentioned].filter(entry => entry.group.length);
  return folders.length ? folders : groups.map(entry => entry.name || entry.group[0]);
}

function personFolder(post, rulesText = defaultPersonRules, useIdols = true) {
  const handle = String(post?.handle || '').toLowerCase();
  const text = String(post?.text || '').normalize('NFC').toLowerCase();
  const haystack = handle + ' ' + text;
  const folders = new Set(parsePersonRules(rulesText)
    .filter(rule => rule.words.some(word => haystack.includes(word))).map(rule => rule.folder));
  if (useIdols) idolFolders(text, handle).forEach(folder => folders.add(folder));
  return folders.size > 1 ? multiplePeopleFolder : [...folders][0] || '';
}

if (typeof module !== 'undefined') {
  module.exports = {mediaBasename, defaultPersonRules, validFolderName, parsePersonRules, personFolder, multiplePeopleFolder};
}
