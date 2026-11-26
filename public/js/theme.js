(() => {
  const key = 'waypoint-theme';
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  let preference;
  try {
    preference = localStorage.getItem(key);
  } catch {
    /* Theme still works when storage is unavailable. */
  }
  const valid = (value) => value === 'dark' || value === 'light';
  function apply() {
    const theme = (() => {
      if (valid(preference)) {
        return preference;
      }
      if (system.matches) {
        return 'dark';
      }
      return 'light';
    })();
    document.documentElement.dataset.theme = theme;
    /** @type {HTMLMetaElement} */ (
      document.querySelector('meta[name="theme-color"]')
    ).content = theme === 'dark' ? '#151e22' : '#f7f8fa';
    const button = document.getElementById('theme-toggle');
    if (button) {
      button.setAttribute('aria-pressed', String(theme === 'dark'));
      button.setAttribute(
        'aria-label',
        theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode',
      );
      button.title = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
    }
    window.dispatchEvent(new Event('themechange'));
  }
  apply();
  system.addEventListener('change', () => {
    if (!valid(preference)) apply();
  });
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) {
      preference = event.newValue;
      apply();
    }
  });
  document.addEventListener('DOMContentLoaded', () => {
    apply();
    document.getElementById('theme-toggle').addEventListener('click', () => {
      preference = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      try {
        localStorage.setItem(key, preference);
      } catch {
        /* Keep the choice for this page even without storage. */
      }
      apply();
    });
  });
})();
