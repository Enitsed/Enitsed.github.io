(() => {
  const source = document.querySelector('[data-stars-source]');
  if (!source) return;

  const byId = id => document.getElementById('stars-' + id);
  const query = byId('q');
  const language = byId('lang');
  const reset = byId('reset');
  const clear = byId('clear');
  const crumb = byId('crumb');
  const crumbPath = crumb.querySelector('.stars__crumb-path');
  const hits = byId('hits');
  const tree = byId('tree');
  const message = byId('message');
  const retry = byId('retry');
  const results = byId('results');
  const more = byId('more');
  const pageSize = 200;
  const formatNumber = new Intl.NumberFormat(document.documentElement.lang);
  const categories = new Map();
  const categoryIds = new Map();
  const languages = new Set();
  const groups = new Map();
  let repos;
  let total;
  let selected = -1;
  let filtered;
  let matches = [];
  let shown = 0;
  let lastTerm;
  let lastLanguage;
  let timer;

  function element(tag, className, text = '') {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }

  function normalize(text) {
    return text.normalize().toLowerCase();
  }

  function init({nodes, repos: rows, total: count, levels}) {
    const children = new Map();
    for (const node of nodes) {
      if (!children.has(node.p)) children.set(node.p, []);
      children.get(node.p).push(node);
    }
    buildTree(-1, tree, [], [], children);
    repos = rows.map(repo => {
      if (repo[1]) languages.add(repo[1]);
      return { repo, searchText: normalize([repo[0], repo[3], repo[1]].join(' ')) };
    });
    for (const name of [...languages].sort()) language.add(new Option(name, name));
    total = count;
    byId('total').textContent = formatNumber.format(total);
    byId('levels').textContent = levels.join(' / ');
  }

  function buildTree(parent, list, ancestors, names, children) {
    for (const node of children.get(parent) || []) {
      const branch = [node.i, ...ancestors];
      const path = [...names, node.n];
      const label = path.join(' › ');
      const item = document.createElement('li');
      const button = element('button', 'stars__node lv' + node.l);
      const caret = element('span', 'stars__caret');
      const count = element('span', 'stars__n');
      const sublist = children.has(node.i) ? element('ul', 'stars__kids') : null;
      caret.setAttribute('aria-hidden', 'true');
      button.type = 'button';
      button.setAttribute('aria-pressed', 'false');
      button.append(caret, element('span', 'stars__label', node.n), count);
      button.addEventListener('click', () => setCategory(node.i === selected ? parent : node.i));
      item.append(button);
      if (sublist) {
        button.setAttribute('aria-expanded', 'false');
        buildTree(node.i, sublist, branch, path, children);
        item.append(sublist);
      } else {
        caret.classList.add('is-leaf');
      }
      categories.set(node.i, {branch, label, button, count, sublist});
      categoryIds.set(label, node.i);
      list.append(item);
    }
  }

  function select(id) {
    const previous = categories.get(selected);
    const next = categories.get(id);
    const branch = next?.branch || [];
    selected = id;
    for (const item of new Set([...(previous?.branch || []), ...branch])) {
      const {button, sublist} = categories.get(item);
      const active = item === id;
      const open = branch.includes(item);
      button.classList.toggle('is-sel', active);
      button.classList.toggle('is-anc', open && !active);
      button.setAttribute('aria-pressed', String(active));
      if (sublist) {
        sublist.classList.toggle('is-open', open);
        button.setAttribute('aria-expanded', String(open));
      }
    }
    crumb.hidden = !next;
    crumbPath.textContent = next?.label || '';
    crumbPath.title = crumbPath.textContent;
  }

  function filterByQuery() {
    const term = normalize(query.value.trim());
    const lang = language.value;
    if (term === lastTerm && lang === lastLanguage) return;
    lastTerm = term;
    lastLanguage = lang;
    const tally = new Map();
    filtered = [];
    for (const {repo, searchText} of repos) {
      if ((lang && repo[1] !== lang) || !searchText.includes(term)) continue;
      const category = categories.get(repo[4]);
      filtered.push(repo);
      for (const id of category.branch) tally.set(id, (tally.get(id) || 0) + 1);
    }
    for (const [id, {button, count}] of categories) {
      const value = tally.get(id) || 0;
      const label = formatNumber.format(value);
      if (count.textContent !== label) {
        count.textContent = label;
        button.classList.toggle('is-dim', value === 0);
      }
    }
  }

  function makeRow([name, lang, stars, description]) {
    const row = element('li', 'stars__row');
    const link = element('a', 'stars__repo', name);
    const meta = element('span', 'stars__meta');
    const starCount = stars >= 1000 ? (stars / 1000).toFixed(1).replace('.0', '') + 'k' : stars;
    link.href = 'https://github.com/' + name;
    link.target = '_blank';
    link.rel = 'noopener';
    meta.append(
      element('span', 'stars__lang', lang || '—'),
      element('span', 'stars__stars', '★ ' + starCount)
    );
    row.append(link, meta, element('span', 'stars__desc', description));
    return row;
  }

  function makeGroup(id, fragment) {
    const group = element('div', 'stars__group');
    const heading = element('h2', 'stars__group-head', categories.get(id).label);
    const count = element('span', 'stars__group-count');
    const list = element('ul', 'stars__list');
    heading.append(count);
    group.append(heading, list);
    fragment.append(group);
    return {list, count};
  }

  function appendPage(size, focusFirst = false) {
    const fragment = document.createDocumentFragment();
    const batches = new Map();
    for (const repo of matches.slice(shown, shown + size)) {
      const id = repo[4];
      if (!groups.has(id)) groups.set(id, makeGroup(id, fragment));
      if (!batches.has(id)) batches.set(id, []);
      batches.get(id).push(makeRow(repo));
    }
    results.append(fragment);
    for (const [id, rows] of batches) {
      const {list, count} = groups.get(id);
      list.append(...rows);
      count.textContent = formatNumber.format(list.children.length);
      shown += rows.length;
    }
    const remaining = matches.length - shown;
    more.hidden = remaining === 0;
    more.textContent = '더 보기 (' + formatNumber.format(remaining) + '개 남음)';
    if (focusFirst) batches.values().next().value?.[0].firstElementChild.focus();
  }

  function applyFilters() {
    filterByQuery();
    matches = selected < 0
      ? filtered
      : filtered.filter(repo => categories.get(repo[4]).branch.includes(selected));
    groups.clear();
    results.replaceChildren();
    shown = 0;
    message.textContent = matches.length ? '' : '조건에 맞는 저장소가 없습니다.';
    message.hidden = Boolean(matches.length);
    const count = '검색 결과 ' + formatNumber.format(matches.length) + '개 / 전체 ' + formatNumber.format(total) + '개';
    if (hits.textContent !== count) hits.textContent = count;
    appendPage(pageSize);
  }

  function updateUrl(method) {
    const url = new URL(window.location.href);
    for (const [key, value] of [
      ['q', query.value.trim()],
      ['lang', language.value],
      ['category', categories.get(selected)?.label]
    ]) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    if (url.href !== window.location.href) history[method](null, '', url);
  }

  function cancelSearch() {
    window.clearTimeout(timer);
    timer = undefined;
  }

  function updateFilters(method) {
    cancelSearch();
    updateUrl(method);
    applyFilters();
  }

  function restoreFilters() {
    if (!repos) return;
    cancelSearch();
    const params = new URLSearchParams(window.location.search);
    query.value = params.get('q') || '';
    const lang = params.get('lang');
    language.value = languages.has(lang) ? lang : '';
    select(categoryIds.get(params.get('category')) ?? -1);
    applyFilters();
  }

  function setCategory(id) {
    select(id);
    updateFilters('pushState');
  }

  async function load(focusAfterRetry = false) {
    message.textContent = '불러오는 중…';
    message.hidden = false;
    retry.hidden = true;
    let data;
    try {
      const response = await fetch(source.dataset.starsSource, {
        cache: focusAfterRetry ? 'reload' : 'default'
      });
      if (!response.ok) throw new Error('Stars request failed');
      data = await response.json();
      if (!Array.isArray(data?.nodes) || !Array.isArray(data.repos) || !Array.isArray(data.levels)) {
        throw new Error('Invalid Stars data');
      }
    } catch {
      message.textContent = '목록을 불러오지 못했습니다.';
      retry.hidden = false;
      if (focusAfterRetry) retry.focus();
      return;
    }
    init(data);
    restoreFilters();
    query.disabled = language.disabled = reset.disabled = false;
    if (focusAfterRetry) query.focus();
  }

  function scheduleSearch(event) {
    cancelSearch();
    if (!event.isComposing) {
      timer = window.setTimeout(() => updateFilters('replaceState'), 120);
    }
  }

  query.addEventListener('input', scheduleSearch);
  query.addEventListener('compositionend', scheduleSearch);
  language.addEventListener('change', () => updateFilters('pushState'));
  reset.addEventListener('click', () => {
    query.value = language.value = '';
    setCategory(-1);
  });
  clear.addEventListener('click', () => {
    setCategory(-1);
    query.focus();
  });
  retry.addEventListener('click', () => load(true));
  more.addEventListener('click', () => {
    if (timer !== undefined) updateFilters('replaceState');
    if (!more.hidden) appendPage(pageSize * 2, true);
    else query.focus();
  });
  window.addEventListener('popstate', restoreFilters);
  load();
})();
