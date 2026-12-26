(function () {
  try {
    var raw = window.localStorage.getItem('zloft.theme') ?? window.localStorage.getItem('znote.theme'); // legacy compatibility
    var theme = raw === 'obsidian' || raw === 'night'
      ? 'obsidian'
      : raw === 'system'
        ? (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'obsidian' : 'cloud')
        : 'cloud';
    document.documentElement.dataset.theme = theme;
    var bg = theme === 'obsidian' ? '#111214' : '#f6f7fa';
    document.documentElement.style.backgroundColor = bg;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', bg);
  } catch (e) {
    // Ignore storage access errors.
  }
})();
