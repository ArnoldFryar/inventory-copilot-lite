/* clientContext.js — the active client (engagement) for this browser.
 *
 * Load after auth.js and before any script that calls the API. It:
 *   - remembers the active client id in localStorage
 *   - adds an X-Client-Id header to same-origin /api and /upload requests
 *   - fills the sidebar client switcher (#sidebarClient) for signed-in users
 *
 * Without a stored client the server uses the user's default client, so the
 * app works the same for accounts that never create a second client.
 *
 * Public API: window.ClientContext = { get, set, list, current, ready }
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'opscopilot.activeClient';
  var clients = [];
  var readyResolve;
  var ready = new Promise(function (resolve) { readyResolve = resolve; });

  function stored() {
    try { return window.localStorage.getItem(STORAGE_KEY) || ''; } catch (_) { return ''; }
  }

  function store(id) {
    try {
      if (id) window.localStorage.setItem(STORAGE_KEY, id);
      else window.localStorage.removeItem(STORAGE_KEY);
    } catch (_) { /* storage unavailable: the default client applies */ }
  }

  // ── Header injection ──────────────────────────────────────────────────────
  var nativeFetch = window.fetch.bind(window);
  function scoped(url) {
    try {
      var target = new URL(url, window.location.href);
      return target.origin === window.location.origin &&
        (target.pathname.indexOf('/api/') === 0 || target.pathname === '/upload');
    } catch (_) { return false; }
  }

  window.fetch = function (input, init) {
    var id = stored();
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    if (!id || !scoped(url)) return nativeFetch(input, init);
    var options = Object.assign({}, init || {});
    var headers = new Headers(options.headers || (input instanceof Request ? input.headers : undefined));
    if (!headers.has('X-Client-Id')) headers.set('X-Client-Id', id);
    options.headers = headers;
    return nativeFetch(input, options);
  };

  // ── Switcher ──────────────────────────────────────────────────────────────
  function esc(value) {
    var d = document.createElement('div');
    d.appendChild(document.createTextNode(String(value == null ? '' : value)));
    return d.innerHTML;
  }

  function current() {
    var id = stored();
    for (var i = 0; i < clients.length; i++) if (clients[i].id === id) return clients[i];
    for (var j = 0; j < clients.length; j++) if (!clients[j].closed_at && clients[j].code === 'DEFAULT') return clients[j];
    for (var k = 0; k < clients.length; k++) if (!clients[k].closed_at) return clients[k];
    return null;
  }

  function render() {
    var host = document.getElementById('sidebarClient');
    if (!host) return;
    if (!clients.length) { host.hidden = true; return; }
    var active = current();
    var options = clients.map(function (c) {
      var label = c.name + (c.closed_at ? ' (closed)' : '');
      return '<option value="' + esc(c.id) + '"' + (active && active.id === c.id ? ' selected' : '') + '>' + esc(label) + '</option>';
    }).join('');
    host.innerHTML =
      '<label class="sidebar-client-label" for="sidebarClientSelect">Client</label>' +
      '<span class="sidebar-client-code" aria-hidden="true">' + esc(active ? active.code : '') + '</span>' +
      '<div class="sidebar-client-row">' +
        '<select id="sidebarClientSelect" class="sidebar-client-select">' + options + '</select>' +
      '</div>';
    host.hidden = false;
    document.getElementById('sidebarClientSelect').addEventListener('change', function (event) {
      set(event.target.value);
      // Reload so every view re-reads its data for the new client.
      window.location.reload();
    });
  }

  function set(id) {
    store(id);
    render();
  }

  function load() {
    if (!window.authModule) { readyResolve(null); return; }
    window.authModule.init()
      .then(function () {
        if (!window.authModule.isConfigured()) return null;
        return window.authModule.getToken();
      })
      .then(function (token) {
        if (!token) return null;
        return nativeFetch('/api/clients', { headers: { Authorization: 'Bearer ' + token } })
          .then(function (res) { return res.ok ? res.json() : null; });
      })
      .then(function (data) {
        clients = (data && data.clients) || [];
        // A stored id from another account or a deleted client is dropped.
        if (stored() && !clients.some(function (c) { return c.id === stored(); })) store('');
        render();
        readyResolve(current());
      })
      .catch(function () { readyResolve(null); });
  }

  window.ClientContext = {
    get: stored,
    set: set,
    list: function () { return clients.slice(); },
    current: current,
    ready: ready,
    reload: load,
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', load);
  else load();
  if (window.authModule && typeof window.authModule.onAuthChange === 'function') {
    window.authModule.init().then(function () {
      window.authModule.onAuthChange(function (event) {
        if (event === 'SIGNED_OUT') { clients = []; store(''); render(); }
        if (event === 'SIGNED_IN') load();
      });
    }).catch(function () {});
  }
})();
