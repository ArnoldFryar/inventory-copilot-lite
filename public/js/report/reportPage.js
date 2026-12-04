/* reportPage.js — renders the client report from /api/report.
 *
 * Everything is built with DOM nodes and textContent; no server value is
 * inserted as HTML. Print or "Save as PDF" from the browser produces the PDF.
 */
(function () {
  'use strict';

  var root = document.getElementById('report');
  var token = null;
  var usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  var num = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
  var SVG = 'http://www.w3.org/2000/svg';

  function money(value) { return value === null || value === undefined || !isFinite(value) ? '—' : usd.format(value); }
  function fmt(value) { return value === null || value === undefined || !isFinite(value) ? '—' : num.format(value); }
  function day(iso) { return iso ? new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }) : ''; }

  function node(tag, text, className) {
    var n = document.createElement(tag);
    if (text !== undefined && text !== null) n.textContent = text;
    if (className) n.className = className;
    return n;
  }

  function section(title, id) {
    var s = node('section');
    if (id) s.id = id;
    s.appendChild(node('h2', title));
    root.appendChild(s);
    return s;
  }

  function table(headers, rows, numeric) {
    var t = node('table');
    var head = t.createTHead().insertRow();
    headers.forEach(function (h, i) { head.appendChild(node('th', h, numeric && numeric[i] ? 'num' : null)); });
    var body = t.createTBody();
    rows.forEach(function (row) {
      var tr = body.insertRow();
      row.forEach(function (value, i) { tr.appendChild(node('td', value, numeric && numeric[i] ? 'num' : null)); });
    });
    return t;
  }

  function kpi(value, label) {
    var box = node('div', null, 'report-kpi');
    box.appendChild(node('strong', value));
    box.appendChild(node('span', label));
    return box;
  }

  // Horizontal bars, one hue, values labelled. A bar's measure differs by
  // status (shortage value, excess dollars or full value), named under it.
  function valueChart(items) {
    var measured = items.filter(function (item) { return item.status !== 'Healthy' && item.count > 0; });
    var max = Math.max.apply(null, measured.map(function (item) { return item.value; }).concat([1]));
    var rowH = 46, left = 200, width = 760, barW = 400, top = 8;
    var svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + width + ' ' + (top + measured.length * rowH));
    svg.setAttribute('class', 'report-chart');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Dollar value by status: ' + measured.map(function (item) {
      return item.label + ' ' + money(item.value);
    }).join(', '));
    var measureLabel = { shortage_value: 'shortage value', excess_value: 'excess above target', value: 'full value' };
    measured.forEach(function (item, i) {
      var y = top + i * rowH;
      var g = document.createElementNS(SVG, 'g');
      var title = document.createElementNS(SVG, 'title');
      title.textContent = item.label + ': ' + money(item.value) + ' (' + measureLabel[item.measure] + ', ' + item.count + ' parts)';
      g.appendChild(title);
      var label = document.createElementNS(SVG, 'text');
      label.setAttribute('x', '0'); label.setAttribute('y', String(y + 16));
      label.textContent = item.label;
      g.appendChild(label);
      var sub = document.createElementNS(SVG, 'text');
      sub.setAttribute('x', '0'); sub.setAttribute('y', String(y + 32)); sub.setAttribute('class', 'sub');
      sub.textContent = item.count + (item.count === 1 ? ' part' : ' parts') + ' \u00b7 ' + measureLabel[item.measure];
      g.appendChild(sub);
      var track = document.createElementNS(SVG, 'rect');
      track.setAttribute('class', 'track'); track.setAttribute('x', String(left)); track.setAttribute('y', String(y + 8));
      track.setAttribute('width', String(barW)); track.setAttribute('height', '18'); track.setAttribute('rx', '4');
      g.appendChild(track);
      var w = item.value > 0 ? Math.max(4, Math.round((item.value / max) * barW)) : 0;
      if (w) {
        // Square at the baseline, 4px rounded at the data end.
        var bar = document.createElementNS(SVG, 'path');
        bar.setAttribute('class', 'bar');
        var x0 = left, y0 = y + 8, h = 18, r = Math.min(4, w);
        bar.setAttribute('d', 'M' + x0 + ' ' + y0 + 'H' + (x0 + w - r) + 'Q' + (x0 + w) + ' ' + y0 + ' ' + (x0 + w) + ' ' + (y0 + r) +
          'V' + (y0 + h - r) + 'Q' + (x0 + w) + ' ' + (y0 + h) + ' ' + (x0 + w - r) + ' ' + (y0 + h) + 'H' + x0 + 'Z');
        g.appendChild(bar);
      }
      var value = document.createElementNS(SVG, 'text');
      value.setAttribute('x', String(left + barW + 12)); value.setAttribute('y', String(y + 22)); value.setAttribute('class', 'value');
      value.textContent = money(item.value);
      g.appendChild(value);
      svg.appendChild(g);
    });
    return svg;
  }

  function render(r) {
    root.textContent = '';
    root.style.setProperty('--accent', r.meta.accent);
    document.documentElement.style.setProperty('--accent', r.meta.accent);
    document.title = r.meta.client.name + ' inventory review';

    // Cover
    var cover = node('header', null, 'report-cover');
    cover.appendChild(node('p', 'Inventory review', 'report-eyebrow'));
    cover.appendChild(node('h1', r.meta.client.name));
    var dl = node('dl');
    [['Prepared for', r.meta.prepared_for], ['Prepared by', r.meta.prepared_by], ['Date', day(r.meta.generated_at)],
      ['Data', r.meta.run.file_name + ', analyzed ' + day(r.meta.run.analyzed_at) + ' (' + fmt(r.meta.run.rows) + ' rows)']]
      .forEach(function (pair) {
        if (!pair[1]) return;
        dl.appendChild(node('dt', pair[0]));
        dl.appendChild(node('dd', pair[1]));
      });
    cover.appendChild(dl);
    root.appendChild(cover);

    // Headline
    var h = r.headline;
    var kpis = node('div', null, 'report-kpis');
    kpis.appendChild(kpi(h.priced ? money(h.total_value) : '—', 'Inventory value'));
    kpis.appendChild(kpi(h.priced ? money(h.opportunity_value) : '—', 'Working-capital opportunity'));
    kpis.appendChild(kpi(fmt(h.urgent + h.below_lead_time) + (h.shortage_net !== null ? ' → ' + fmt(h.shortage_net) : ''),
      h.shortage_net !== null ? 'Shortages on hand → after open POs' : 'Parts at shortage risk'));
    kpis.appendChild(kpi(h.priced ? money(h.no_movement_value) : fmt(h.no_movement), h.priced ? 'No movement' : 'Parts with no movement'));
    root.appendChild(kpis);

    var findings = section('Findings');
    var list = node('ul', null, 'report-findings');
    r.narrative.forEach(function (line) { list.appendChild(node('li', line)); });
    findings.appendChild(list);

    if (h.priced && r.valueByStatus.some(function (item) { return item.status !== 'Healthy' && item.count > 0; })) {
      var chart = section('Where the dollars are');
      chart.appendChild(valueChart(r.valueByStatus));
      chart.appendChild(node('p', 'Bars show shortage value for stockout risk, dollars above target for excess and dead stock, and full value for no movement.', 'note'));
    }

    if (r.topExceptions.length) {
      var top = section('Top exceptions by value at risk');
      top.appendChild(table(['Part', 'Site', 'ABC', 'Status', 'On hand', 'Coverage', 'Lead time', 'Value at risk', 'Next step'],
        r.topExceptions.map(function (row) {
          return [row.part_number, row.site, row.abc_class, row.status_label, fmt(row.on_hand),
            row.coverage === null ? '—' : fmt(row.coverage) + ' d', fmt(row.lead_time) + ' d', money(row.value_at_risk), row.recommended_action];
        }), [false, false, false, false, true, true, true, true, false]));
    }
    if (r.unpricedShortages.length) {
      var unpriced = section('Shortages without a unit cost');
      unpriced.appendChild(table(['Part', 'Site', 'Status', 'Coverage', 'Lead time'], r.unpricedShortages.map(function (row) {
        return [row.part_number, row.site, row.status_label, row.coverage === null ? '—' : fmt(row.coverage) + ' d', fmt(row.lead_time) + ' d'];
      }), [false, false, false, true, true]));
    }

    if (r.partView) {
      var pv = r.partView;
      var s = pv.summary;
      var join = section('Open orders and PFEP');
      join.className = 'report-page-break';
      if (pv.warnings.length) {
        var warn = node('ul', null, 'report-warnings');
        pv.warnings.forEach(function (w) { warn.appendChild(node('li', w.message)); });
        join.appendChild(warn);
      }
      join.appendChild(table(['Measure', 'Parts'], [
        ['Shortages on hand', fmt(s.shortage_gross)], ['Shortages after open POs due inside lead time', fmt(s.shortage_net)],
        ['Covered by open POs', fmt(s.covered_by_po)], ['Relying on a late PO', fmt(s.late_dependencies)],
        ['Below min', fmt(s.below_min)], ['Below reorder point', fmt(s.below_reorder_point)],
        ['Above max' + (s.value_above_max ? ' (' + money(s.value_above_max) + ' above max)' : ''), fmt(s.above_max)],
        ['Parameters out of line with usage or lead time', fmt(s.drift)],
      ], [false, true]));
      join.appendChild(node('p', 'PFEP records found for ' + Math.round(pv.matching.pfep_match_rate * 100) + '% of inventory parts and open PO lines for ' +
        Math.round(pv.matching.po_match_rate * 100) + '% (' + pv.matching.mode + ' part-number matching).', 'note'));
      if (pv.lateDependencies.length) {
        join.appendChild(node('h3', 'Shortages that depend on late purchase orders'));
        join.appendChild(table(['Part', 'Site', 'Late PO lines'], pv.lateDependencies.map(function (row) { return [row.part_number, row.site, row.late_po]; })));
      }
      if (pv.belowMin.length) {
        join.appendChild(node('h3', 'Parts below PFEP min'));
        join.appendChild(table(['Part', 'Site', 'On hand', 'Min', 'After open POs'], pv.belowMin.map(function (row) {
          return [row.part_number, row.site, fmt(row.on_hand), fmt(row.min_qty), row.net_status];
        }), [false, false, true, true, false]));
      }
    }

    if (r.comparison) {
      var c = r.comparison;
      var since = section('Since the last review');
      var rows = [['Compared with', c.prior_file + ' (' + day(c.prior_date) + ')'], ['Urgent shortages resolved', fmt(c.resolved_urgent)],
        ['New urgent shortages', fmt(c.new_urgent)], ['Parts that worsened / improved', fmt(c.worsened) + ' / ' + fmt(c.improved)],
        ['Parts new to / gone from the file', fmt(c.added) + ' / ' + fmt(c.removed)]];
      if (c.value_change) {
        rows.push(['Working-capital opportunity', money(c.value_change.prior.opportunity_value) + ' → ' + money(c.value_change.current.opportunity_value)]);
        rows.push(['Inventory value', money(c.value_change.prior.total_value) + ' → ' + money(c.value_change.current.total_value)]);
      }
      since.appendChild(table(['', ''], rows));
    }

    if (h.priced && r.abc) {
      var seg = section('Segmentation');
      var two = node('div', null, 'report-two');
      var abcBox = node('div');
      abcBox.appendChild(node('h3', 'ABC classes (annual usage value)'));
      abcBox.appendChild(table(['Class', 'Parts', 'Inventory value', 'Annual usage value'], ['A', 'B', 'C'].map(function (cls) {
        var a = r.abc[cls] || {};
        return [cls, fmt(a.count), money(a.value), money(a.annual_usage_value)];
      }), [false, true, true, true]));
      two.appendChild(abcBox);
      var agingBox = node('div');
      agingBox.appendChild(node('h3', 'Aging of no-movement and dead stock'));
      var withDates = r.aging.some(function (a) { return a.count; });
      agingBox.appendChild(withDates ? table(['Since last issue', 'Parts', 'Value'], r.aging.map(function (a) {
        return [a.bucket, fmt(a.count), money(a.value)];
      }), [false, true, true]) : node('p', 'Add a last issue date column to age slow stock.', 'note'));
      two.appendChild(agingBox);
      seg.appendChild(two);
    }

    var gaps = section('Data gaps');
    var g = r.dataGaps;
    gaps.appendChild(table(['Gap', 'Rows'], [
      ['Rows missing or invalid inputs (no rating)', fmt(g.needs_data)],
      ['Rows without a unit cost', g.missing_cost === null ? '—' : fmt(g.missing_cost)],
      ['Duplicate part, site and unit combinations', fmt(g.duplicates)],
      ['Zero usage with nothing on hand', fmt(g.zero_usage_no_stock)],
    ], [false, true]));

    var m = r.methodology;
    var method = section('Methodology and assumptions');
    var notes = node('ul', null, 'report-findings');
    m.notes.forEach(function (n) { notes.appendChild(node('li', n)); });
    method.appendChild(notes);
    var settings = [['Usage basis', m.usage_period_days > 1 ? 'Totals over ' + m.usage_period_days + ' calendar days' : 'Per calendar day'],
      ['Lead time input', m.lead_time_unit === 'calendar_weeks' ? 'Calendar weeks, converted to days' : 'Calendar days'],
      ['ABC shares', m.abc_shares ? 'A to ' + Math.round(m.abc_shares.a_share * 100) + '%, B to ' + Math.round(m.abc_shares.b_share * 100) + '% of annual value' : '—'],
      ['Unit cost sources', m.cost_sources ? 'file ' + m.cost_sources.file + ', from extended value ' + m.cost_sources.derived + ', from PFEP ' + m.cost_sources.pfep + ', missing ' + m.cost_sources.missing : '—'],
      ['Rule version', m.rule_version]];
    Object.keys(m.class_overrides || {}).forEach(function (cls) {
      settings.push(['Class ' + cls + ' overrides', Object.keys(m.class_overrides[cls]).map(function (k) { return k.replace(/_/g, ' ') + ' ' + m.class_overrides[cls][k]; }).join(', ')]);
    });
    method.appendChild(table(['Setting', 'Value'], settings));

    document.getElementById('printReport').disabled = false;
    document.getElementById('downloadWorkbook').disabled = false;
  }

  function fail(message) {
    root.textContent = '';
    root.appendChild(node('p', message, 'report-status error'));
  }

  document.getElementById('printReport').addEventListener('click', function () { window.print(); });
  document.getElementById('downloadWorkbook').addEventListener('click', function () {
    var button = this;
    button.disabled = true;
    fetch('/api/report.xlsx' + window.location.search, { headers: { Authorization: 'Bearer ' + token } })
      .then(function (res) {
        if (!res.ok) return res.json().then(function (body) { throw new Error(body.error || 'Download failed.'); });
        var name = (res.headers.get('Content-Disposition') || '').match(/filename="?([^";]+)"?/);
        return res.blob().then(function (blob) {
          var link = document.createElement('a');
          link.href = URL.createObjectURL(blob);
          link.download = name ? name[1] : 'inventory-review.xlsx';
          document.body.appendChild(link);
          link.click();
          setTimeout(function () { URL.revokeObjectURL(link.href); link.remove(); }, 1000);
        });
      })
      .catch(function (err) { document.getElementById('toolbarStatus').textContent = err.message; })
      .then(function () { button.disabled = false; });
  });

  if (!window.authModule) { fail('Accounts are not available on this deployment.'); return; }
  window.authModule.init()
    .then(function () { return window.authModule.isConfigured() ? window.authModule.getToken() : null; })
    .then(function (t) {
      token = t;
      if (!token) { fail('Sign in from the Inventory page to open client reports.'); return; }
      return fetch('/api/report' + window.location.search, { headers: { Authorization: 'Bearer ' + token } })
        .then(function (res) {
          return res.json().catch(function () { return {}; }).then(function (body) {
            if (!res.ok) throw new Error(body.error || 'The report could not be built.');
            render(body);
          });
        });
    })
    .catch(function (err) { fail(err.message || 'The report could not be built.'); });
})();
