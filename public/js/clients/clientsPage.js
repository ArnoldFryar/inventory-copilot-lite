/* clientsPage.js — create, configure, close and delete clients.
 *
 * All text from the server is written with textContent; no user value is
 * ever inserted as HTML.
 */
(function () {
  'use strict';

  var statusEl = document.getElementById('clientsStatus');
  var listEl = document.getElementById('clientList');
  var newCard = document.getElementById('newClientCard');
  var newForm = document.getElementById('newClientForm');
  var newError = document.getElementById('newClientError');
  var token = null;

  var RATIO_FIELDS = [
    ['critical_ratio', 'Critical (share of lead time)', '0.25'],
    ['urgent_ratio', 'Urgent (share of lead time)', '0.5'],
    ['excess_ratio', 'Excess (multiple of lead time)', '2'],
    ['dead_stock_ratio', 'Dead stock (multiple of lead time)', '6'],
  ];

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (key) {
      if (key === 'text') node.textContent = attrs[key];
      else if (key === 'className') node.className = attrs[key];
      else if (key in node && typeof attrs[key] !== 'string') node[key] = attrs[key];
      else node.setAttribute(key, attrs[key]);
    });
    (children || []).forEach(function (child) { if (child) node.appendChild(child); });
    return node;
  }

  function setStatus(text, kind) {
    statusEl.textContent = text || '';
    statusEl.className = kind === 'error' ? 'cx-error' : 'cx-note';
    statusEl.hidden = !text;
  }

  function api(method, path, body) {
    return fetch(path, {
      method: method,
      headers: Object.assign({ Authorization: 'Bearer ' + token }, body ? { 'Content-Type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (res) {
      if (res.status === 204) return null;
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error(data.error || 'Request failed (' + res.status + ').');
        return data;
      });
    });
  }

  function field(label, input, hint) {
    return el('label', { className: 'cx-field' }, [
      el('span', { text: label }), input, hint ? el('small', { text: hint }) : null,
    ]);
  }

  function numberInput(name, value, placeholder) {
    return el('input', { name: name, type: 'number', step: 'any', min: '0', value: value == null ? '' : String(value), placeholder: placeholder });
  }

  function readNumber(form, name) {
    var raw = form.elements[name].value.trim();
    return raw === '' ? undefined : Number(raw);
  }

  function renderClient(client) {
    var active = window.ClientContext && window.ClientContext.current();
    var isActive = active && active.id === client.id;
    var closed = Boolean(client.closed_at);
    var thresholds = client.thresholds || {};
    var ratios = thresholds.ratios || {};
    var abc = thresholds.abc || {};
    var branding = client.branding || {};
    var settings = client.settings || {};
    var message = el('p', { className: 'cx-note', role: 'status' });

    function report(text, ok) {
      message.textContent = text;
      message.className = ok ? 'cx-success' : 'cx-error';
    }

    var head = el('div', { className: 'cx-client-head' }, [
      el('div', {}, [
        el('h3', { text: client.name }),
        el('div', { className: 'cx-client-meta', text: 'Code ' + client.code + ' · created ' + new Date(client.created_at).toLocaleDateString() }),
      ]),
      el('div', { className: 'cx-actions' }, [
        closed ? el('span', { className: 'cx-pill cx-pill-closed', text: 'Closed' }) : null,
        el('span', { className: 'cx-pill ' + (client.ai_enabled ? 'cx-pill-medium' : 'cx-pill-low'), text: client.ai_enabled ? 'AI on' : 'AI off' }),
        isActive ? el('span', { className: 'cx-pill cx-pill-low', text: 'Active' }) : el('button', {
          className: 'cx-btn', type: 'button', text: 'Make active',
          onclick: function () { window.ClientContext.set(client.id); window.location.href = '/'; },
        }),
      ]),
    ]);

    // Settings form
    var form = el('form', { className: 'cx-client-settings', novalidate: true });
    var settingsGrid = el('div', { className: 'cx-form-grid' }, [
      field('Name', el('input', { name: 'name', value: client.name, maxlength: '120', required: true })),
      field('Report accent colour', el('input', { name: 'accent', value: branding.accent || '', placeholder: '#08655E', maxlength: '7' }), 'Six-digit hex, used on client reports.'),
      field('Prepared for', el('input', { name: 'preparedFor', value: branding.preparedFor || '', placeholder: 'Plant manager, Acme Toledo', maxlength: '120' }), 'Shown on the report cover.'),
    ]);
    var aiBox = el('input', { type: 'checkbox', name: 'ai_enabled', checked: Boolean(client.ai_enabled) });
    var ratioGrid = el('div', { className: 'cx-form-grid' }, RATIO_FIELDS.map(function (f) {
      return field(f[1], numberInput(f[0], ratios[f[0]], f[2]));
    }).concat([
      field('ABC: A share of annual value', numberInput('a_share', abc.a_share, '0.8')),
      field('ABC: B share of annual value', numberInput('b_share', abc.b_share, '0.95')),
    ]));
    form.appendChild(settingsGrid);
    form.appendChild(el('label', { className: 'cx-check' }, [aiBox, el('span', {
      text: 'Allow AI drafts and summaries for this client (sends selected part, PO and supplier facts to the AI provider)',
    })]));
    var matchSelect = el('select', { name: 'part_match' }, [
      el('option', { value: 'exact', text: 'Exact (case and leading zeros matter)' }),
      el('option', { value: 'normalized', text: 'Normalized (letters and digits only, leading zeros ignored)' }),
    ]);
    matchSelect.value = settings.part_match || 'exact';
    form.appendChild(el('details', {}, [
      el('summary', { text: 'Part view settings' }),
      el('div', { className: 'cx-form-grid' }, [
        field('Part number matching', matchSelect, 'How inventory, PO and PFEP part numbers are matched.'),
        field('Stale data limit (days)', numberInput('stale_days', settings.stale_days, '7'), 'Warn when PO or PFEP data is older than the inventory run by more than this.'),
        field('Drift tolerance', numberInput('drift_tolerance', settings.drift_tolerance, '0.25'), 'Flag reorder point and lead time gaps beyond this share (0.25 = 25%).'),
      ]),
    ]));
    form.appendChild(el('details', {}, [
      el('summary', { text: 'Classification thresholds (blank uses the defaults)' }),
      ratioGrid,
      el('p', { className: 'cx-note', text: 'Class-specific overrides for A, B and C items can be added through the API; these fields set the client defaults.' }),
    ]));
    form.appendChild(el('div', { className: 'cx-actions' }, [
      el('button', { className: 'cx-btn cx-btn-primary', type: 'submit', text: 'Save settings' }),
      message,
    ]));
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      var ratiosOut = {};
      RATIO_FIELDS.forEach(function (f) {
        var v = readNumber(form, f[0]);
        if (v !== undefined) ratiosOut[f[0]] = v;
      });
      var body = {
        name: form.elements.name.value,
        ai_enabled: aiBox.checked,
        branding: { accent: form.elements.accent.value.trim(), preparedFor: form.elements.preparedFor.value },
        thresholds: Object.assign({}, thresholds, { ratios: ratiosOut }),
        settings: { part_match: matchSelect.value },
      };
      var stale = readNumber(form, 'stale_days');
      var drift = readNumber(form, 'drift_tolerance');
      if (stale !== undefined) body.settings.stale_days = stale;
      if (drift !== undefined) body.settings.drift_tolerance = drift;
      var a = readNumber(form, 'a_share');
      var b = readNumber(form, 'b_share');
      if (a !== undefined || b !== undefined) body.thresholds.abc = { a_share: a, b_share: b };
      else delete body.thresholds.abc;
      api('PATCH', '/api/clients/' + client.id, body)
        .then(function () { report('Saved.', true); load(); })
        .catch(function (err) { report(err.message, false); });
    });

    // Close / reopen and delete
    var confirmInput = el('input', { name: 'confirm', autocomplete: 'off', placeholder: client.code, 'aria-label': 'Type ' + client.code + ' to confirm' });
    var deleteMsg = el('p', { className: 'cx-error', role: 'alert', hidden: true });
    var danger = el('div', { className: 'cx-danger-zone' }, [
      el('p', { className: 'cx-note', text: closed
        ? 'This client is closed: its data can be read and reported but no new files can be added.'
        : 'Close the client at the end of an engagement to stop new uploads while keeping its data.' }),
      el('div', { className: 'cx-actions' }, [
        el('button', { className: 'cx-btn', type: 'button', text: closed ? 'Reopen client' : 'Close client', onclick: function () {
          api('POST', '/api/clients/' + client.id + '/' + (closed ? 'reopen' : 'close')).then(load)
            .catch(function (err) { report(err.message, false); });
        } }),
      ]),
      el('p', { className: 'cx-note', text: 'Delete permanently removes this client and all of its saved runs, PFEP parts, PO data and mapping profiles. Type the code ' + client.code + ' to confirm.' }),
      el('div', { className: 'cx-actions' }, [
        confirmInput,
        el('button', { className: 'cx-btn cx-btn-danger', type: 'button', text: 'Delete client and data', onclick: function () {
          if (confirmInput.value.trim().toUpperCase() !== client.code) {
            deleteMsg.textContent = 'Type ' + client.code + ' to confirm.';
            deleteMsg.hidden = false;
            return;
          }
          api('DELETE', '/api/clients/' + client.id, { confirm: confirmInput.value })
            .then(function () {
              if (window.ClientContext.get() === client.id) window.ClientContext.set('');
              load();
            })
            .catch(function (err) { deleteMsg.textContent = err.message; deleteMsg.hidden = false; });
        } }),
      ]),
      deleteMsg,
    ]);

    return el('article', { className: 'card cx-client', 'aria-label': client.name }, [
      head,
      el('details', {}, [el('summary', { text: 'Settings' }), form]),
      el('details', {}, [el('summary', { text: closed ? 'Reopen or delete' : 'Close or delete' }), danger]),
    ]);
  }

  function load() {
    return api('GET', '/api/clients').then(function (data) {
      var clients = (data && data.clients) || [];
      listEl.textContent = '';
      clients.forEach(function (client) { listEl.appendChild(renderClient(client)); });
      setStatus(clients.length ? '' : 'No clients yet.');
      if (window.ClientContext) window.ClientContext.reload();
    }).catch(function (err) { setStatus(err.message, 'error'); });
  }

  newForm.addEventListener('submit', function (event) {
    event.preventDefault();
    newError.hidden = true;
    var name = newForm.elements.name.value.trim();
    if (!name) { newError.textContent = 'Enter a client name.'; newError.hidden = false; return; }
    var code = newForm.elements.code.value.trim();
    api('POST', '/api/clients', code ? { name: name, code: code } : { name: name })
      .then(function () { newForm.reset(); return load(); })
      .catch(function (err) { newError.textContent = err.message; newError.hidden = false; });
  });

  if (!window.authModule) { setStatus('Accounts are not available on this deployment.', 'error'); return; }
  window.authModule.init()
    .then(function () { return window.authModule.isConfigured() ? window.authModule.getToken() : null; })
    .then(function (t) {
      token = t;
      if (!token) {
        statusEl.textContent = '';
        statusEl.appendChild(document.createTextNode('Sign in from the '));
        statusEl.appendChild(el('a', { href: '/', text: 'Inventory page' }));
        statusEl.appendChild(document.createTextNode(' to manage clients.'));
        return;
      }
      newCard.hidden = false;
      return load();
    })
    .catch(function () { setStatus('Could not check your session. Reload the page.', 'error'); });
})();
