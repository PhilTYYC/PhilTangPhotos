// The bar at the bottom of the new start page and of the albums opened from it: favorites and collections, the site's pages and social media accounts.
(() => {
  'use strict';
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const PAGES = [
    ['saved', 'Favorites', '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.8l2.8 5.9 6.4.8-4.7 4.4 1.2 6.4L12 17.2l-5.7 3.1 1.2-6.4L2.8 9.5l6.4-.8z"/></svg>', '/#saved'],
    ['about', 'About me', '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4.5 20.5a7.5 7.5 0 0 1 15 0"/></svg>'],
    ['faq', 'Help', '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.3 9.3a2.8 2.8 0 0 1 5.4 1c0 1.8-2.7 2.3-2.7 3.9M12 17.4v.1"/></svg>'],
    ['market', 'Marketplace', '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4h2.6l2.3 11h10.4l2.2-8H6M9 20v.1M17 20v.1"/></svg>'],
    ['partners', 'Partners', '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20.3S3.5 15.2 3.5 9.3A4.6 4.6 0 0 1 12 6.8a4.6 4.6 0 0 1 8.5 2.5c0 5.9-8.5 11-8.5 11z"/></svg>'],
  ];
  const SOCIAL_ICONS = {
    instagram: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4.2"/><circle cx="17.4" cy="6.6" r="1.1" fill="currentColor" stroke="none"/></svg>',
    facebook: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="currentColor"/><path d="M13.3 21.9v-7.1h2.4l.4-2.8h-2.8v-1.8c0-.8.2-1.4 1.4-1.4h1.5V6.3a19 19 0 0 0-2.2-.1c-2.2 0-3.7 1.3-3.7 3.8V12H7.9v2.8h2.4v7.1z" fill="var(--panel, #fff)"/></svg>',
  };
  let bar = null, current = '';
  // config: what /api/config answers. Partners is there once an admin has added one, as on the classic site.
  function paint(config) {
    if (!bar) {
      bar = document.createElement('nav');
      bar.className = 'new-bar'; bar.setAttribute('aria-label', 'Site pages');
      document.body.append(bar);
      document.documentElement.classList.add('has-new-bar');
    }
    bar.innerHTML = PAGES.filter(([k]) => k !== 'partners' || config.sponsors?.length)
      .map(([k, name, icon, href]) => `<a href="${href || `/view#${k}`}" data-page="${k}">${icon}<span>${name}</span></a>`).join('')
      + (config.social || []).map((x) => { const site = x.kind === 'instagram' ? 'Instagram' : 'Facebook'; return `<a class="nb-social" href="${esc(x.url)}" target="_blank" rel="noopener" aria-label="${site}: ${esc(x.name)}" title="${site}: ${esc(x.name)}"><span class="social-ico ${x.kind === 'instagram' ? 'ig' : 'fb'}">${SOCIAL_ICONS[x.kind] || ''}</span></a>`; }).join('');
    mark(current);
  }
  function mark(key) { // the page that is open, if any
    current = key;
    for (const a of bar?.querySelectorAll('[data-page]') || []) if (a.dataset.page === key) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  window.PtpBar = { paint, mark };
})();
