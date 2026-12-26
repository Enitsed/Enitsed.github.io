(() => {
  const toggle = document.querySelector('[data-theme-toggle]');
  if (!toggle) return;

  const root = document.documentElement;
  const colorScheme = document.querySelector('meta[name="color-scheme"]');

  function applyTheme(theme) {
    root.dataset.theme = theme;
    if (colorScheme) colorScheme.content = theme;
    toggle.setAttribute('aria-pressed', String(theme === 'light'));
    toggle.title = theme === 'light' ? '어두운 테마로 전환' : '밝은 테마로 전환';
  }

  applyTheme(root.dataset.theme === 'light' ? 'light' : 'dark');
  toggle.hidden = false;

  toggle.addEventListener('click', () => {
    const theme = root.dataset.theme === 'light' ? 'dark' : 'light';
    applyTheme(theme);
    try {
      localStorage.setItem('site-theme', theme);
    } catch (_) {}
  });
})();
