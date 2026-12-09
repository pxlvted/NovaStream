(() => {
  const key = 'novastream-theme';
  let theme = 'dark';
  try {
    if (localStorage.getItem(key) === 'light') theme = 'light';
  } catch {}
  function applyTheme() {
    const light = theme === 'light';
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]').content = light ? '#f6f5f3' : '#0b0e0c';
    for (const button of document.querySelectorAll('.theme-toggle')) {
      button.setAttribute('aria-pressed', String(light));
      button.title = light ? 'Switch to dark mode' : 'Switch to light mode';
    }
  }
  applyTheme();
  document.addEventListener('DOMContentLoaded', () => {
    applyTheme();
    for (const button of document.querySelectorAll('.theme-toggle')) {
      button.addEventListener('click', () => {
        theme = theme === 'dark' ? 'light' : 'dark';
        applyTheme();
        try { localStorage.setItem(key, theme); } catch {}
      });
    }
  });
})();
