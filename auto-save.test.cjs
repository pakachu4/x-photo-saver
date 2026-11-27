'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {listSavedIds} = require('./video-host.cjs');

test('saved post ids come from the folder and one level of person folders only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xps-ids-'));
  fs.mkdirSync(path.join(dir, '카리나', 'deeper'), {recursive: true});
  fs.writeFileSync(path.join(dir, '@a_글_사진01_2026-11-01_101.jpg'), '');
  fs.writeFileSync(path.join(dir, '@a_글_사진01_2026-11-01_101 (1).jpg'), '');
  fs.writeFileSync(path.join(dir, '카리나', '@b_영상01_102.mp4'), '');
  fs.writeFileSync(path.join(dir, '카리나', 'deeper', '@c_사진01_103.jpg'), '');
  fs.writeFileSync(path.join(dir, '다른 파일 104.jpg'), '');
  assert.deepEqual((await listSavedIds(dir)).ids.sort(), ['101', '102']);
  assert.deepEqual((await listSavedIds(path.join(dir, 'missing'))).ids, []);
  fs.rmSync(dir, {recursive: true});
});

// A minimal X page: articles with a permalink <time>, media, and a viewport position.
function fakePage(posts) {
  const article = ({id, media, ad}) => {
    const link = {pathname: '/fan/status/' + id, origin: 'https://x.com', parentElement: {closest: () => null}};
    const self = {
      id, media, isConnected: true,
      querySelectorAll: selector => selector === 'time' ? [{closest: s => s === 'a[href]' ? link : self}]
        : selector === 'span' && ad ? [{textContent: ' 광고 ', closest: () => null}] : [],
      closest: () => null,
      querySelector: () => media ? {} : null,
      getBoundingClientRect: () => ({bottom: 100}),
      scrollIntoView() {}, append() {}
    };
    return self;
  };
  return posts.map(article);
}

test('auto mode saves new posts once, skips saved ones, and stops when nothing new appears', async () => {
  const articles = fakePage([{id: '1', media: true}, {id: '2', media: true}, {id: '3', media: false}, {id: '4', media: true}]);
  const sent = [];
  let listener;
  const context = vm.createContext({
    location: {pathname: '/fan', origin: 'https://x.com'}, innerHeight: 800, Math, Promise, Set, Date, Array, Number,
    setTimeout: fn => setImmediate(fn), requestAnimationFrame: () => 0,
    PerformanceObserver: class { observe() {} }, MutationObserver: class { observe() {} },
    window: {scrollBy() {}},
    document: {
      body: {append() {}},
      querySelectorAll: () => articles,
      createElement: () => ({setAttribute() {}, addEventListener() {}, append() {}, after() {}, remove() {}})
    },
    extractPostMedia: id => ({id, streaming: false, naming: {}, media: [{index: 1, kind: 'photo'}]}),
    chrome: {runtime: {
      id: 'ext',
      onMessage: {addListener: fn => { listener = fn; }},
      sendMessage: async message => {
        sent.push(message);
        if (message.type === 'list-saved-ids') return {ids: ['2']};
        return {saved: 1, failed: []};
      }
    }}
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'timeline.js'), 'utf8'), context);
  let state;
  listener({type: 'auto-start', limit: 10}, {id: 'ext'}, value => { state = value; });
  assert.equal(state.running, true);
  for (let i = 0; i < 200 && state.running; i++) {
    await new Promise(resolve => setImmediate(resolve));
    listener({type: 'auto-status'}, {id: 'ext'}, value => { state = value; });
  }
  assert.deepEqual(sent.filter(m => m.type === 'save-post-media').map(m => m.id), ['1', '4']);
  assert.deepEqual({saved: state.saved, skipped: state.skipped, failed: state.failed, running: state.running},
    {saved: 2, skipped: 1, failed: 0, running: false});
  assert.equal(state.reason, '더 나오는 게시물 없음');
});

test('auto mode stops at the requested count and ignores messages from web pages', async () => {
  const articles = fakePage([{id: '1', media: true}, {id: '2', media: true}]);
  let listener;
  const saves = [];
  const context = vm.createContext({
    location: {pathname: '/fan', origin: 'https://x.com'}, innerHeight: 800, Math, Promise, Set, Date, Array, Number,
    setTimeout: fn => setImmediate(fn), requestAnimationFrame: () => 0,
    PerformanceObserver: class { observe() {} }, MutationObserver: class { observe() {} },
    window: {scrollBy() {}},
    document: {body: {append() {}}, querySelectorAll: () => articles,
      createElement: () => ({setAttribute() {}, addEventListener() {}, append() {}, after() {}, remove() {}})},
    extractPostMedia: id => ({id, streaming: false, naming: {}, media: [{index: 1, kind: 'photo'}]}),
    chrome: {runtime: {id: 'ext', onMessage: {addListener: fn => { listener = fn; }},
      sendMessage: async message => message.type === 'list-saved-ids' ? {ids: []} : (saves.push(message.id), {saved: 1, failed: []})}}
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'timeline.js'), 'utf8'), context);
  assert.equal(listener({type: 'auto-start', limit: 1}, {id: 'ext', tab: {id: 9}}, () => {}), undefined);
  let state;
  listener({type: 'auto-start', limit: 1}, {id: 'ext'}, value => { state = value; });
  for (let i = 0; i < 100 && state.running; i++) {
    await new Promise(resolve => setImmediate(resolve));
    listener({type: 'auto-status'}, {id: 'ext'}, value => { state = value; });
  }
  assert.deepEqual(saves, ['1']);
  assert.equal(state.reason, '1개 채움');
});

test('a post with no name goes to the folder most of its account\'s posts went to', async () => {
  const {accountFolder, sortExisting, scanSaved} = require('./video-host.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xps-account-'));
  const put = (folder, name) => {
    fs.mkdirSync(path.join(dir, folder), {recursive: true});
    fs.writeFileSync(path.join(dir, folder, name), '');
  };
  put('지수', '@JIS00YAAA___JISOO_사진01_2026-11-24_201.jpg');
  put('지수', '@JIS00YAAA___JISOO_사진02_2026-11-24_201.jpg');
  put('지수', '@JIS00YAAA___#jisoo_사진01_2026-11-22_202.jpg');
  put('지수', '@onepost_지수_사진01_301.jpg');
  put('카리나', '@mixed_카리나_사진01_401.jpg');
  put('카리나', '@mixed_카리나_사진01_402.jpg');
  put('윈터', '@mixed_윈터_사진01_403.jpg');
  put('여러명', '@group_사진01_501.jpg');
  put('여러명', '@group_사진01_502.jpg');
  put('', '@JIS00YAAA___사진01_2026-11-25_203.jpg');
  put('', '@onepost_사진01_302.jpg');

  const files = await scanSaved(dir);
  assert.equal(accountFolder(files, 'jis00yaaa'), '지수', 'two posts, all in one folder, case-insensitive');
  assert.equal(accountFolder(files, 'onepost'), '', 'one post is not enough');
  assert.equal(accountFolder(files, 'mixed'), '', '2 of 3 posts is under 80%');
  assert.equal(accountFolder(files, 'group'), '', '여러명 does not count');

  const result = await sortExisting(dir, '', false);
  assert.deepEqual(result, {moved: 1, folders: {'지수': 1}});
  assert.ok(fs.existsSync(path.join(dir, '지수', '@JIS00YAAA___사진01_2026-11-25_203.jpg')));
  assert.ok(fs.existsSync(path.join(dir, '@onepost_사진01_302.jpg')));
  fs.rmSync(dir, {recursive: true});
});

test('the post button says already saved, and saves again only on a second click', async () => {
  const [article] = fakePage([{id: '7', media: true}]);
  const buttons = [];
  const saves = [];
  const context = vm.createContext({
    location: {pathname: '/fan', origin: 'https://x.com'}, Math, Promise, Set, Date, Array, Number,
    setTimeout: fn => setImmediate(fn), requestAnimationFrame: () => 0,
    PerformanceObserver: class { observe() {} }, MutationObserver: class { observe() {} },
    window: {scrollBy() {}},
    document: {body: {append() {}}, querySelectorAll: () => [article],
      createElement: () => {
        const element = {listeners: {}, setAttribute() {}, append() {}, after() {}, remove() {},
          addEventListener(type, fn) { this.listeners[type] = fn; }};
        buttons.push(element);
        return element;
      }},
    extractPostMedia: id => ({id, streaming: false, naming: {}, media: [{index: 1, kind: 'photo'}]}),
    chrome: {runtime: {id: 'ext', onMessage: {addListener() {}},
      sendMessage: async message => message.type === 'list-saved-ids' ? {ids: ['7']}
        : (saves.push(message.id), {saved: 1, failed: [], subfolder: '지수', names: []})}}
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'timeline.js'), 'utf8'), context);
  const button = buttons[0];
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(button.textContent, '이미 받음');
  const click = async () => {
    button.listeners.click({isTrusted: true, preventDefault() {}, stopPropagation() {}});
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  };
  await click();
  assert.deepEqual(saves, []);
  assert.match(button.textContent, /한 번 더 누르면 다시 저장/);
  await click();
  assert.deepEqual(saves, ['7']);
});

test('with only known people, unidentified posts are counted and not saved', async () => {
  const articles = fakePage([{id: '1', media: true}, {id: '2', media: true}]);
  let listener;
  const sent = [];
  const context = vm.createContext({
    location: {pathname: '/home', origin: 'https://x.com'}, innerHeight: 800, Math, Promise, Set, Date, Array, Number,
    setTimeout: fn => setImmediate(fn), requestAnimationFrame: () => 0,
    PerformanceObserver: class { observe() {} }, MutationObserver: class { observe() {} },
    window: {scrollBy() {}},
    document: {body: {append() {}}, querySelectorAll: () => articles,
      createElement: () => ({setAttribute() {}, addEventListener() {}, append() {}, after() {}, remove() {}})},
    extractPostMedia: id => ({id, streaming: false, naming: {}, media: [{index: 1, kind: 'photo'}]}),
    chrome: {runtime: {id: 'ext', onMessage: {addListener: fn => { listener = fn; }},
      sendMessage: async message => {
        if (message.type === 'list-saved-ids') return {ids: []};
        sent.push(message);
        return message.id === '1' ? {saved: 0, failed: [], skipped: true} : {saved: 1, failed: []};
      }}}
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'timeline.js'), 'utf8'), context);
  let state;
  listener({type: 'auto-start', limit: 10, onlyKnown: true}, {id: 'ext'}, value => { state = value; });
  for (let i = 0; i < 200 && state.running; i++) {
    await new Promise(resolve => setImmediate(resolve));
    listener({type: 'auto-status'}, {id: 'ext'}, value => { state = value; });
  }
  assert.ok(sent.every(message => message.onlyKnown === true));
  assert.deepEqual({saved: state.saved, unknown: state.unknown, failed: state.failed}, {saved: 1, unknown: 1, failed: 0});
});

test('auto mode skips promoted posts without saving them', async () => {
  const articles = fakePage([{id: '1', media: true, ad: true}, {id: '2', media: true}]);
  let listener;
  const saves = [];
  const context = vm.createContext({
    location: {pathname: '/home', origin: 'https://x.com'}, innerHeight: 800, Math, Promise, Set, Date, Array, Number,
    setTimeout: fn => setImmediate(fn), requestAnimationFrame: () => 0,
    PerformanceObserver: class { observe() {} }, MutationObserver: class { observe() {} },
    window: {scrollBy() {}},
    document: {body: {append() {}}, querySelectorAll: () => articles,
      createElement: () => ({setAttribute() {}, addEventListener() {}, append() {}, after() {}, remove() {}})},
    extractPostMedia: id => ({id, streaming: false, naming: {}, media: [{index: 1, kind: 'photo'}]}),
    chrome: {runtime: {id: 'ext', onMessage: {addListener: fn => { listener = fn; }},
      sendMessage: async message => message.type === 'list-saved-ids' ? {ids: []} : (saves.push(message.id), {saved: 1, failed: []})}}
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'timeline.js'), 'utf8'), context);
  let state;
  listener({type: 'auto-start', limit: 10}, {id: 'ext'}, value => { state = value; });
  for (let i = 0; i < 200 && state.running; i++) {
    await new Promise(resolve => setImmediate(resolve));
    listener({type: 'auto-status'}, {id: 'ext'}, value => { state = value; });
  }
  assert.deepEqual(saves, ['2']);
  assert.equal(state.ads, 1);
});

test('face sorting moves one post into the folder its faces pick, and discards only saved names', async () => {
  const {faceSortSaved, discardSaved} = require('./video-host.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xps-face-'));
  const names = ['@fan_사진01_901.jpg', '@fan_사진02_901.jpg'];
  for (const name of names) fs.writeFileSync(path.join(dir, name), name);
  let asked;
  const result = await faceSortSaved(dir, names, async (base, files) => { asked = files; return {folder: '카리나'}; });
  assert.deepEqual(asked, names);
  assert.deepEqual(result, {subfolder: '카리나', moved: 2});
  assert.ok(names.every(name => fs.existsSync(path.join(dir, '카리나', name))));

  fs.writeFileSync(path.join(dir, '@fan_사진01_902.jpg'), '');
  assert.deepEqual(await faceSortSaved(dir, ['@fan_사진01_902.jpg'], async () => ({folder: null})), {subfolder: ''});
  assert.deepEqual(await faceSortSaved(dir, ['@fan_사진01_902.jpg'], async () => ({folder: '..'})), {subfolder: ''});
  assert.deepEqual(await faceSortSaved(dir, ['@fan_사진01_902.jpg'], async () => null), {subfolder: '', unavailable: true});
  assert.ok(fs.existsSync(path.join(dir, '@fan_사진01_902.jpg')));
  await assert.rejects(faceSortSaved(dir, ['..\@fan_사진01_1.jpg'], async () => ({folder: '카리나'})), /invalid_request/);

  fs.writeFileSync(path.join(dir, 'keep me.jpg'), '');
  assert.deepEqual(await discardSaved(dir, ['@fan_사진01_902.jpg', '@fan_사진01_903.jpg']), {discarded: 1});
  await assert.rejects(discardSaved(dir, ['keep me.jpg']), /invalid_request/);
  assert.ok(fs.existsSync(path.join(dir, 'keep me.jpg')));
  fs.rmSync(dir, {recursive: true});
});
