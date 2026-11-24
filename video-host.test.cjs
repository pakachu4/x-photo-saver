// Run: node video-host.test.cjs
const assert = require('node:assert');
const {rewritePlaylist} = require('./video-host.cjs');

const source = new URL('https://video.twimg.com/amplify_video/1/pl/master.m3u8');
const proxy = url => 'P' + url.pathname;
const master = [
  '#EXTM3U',
  '#EXT-X-MEDIA:NAME="Audio",TYPE=AUDIO,GROUP-ID="audio-64000",URI="/amplify_video/1/pl/mp4a/64000/a.m3u8"',
  '#EXT-X-MEDIA:NAME="Audio",TYPE=AUDIO,GROUP-ID="audio-128000",URI="/amplify_video/1/pl/mp4a/128000/b.m3u8"',
  '#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=9000000,BANDWIDTH=300000,RESOLUTION=480x270,AUDIO="audio-64000"',
  '/amplify_video/1/pl/avc1/480x270/low.m3u8',
  '#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=1,BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="audio-128000"',
  '/amplify_video/1/pl/avc1/1280x720/high.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,AUDIO="audio-64000"',
  '/amplify_video/1/pl/avc1/640x360/mid.m3u8'
].join('\n');

const out = rewritePlaylist(master, source, proxy);
assert.match(out, /high\.m3u8/);
assert.doesNotMatch(out, /low\.m3u8|mid\.m3u8/);
assert.match(out, /128000\/b\.m3u8/);
assert.doesNotMatch(out, /64000\/a\.m3u8/);

// Media playlists (no variants) pass through unchanged.
const media = '#EXTM3U\n#EXTINF:3.0,\n/amplify_video/1/vid/a.ts\n#EXT-X-ENDLIST';
assert.strictEqual(rewritePlaylist(media, source, proxy),
  '#EXTM3U\n#EXTINF:3.0,\nP/amplify_video/1/vid/a.ts\n#EXT-X-ENDLIST\n');
console.log('ok');
