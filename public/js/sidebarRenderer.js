/* sidebarRenderer.js — Shared sidebar navigation renderer.
 *
 * Builds the sidebar DOM from a client-side module registry so that every
 * page (index, procurement, procurement-upload, …) shares a single source
 * of navigation markup instead of duplicating ~55 lines of HTML each.
 *
 * Usage:
 *   <nav id="appSidebar" class="app-sidebar" aria-label="Application navigation"></nav>
 *   <script src="/js/sidebarRenderer.js"></script>
 *
 * Add  data-sidebar-cmd-bar  to the <nav> to include the command-bar trigger
 * (only needed on pages that also load commandBar.js).
 */
(function () {
  'use strict';

  var nav = document.getElementById('appSidebar');
  if (!nav) return;

  // ── Client-side module registry (mirrors server/lib/modules.js) ─────────
  var MODULES = [
    {
      key: 'inventory', name: 'Inventory', shortName: 'Inventory Suite',
      icon: 'summary', path: '/',
      subPages: [
        { key: 'triage',  name: 'Review',      path: '/',                icon: 'summary' },
        { key: 'history', name: 'History',      path: '#historySection',  icon: 'history' },
        { key: 'ai',      name: 'AI drafts',    path: '#aiHelpersSection', icon: 'ai' }
      ]
    },
    {
      key: 'procurement', name: 'Procurement Copilot', shortName: 'Procurement',
      icon: 'package', path: '/procurement', badge: 'New',
      subPages: [
        { key: 'overview', name: 'Overview',   path: '/procurement',        icon: 'dashboard' },
        { key: 'upload',   name: 'Upload open POs', path: '/procurement/upload', icon: 'upload' }
      ]
    },
    {
      key: 'pfep', name: 'PFEP Register', shortName: 'PFEP',
      icon: 'list', path: '/pfep', badge: 'New',
      subPages: [
        { key: 'register', name: 'Register',    path: '/pfep',        icon: 'summary' },
        { key: 'upload',   name: 'Import register', path: '/pfep/upload', icon: 'upload' }
      ]
    }
  ];

  var pathname   = window.location.pathname;
  var showCmdBar = nav.hasAttribute('data-sidebar-cmd-bar');

  // ── Helpers ─────────────────────────────────────────────────────────────
  function esc(str) {
    var d = document.createElement('div');
    d.appendChild(document.createTextNode(str));
    return d.innerHTML;
  }

  function getCurrentModule() {
    for (var i = MODULES.length - 1; i >= 0; i--) {
      if (MODULES[i].path !== '/' && pathname.startsWith(MODULES[i].path)) {
        return MODULES[i];
      }
    }
    return MODULES[0];
  }

  function isSubPageActive(sp) {
    if (sp.path.charAt(0) === '#') return pathname === '/' && location.hash === sp.path;
    return pathname === sp.path;
  }

  function icon(name, size) {
    return '<span data-icon="' + esc(name) + '" data-icon-size="' + (size || 15) + '" data-icon-class="sidebar-nav-icon"></span>';
  }

  // ── Build ───────────────────────────────────────────────────────────────
  // Groups: the work (data modules), the analysis built from it, and account.
  var current = getCurrentModule();
  var onModulePage = ['/parts', '/report', '/clients', '/billing.html'].indexOf(pathname) === -1;
  var h = '';

  function link(href, label, iconName, active, extra) {
    var out = '<a href="' + esc(href) + '" class="sidebar-nav-item' + (extra || '') + (active ? ' is-active' : '') + '"';
    if (active) out += ' aria-current="page"';
    return out + '>' + (iconName ? icon(iconName) : '') + '<span>' + esc(label) + '</span></a>';
  }

  // Brand
  h += '<div class="sidebar-brand"><div class="sidebar-logo">';
  h += '<div class="sidebar-logo-mark" aria-hidden="true">';
  h += '<img src="/assets/logo/opscopilot-mark-white.svg" width="18" height="18" alt="" draggable="false">';
  h += '</div><div class="sidebar-logo-copy"><span class="sidebar-logo-name">OpsCopilot</span></div></div></div>';

  // Active client tag, filled by clientContext.js for signed-in users.
  h += '<div id="sidebarClient" class="sidebar-client" hidden></div>';

  h += '<div class="sidebar-nav">';
  h += '<div class="sidebar-section-label">Data</div>';
  for (var i = 0; i < MODULES.length; i++) {
    var m = MODULES[i];
    var active = onModulePage && m.key === current.key;
    h += link(m.path, m.shortName.split(' ')[0], m.icon, active && (pathname !== '/' || !location.hash));
    if (active && m.subPages) {
      for (var j = 0; j < m.subPages.length; j++) {
        var sp = m.subPages[j];
        if (sp.path === m.path) continue;
        h += '<a href="' + esc(sp.path) + '" class="sidebar-nav-item sidebar-nav-sub' + (isSubPageActive(sp) ? ' is-active' : '') + '"' +
          ' data-nav="' + esc(m.key + '-' + sp.key) + '"><span>' + esc(sp.name) + '</span></a>';
      }
    }
  }

  h += '<div class="sidebar-section-label">Analysis</div>';
  h += link('/parts', 'Part view', 'dashboard', pathname === '/parts');
  h += link('/report', 'Client report', 'summary', pathname === '/report');

  h += '<div class="sidebar-section-label">Account</div>';
  h += link('/clients', 'Clients', 'list', pathname === '/clients');
  h += link('/billing.html', 'Plan and billing', 'billing', pathname === '/billing.html');
  h += '<button type="button" class="sidebar-nav-item" data-support-trigger aria-label="Contact support">' + icon('info') + '<span>Support</span></button>';
  h += '</div>';

  // Footer
  h += '<div class="sidebar-foot">';
  if (showCmdBar) {
    h += '<button id="cmdTriggerBtn" class="cmd-trigger-btn" type="button" aria-label="Open command bar">';
    h += '<span class="cmd-trigger-label">';
    h += '<span data-icon="search" data-icon-size="13" aria-hidden="true"></span>';
    h += 'Quick actions</span>';
    h += '<span class="cmd-trigger-shortcut">Ctrl K</span>';
    h += '</button>';
  }
  h += '</div>';

  nav.innerHTML = h;
  if (pathname === '/') {
    function updateLocation() {
      document.querySelectorAll('#appSidebar a, .mobile-workspace-nav a').forEach(function (link) {
        var href = link.getAttribute('href');
        var active = href === (location.hash || '/');
        link.classList.toggle('is-active', active);
        if (active) link.setAttribute('aria-current', location.hash ? 'location' : 'page');
        else link.removeAttribute('aria-current');
      });
    }
    window.addEventListener('hashchange', updateLocation);
    updateLocation();
  }
})();
