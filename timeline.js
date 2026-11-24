(() => {
  const postSelector = 'article, [data-testid="tweet"]';
  const quoteSelector = '[data-testid="quoteTweet"], [data-testid="card.wrapper"], [role="link"]';
  const entries = new WeakMap();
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
      if (!article.querySelector('[data-testid="tweetPhoto"], a[href*="/photo/"], video, [data-testid="videoPlayer"]')) {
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
