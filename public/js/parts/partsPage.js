/* partsPage.js — the joined part view for the active client.
 *
 * Reads /api/parts and renders summary tiles, match rates and a filterable
 * table with a per-part drill-down. All server text is set with textContent.
 */
(function () {
  'use strict';

  var PAGE = 100;
  var el = function (id) { return document.getElementById(id); };
  var number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
  var money = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  var percent = function (value) { return Math.round((value || 0) * 100) + '%'; };
  var SHORTAGE = { 'Urgent Stockout Risk': true, 'Stockout Risk': true };
  var LABELS = {
    'Urgent Stockout Risk': 'Urgent', 'Stockout Risk': 'Below lead time', 'Potential Dead Stock': 'Possible dead stock',
    'Excess Inventory': 'Excess', 'No Movement': 'No movement', 'No Usage Data': 'Zero usage', Invalid: 'Needs data', Healthy: 'Healthy',
  };
  var TONES = { 'Urgent Stockout Risk': 'high', 'Stockout Risk': 'medium', 'Potential Dead Stock': 'medium', 'No Movement': 'medium',
    'Excess Inventory': 'medium', Healthy: 'low' };
  var COMPLIANCE_TONES = { 'Below min': 'high', 'Below reorder point': 'medium', 'Above max': 'medium', 'Within range': 'low' };

  var data = null;
  var filtered = [];
  var page = 0;

  function node(tag, text, className) {
    var n = document.createElement(tag);
    if (text !== undefined && text !== null) n.textContent = text;
    if (className) n.className = className;
    return n;
  }
  function pill(text, tone) { return node('span', text, 'cx-pill' + (tone ? ' cx-pill-' + tone : '')); }
  function fmt(value) { return value === null || value === undefined || !isFinite(value) ? '—' : number.format(value); }
  function days(value) { return value === null || value === undefined || !isFinite(value) ? '—' : number.format(value) + ' d'; }
  function status(name) { return pill(LABELS[name] || name, TONES[name]); }
  function setStatus(text, isError) {
    el('partsStatus').textContent = text || '';
    el('partsStatus').className = isError ? 'cx-error' : 'cx-note';
    el('partsStatus').hidden = !text;
  }

  function kpi(value, label) {
    var box = node('div', null, 'cx-kpi');
    box.appendChild(node('strong', value));
    box.appendChild(node('span', label));
    return box;
  }

  function renderHeader() {
    var c = data.client || {};
    el('partsTitle').textContent = 'Part view' + (c.name ? ': ' + c.name : '');
    var bits = ['Inventory: ' + data.inventoryRun.file_name + ' (' + new Date(data.inventoryRun.uploaded_at).toLocaleDateString() + ')'];
    bits.push(data.procurementRun
      ? 'Open POs: ' + data.procurementRun.file_name + ' (' + new Date(data.procurementRun.uploaded_at).toLocaleDateString() + ')'
      : 'Open POs: none loaded');
    bits.push(data.pfep.parts ? 'PFEP: ' + fmt(data.pfep.parts) + ' parts' + (data.pfep.asOf ? ' (imported ' + new Date(data.pfep.asOf).toLocaleDateString() + ')' : '') : 'PFEP: none loaded');
    el('partsSources').textContent = bits.join(' · ');
    el('partsReportLink').hidden = false;

    var warnings = el('partsWarnings');
    warnings.textContent = '';
    (data.warnings || []).forEach(function (w) { warnings.appendChild(node('li', w.message)); });
    warnings.hidden = !(data.warnings || []).length;

    var s = data.summary;
    var tiles = el('partsKpis');
    tiles.textContent = '';
    tiles.appendChild(kpi(fmt(s.shortage_gross) + ' → ' + fmt(s.shortage_net), 'Shortages on hand → after open POs'));
    tiles.appendChild(kpi(fmt(s.covered_by_po), 'Shortages covered by open POs'));
    tiles.appendChild(kpi(fmt(s.late_dependencies), 'Shortages relying on a late PO'));
    tiles.appendChild(kpi(fmt(s.below_min) + ' / ' + fmt(s.below_reorder_point), 'Below min / below reorder point'));
    tiles.appendChild(kpi(fmt(s.above_max), 'Above max' + (s.value_above_max ? ', ' + money.format(s.value_above_max) + ' over' : '')));
    tiles.appendChild(kpi(fmt(s.drift), 'Parts with parameter drift'));
    tiles.hidden = false;

    var m = data.matching;
    var body = el('matchingBody');
    body.textContent = '';
    var p = node('p', 'PFEP records found for ' + percent(m.pfep_match_rate) + ' of ' + fmt(m.inventory_parts) +
      ' inventory parts; open PO lines found for ' + percent(m.po_match_rate) + '. Matching: ' +
      (m.mode === 'normalized' ? 'normalized (letters and digits, leading zeros ignored).' : 'exact.'));
    body.appendChild(p);
    if (m.normalized_would_match) {
      var hint = node('p', m.normalized_would_match + ' more parts would match PFEP if part numbers were normalized, for example ' +
        m.normalized_examples.map(function (e) { return e.inventory + ' ↔ ' + e.pfep; }).join(', ') +
        '. Switch part matching to normalized in the client settings if these are the same parts.', 'cx-note');
      body.appendChild(hint);
    }
    if (m.unmatched_inventory_examples.length && m.pfep_parts) {
      body.appendChild(node('p', 'Inventory parts without a PFEP record include: ' + m.unmatched_inventory_examples.join(', ') + '.', 'cx-note'));
    }
    el('partsMatching').hidden = false;
  }

  function matches(part, filter) {
    switch (filter) {
      case '': return true;
      case 'attention':
        return SHORTAGE[part.net_status] || part.covered_by_po || part.late_dependencies > 0 ||
          part.compliance === 'Below min' || part.compliance === 'Below reorder point' || part.compliance === 'Above max' || part.drift.length > 0;
      case 'net_shortage': return Boolean(SHORTAGE[part.net_status]);
      case 'covered': return part.covered_by_po;
      case 'late': return part.late_dependencies > 0;
      case 'drift': return part.drift.length > 0;
      default: return part.compliance === filter;
    }
  }

  function applyFilters() {
    var query = el('partsSearch').value.trim().toLowerCase();
    var filter = el('partsFilter').value;
    filtered = data.parts.filter(function (part) {
      return matches(part, filter) && (!query ||
        (part.part_number + ' ' + part.site + ' ' + part.supplier).toLowerCase().indexOf(query) !== -1);
    });
    page = 0;
    renderTable();
  }

  function renderTable() {
    var body = el('partsBody');
    body.textContent = '';
    var start = page * PAGE;
    filtered.slice(start, start + PAGE).forEach(function (part) {
      var tr = document.createElement('tr');
      var id = node('td');
      id.appendChild(node('strong', part.part_number));
      if (part.site) { id.appendChild(document.createElement('br')); id.appendChild(node('small', part.site)); }
      tr.appendChild(id);
      tr.appendChild(node('td', part.abc_class || '—'));
      tr.appendChild(node('td', fmt(part.on_hand), 'num'));
      var gross = node('td'); gross.appendChild(status(part.gross_status));
      gross.appendChild(node('div', days(part.gross_coverage), 'cx-note'));
      tr.appendChild(gross);
      var net = node('td'); net.appendChild(status(part.net_status));
      net.appendChild(node('div', days(part.net_coverage) + (part.late_dependencies ? ' · ' + part.late_dependencies + ' late PO' : ''), 'cx-note'));
      tr.appendChild(net);
      tr.appendChild(node('td', fmt(part.open_qty_in_window), 'num'));
      tr.appendChild(node('td', part.pfep_found ? [fmt(part.min_qty), fmt(part.max_qty), fmt(part.reorder_point)].join(' / ') : '—', 'num'));
      var pf = node('td'); pf.appendChild(pill(part.compliance, COMPLIANCE_TONES[part.compliance]));
      if (part.drift.length) pf.appendChild(node('div', part.drift.length + ' drift', 'cx-note'));
      tr.appendChild(pf);
      var actions = node('td');
      var button = node('button', 'Details', 'cx-btn');
      button.type = 'button';
      button.setAttribute('aria-label', 'Details for ' + part.part_number + (part.site ? ' at ' + part.site : ''));
      button.addEventListener('click', function () { showPart(part); });
      actions.appendChild(button);
      tr.appendChild(actions);
      body.appendChild(tr);
    });
    if (!filtered.length) {
      var empty = document.createElement('tr');
      var td = node('td', 'No parts match these filters.');
      td.colSpan = 9;
      empty.appendChild(td);
      body.appendChild(empty);
    }
    var pages = Math.max(1, Math.ceil(filtered.length / PAGE));
    el('partsPrev').disabled = page === 0;
    el('partsNext').disabled = page >= pages - 1;
    el('partsPage').textContent = 'Page ' + (page + 1) + ' of ' + pages;
    el('partsCount').textContent = fmt(filtered.length) + ' of ' + fmt(data.parts.length) + ' parts';
  }

  function poTable(lines, withReason) {
    var table = node('table', null, 'cx-table');
    var head = table.createTHead().insertRow();
    ['PO', 'Supplier', 'Open qty', 'Due', 'Days late'].concat(withReason ? ['Not counted because'] : []).forEach(function (h) {
      head.appendChild(node('th', h));
    });
    var tbody = table.createTBody();
    lines.forEach(function (line) {
      var tr = tbody.insertRow();
      [line.po_number + (line.line_number ? '-' + line.line_number : ''), line.supplier || '—', fmt(line.open_qty), line.due_date || '—',
        line.days_late ? String(line.days_late) : '—'].concat(withReason ? [line.reason] : []).forEach(function (v) {
        tr.appendChild(node('td', v));
      });
    });
    return table;
  }

  function showPart(part) {
    el('partDialogTitle').textContent = part.part_number + (part.site ? ' at ' + part.site : '');
    var body = el('partDialogBody');
    body.textContent = '';
    var facts = document.createElement('dl');
    facts.className = 'cx-facts';
    [['Description', part.description], ['Supplier', part.supplier], ['ABC class', part.abc_class],
      ['On hand', fmt(part.on_hand)], ['Usage per day', fmt(part.daily_usage)], ['Lead time', days(part.lead_time)],
      ['On-hand coverage', days(part.gross_coverage) + ' (' + (LABELS[part.gross_status] || part.gross_status) + ')'],
      ['Coverage after open POs', days(part.net_coverage) + ' (' + (LABELS[part.net_status] || part.net_status) + ')'],
      ['Replenishment', part.replenishment_method], ['PFEP lead time', part.pfep_lead_time === null ? null : days(part.pfep_lead_time)],
      ['Min / max / ROP', part.pfep_found ? [fmt(part.min_qty), fmt(part.max_qty), fmt(part.reorder_point)].join(' / ') : null],
      ['PFEP status', part.compliance + (part.value_above_max ? ' (' + money.format(part.value_above_max) + ' above max)' : '')],
    ].forEach(function (pair) {
      if (pair[1] === null || pair[1] === undefined || pair[1] === '') return;
      facts.appendChild(node('dt', pair[0]));
      facts.appendChild(node('dd', pair[1]));
    });
    body.appendChild(facts);
    if (part.drift.length) {
      body.appendChild(node('h4', 'Parameter drift'));
      var list = document.createElement('ul');
      part.drift.forEach(function (d) { list.appendChild(node('li', d.message)); });
      body.appendChild(list);
    }
    body.appendChild(node('h4', 'Open PO lines counted (due inside the lead time)'));
    body.appendChild(part.po_lines.length ? poTable(part.po_lines, false) : node('p', 'None.', 'cx-note'));
    if (part.po_lines_outside.length) {
      body.appendChild(node('h4', 'Open PO lines not counted'));
      body.appendChild(poTable(part.po_lines_outside, true));
    }
    el('partDialog').showModal();
  }

  el('partsSearch').addEventListener('input', function () { clearTimeout(applyFilters.timer); applyFilters.timer = setTimeout(applyFilters, 140); });
  el('partsFilter').addEventListener('change', applyFilters);
  el('partsPrev').addEventListener('click', function () { page--; renderTable(); });
  el('partsNext').addEventListener('click', function () { page++; renderTable(); });

  function load(token) {
    return fetch('/api/parts', { headers: { Authorization: 'Bearer ' + token } })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (body) {
          if (!res.ok) throw new Error(body.error || 'The part view could not be loaded.');
          return body;
        });
      })
      .then(function (body) {
        data = body;
        setStatus('');
        renderHeader();
        el('partsTableCard').hidden = false;
        applyFilters();
      })
      .catch(function (err) { setStatus(err.message, true); });
  }

  if (!window.authModule) { setStatus('Accounts are not available on this deployment.', true); return; }
  window.authModule.init()
    .then(function () { return window.authModule.isConfigured() ? window.authModule.getToken() : null; })
    .then(function (token) {
      if (!token) { setStatus('Sign in from the Inventory page to see the part view.', true); return; }
      return load(token);
    })
    .catch(function () { setStatus('Could not check your session. Reload the page.', true); });
})();
