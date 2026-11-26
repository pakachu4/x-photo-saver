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
  const article = ({id, media}) => {
    const link = {pathname: '/fan/status/' + id, origin: 'https://x.com', parentElement: {closest: () => null}};
    const self = {
      id, media, isConnected: true,
      querySelectorAll: selector => selector === 'time' ? [{closest: s => s === 'a[href]' ? link : self}] : [],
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
