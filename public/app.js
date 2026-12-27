(() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  const state = {
    tab: 'check',
    catalog: { items: [], units: [], suppliers: [] },
    submissions: [],
    live: { submissions: [] },
    draft: loadDraft(),
    staffName: localStorage.getItem('ssc.staffName') || '',
    query: '',
    supplierFilter: 'all',
    setupQuery: '',
    expanded: {},
    done: null,
    editingItem: null,
    pollTimer: null,
    ownerUnlocked: false,
    ownerConfigured: false,
    pendingTab: null
  };

  function today() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function loadDraft() {
    try {
      const saved = JSON.parse(localStorage.getItem('ssc.draft') || 'null');
      if (saved && saved.lines) return { date: today(), lines: saved.lines };
    } catch (e) {}
    return { date: today(), lines: {} };
  }

  function saveDraft() {
    localStorage.setItem('ssc.draft', JSON.stringify(state.draft));
    if (state.staffName) localStorage.setItem('ssc.staffName', state.staffName);
  }

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
  }

  function toast(message) {
    const el = $('#toast');
    el.textContent = message;
    el.classList.add('on');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove('on'), 2400);
  }

  function money(value) {
    if (value === null || value === undefined || value === '') return '—';
    return `$${Number(value).toFixed(2)}`;
  }

  function canSeePrices() {
    return !!state.ownerUnlocked;
  }

  function itemPrice(item) {
    if (!item) return null;
    if (item.unitCost != null && item.unitCost !== '') return item.unitCost;
    if (item.unitPrice != null && item.unitPrice !== '') return item.unitPrice;
    return null;
  }

  function stripClientPrices() {
    for (const item of state.catalog.items || []) {
      item.unitCost = null;
      item.unitPrice = null;
    }
    for (const line of Object.values(state.draft.lines || {})) {
      if (line) line.unitCost = '';
    }
    if (state.done) {
      state.done.estimatedCost = null;
      for (const line of state.done.lines || []) {
        line.unitCost = null;
        line.unitPrice = null;
        line.lineCost = null;
      }
    }
    saveDraft();
  }

  function fmtWhen(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function num(value) {
    if (value === '' || value === null || value === undefined) return null;
    const n = Number(String(value).replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  }

  async function api(path, options) {
    const res = await fetch(path, {
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...(options && options.headers) },
      ...options
    });
    const type = res.headers.get('content-type') || '';
    const body = type.includes('application/json') ? await res.json() : await res.text();
    if (res.status === 401 && path !== '/api/owner/unlock') {
      state.ownerUnlocked = false;
      state.live = { submissions: [] };
      state.submissions = [];
      stripClientPrices();
      renderLiveBanner();
      renderLockButton();
    }
    if (!res.ok) throw new Error((body && body.error) || `Request failed (${res.status})`);
    return body;
  }

  function lineOf(item) {
    return state.draft.lines[item.id] || {
      inStock: '',
      toBuy: '',
      endDate: '',
      unitCost: canSeePrices() ? (itemPrice(item) ?? '') : '',
      itemNote: item.defaultNote || ''
    };
  }

  function staffNote(item, line) {
    const note = String((line && line.itemNote) || '').trim();
    const fallback = String(item.defaultNote || '').trim();
    return note && note !== fallback ? note : '';
  }

  function lineChecked(item, line) {
    if (!line) return false;
    return num(line.inStock) !== null || num(line.toBuy) !== null || !!line.endDate || !!staffNote(item, line);
  }

  function checkedItems() {
    return state.catalog.items.filter((item) => lineChecked(item, state.draft.lines[item.id]));
  }

  function buyItems() {
    return state.catalog.items.filter((item) => (num(lineOf(item).toBuy) || 0) > 0);
  }

  function estimatedCost(items = buyItems()) {
    let total = 0;
    let known = 0;
    for (const item of items) {
      const line = lineOf(item);
      const qty = num(line.toBuy) || 0;
      const cost = num(line.unitCost);
      if (qty > 0 && cost !== null) {
        total += qty * cost;
        known += 1;
      }
    }
    return { total, known, missing: items.length - known };
  }

  function groupedItems(items) {
    const groups = [];
    const map = new Map();
    for (const item of items) {
      const key = item.supplier || 'No supplier';
      if (!map.has(key)) {
        const group = { name: key, note: item.supplierNote || '', items: [] };
        map.set(key, group);
        groups.push(group);
      }
      map.get(key).items.push(item);
    }
    return groups;
  }

  function visibleItems() {
    const q = state.query.trim().toLowerCase();
    return state.catalog.items.filter((item) => {
      if (state.supplierFilter !== 'all' && (item.supplier || 'No supplier') !== state.supplierFilter) return false;
      if (!q) return true;
      return [item.name, item.supplier, item.category, item.unit, item.sku].join(' ').toLowerCase().includes(q);
    });
  }

  function shoppingText(submission, supplierName) {
    const lines = (submission.lines || []).filter((line) => Number(line.toBuy) > 0);
    const groups = new Map();
    for (const line of lines) {
      const key = line.supplierName || 'No supplier';
      if (supplierName && key !== supplierName) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(line);
    }
    const parts = [`Sunday Stock Check — ${submission.checkDate} — ${submission.staffName}`, ''];
    if (!groups.size) return `${parts.join('\n')}Nothing to buy.\n`;
    for (const [supplier, rows] of groups) {
      const note = rows[0].supplierNote || (submission.notes && submission.notes[supplier]) || '';
      parts.push(note ? `${supplier} — ${note}` : supplier);
      for (const row of rows) {
        let line = `- ${row.itemName}${row.sku ? ` (${row.sku})` : ''}: buy ${row.toBuy} ${row.unit}`;
        if (row.inStock !== null && row.inStock !== undefined && row.inStock !== '') line += ` (in stock ${row.inStock})`;
        if (row.itemNote) line += ` — ${row.itemNote}`;
        parts.push(line);
      }
      parts.push('');
    }
    return parts.join('\n').trim() + '\n';
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('Copied');
    } catch (e) {
      const area = document.createElement('textarea');
      area.value = text;
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
      toast('Copied');
    }
  }

  function download(url) {
    const a = document.createElement('a');
    a.href = url;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function csvEscape(value) {
    const text = value === null || value === undefined ? '' : String(value);
    if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
    return text;
  }

  function submissionCsv(submission) {
    const showPrices = canSeePrices();
    const headers = showPrices
      ? ['Check Date', 'Submitted At', 'Staff Name', 'Status', 'Supplier', 'Supplier Note', 'Item', 'Unit Number', 'Unit', 'In Stock', 'To Buy', 'End Date', 'Unit Cost', 'Line Cost', 'Note']
      : ['Check Date', 'Submitted At', 'Staff Name', 'Status', 'Supplier', 'Supplier Note', 'Item', 'Unit Number', 'Unit', 'In Stock', 'To Buy', 'End Date', 'Note'];
    const rows = (submission.lines || []).map((line) => {
      const price = itemPrice(line);
      const lineCost = Number(line.toBuy) > 0 && price != null ? Number(line.toBuy) * Number(price) : '';
      const base = [
        submission.checkDate, submission.submittedAt, submission.staffName, submission.status,
        line.supplierName, line.supplierNote, line.itemName, line.sku || '', line.unit,
        line.inStock ?? '', line.toBuy ?? '', line.endDate || ''
      ];
      return showPrices ? [...base, price ?? '', lineCost, line.itemNote] : [...base, line.itemNote];
    });
    return `\uFEFF${[headers, ...rows].map((row) => row.map(csvEscape).join(',')).join('\r\n')}\r\n`;
  }

  function downloadText(filename, text, type) {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function renderLiveBanner() {
    const banner = $('#liveBanner');
    const rows = state.ownerUnlocked ? (state.live.submissions || []).slice(0, 3) : [];
    if (!rows.length) {
      banner.hidden = true;
      banner.innerHTML = '';
      return;
    }
    banner.hidden = false;
    banner.innerHTML = `
      <h2>Latest submissions</h2>
      ${rows.map((row) => `
        <div class="live-row">
          <div>
            <strong>${esc(row.staffName)}</strong> · ${esc(row.itemsToBuy)} to buy
            <div class="small">${esc(fmtWhen(row.submittedAt))} · ${esc(row.status)}</div>
          </div>
          <button type="button" data-open-history="${row.id}">View</button>
        </div>
      `).join('')}
    `;
  }

  function renderCheck() {
    if (state.done) {
      const buyCount = (state.done.lines || []).filter((line) => Number(line.toBuy) > 0).length;
      return `
        <div class="confirm-ok">Submitted. Howard can see this check now.</div>
        <div class="card">
          <h2>${esc(state.done.staffName)} · ${esc(state.done.checkDate)}</h2>
          <p class="mu">${esc(fmtWhen(state.done.submittedAt))} · ${buyCount} items to buy${canSeePrices() ? ` · ${money(state.done.estimatedCost)}` : ''}</p>
          <div class="row-actions">
            <button class="btn" data-a="copy-done">Copy shopping list</button>
            <button class="btn ghost" data-a="export-done">Export Excel / CSV</button>
            <button class="btn ghost" data-a="new-check">New check</button>
          </div>
        </div>
        ${reviewGroupsHtml(state.done)}
      `;
    }

    const items = visibleItems();
    const groups = groupedItems(items);
    const chips = ['all', ...state.catalog.suppliers.map((s) => s.name)];
    return `
      <div class="toolbar">
        <input class="search" id="search" placeholder="Search items…" value="${esc(state.query)}">
        <div class="chips">
          ${chips.map((name) => `
            <button type="button" class="chip ${state.supplierFilter === name ? 'on' : ''}" data-filter="${esc(name)}">
              ${name === 'all' ? 'All suppliers' : esc(name)}
            </button>
          `).join('')}
        </div>
      </div>
      ${groups.map((group) => `
        <h3>${esc(group.name)}</h3>
        ${group.note ? `<div class="note">⏰ ${esc(group.name)} — ${esc(group.note)}</div>` : ''}
        ${group.items.map(itemCard).join('')}
      `).join('') || '<div class="card mu">No items match that search.</div>'}
    `;
  }

  function itemMeta(item) {
    const bits = [];
    if (item.sku) bits.push(esc(item.sku));
    const price = itemPrice(item);
    if (canSeePrices() && price != null && price !== '') bits.push(`${money(price)} / ${esc(item.unit)}`);
    return bits.length ? `<div class="item-meta">${bits.join(' · ')}</div>` : '';
  }

  function itemCard(item) {
    const line = lineOf(item);
    const buy = num(line.toBuy) || 0;
    const checked = num(line.inStock) !== null || num(line.toBuy) !== null;
    const open = !!state.expanded[item.id] || !!line.endDate || !!staffNote(item, line);
    return `
      <article class="item ${checked ? 'done' : ''} ${buy > 0 ? 'buy' : ''} ${open ? 'open' : ''}" data-item="${item.id}">
        <div class="item-head">
          <div>
            <div class="nm">${esc(item.name)}<span class="unit">${esc(item.unit)}</span></div>
            ${itemMeta(item)}
            ${item.category ? `<div class="mu small">${esc(item.category)}</div>` : ''}
            ${item.targetLevel != null ? `<div class="mu small">Target ${esc(item.targetLevel)} ${esc(item.unit)}</div>` : ''}
            ${item.defaultNote ? `<div class="mu small item-rule">${esc(item.defaultNote)}</div>` : ''}
          </div>
        </div>
        <div class="grid2">
          <label>In stock
            <input inputmode="decimal" data-item="${item.id}" data-f="inStock" value="${esc(line.inStock)}">
          </label>
          <label>To buy
            <input inputmode="decimal" data-item="${item.id}" data-f="toBuy" value="${esc(line.toBuy)}">
          </label>
        </div>
        <button type="button" class="more-toggle" data-more="${item.id}">${open ? 'Hide details' : (canSeePrices() ? 'Expiry, cost, note' : 'Expiry, note')}</button>
        <div class="more">
          <div class="grid3">
            <label>End date / expiry
              <input type="date" data-item="${item.id}" data-f="endDate" value="${esc(line.endDate)}">
            </label>
            ${canSeePrices() ? `
            <label>Unit cost
              <input inputmode="decimal" data-item="${item.id}" data-f="unitCost" value="${esc(line.unitCost)}" placeholder="Optional">
            </label>` : ''}
          </div>
          <label>Item note
            <input data-item="${item.id}" data-f="itemNote" value="${esc(line.itemNote)}" placeholder="Optional">
          </label>
        </div>
      </article>
    `;
  }

  function reviewGroupsHtml(submission) {
    const lines = (submission.lines || []).filter((line) => Number(line.toBuy) > 0);
    if (!lines.length) return '<div class="card mu">Nothing to buy on this check.</div>';
    const groups = new Map();
    for (const line of lines) {
      const key = line.supplierName || 'No supplier';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(line);
    }
    return [...groups.entries()].map(([supplier, rows]) => `
      <h3>${esc(supplier)}</h3>
      ${rows[0].supplierNote ? `<div class="note">⏰ ${esc(supplier)} — ${esc(rows[0].supplierNote)}</div>` : ''}
      <div class="card">
        ${rows.map((row) => `
          <div class="buy-line">
            <strong>${esc(row.itemName)}</strong>${row.sku ? ` <span class="sku">${esc(row.sku)}</span>` : ''} · buy ${esc(row.toBuy)} ${esc(row.unit)}
            <div class="mu small">In stock ${esc(row.inStock ?? '—')}${row.endDate ? ` · ends ${esc(row.endDate)}` : ''}${canSeePrices() && itemPrice(row) != null ? ` · ${money(itemPrice(row))} / ${esc(row.unit)}` : ''}</div>
            ${row.itemNote ? `<div class="small">${esc(row.itemNote)}</div>` : ''}
          </div>
        `).join('')}
      </div>
    `).join('');
  }

  function renderHistory() {
    if (!state.submissions.length) {
      return '<div class="card mu">No Sunday checks submitted yet. New staff submissions appear here immediately.</div>';
    }
    return state.submissions.map((row) => `
      <details class="card hist-card" data-hist="${row.id}">
        <summary>
          <div class="hist-top">
            <strong>${esc(row.staffName)}</strong>
            <span class="badge ${esc(row.status)}">${esc(row.status)}</span>
          </div>
          <div class="mu small">${esc(row.checkDate)} · ${esc(fmtWhen(row.submittedAt))}</div>
          <div>${esc(row.itemsToBuy)} to buy · ${esc(row.itemsChecked)} checked${canSeePrices() ? ` · ${money(row.estimatedCost)}` : ''}</div>
        </summary>
        <div class="hist-body" data-body="${row.id}"><p class="mu">Loading order list…</p></div>
      </details>
    `).join('');
  }

  function historyDetailHtml(submission) {
    return `
      <div class="status-row">
        ${['New', 'Reviewed', 'Ordered'].map((status) => `
          <button type="button" class="${submission.status === status ? 'on' : ''}" data-status="${submission.id}" data-value="${status}">${status}</button>
        `).join('')}
      </div>
      <div class="row-actions">
        <button class="btn" data-copy-sub="${submission.id}">Copy shopping list</button>
        <button class="btn ghost" data-export-sub="${submission.id}">Export Excel / CSV</button>
      </div>
      ${fullLinesHtml(submission)}
    `;
  }

  function fullLinesHtml(submission) {
    const groups = new Map();
    for (const line of submission.lines || []) {
      const key = line.supplierName || 'No supplier';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(line);
    }
    return [...groups.entries()].map(([supplier, rows]) => `
      <h3>${esc(supplier)}</h3>
      ${rows[0].supplierNote ? `<div class="note">⏰ ${esc(supplier)} — ${esc(rows[0].supplierNote)}</div>` : ''}
      ${rows.some((row) => Number(row.toBuy) > 0) ? `
      <div class="row-actions">
        <button class="btn ghost" data-copy-supplier="${submission.id}" data-supplier="${esc(supplier)}">Copy supplier order</button>
      </div>` : ''}
      <div class="card">
        ${rows.map((row) => `
          <div class="buy-line">
            <strong>${esc(row.itemName)}</strong> <span class="unit">${esc(row.unit)}</span>${row.sku ? ` <span class="sku">${esc(row.sku)}</span>` : ''}
            <div class="mu small">In stock ${esc(row.inStock ?? '—')} · To buy ${esc(row.toBuy ?? '—')}${row.endDate ? ` · ends ${esc(row.endDate)}` : ''}${canSeePrices() && itemPrice(row) != null ? ` · ${money(itemPrice(row))}` : ''}</div>
            ${row.itemNote ? `<div class="small">${esc(row.itemNote)}</div>` : ''}
          </div>
        `).join('')}
      </div>
    `).join('');
  }

  function renderSetup() {
    const q = state.setupQuery.trim().toLowerCase();
    const items = state.catalog.items.filter((item) => {
      if (!q) return true;
      return [item.name, item.supplier, item.category, item.unit, item.sku].join(' ').toLowerCase().includes(q);
    });
    return `
      <div class="card">
        <h2>Catalog</h2>
        <p class="mu">${state.catalog.items.length} items · ${state.catalog.suppliers.length} suppliers · ${state.catalog.units.length} units</p>
        <div class="row-actions">
          <button class="btn" data-a="add-item">Add item</button>
          <button class="btn ghost" data-a="export-stock">Export full stock list</button>
        </div>
      </div>
      <div class="toolbar">
        <input class="search" id="setupSearch" placeholder="Search items…" value="${esc(state.setupQuery)}">
      </div>
      <div class="card">
        ${items.map((item) => `
          <div class="setup-item">
            <strong>${esc(item.name)}</strong>
            <div class="mu small">${esc(item.supplier || 'No supplier')} · ${esc(item.unit)}${item.sku ? ` · ${esc(item.sku)}` : ''}${canSeePrices() && itemPrice(item) != null ? ` · ${money(itemPrice(item))}` : ''}${item.targetLevel != null ? ` · target ${esc(item.targetLevel)}` : ''}</div>
            ${item.defaultNote ? `<div class="small">${esc(item.defaultNote)}</div>` : ''}
            <div class="row-actions">
              <button class="btn ghost" data-edit-item="${item.id}">Edit</button>
              <button class="btn ghost" data-del-item="${item.id}">Delete</button>
            </div>
          </div>
        `).join('') || '<p class="mu">No items match.</p>'}
      </div>
      <h3>Suppliers &amp; cut-off notes</h3>
      <div class="card">
        ${state.catalog.suppliers.map((supplier) => `
          <div class="setup-supplier">
            <strong>${esc(supplier.name)}</strong>
            <div class="mu small">${esc(supplier.itemCount)} ${supplier.itemCount === 1 ? 'item' : 'items'}</div>
            <label>Cut-off / order note
              <input data-supplier-note="${supplier.id}" value="${esc(supplier.note)}">
            </label>
            <div class="row-actions">
              <button class="btn ghost" data-save-supplier="${supplier.id}">Save note</button>
              <button class="btn ghost" data-del-supplier="${supplier.id}">Delete</button>
            </div>
          </div>
        `).join('')}
        <div class="grid2" style="margin-top:10px">
          <input id="newSupplier" placeholder="New supplier name">
          <button class="btn ghost" data-a="add-supplier">Add supplier</button>
        </div>
      </div>
      <h3>Units</h3>
      <div class="card">
        ${state.catalog.units.map((unit) => `
          <span class="unit-chip">${esc(unit.name)} <button type="button" data-del-unit="${unit.id}" aria-label="Remove ${esc(unit.name)}">✕</button></span>
        `).join('')}
        <div class="grid2" style="margin-top:10px">
          <input id="newUnit" placeholder="New unit, e.g. crate">
          <button class="btn ghost" data-a="add-unit">Add unit</button>
        </div>
      </div>
    `;
  }

  function itemFormHtml(item) {
    const current = item || { name: '', category: '', supplier: '', unit: state.catalog.units[0]?.name || 'pcs', sku: '', unitCost: '', targetLevel: '', defaultNote: '' };
    return `
      <div class="sheet">
        <h2>${item ? 'Edit item' : 'Add item'}</h2>
        <div class="grid2">
          <label>Name<input id="fName" value="${esc(current.name)}"></label>
          <label>Category<input id="fCategory" value="${esc(current.category || '')}"></label>
        </div>
        <div class="grid2" style="margin-top:8px">
          <label>Supplier
            <select id="fSupplier">
              <option value="">No supplier</option>
              ${state.catalog.suppliers.map((s) => `<option value="${esc(s.name)}" ${s.name === current.supplier ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}
            </select>
          </label>
          <label>Unit
            <select id="fUnit">
              ${state.catalog.units.map((u) => `<option ${u.name === current.unit ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}
            </select>
          </label>
        </div>
        <div class="grid2" style="margin-top:8px">
          <label>Unit number<input id="fSku" value="${esc(current.sku || '')}" placeholder="e.g. J03503" autocomplete="off"></label>
          <label>Default unit cost<input id="fCost" inputmode="decimal" value="${esc(current.unitCost ?? '')}"></label>
        </div>
        <div class="grid2" style="margin-top:8px">
          <label>Target level<input id="fTarget" inputmode="decimal" value="${esc(current.targetLevel ?? '')}"></label>
        </div>
        <label style="margin-top:8px">Default note<input id="fNote" value="${esc(current.defaultNote || '')}"></label>
        <div class="row-actions">
          <button class="btn" data-a="save-item">Save item</button>
          <button class="btn ghost" data-a="close-modal">Cancel</button>
        </div>
      </div>
    `;
  }

  function pinModalHtml() {
    if (!state.ownerConfigured) {
      return `
        <div class="sheet pin-sheet">
          <h2>Owner PIN required</h2>
          <p class="mu">History and Setup stay locked until <code>OWNER_PIN</code> is set on the server.</p>
          <div class="row-actions">
            <button class="btn ghost" data-a="close-modal">Back to Check</button>
          </div>
        </div>
      `;
    }
    return `
      <div class="sheet pin-sheet">
        <h2>Owner PIN</h2>
        <p class="mu">History and Setup are locked. Enter the owner PIN to continue.</p>
        <form id="pinForm">
          <label>PIN
            <input class="pin-input" id="ownerPin" type="password" inputmode="numeric" pattern="[0-9]*" autocomplete="off" enterkeyhint="go" aria-label="Owner PIN">
          </label>
          <p id="pinError" class="pin-error" hidden></p>
          <div class="row-actions">
            <button class="btn" type="submit">Unlock</button>
            <button class="btn ghost" type="button" data-a="close-modal">Cancel</button>
          </div>
        </form>
      </div>
    `;
  }

  function reviewModalHtml() {
    const checked = checkedItems();
    const buys = buyItems();
    const cost = estimatedCost(buys);
    const fake = {
      checkDate: state.draft.date,
      staffName: state.staffName || 'Staff',
      notes: Object.fromEntries(state.catalog.suppliers.map((s) => [s.name, s.note])),
      lines: buys.map((item) => {
        const line = lineOf(item);
        return {
          itemName: item.name,
          supplierName: item.supplier,
          supplierNote: item.supplierNote,
          unit: item.unit,
          sku: item.sku || '',
          inStock: line.inStock,
          toBuy: line.toBuy,
          endDate: line.endDate,
          unitCost: canSeePrices() ? num(line.unitCost) : null,
          itemNote: line.itemNote
        };
      })
    };
    return `
      <div class="sheet">
        <h2>Confirm &amp; submit</h2>
        <p class="mu">${checked.length} items checked · ${buys.length} to buy${canSeePrices() ? ` · ${cost.known ? money(cost.total) : 'cost not entered'}${cost.missing ? ` · ${cost.missing} buy items missing cost` : ''}` : ''}</p>
        <label>Check date<input type="date" id="reviewDate" value="${esc(state.draft.date)}"></label>
        <label style="margin-top:8px">Staff name *
          <input id="reviewName" value="${esc(state.staffName)}" placeholder="Your name" autocomplete="name">
        </label>
        ${checked.length < state.catalog.items.length ? `<p class="note"> ${state.catalog.items.length - checked.length} items are still blank. You can still submit this check.</p>` : ''}
        <h3>Items to buy</h3>
        ${reviewGroupsHtml(fake)}
        <div class="row-actions">
          <button class="btn" data-a="confirm-submit">Confirm &amp; submit</button>
          <button class="btn ghost" data-a="close-modal">Keep editing</button>
        </div>
      </div>
    `;
  }

  function openHistoryIds() {
    return $$('details[data-hist][open]').map((el) => el.dataset.hist);
  }

  async function restoreHistory(ids) {
    for (const id of ids) {
      const details = document.querySelector(`details[data-hist="${id}"]`);
      if (!details) continue;
      details.open = true;
      const body = details.querySelector('.hist-body');
      if (!body) continue;
      try { await loadHistoryDetail(id, body); }
      catch (err) { body.innerHTML = `<p class="mu">${esc(err.message)}</p>`; }
    }
  }

  function renderLockButton() {
    const btn = $('#lockBtn');
    if (btn) btn.hidden = !state.ownerUnlocked;
  }

  function render() {
    $$('#tabs button').forEach((btn) => btn.classList.toggle('on', btn.dataset.tab === state.tab));
    renderLockButton();
    renderLiveBanner();
    const main = $('#main');
    const keepOpen = state.tab === 'history' && state.ownerUnlocked ? openHistoryIds() : [];
    if (state.tab === 'check') main.innerHTML = renderCheck();
    else if (!state.ownerUnlocked) {
      state.tab = 'check';
      $$('#tabs button').forEach((btn) => btn.classList.toggle('on', btn.dataset.tab === 'check'));
      main.innerHTML = renderCheck();
    } else if (state.tab === 'history') main.innerHTML = renderHistory();
    else main.innerHTML = renderSetup();
    const showBar = state.tab === 'check' && !state.done;
    $('#checkBar').hidden = !showBar;
    if (showBar) refreshStats();
    if (keepOpen.length) restoreHistory(keepOpen);
  }

  function refreshStats() {
    const checked = checkedItems().length;
    const buys = buyItems();
    const cost = estimatedCost(buys);
    $('#statChecked').textContent = `${checked}/${state.catalog.items.length}`;
    $('#statBuy').textContent = String(buys.length);
    const costWrap = $('#statCostWrap');
    if (costWrap) costWrap.hidden = !canSeePrices();
    $('#statCost').textContent = canSeePrices() && cost.known ? money(cost.total) : '—';
  }

  function openModal(html) {
    const modal = $('#modal');
    modal.hidden = false;
    modal.innerHTML = html;
  }

  function closeModal() {
    const modal = $('#modal');
    modal.hidden = true;
    modal.innerHTML = '';
    state.editingItem = null;
    state.pendingTab = null;
  }

  async function refreshCatalog() {
    state.catalog = await api('/api/catalog');
    for (const item of state.catalog.items) {
      if (!state.draft.lines[item.id]) {
        state.draft.lines[item.id] = {
          inStock: '',
          toBuy: '',
          endDate: '',
          unitCost: canSeePrices() ? (itemPrice(item) ?? '') : '',
          itemNote: item.defaultNote || ''
        };
      } else if (canSeePrices() && state.draft.lines[item.id].unitCost === '' && itemPrice(item) != null) {
        state.draft.lines[item.id].unitCost = itemPrice(item);
      } else if (!canSeePrices()) {
        state.draft.lines[item.id].unitCost = '';
      }
    }
  }

  async function refreshOwnerStatus() {
    const status = await api('/api/owner/status');
    state.ownerConfigured = !!status.configured;
    state.ownerUnlocked = !!status.unlocked;
    if (!state.ownerUnlocked) {
      state.live = { submissions: [] };
      state.submissions = [];
      stripClientPrices();
    }
  }

  async function refreshLive() {
    if (!state.ownerUnlocked) {
      state.live = { submissions: [] };
      renderLiveBanner();
      return;
    }
    state.live = await api('/api/live');
    renderLiveBanner();
    if (state.tab === 'history') {
      const data = await api('/api/submissions');
      const before = JSON.stringify(state.submissions);
      state.submissions = data.submissions;
      if (JSON.stringify(state.submissions) !== before) render();
    }
  }

  function openPinModal(tab) {
    state.pendingTab = tab;
    openModal(pinModalHtml());
    $('#ownerPin')?.focus();
  }

  async function openOwnerTab(tab) {
    state.tab = tab;
    if (tab === 'history') {
      const data = await api('/api/submissions');
      state.submissions = data.submissions;
    }
    if (tab === 'setup') await refreshCatalog();
    render();
  }

  async function unlockOwner(pin) {
    const errorEl = $('#pinError');
    try {
      await api('/api/owner/unlock', {
        method: 'POST',
        body: JSON.stringify({ pin })
      });
      state.ownerUnlocked = true;
      const next = state.pendingTab || 'history';
      closeModal();
      await refreshCatalog();
      if (state.done && state.done.id) {
        try { state.done = await api(`/api/submissions/${state.done.id}`); }
        catch (e) {}
      }
      await refreshLive();
      await openOwnerTab(next);
      toast('Owner unlocked');
    } catch (err) {
      if (errorEl) {
        errorEl.hidden = false;
        errorEl.textContent = err.message || 'Wrong PIN';
      } else {
        toast(err.message);
      }
      const input = $('#ownerPin');
      if (input) {
        input.value = '';
        input.focus();
      }
    }
  }

  async function lockOwner() {
    try {
      await api('/api/owner/lock', { method: 'POST', body: '{}' });
    } catch (e) {}
    state.ownerUnlocked = false;
    state.live = { submissions: [] };
    state.submissions = [];
    state.pendingTab = null;
    state.tab = 'check';
    stripClientPrices();
    closeModal();
    try { await refreshCatalog(); } catch (e) {}
    render();
    toast('History and Setup locked');
  }

  async function loadHistoryDetail(id, body) {
    const submission = await api(`/api/submissions/${id}`);
    body.innerHTML = historyDetailHtml(submission);
    body.dataset.loaded = '1';
    body._submission = submission;
  }

  async function submitCheck() {
    const nameInput = $('#reviewName');
    const dateInput = $('#reviewDate');
    const staffName = (nameInput ? nameInput.value : state.staffName).trim();
    if (!staffName) {
      toast('Enter your staff name');
      nameInput && nameInput.focus();
      return;
    }
    state.staffName = staffName;
    state.draft.date = dateInput ? dateInput.value || today() : state.draft.date;
    saveDraft();
    const lines = checkedItems().map((item) => {
      const line = lineOf(item);
      return {
        itemId: item.id,
        inStock: line.inStock,
        toBuy: line.toBuy === '' ? 0 : line.toBuy,
        endDate: line.endDate,
        unitCost: canSeePrices() ? line.unitCost : '',
        itemNote: line.itemNote
      };
    });
    if (!lines.length) {
      toast('Fill in at least one item');
      return;
    }
    try {
      const submission = await api('/api/submissions', {
        method: 'POST',
        body: JSON.stringify({ staffName, checkDate: state.draft.date, lines })
      });
      state.done = submission;
      state.draft = { date: today(), lines: {} };
      saveDraft();
      closeModal();
      await refreshLive();
      render();
      window.scrollTo(0, 0);
      toast('Stock check submitted');
    } catch (err) {
      toast(err.message);
    }
  }

  document.addEventListener('input', (event) => {
    const t = event.target;
    if (t.id === 'search') {
      state.query = t.value;
      const pos = t.selectionStart;
      render();
      const again = $('#search');
      if (again) { again.focus(); again.setSelectionRange(pos, pos); }
      return;
    }
    if (t.id === 'setupSearch') {
      state.setupQuery = t.value;
      const pos = t.selectionStart;
      render();
      const again = $('#setupSearch');
      if (again) { again.focus(); again.setSelectionRange(pos, pos); }
      return;
    }
    if (t.id === 'reviewName') {
      state.staffName = t.value;
      saveDraft();
      return;
    }
    if (t.id === 'ownerPin') {
      const errorEl = $('#pinError');
      if (errorEl) errorEl.hidden = true;
      return;
    }
    if (t.dataset.item && t.dataset.f) {
      const id = t.dataset.item;
      const line = state.draft.lines[id] || (state.draft.lines[id] = { inStock: '', toBuy: '', endDate: '', unitCost: '', itemNote: '' });
      line[t.dataset.f] = t.dataset.f === 'inStock' || t.dataset.f === 'toBuy' || t.dataset.f === 'unitCost'
        ? t.value.replace(',', '.')
        : t.value;
      saveDraft();
      const card = t.closest('.item');
      if (card) {
        const buy = num(line.toBuy) || 0;
        const item = state.catalog.items.find((row) => String(row.id) === String(id));
        const checked = item ? lineChecked(item, line) : (num(line.inStock) !== null || num(line.toBuy) !== null);
        card.classList.toggle('done', checked);
        card.classList.toggle('buy', buy > 0);
      }
      refreshStats();
    }
  });

  document.addEventListener('click', async (event) => {
    const tabBtn = event.target.closest('[data-tab]');
    if (tabBtn) {
      const next = tabBtn.dataset.tab;
      if ((next === 'history' || next === 'setup') && !state.ownerUnlocked) {
        openPinModal(next);
        return;
      }
      if (next === 'check') {
        state.tab = 'check';
        await refreshCatalog();
        render();
        return;
      }
      try {
        await openOwnerTab(next);
      } catch (err) {
        toast(err.message);
        if (!state.ownerUnlocked) openPinModal(next);
      }
      return;
    }

    if (event.target.id === 'lockBtn') {
      await lockOwner();
      return;
    }

    const filter = event.target.closest('[data-filter]');
    if (filter) {
      state.supplierFilter = filter.dataset.filter;
      render();
      return;
    }

    const more = event.target.closest('[data-more]');
    if (more) {
      const id = more.dataset.more;
      state.expanded[id] = !state.expanded[id];
      const card = more.closest('.item');
      card.classList.toggle('open', !!state.expanded[id]);
      more.textContent = card.classList.contains('open') ? 'Hide details' : (canSeePrices() ? 'Expiry, cost, note' : 'Expiry, note');
      return;
    }

    if (event.target.id === 'reviewBtn') {
      if (!checkedItems().length) {
        toast('Fill in at least one item first');
        return;
      }
      openModal(reviewModalHtml());
      $('#reviewName')?.focus();
      return;
    }

    const openHistory = event.target.closest('[data-open-history]');
    if (openHistory) {
      if (!state.ownerUnlocked) {
        openPinModal('history');
        return;
      }
      try {
        await openOwnerTab('history');
      } catch (err) {
        toast(err.message);
        return;
      }
      const details = document.querySelector(`details[data-hist="${openHistory.dataset.openHistory}"]`);
      if (details) {
        details.open = true;
        const body = details.querySelector('.hist-body');
        await loadHistoryDetail(openHistory.dataset.openHistory, body);
        details.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      return;
    }

    const action = event.target.closest('[data-a]');
    if (action) {
      const a = action.dataset.a;
      if (a === 'close-modal') closeModal();
      if (a === 'confirm-submit') await submitCheck();
      if (a === 'copy-done' && state.done) await copyText(shoppingText(state.done));
      if (a === 'export-done' && state.done) {
        downloadText(`sunday-stock-check-${state.done.id}.csv`, submissionCsv(state.done), 'text/csv;charset=utf-8');
      }
      if (a === 'new-check') {
        state.done = null;
        await refreshCatalog();
        render();
      }
      if (a === 'export-stock') download('/api/export/stock.csv');
      if (a === 'add-item') {
        state.editingItem = null;
        openModal(itemFormHtml(null));
      }
      if (a === 'save-item') await saveItem();
      if (a === 'add-supplier') {
        const name = $('#newSupplier').value.trim();
        if (!name) return toast('Enter a supplier name');
        try {
          await api('/api/suppliers', { method: 'POST', body: JSON.stringify({ name, note: '' }) });
          await refreshCatalog();
          render();
          toast('Supplier added');
        } catch (err) { toast(err.message); }
      }
      if (a === 'add-unit') {
        const name = $('#newUnit').value.trim();
        if (!name) return toast('Enter a unit');
        try {
          await api('/api/units', { method: 'POST', body: JSON.stringify({ name }) });
          await refreshCatalog();
          render();
          toast('Unit added');
        } catch (err) { toast(err.message); }
      }
      return;
    }

    const editItem = event.target.closest('[data-edit-item]');
    if (editItem) {
      const item = state.catalog.items.find((row) => String(row.id) === editItem.dataset.editItem);
      state.editingItem = item;
      openModal(itemFormHtml(item));
      return;
    }

    const delItem = event.target.closest('[data-del-item]');
    if (delItem) {
      if (!confirm('Delete this item from the catalog?')) return;
      try {
        await api(`/api/items/${delItem.dataset.delItem}`, { method: 'DELETE' });
        await refreshCatalog();
        render();
        toast('Item deleted');
      } catch (err) { toast(err.message); }
      return;
    }

    const saveSupplier = event.target.closest('[data-save-supplier]');
    if (saveSupplier) {
      const id = saveSupplier.dataset.saveSupplier;
      const input = document.querySelector(`[data-supplier-note="${id}"]`);
      try {
        await api(`/api/suppliers/${id}`, { method: 'PATCH', body: JSON.stringify({ note: input.value }) });
        await refreshCatalog();
        toast('Supplier note saved');
      } catch (err) { toast(err.message); }
      return;
    }

    const delSupplier = event.target.closest('[data-del-supplier]');
    if (delSupplier) {
      if (!confirm('Delete this supplier?')) return;
      try {
        await api(`/api/suppliers/${delSupplier.dataset.delSupplier}`, { method: 'DELETE' });
        await refreshCatalog();
        render();
      } catch (err) { toast(err.message); }
      return;
    }

    const delUnit = event.target.closest('[data-del-unit]');
    if (delUnit) {
      try {
        await api(`/api/units/${delUnit.dataset.delUnit}`, { method: 'DELETE' });
        await refreshCatalog();
        render();
      } catch (err) { toast(err.message); }
      return;
    }

    const statusBtn = event.target.closest('[data-status]');
    if (statusBtn) {
      try {
        const submission = await api(`/api/submissions/${statusBtn.dataset.status}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: statusBtn.dataset.value })
        });
        const body = statusBtn.closest('.hist-body');
        body.innerHTML = historyDetailHtml(submission);
        body._submission = submission;
        await refreshLive();
        const badge = document.querySelector(`details[data-hist="${submission.id}"] .badge`);
        if (badge) {
          badge.className = `badge ${submission.status}`;
          badge.textContent = submission.status;
        }
      } catch (err) { toast(err.message); }
      return;
    }

    const copySub = event.target.closest('[data-copy-sub]');
    if (copySub) {
      const body = copySub.closest('.hist-body');
      const submission = body._submission || await api(`/api/submissions/${copySub.dataset.copySub}`);
      await copyText(shoppingText(submission));
      return;
    }

    const copySupplier = event.target.closest('[data-copy-supplier]');
    if (copySupplier) {
      const body = copySupplier.closest('.hist-body');
      const submission = body._submission || await api(`/api/submissions/${copySupplier.dataset.copySupplier}`);
      await copyText(shoppingText(submission, copySupplier.dataset.supplier));
      return;
    }

    const exportSub = event.target.closest('[data-export-sub]');
    if (exportSub) download(`/api/export/submissions/${exportSub.dataset.exportSub}.csv`);

    if (event.target.id === 'modal') closeModal();
  });

  document.addEventListener('toggle', async (event) => {
    const details = event.target.closest?.('details[data-hist]') || (event.target.matches?.('details[data-hist]') ? event.target : null);
    if (!details || !details.open) return;
    const body = details.querySelector('.hist-body');
    if (body && !body.dataset.loaded) {
      try { await loadHistoryDetail(details.dataset.hist, body); }
      catch (err) { body.innerHTML = `<p class="mu">${esc(err.message)}</p>`; }
    }
  }, true);

  async function saveItem() {
    const payload = {
      name: $('#fName').value,
      category: $('#fCategory').value,
      supplier: $('#fSupplier').value,
      unit: $('#fUnit').value,
      sku: $('#fSku').value,
      unitCost: $('#fCost').value,
      targetLevel: $('#fTarget').value,
      defaultNote: $('#fNote').value
    };
    try {
      if (state.editingItem) {
        await api(`/api/items/${state.editingItem.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
      } else {
        await api('/api/items', { method: 'POST', body: JSON.stringify(payload) });
      }
      closeModal();
      await refreshCatalog();
      render();
      toast('Item saved');
    } catch (err) {
      toast(err.message);
    }
  }

  function startLive() {
    try {
      const source = new EventSource('/api/events');
      source.addEventListener('hello', (event) => {
        if (!state.ownerUnlocked) {
          state.live = { submissions: [] };
          renderLiveBanner();
          return;
        }
        state.live = JSON.parse(event.data);
        renderLiveBanner();
      });
      const onLive = async () => {
        if (!state.ownerUnlocked) return;
        await refreshLive();
      };
      source.addEventListener('submission', onLive);
      source.addEventListener('status', onLive);
      source.addEventListener('catalog', async () => {
        await refreshCatalog();
        if (state.tab !== 'check' || state.done) render();
      });
    } catch (e) {}
    state.pollTimer = setInterval(() => { refreshLive().catch(() => {}); }, 4000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) refreshLive().catch(() => {});
    });
  }

  document.addEventListener('submit', async (event) => {
    if (event.target.id !== 'pinForm') return;
    event.preventDefault();
    const pin = ($('#ownerPin') && $('#ownerPin').value) || '';
    if (!pin) {
      const errorEl = $('#pinError');
      if (errorEl) {
        errorEl.hidden = false;
        errorEl.textContent = 'Enter the owner PIN';
      }
      return;
    }
    await unlockOwner(pin);
  });

  (async function init() {
    try {
      await refreshOwnerStatus();
      await refreshCatalog();
      if (state.ownerUnlocked) await refreshLive();
      render();
      startLive();
    } catch (err) {
      $('#main').innerHTML = `<div class="card">Could not load the stock list. ${esc(err.message)}</div>`;
    }
  })();
})();
