(() => {
  const post = document.querySelector('.post');
  const body = post?.querySelector('.post__body');
  if (!body) return;

  const progress = post.querySelector('.post-progress');
  const progressBar = progress.firstElementChild;
  const siteNav = document.querySelector('.nav');
  const sidebar = post.querySelector('.post__sidebar');
  const toc = sidebar.querySelector('details');
  const tocList = toc.querySelector('ol');
  const headings = Array.from(body.querySelectorAll('h2[id], h3[id], h4[id]'))
    .filter(heading => heading.textContent.trim());
  const links = [];
  const scrollables = [...body.querySelectorAll('.post-table, pre')];
  let currentLink;
  let framePending = false;

  if (headings.length >= 4) {
    const desktop = window.matchMedia('(min-width: 900px)');
    for (const heading of headings) {
      const item = document.createElement('li');
      const link = document.createElement('a');
      item.className = `post-toc__level-${heading.tagName.charAt(1)}`;
      link.href = `#${encodeURIComponent(heading.id)}`;
      link.textContent = heading.textContent.trim();
      item.append(link);
      tocList.append(item);
      links.push(link);
    }
    toc.open = desktop.matches;
    desktop.addEventListener('change', event => { toc.open = event.matches; });
    sidebar.hidden = false;
  }

  if (navigator.clipboard?.writeText) {
    const copyStatus = post.querySelector('.post-copy-status');
    body.querySelectorAll('pre').forEach((block, index) => {
      const code = block.querySelector('code') || block;
      const wrapper = document.createElement('div');
      const button = document.createElement('button');
      wrapper.className = 'post-code';
      button.type = 'button';
      button.className = 'post-code__copy';
      button.textContent = '코드 복사';
      button.setAttribute('aria-label', `코드 복사 (${index + 1})`);
      button.addEventListener('click', async () => {
        copyStatus.textContent = '';
        try {
          await navigator.clipboard.writeText(code.textContent);
          copyStatus.textContent = '코드를 복사했습니다.';
          button.textContent = '복사 완료';
        } catch {
          copyStatus.textContent = '코드를 복사하지 못했습니다. 코드를 선택해 직접 복사할 수 있습니다.';
          button.textContent = '복사 실패';
        }
      });
      button.addEventListener('blur', () => { button.textContent = '코드 복사'; });
      block.before(wrapper);
      wrapper.append(button, block);
    });
  }

  scrollables.forEach(element => {
    const isTable = element.classList.contains('post-table');
    if (isTable) element.setAttribute('role', 'region');
    element.setAttribute('aria-label', isTable ? '가로 스크롤 표' : '가로 스크롤 코드 블록');
  });

  function updateScrollableFocus() {
    for (const element of scrollables) {
      if (element.scrollWidth > element.clientWidth) element.tabIndex = 0;
      else element.removeAttribute('tabindex');
    }
  }

  function updateReadingPosition() {
    framePending = false;
    const navBottom = Math.max(siteNav?.getBoundingClientRect().bottom || 0, 0);
    const bounds = body.getBoundingClientRect();
    const readingDistance = Math.max(bounds.height - window.innerHeight + navBottom, 1);
    const fraction = Math.min(1, Math.max(0, (navBottom - bounds.top) / readingDistance));
    progress.style.top = `${navBottom}px`;
    progressBar.style.transform = `scaleX(${fraction})`;

    if (!links.length) return;
    const offset = navBottom + 48;
    let activeIndex = headings.length - 1;
    while (activeIndex >= 0 && headings[activeIndex].getBoundingClientRect().top > offset) activeIndex--;
    const nextLink = links[activeIndex];
    if (nextLink === currentLink) return;
    currentLink?.removeAttribute('aria-current');
    nextLink?.setAttribute('aria-current', 'location');
    currentLink = nextLink;
  }

  function queueReadingPosition() {
    if (framePending) return;
    framePending = true;
    window.requestAnimationFrame(updateReadingPosition);
  }

  const related = post.querySelector('[data-related-posts]');
  if (related) {
    const section = related.querySelector('section');
    const status = related.querySelector('[role="status"]');
    const list = related.querySelector('ul');
    const retry = related.querySelector('button');
    const excludedUrls = new Set([related.dataset.postUrl]);
    for (const link of post.querySelectorAll('[data-series-post]')) {
      excludedUrls.add(link.getAttribute('href'));
    }

    async function loadRelated() {
      section.hidden = false;
      status.hidden = false;
      retry.hidden = true;
      status.textContent = '관련 글을 불러오는 중…';
      try {
        const response = await fetch(related.dataset.relatedPosts);
        if (!response.ok) throw new Error('Search index request failed');
        const posts = await response.json();
        const current = posts.find(entry => entry.url === related.dataset.postUrl);
        const frequencies = new Map();
        for (const entry of posts) {
          for (const tag of entry.tags) frequencies.set(tag, (frequencies.get(tag) || 0) + 1);
        }
        // The search index places the newest posts first, which breaks equal-score ties.
        const candidates = current ? posts.filter(entry => !excludedUrls.has(entry.url)).map(entry => {
          const shared = entry.tags.filter(tag => current.tags.includes(tag));
          const rarity = shared.reduce((score, tag) => score + posts.length - frequencies.get(tag), 0);
          return { entry, sharedCount: shared.length, rarity };
        }).filter(candidate => candidate.sharedCount > 0)
          .sort((a, b) => b.sharedCount - a.sharedCount || b.rarity - a.rarity)
          .slice(0, 3) : [];

        for (const { entry } of candidates) {
          const item = document.createElement('li');
          const link = document.createElement('a');
          const title = document.createElement('span');
          const date = document.createElement('time');
          link.className = 'post-row';
          link.href = entry.url;
          title.className = 'post-row__title';
          title.textContent = entry.title;
          date.className = 'post-row__date';
          date.dateTime = entry.date;
          date.textContent = entry.date.replaceAll('-', '.');
          link.append(title, date);
          item.append(link);
          list.append(item);
        }
        status.hidden = true;
        section.hidden = candidates.length === 0;
      } catch {
        status.textContent = '관련 글을 불러오지 못했습니다.';
        retry.hidden = false;
      }
    }

    retry.addEventListener('click', loadRelated);
    if ('IntersectionObserver' in window) {
      const observer = new IntersectionObserver(entries => {
        if (!entries[0].isIntersecting) return;
        observer.disconnect();
        loadRelated();
      }, { rootMargin: '600px' });
      observer.observe(related);
    } else {
      loadRelated();
    }
  }

  window.addEventListener('scroll', queueReadingPosition, { passive: true });
  window.addEventListener('resize', () => {
    updateScrollableFocus();
    queueReadingPosition();
  });
  window.addEventListener('load', () => {
    updateScrollableFocus();
    queueReadingPosition();
  }, { once: true });
  toc.addEventListener('toggle', queueReadingPosition);
  progress.hidden = false;
  updateScrollableFocus();
  queueReadingPosition();
})();
