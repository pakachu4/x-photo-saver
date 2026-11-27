(() => {
  const postSelector = 'article, [data-testid="tweet"]';
  const quoteSelector = '[data-testid="quoteTweet"], [data-testid="card.wrapper"], [role="link"]';
  const entries = new WeakMap();
  const mediaSelector = '[data-testid="tweetPhoto"], a[href*="/photo/"], video, [data-testid="videoPlayer"]';
  const resourceUrls = new Set();
  new PerformanceObserver(list => {
    for (const {name} of list.getEntries()) {
      if (!/^https:\/\/video\.twimg\.com\/[^?#]+\.m3u8(?:[?#]|$)/.test(name)) continue;
      resourceUrls.delete(name);
      resourceUrls.add(name);
      if (resourceUrls.size > 300) resourceUrls.delete(resourceUrls.values().next().value);
    }
  }).observe({type: 'resource', buffered: true});

  function readPostId(article) {
    for (const time of article.querySelectorAll('time')) {
      const link = time.closest('a[href]');
      if (!link || time.closest(postSelector) !== article) continue;
      const embedded = link.parentElement.closest(quoteSelector);
      if (embedded && embedded !== article && article.contains(embedded)) continue;
      const match = /^\/(?:[\w]+|i\/web)\/status\/(\d+)\/?$/.exec(link.pathname);
      if (link.origin === location.origin && match) return match[1];
    }
    return null;
  }

  // Post ids already in the save folder, read once per page and kept up to date as posts are saved.
  let savedIdsPromise = null;
  function loadSavedIds(refresh = false) {
    if (!savedIdsPromise || refresh) {
      savedIdsPromise = chrome.runtime.sendMessage({type: 'list-saved-ids'}).then(result => {
        if (!Array.isArray(result?.ids)) throw new Error(result?.detail || '받은 파일 목록을 읽지 못함');
        return new Set(result.ids);
      });
      savedIdsPromise.catch(() => { savedIdsPromise = null; });
    }
    return savedIdsPromise;
  }

  function label(button, text) {
    button.textContent = text;
    button.setAttribute('aria-label', text);
  }

  async function save(article, entry) {
    if (readPostId(article) !== entry.id) return;
    const button = entry.button;
    const post = extractPostMedia(entry.id, article, [...resourceUrls].reverse());
    const media = entry.retry?.map(previous => post.media.find(item =>
      item.index === previous.index && (item.kind === 'photo') === (previous.kind === 'photo')
    ) || previous) || post.media;
    if (!media?.length) {
      label(button, post.streaming ? '영상 재생 후 다시 확인' : '미디어 준비 중 · 다시 확인');
      return;
    }
    const savedIds = await loadSavedIds().catch(() => null);
    if (savedIds?.has(entry.id) && !entry.retry && !entry.saveAgain) {
      entry.saveAgain = true;
      label(button, '이미 받음 · 한 번 더 누르면 다시 저장');
      return;
    }

    button.disabled = true;
    label(button, '저장 중…');
    try {
      const result = await chrome.runtime.sendMessage({type: 'save-post-media', id: entry.id, media, post: post.naming});
      if (result?.error) {
        label(button, result.detail + ' · 다시 시도');
        button.disabled = false;
        return;
      }
      if (!result) throw new Error('No download response');
      entry.saveAgain = false;
      if (result.saved) savedIds?.add(entry.id);
      entry.retry = result.failed.length ? result.failed.map(index => media[index]) : null;
      if (entry.retry) {
        label(button, result.detail + ' · 다시 시도');
        button.disabled = false;
      } else {
        label(button, result.detail);
        if (post.streaming) button.title = '일부 영상 주소를 찾지 못했습니다.';
      }
      if (!result.subfolder && result.names?.length) offerPeople(article, entry, post.naming?.text || '', result.names);
    } catch (error) {
      const contextLost = /context invalidated|receiving end does not exist/i.test(error.message);
      label(button, contextLost ? '확장 연결 끊김 · X 탭 새로고침' : '확장 저장 응답 없음 · 다시 시도');
      button.disabled = false;
    }
  }

  function removeEntry(article) {
    const entry = entries.get(article);
    entry?.button.remove();
    entry?.people?.remove();
    entries.delete(article);
  }

  // Unsorted save: offer the post's hashtags so one click adds a person rule and moves these files.
  function offerPeople(article, entry, text, names) {
    const tags = [...new Set([...text.matchAll(/#([\p{L}\p{N}_]{1,30})/gu)].map(match => match[1]))].slice(0, 6);
    if (!tags.length) return;
    entry.people?.remove();
    const people = document.createElement('div');
    people.className = 'xps-people';
    people.setAttribute('role', 'group');
    people.setAttribute('aria-label', '사람 폴더 지정');
    people.append('누구 폴더로 옮길까요?');
    for (const tag of tags) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'xps-timeline-save';
      chip.textContent = '#' + tag;
      chip.addEventListener('click', async event => {
        event.preventDefault();
        event.stopPropagation();
        if (!event.isTrusted) return;
        people.querySelectorAll('button').forEach(other => { other.disabled = true; });
        try {
          const result = await chrome.runtime.sendMessage({type: 'add-person', name: tag, names});
          people.textContent = result?.detail || '응답 없음';
        } catch {
          people.textContent = '확장 연결 끊김 · X 탭 새로고침';
        }
      });
      people.append(chip);
    }
    entry.people = people;
    entry.button.after(people);
  }

  function scan() {
    for (const article of document.querySelectorAll(postSelector)) {
      const current = entries.get(article);
      if (!article.querySelector(mediaSelector)) {
        removeEntry(article);
        continue;
      }
      const id = readPostId(article);
      if (current?.id === id && current.button.isConnected) continue;
      removeEntry(article);
      if (!id) continue;
      const post = extractPostMedia(id, article, [...resourceUrls].reverse());
      if (!post.media?.length && !post.streaming) continue;

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'xps-timeline-save';
      const entry = {id, button, retry: null};
      label(button, post.media.length ? '미디어 저장' : '영상 저장 확인');
      loadSavedIds().then(ids => {
        if (ids.has(id) && !button.disabled && entries.get(article) === entry) label(button, '이미 받음');
      }, () => {});
      button.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        if (!event.isTrusted) return;
        save(article, entry);
      });
      entries.set(article, entry);
      article.append(button);
    }
  }

  // Auto mode: walks down the page from the current position and saves each post's media once,
  // skipping posts whose files are already in the save folder.
  const auto = {running: false, saved: 0, skipped: 0, unknown: 0, ads: 0, failed: 0, onlyKnown: false, reason: '', panel: null};

  // Promoted posts: X wraps them in a placement tracker and labels them "Ad" / "광고" outside the post text.
  // shortcut: label text and test id are X's current markup, not an API; recheck if ads start getting saved.
  function isAd(article) {
    return !!article.closest('[data-testid="placementTracking"]') || [...article.querySelectorAll('span')].some(span =>
      /^(?:Ad|Promoted|광고|프로모션)$/.test(span.textContent.trim()) && !span.closest('[data-testid="tweetText"]'));
  }
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const pause = (min, max) => sleep(min + Math.random() * (max - min));

  function showAuto() {
    if (!auto.panel) {
      const panel = document.createElement('div');
      panel.className = 'xps-auto';
      panel.setAttribute('role', 'status');
      panel.setAttribute('aria-live', 'polite');
      const text = document.createElement('span');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'xps-timeline-save';
      button.addEventListener('click', event => {
        if (!event.isTrusted) return;
        if (auto.running) {
          stopAuto('직접 멈춤');
        } else {
          panel.remove();
          auto.panel = null;
        }
      });
      panel.append(text, button);
      document.body.append(panel);
      auto.panel = {text, button};
    }
    auto.panel.text.textContent = (auto.running ? '자동 저장 중' : '자동 저장 끝' + (auto.reason ? ' (' + auto.reason + ')' : '')) +
      ' · 저장 ' + auto.saved + ' · 건너뜀 ' + auto.skipped + (auto.onlyKnown ? ' · 모르는 사람 ' + auto.unknown : '') +
      (auto.ads ? ' · 광고 ' + auto.ads : '') +
      ' · 실패 ' + auto.failed;
    auto.panel.button.textContent = auto.running ? '멈춤' : '닫기';
  }

  function stopAuto(reason) {
    if (!auto.running) return;
    auto.running = false;
    auto.reason = reason;
    showAuto();
  }

  // Streaming videos only reveal their playlist once played, so play them muted for a few seconds.
  async function readyPost(article, id) {
    let post = extractPostMedia(id, article, [...resourceUrls].reverse());
    const end = Date.now() + 8000;
    while (post.streaming && auto.running && Date.now() < end) {
      for (const video of article.querySelectorAll('video')) {
        video.muted = true;
        if (video.paused) video.play().catch(() => {});
      }
      await sleep(500);
      post = extractPostMedia(id, article, [...resourceUrls].reverse());
    }
    article.querySelectorAll('video').forEach(video => video.pause());
    return post;
  }

  async function runAuto(limit, onlyKnown) {
    if (auto.running) return;
    Object.assign(auto, {running: true, saved: 0, skipped: 0, unknown: 0, ads: 0, failed: 0, onlyKnown, reason: ''});
    showAuto();
    let savedIds;
    try {
      savedIds = await loadSavedIds(true);
    } catch (error) {
      stopAuto(error.message);
      return;
    }
    const startPath = location.pathname;
    const seen = new Set();
    let idle = 0;
    while (auto.running) {
      if (location.pathname !== startPath) {
        stopAuto('다른 페이지로 이동함');
        break;
      }
      const article = [...document.querySelectorAll(postSelector)].find(candidate => {
        const id = candidate.getBoundingClientRect().bottom >= 0 && readPostId(candidate);
        return id && !seen.has(id);
      });
      if (!article) {
        if (++idle > 6) {
          stopAuto('더 나오는 게시물 없음');
          break;
        }
        window.scrollBy({top: innerHeight * 0.8, behavior: 'smooth'});
        await pause(1500, 2500);
        continue;
      }
      idle = 0;
      const id = readPostId(article);
      seen.add(id);
      if (!article.querySelector(mediaSelector)) continue;
      if (isAd(article)) {
        auto.ads++;
        showAuto();
        continue;
      }
      if (savedIds.has(id)) {
        auto.skipped++;
        showAuto();
        continue;
      }
      article.scrollIntoView({block: 'center', behavior: 'smooth'});
      await pause(700, 1200);
      if (!auto.running) break;
      if (!article.isConnected || readPostId(article) !== id) {
        seen.delete(id); // X recycled this element while scrolling; look for the post again
        continue;
      }
      const post = await readyPost(article, id);
      if (!post.media?.length) {
        auto.failed++;
        showAuto();
        continue;
      }
      try {
        const result = await chrome.runtime.sendMessage({type: 'save-post-media', id, media: post.media, post: post.naming, onlyKnown});
        if (result?.saved) savedIds.add(id);
        if (result?.skipped) auto.unknown++;
        else if (result?.saved && !result.failed.length && !post.streaming) auto.saved++;
        else auto.failed++;
      } catch (error) {
        auto.failed++;
        if (/context invalidated|receiving end does not exist/i.test(error.message)) {
          stopAuto('확장 연결 끊김 · X 탭 새로고침');
          break;
        }
      }
      showAuto();
      if (auto.saved >= limit) {
        stopAuto(limit + '개 채움');
        break;
      }
      await pause(1200, 2500);
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || sender.tab) return;
    if (message?.type === 'auto-start' && Number.isInteger(message.limit) && message.limit >= 1 && message.limit <= 1000) {
      runAuto(message.limit, message.onlyKnown === true);
    } else if (message?.type === 'auto-stop') {
      stopAuto('직접 멈춤');
    } else if (message?.type !== 'auto-status') {
      return;
    }
    respond({running: auto.running, saved: auto.saved, skipped: auto.skipped, unknown: auto.unknown, ads: auto.ads,
      onlyKnown: auto.onlyKnown, failed: auto.failed, reason: auto.reason});
  });

  let frame = 0;
  new MutationObserver(() => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      scan();
    });
  }).observe(document.body, {childList: true, subtree: true, attributes: true, attributeFilter: ['href', 'src']});
  scan();
})();
