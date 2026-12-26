(() => {
  const form = document.querySelector('[data-blog-search]');
  if (!form) return;

  const query = form.elements.q;
  const tag = form.elements.tag;
  const archive = document.querySelector('[data-blog-archive]');
  const discovery = document.querySelector('[data-journal-discovery]');
  const results = document.querySelector('[data-blog-search-results]');
  const list = results.querySelector('.blog-search__results');
  const status = results.querySelector('[role="status"]');
  const retry = results.querySelector('[data-search-retry]');
  const more = results.querySelector('[data-search-more]');
  const pageSize = 12;
  let request;
  let matches = [];
  let revision = 0;
  let timer;
  let searchFailed = false;

  function loadPosts() {
    if (!request) {
      request = fetch(form.dataset.blogSearch)
        .then(response => {
          if (!response.ok) throw new Error('Search index request failed');
          return response.json();
        })
        .then(posts => posts.map(post => ({
          ...post,
          searchText: [post.title, post.summary, ...post.tags].join('\n').normalize().toLowerCase()
        })))
        .catch(error => {
          request = undefined;
          throw error;
        });
    }
    return request;
  }

  function makeResult(post) {
    const item = document.createElement('li');
    const link = document.createElement('a');
    const title = document.createElement('h3');
    const date = document.createElement('time');
    link.className = 'journal-result__link';
    link.href = post.url;
    title.textContent = post.title;
    date.className = 'journal-post-meta';
    date.dateTime = post.date;
    date.textContent = post.date.replaceAll('-', '.');
    link.append(date, title);
    if (post.summary) {
      const summary = document.createElement('p');
      summary.textContent = post.summary;
      link.append(summary);
    }
    item.append(link);
    return item;
  }

  function showMore(focusFirst = false) {
    const start = list.children.length;
    const items = matches.slice(start, start + pageSize).map(makeResult);
    list.append(...items);
    more.hidden = list.children.length >= matches.length;
    if (focusFirst) items[0]?.querySelector('a').focus();
    status.textContent = matches.length
      ? `글 ${matches.length}개 중 ${list.children.length}개 표시`
      : '검색 조건에 맞는 글이 없습니다.';
  }

  async function updateSearch(updateUrl = true) {
    window.clearTimeout(timer);
    const searchRevision = ++revision;
    const term = query.value.trim();
    const selectedTag = tag.value;
    const active = Boolean(term || selectedTag);
    if (updateUrl) {
      const url = new URL(window.location.href);
      for (const [key, value] of [['q', term], ['tag', selectedTag]]) {
        if (value) url.searchParams.set(key, value);
        else url.searchParams.delete(key);
      }
      window.history.replaceState(window.history.state, '', url);
    }

    results.hidden = !active;
    archive.hidden = active;
    if (discovery) discovery.hidden = active;
    searchFailed = false;
    list.replaceChildren();
    retry.hidden = true;
    more.hidden = true;
    if (!active) return;

    status.textContent = '글 검색 중…';
    try {
      const posts = await loadPosts();
      if (searchRevision !== revision) return;
      const words = term.normalize().toLowerCase().split(/\s+/).filter(Boolean);
      matches = posts.filter(post => (!selectedTag || post.tags.includes(selectedTag))
        && words.every(word => post.searchText.includes(word)));
      showMore();
    } catch {
      if (searchRevision !== revision) return;
      status.textContent = '검색 목록을 불러오지 못했습니다.';
      retry.hidden = false;
      archive.hidden = false;
      if (discovery) discovery.hidden = false;
      searchFailed = true;
    }
  }

  function restoreSearch() {
    const params = new URLSearchParams(window.location.search);
    query.value = (params.get('q') || '').slice(0, query.maxLength);
    tag.value = params.get('tag') || '';
    if (tag.selectedIndex < 0) tag.value = '';
    updateSearch(false);
  }

  function scheduleSearch(event) {
    if (event.isComposing) return;
    window.clearTimeout(timer);
    timer = window.setTimeout(updateSearch, 160);
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    updateSearch();
  });
  query.addEventListener('input', scheduleSearch);
  query.addEventListener('compositionend', scheduleSearch);
  tag.addEventListener('change', () => updateSearch());
  discovery?.addEventListener('click', event => {
    if (searchFailed) return;
    const topic = event.target.closest('[data-search-tag]');
    if (!topic || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    tag.value = topic.dataset.searchTag;
    tag.focus();
    updateSearch();
  });
  retry.addEventListener('click', () => updateSearch());
  more.addEventListener('click', () => showMore(true));
  window.addEventListener('popstate', restoreSearch);

  form.hidden = false;
  restoreSearch();
})();
