/* Serialized and executed only in the user-selected tab. */
function extractPostMedia(targetId, targetArticle, recentResources) {
  const postPath = /^\/(?:[A-Za-z0-9_]+|i\/web)\/status\/(\d+)(?:\/|$)/;
  const allowedHosts = new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com']);
  const id = targetId || postPath.exec(location.pathname)?.[1];
  if (location.protocol !== 'https:' || !allowedHosts.has(location.hostname) || !id) {
    return {error: 'X에서 게시물 본문을 먼저 열어 주세요.'};
  }

  function readUrl(raw) {
    if (!raw) return null;
    try { return new URL(raw, location.href); }
    catch { return null; }
  }

  function postLink(anchor) {
    const url = readUrl(anchor?.getAttribute('href'));
    return url?.protocol === 'https:' && allowedHosts.has(url.hostname) ? url : null;
  }

  function readPhoto(image) {
    const sources = [image.currentSrc, image.getAttribute('src'), image.getAttribute('data-src')];
    for (const source of sources) {
      const url = readUrl(source);
      if (url?.origin !== 'https://pbs.twimg.com') continue;
      const match = /^\/media\/([\w-]+)(?:\.(jpg|jpeg|png|webp|gif))?(?::[\w-]+)?$/i.exec(url.pathname);
      if (!match) continue;
      const format = (url.searchParams.get('format') || match[2] || '').toLowerCase();
      if (!['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(format)) continue;
      const original = new URL('https://pbs.twimg.com/media/' + match[1]);
      original.searchParams.set('format', format);
      original.searchParams.set('name', 'orig');
      return {key: match[1], url: original.href, extension: format === 'jpeg' ? 'jpg' : format};
    }
    return null;
  }

  const articleSelector = 'article, [data-testid="tweet"]';
  const embeddedSelector = '[data-testid="quoteTweet"], [data-testid="card.wrapper"]';
  const article = targetArticle || [...document.querySelectorAll(articleSelector)].find(candidate =>
    [...candidate.querySelectorAll('time')].some(time => {
      const anchor = time.closest('a[href]');
      const url = postLink(anchor);
      return url && postPath.exec(url.pathname)?.[1] === id &&
        time.closest(articleSelector) === candidate &&
        !anchor.closest(embeddedSelector);
    })
  );

  function isOwnMedia(element) {
    if (element.closest(articleSelector) !== article || element.closest(embeddedSelector)) return false;
    const linkedContainer = element.closest('[role="link"]');
    if (linkedContainer && linkedContainer !== article && article.contains(linkedContainer)) {
      const url = postLink(linkedContainer.closest('a[href]'));
      return !!url && postPath.exec(url.pathname)?.[1] === id;
    }
    return true;
  }

  const published = article && [...article.querySelectorAll('time')].find(time => {
    const url = postLink(time.closest('a[href]'));
    return isOwnMedia(time) && url && postPath.exec(url.pathname)?.[1] === id;
  });
  const permalinkPath = postLink(published?.closest('a[href]'))?.pathname ||
    (postPath.exec(location.pathname)?.[1] === id ? location.pathname : '');
  const body = article && [...article.querySelectorAll('[data-testid="tweetText"]')].find(isOwnMedia);
  const naming = {
    handle: /^\/([a-z0-9_]+)\/status\//i.exec(permalinkPath)?.[1],
    date: published?.getAttribute('datetime')?.match(/^\d{4}-\d{2}-\d{2}/)?.[0],
    text: (body?.innerText || body?.textContent || '').slice(0, 512)
  };

  const numbered = new Map();
  for (const anchor of (targetArticle || document).querySelectorAll('a[href*="/photo/"]')) {
    const url = postLink(anchor);
    if (!url || postPath.exec(url.pathname)?.[1] !== id) continue;
    const index = Number(/\/photo\/([1-4])\/?$/.exec(url.pathname)?.[1]);
    if (!index || numbered.has(index)) continue;
    const photo = [...anchor.querySelectorAll('img')].map(readPhoto).find(Boolean);
    if (photo) numbered.set(index, photo);
  }

  if (article) {
    const gallery = new Map();
    for (const image of article.querySelectorAll('[data-testid="tweetPhoto"] img')) {
      if (!isOwnMedia(image)) continue;
      const link = image.closest('a[href*="/status/"]');
      const url = postLink(link);
      if (link && (!url || postPath.exec(url.pathname)?.[1] !== id)) continue;
      const photo = readPhoto(image);
      if (photo) gallery.set(photo.key, photo);
    }
    const ordered = [...gallery.values()].slice(0, 4);
    if ([...numbered].every(([index, photo]) => ordered[index - 1]?.key === photo.key)) {
      ordered.forEach((photo, index) => numbered.set(index + 1, photo));
    }
  }

  const media = [];
  const seenPhotos = new Set();
  for (const [index, photo] of [...numbered].sort(([a], [b]) => a - b)) {
    if (seenPhotos.has(photo.key)) continue;
    seenPhotos.add(photo.key);
    media.push({index, url: photo.url, extension: photo.extension, kind: 'photo'});
  }

  const videos = article ? [...article.querySelectorAll('video')].filter(isOwnMedia) : [];
  const seenVideos = new Set();
  const observed = recentResources ||
    (typeof performance === 'undefined' ? [] : performance.getEntriesByType('resource').map(entry => entry.name));
  function assetKey(raw) {
    const url = readUrl(raw);
    if (!['https://pbs.twimg.com', 'https://video.twimg.com'].includes(url?.origin)) return null;
    const match = /^\/(ext_tw_video|amplify_video|tweet_video)(?:_thumb)?\/([\w-]+)\//.exec(url.pathname);
    return match ? match[1] + '/' + match[2] : null;
  }

  let streaming = !videos.length && !!article &&
    [...article.querySelectorAll('[data-testid="videoPlayer"]')].some(isOwnMedia);
  for (const video of videos) {
    const sources = [video.currentSrc, video.getAttribute('src'),
      ...[...video.querySelectorAll('source[src]')].map(source => source.getAttribute('src'))];
    const player = video.closest('[data-testid="videoPlayer"]');
    const thumbnail = player?.querySelector('img[src*="_video_thumb/"]');
    const key = assetKey(video.getAttribute('poster')) || assetKey(thumbnail?.getAttribute('src')) ||
      sources.map(assetKey).find(Boolean);
    const related = key ? observed.filter(url => assetKey(url) === key) : [];
    const fromPlayer = sources.map(readUrl).filter(url => url?.origin === 'https://video.twimg.com');
    const direct = fromPlayer.find(url => /\.mp4$/i.test(url.pathname));
    const playlists = [...fromPlayer, ...related.map(readUrl)].filter(url =>
      url?.origin === 'https://video.twimg.com' && /\.m3u8$/i.test(url.pathname)
    );
    const playlist = playlists.find(url => /\/pl\/[^/]+\.m3u8$/i.test(url.pathname)) || playlists[0];
    const source = direct || playlist;
    if (!source) {
      streaming = true;
    } else if (!seenVideos.has(source.href) && seenVideos.size < 4) {
      seenVideos.add(source.href);
      media.push({index: seenVideos.size, url: source.href, extension: 'mp4', kind: direct ? 'video' : 'hls'});
    }
  }
  return {id, media, streaming, naming};
}
