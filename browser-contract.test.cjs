'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {runDownloadSelfTest} = require('./download-self-test.cjs');
const {saveVideo} = require('./video-host.cjs');

test('X still identifies original photos and the HLS playlist belonging to its own video', () => {
  const picture = {currentSrc: 'https://pbs.twimg.com/media/sample?format=jpg&name=small', getAttribute: () => null};
  const photoLink = {getAttribute: () => '/sample/status/123/photo/1', querySelectorAll: () => [picture]};
  const playlist = 'https://video.twimg.com/ext_tw_video/17/pu/pl/master.m3u8';
  const unrelated = 'https://video.twimg.com/ext_tw_video/18/pu/pl/master.m3u8';
  const video = {currentSrc: 'blob:https://x.com/sample', querySelectorAll: () => [],
    getAttribute: key => key === 'poster' ? 'https://pbs.twimg.com/ext_tw_video_thumb/17/pu/img/p.jpg' : null,
    closest: selector => selector.startsWith('article') ? article : null};
  const article = {querySelectorAll: selector => selector === 'video' ? [video]
    : selector.includes('/photo/') ? [photoLink] : []};
  const context = vm.createContext({URL, location: new URL('https://x.com/sample/status/123'), article,
    resources: [unrelated, playlist]});
  vm.runInContext(fs.readFileSync('photos.js', 'utf8'), context);
  const result = JSON.parse(JSON.stringify(vm.runInContext('extractPostMedia("123", article, resources)', context)));
  assert.deepEqual(result.media.map(({kind, url}) => ({kind, url})), [
    {kind: 'photo', url: 'https://pbs.twimg.com/media/sample?format=jpg&name=orig'},
    {kind: 'hls', url: playlist}
  ]);
});

test('the one-touch contract uses an explicit main-video link and excludes previews and signed URLs', () => {
  const url = 'https://media.example.com/main.mp4';
  const video = {currentSrc: url, videoWidth: 1920, closest: () => null};
  const preview = {currentSrc: 'https://media.example.com/preview.mp4', closest: () => true};
  let links = [{href: preview.currentSrc}, {href: url}];
  const main = {querySelector: () => ({textContent: 'Fixture'}),
    querySelectorAll: selector => selector === 'video' ? [video, preview] : links};
  const context = vm.createContext({URL, location: new URL('https://media.example.com/post'),
    document: {querySelectorAll: () => [main]}});
  vm.runInContext(fs.readFileSync('page-download.js', 'utf8'), context);
  const detect = () => JSON.parse(JSON.stringify(vm.runInContext('detectPageDownload()', context)));
  assert.deepEqual(detect(), {url, name: 'Fixture'});
  links = [{href: preview.currentSrc}];
  assert.equal(detect(), null);
  video.currentSrc = url + '?sig=fixture';
  links = [{href: video.currentSrc}];
  assert.equal(detect(), null);
});

test('the existing X HLS engine still muxes and verifies playable MP4 output', async () => {
  const result = await runDownloadSelfTest(saveVideo, 3, () => {});
  assert.equal(result.verified, true);
  assert.equal(result.jobs.length, 4);
});
