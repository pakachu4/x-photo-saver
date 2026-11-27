// Run: node naming.test.cjs
const assert = require('node:assert');
const {personFolder, parsePersonRules, validFolderName} = require('./naming.js');

assert.strictEqual(personFolder({text: '오늘 카리나가 너무 예쁘다'}), '카리나');
assert.strictEqual(personFolder({text: '#WINTER 직찍'}), '윈터');
assert.strictEqual(personFolder({text: '르세라핌 채원 무대'}), '김채원');
assert.strictEqual(personFolder({handle: 'karina_daily', text: '사진'}), '카리나');
assert.strictEqual(personFolder({text: '카리나 윈터 투샷'}), '여러명');
assert.strictEqual(personFolder({text: '오늘 날씨 좋다'}), '');
assert.strictEqual(personFolder({handle: 'annarated', text: ''}), '안나');
assert.strictEqual(personFolder({text: '카리나'}, '', false), '');
assert.strictEqual(personFolder({text: 'ningning'}, '닝닝: ningning'), '닝닝');

assert.throws(() => parsePersonRules('../밖: a'));
assert.ok(!validFolderName('CON'));
assert.ok(!validFolderName('끝에점.'));
assert.ok(validFolderName('카리나'));

// Built-in idol list, without user rules.
const idol = text => personFolder({text}, '');
for (const [text, folder] of [
  ['#로제 공항', '로제'], ['rose garden', ''], ['#BLACKPINK rose', '로제'], ['박채영', '로제'],
  ['#지수 직찍', '지수'], ['최지수 리아', '리아'], ['#아일릿 #윤아', '윤아(아일릿)'], ['#윤아', '윤아'],
  ['가을 하늘 예쁘다', ''], ['뭐하니 오늘', ''], ['#NewJeans 하니', '하니'], ['에스파 윈터', '윈터'],
  ["I've been", ''], ['#IVE 레이', '레이'], ['#TWICE 채영', '채영'], ['미나리 먹음', ''], ['jisoo와 제니', '여러명']
]) assert.strictEqual(idol(text), folder, text);
// Names glued inside account names, and posts that only name a group.
const byHandle = (handle, text = '') => personFolder({handle, text}, '');
assert.strictEqual(byHandle('CRIMSONJISOO'), '지수');
assert.strictEqual(byHandle('jihyopaerk'), '지효');
assert.strictEqual(byHandle('roseannepics'), '로제');
assert.strictEqual(byHandle('meovvrated', '오늘 완전 아름답다'), '미야오');
assert.strictEqual(byHandle('fan', 'woah aespa'), '에스파');
assert.strictEqual(byHandle('fan', '#BLACKPINK #aespa'), '여러명');
assert.strictEqual(byHandle('theitzypics'), 'ITZY');
assert.strictEqual(byHandle('BarackObama', 'Ahead of the holiday'), '');
assert.strictEqual(byHandle('joy_x', ''), '', 'short Latin words do not match inside handles');
console.log('ok');

// sortExisting moves only files this extension named, without overwriting.
(async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const {sortExisting} = require('./video-host.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xps-'));
  const files = {
    '@fan_카리나 공항_사진01_2026-11-01_111.jpg': '카리나',
    '@fan_카리나 공항_사진01_2026-11-01_111 (1).jpg': '카리나',
    '@karina_daily_사진02_2026-11-01_112.png': '카리나',
    '@fan_윈터 카리나_영상01_2026-11-01_113.mp4': '여러명',
    'X_오늘 날씨_사진01_114.jpg': null,
    '카리나 다른 파일.jpg': null
  };
  for (const name of Object.keys(files)) fs.writeFileSync(path.join(dir, name), name);
  fs.mkdirSync(path.join(dir, '카리나'));
  fs.writeFileSync(path.join(dir, '카리나', '@fan_카리나 공항_사진01_2026-11-01_111.jpg'), 'old');
  const result = await sortExisting(dir, require('./naming.js').defaultPersonRules);
  assert.deepStrictEqual(result, {moved: 4, folders: {'카리나': 3, '여러명': 1}});
  for (const [name, folder] of Object.entries(files)) {
    assert.strictEqual(fs.existsSync(path.join(dir, name)), !folder, name);
  }
  const karina = fs.readdirSync(path.join(dir, '카리나')).sort();
  assert.strictEqual(karina.length, 4);
  assert.strictEqual(fs.readFileSync(path.join(dir, '카리나', '@fan_카리나 공항_사진01_2026-11-01_111.jpg'), 'utf8'), 'old');
  await assert.rejects(sortExisting(dir, '../x: a'), /invalid_rules/);
  const {moveSavedFiles} = require('./video-host.cjs');
  const fresh = '@fan_무대_사진01_2026-11-02_120.jpg';
  fs.writeFileSync(path.join(dir, fresh), 'new');
  assert.deepStrictEqual(await moveSavedFiles(dir, [fresh, '@fan_없음_사진01_121.jpg'], '안나'), {moved: 1});
  assert.ok(fs.existsSync(path.join(dir, '안나', fresh)));
  await assert.rejects(moveSavedFiles(dir, ['..\@fan_x_사진01_1.jpg'], '안나'), /invalid_request/);
  await assert.rejects(moveSavedFiles(dir, [fresh], '..'), /invalid_request/);
  fs.rmSync(dir, {recursive: true});
  console.log('sort ok');
})();
