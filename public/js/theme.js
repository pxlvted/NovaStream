(() => {
  const key = 'novastream-theme';
  const themes = [
    { id: 'default', name: 'Default', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>' },
    { id: 'dracula', name: 'Dracula', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10 10-4.5 10-10S17.5 2 12 2z"/><path d="M10 10h4"/><path d="M10 14h4"/></svg>' },
    { id: 'monochrome', name: 'Monochrome', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 8v8"/></svg>' }
  ];
  let currentTheme = 'default';
  try {
    const stored = localStorage.getItem(key);
    if (stored && themes.some(t => t.id === stored)) {
      currentTheme = stored;
    }
  } catch {}

  function applyTheme() {
    document.documentElement.dataset.theme = currentTheme;
    document.querySelector('meta[name="theme-color"]').content = '#0b0e0c';
    updateThemeButtons();
  }

  function updateThemeButtons() {
    const themeData = themes.find(t => t.id === currentTheme) || themes[0];
    for (const button of document.querySelectorAll('.theme-toggle')) {
      button.setAttribute('aria-label', `Current theme: ${themeData.name}`);
      button.setAttribute('aria-expanded', 'false');
      button.title = 'Change theme';
      // Update button icon to show current theme
      button.innerHTML = `<span style="font-size: 18px; line-height: 1;">${themeData.icon}</span>`;
    }
  }

  function createDropdown(button) {
    const dropdown = document.createElement('div');
    dropdown.className = 'theme-dropdown';
    dropdown.setAttribute('role', 'menu');
    dropdown.style.cssText = `
      position: absolute;
      top: calc(100% + 8px);
      right: 0;
      min-width: 160px;
      padding: 8px;
      border-radius: 8px;
      background: var(--surface);
      border: 1px solid var(--surface-hover);
      box-shadow: 0 8px 24px rgba(0,0,0,.45);
      z-index: 100;
      display: none;
    `;

    themes.forEach(theme => {
      const item = document.createElement('button');
      item.className = 'theme-dropdown-item';
      item.setAttribute('role', 'menuitem');
      item.setAttribute('data-theme', theme.id);
      item.setAttribute('aria-selected', theme.id === currentTheme);
      item.style.cssText = `
        width: 100%;
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 10px 12px;
        border-radius: 6px;
        background: transparent;
        color: var(--text);
        text-align: left;
        font-size: 13px;
        cursor: pointer;
      `;
      item.innerHTML = `
        <span style="font-size: 16px;">${theme.icon}</span>
        <span>${theme.name}</span>
        ${theme.id === currentTheme ? '<span style="margin-left: auto; color: var(--accent);">✓</span>' : ''}
      `;
      item.addEventListener('click', () => selectTheme(theme.id, dropdown));
      item.addEventListener('mouseenter', () => {
        item.style.background = 'var(--surface-hover)';
      });
      item.addEventListener('mouseleave', () => {
        item.style.background = 'transparent';
      });
      dropdown.appendChild(item);
    });

    return dropdown;
  }

  function selectTheme(themeId, dropdown) {
    currentTheme = themeId;
    applyTheme();
    try { localStorage.setItem(key, currentTheme); } catch {}
    closeAllDropdowns();
  }

  function closeAllDropdowns() {
    document.querySelectorAll('.theme-dropdown').forEach(d => d.remove());
    document.querySelectorAll('.theme-toggle').forEach(b => b.setAttribute('aria-expanded', 'false'));
  }

  function toggleDropdown(button) {
    const isExpanded = button.getAttribute('aria-expanded') === 'true';
    closeAllDropdowns();
    if (!isExpanded) {
      const dropdown = createDropdown(button);
      button.parentElement.style.position = 'relative';
      button.parentElement.appendChild(dropdown);
      dropdown.style.display = 'block';
      button.setAttribute('aria-expanded', 'true');
      // Focus first item
      const firstItem = dropdown.querySelector('.theme-dropdown-item');
      if (firstItem) firstItem.focus();
    }
  }

  applyTheme();
  document.addEventListener('DOMContentLoaded', () => {
    applyTheme();
    for (const button of document.querySelectorAll('.theme-toggle')) {
      button.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleDropdown(button);
      });
    }
    // Close dropdown when clicking outside
    document.addEventListener('click', closeAllDropdowns);
    // Close dropdown on Escape key
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeAllDropdowns();
    });
  });
})();
