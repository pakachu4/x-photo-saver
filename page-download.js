'use strict';

// Serialized into the active tab. Only an explicit download link paired with
// the page's single main video can produce an enqueue candidate.
function detectPageDownload() {
  if (location.protocol !== 'https:') return null;
  const mains = document.querySelectorAll('main, [role="main"]');
  if (mains.length !== 1) return null;
  const main = mains[0];
  const videos = [...main.querySelectorAll('video')].filter(video =>
    !video.closest('[data-preview], [data-testid="preview"], aside, nav') &&
    (video.videoWidth > 0 || video.getClientRects().length > 0));
  if (videos.length !== 1 || videos[0].mediaKeys) return null;
  const video = videos[0];
  function publicUrl(value) {
    if (!value) return null;
    try {
      const url = new URL(value, location.href);
      return url.origin === location.origin && !url.port && !url.search && !url.hash && !url.username && !url.password &&
        /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) &&
        !/(?:^|[./-])(?:token|signature|authorize|secure)(?:[./-]|$)/i.test(url.pathname) &&
        /\.(?:mp4|m3u8)$/i.test(url.pathname) ? url.href : null;
    } catch {
      return null;
    }
  }
  const recordedSource = video.currentSrc || video.src;
  const sources = new Set(recordedSource ? [publicUrl(recordedSource)] :
    [...video.querySelectorAll('source[src]')].map(source => publicUrl(source.src)));
  const matches = new Set([...main.querySelectorAll('a[download][href]')]
    .map(link => publicUrl(link.href)).filter(url => url && sources.has(url)));
  if (matches.size !== 1) return null;
  const name = (main.querySelector('h1')?.textContent || document.title || '영상').trim().slice(0, 80);
  return {url: [...matches][0], name};
}

if (typeof module !== 'undefined') module.exports = {detectPageDownload};
