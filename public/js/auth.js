import { api, showToast } from './utils.js';

export function initAuth({ onAuthenticated, onAnonymous, onLogout }) {
  const loginForm = document.getElementById('login-form');
  const registerForm = document.getElementById('register-form');
  const errorBox = document.getElementById('auth-error');
  const tabs = [document.getElementById('login-tab'), document.getElementById('register-tab')];

  function switchMode(mode) {
    const login = mode === 'login';
    loginForm.hidden = !login;
    registerForm.hidden = login;
    tabs.forEach((tab, index) => {
      const active = (index === 0) === login;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
    });
    document.getElementById('auth-heading').textContent = login ? 'Good to see you' : 'Start your collection';
    document.getElementById('auth-subtitle').textContent = login ? 'Log in to continue to your library.' : 'One account. All your music, on your server.';
    errorBox.hidden = true;
  }

  tabs[0].addEventListener('click', () => switchMode('login'));
  tabs[1].addEventListener('click', () => switchMode('register'));

  const accountMenuButton = document.getElementById('account-menu-button');
  const accountDropdown = document.getElementById('account-dropdown');

  function closeAccountMenu({ returnFocus = false } = {}) {
    accountDropdown.hidden = true;
    accountMenuButton.setAttribute('aria-expanded', 'false');
    accountMenuButton.setAttribute('aria-label', 'Open account menu');
    if (returnFocus) accountMenuButton.focus();
  }

  accountMenuButton.addEventListener('click', () => {
    const isOpen = !accountDropdown.hidden;
    accountDropdown.hidden = isOpen;
    accountMenuButton.setAttribute('aria-expanded', String(!isOpen));
    accountMenuButton.setAttribute('aria-label', isOpen ? 'Open account menu' : 'Close account menu');
  });

  document.addEventListener('click', (event) => {
    if (!event.target.closest('.user-menu')) closeAccountMenu();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !accountDropdown.hidden) closeAccountMenu({ returnFocus: true });
  });

  async function submit(form, endpoint) {
    errorBox.hidden = true;
    const button = form.querySelector('button[type="submit"]');
    const original = button.textContent;
    button.disabled = true;
    button.textContent = endpoint === '/auth/login' ? 'Logging in…' : 'Creating account…';
    try {
      const credentials = {
        username: form.elements.username.value.trim(),
        password: form.elements.password.value,
      };
      const { user } = await api(endpoint, { method: 'POST', body: credentials });
      form.reset();
      await onAuthenticated(user);
    } catch (error) {
      errorBox.textContent = error.message;
      errorBox.hidden = false;
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  }

  loginForm.addEventListener('submit', (event) => {
    event.preventDefault();
    submit(loginForm, '/auth/login');
  });
  registerForm.addEventListener('submit', (event) => {
    event.preventDefault();
    submit(registerForm, '/auth/register');
  });

  document.getElementById('logout-button').addEventListener('click', async () => {
    closeAccountMenu();
    try {
      await api('/auth/logout', { method: 'POST' });
    } catch (error) {
      showToast(error.message);
    } finally {
      onLogout();
      switchMode('login');
    }
  });

  return {
    async checkSession() {
      try {
        const { user } = await api('/auth/me');
        await onAuthenticated(user);
      } catch (error) {
        if (error.status !== 401) showToast('Could not check your session. Is the server running?');
        onAnonymous();
      }
    },
  };
}
