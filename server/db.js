'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const STATUSES = ['New', 'Reviewed', 'Ordered'];

const ITEM_NAME_ALIASES = {
  'White miso': ['While miso'],
  'Pork Loin - Katsu': ['Pork Lion - Katsu']
};

const DRINK_NOTE_ITEMS = new Set([
  'Daruma',
  'Musk Melon',
  'Musk Mango',
  'Ramune - Original',
  'Ramune - Peach',
  'Ramune - Lychee',
  'Ramune - Melon',
  'Ramune - Watermelon'
]);

const QUANTUM_TRADING_SUPPLIER = '2690115 Alberta Ltd. (Quantum trading)';

const TARGET_LEVELS_V2_ITEMS = new Set([
  'Eggs',
  'White Vinegar',
  'Siracha',
  'Sweet Chili Sauce',
  'Sugar',
  'Salt',
  'Corn Startch',
  'Dish Soap',
  'Bleach',
  'Garbage Bag (Small)',
  'Garbage Bag (Large)',
  'Yam',
  'Carrot',
  'Zuchini',
  'Brocolli',
  'Red Pepper',
  'Egg Plants',
  'Daikon',
  'Crab Stick',
  'Bean Sauce (Yakiniku Sauce)',
  'Apple',
  'Kale',
  'Garlic',
  'Ginger',
  'Kimchi',
  'Kitchen Paper',
  'Toilet Paper',
  'Chicken (5 order/jar)',
  'Salmon (fillet)',
  'Ikura',
  'Pork Loin - Katsu',
  'Onions',
  'Egg Tofu - round one',
  'Soft Tofu (Miso tofu) - Purple',
  'White Shrimp 26/30 - Tempura',
  'Spring Roll',
  'Panko',
  'TOGO soysauce',
  'White miso',
  'Mirin',
  'Rice Vinegar',
  'Bulldog Tonkatsu Sauce',
  'Chili Oil',
  'Sichimi',
  'Edamame',
  'Shitaki - Mushroom',
  'Food Wrap - 18*2000',
  'Food Wrap - 12*2000'
]);

function dbPath() {
  return process.env.STOCK_DB_PATH || path.join(__dirname, '..', 'data', 'stock.db');
}

function openDatabase() {
  const file = dbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db);
  seedIfEmpty(db);
  applyJfcCatalog(db);
  applyTargetLevels(db);
  applyTargetLevelsV2(db);
  applyDrinkNotes(db);
  applyQuantumTradingCatalog(db);
  return db;
}

function itemLookupNames(name) {
  return [name, ...(ITEM_NAME_ALIASES[name] || [])];
}

function findActiveItemByName(db, name) {
  const findItem = db.prepare(`
    SELECT id, name, sku, unit_cost AS unitCost, unit, target_level AS targetLevel, default_note AS defaultNote
    FROM items
    WHERE name = ? AND active = 1
  `);
  for (const candidate of itemLookupNames(name)) {
    const row = findItem.get(candidate);
    if (row) return row;
  }
  return null;
}

function columnNames(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((col) => col.name);
}

function ensureColumn(db, table, column, definition) {
  if (!columnNames(db, table).includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS units (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      sort_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      note TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '',
      supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
      unit TEXT NOT NULL,
      unit_cost REAL,
      sku TEXT NOT NULL DEFAULT '',
      target_level REAL,
      default_note TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      staff_name TEXT NOT NULL,
      check_date TEXT NOT NULL,
      submitted_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'New',
      items_checked INTEGER NOT NULL DEFAULT 0,
      items_to_buy INTEGER NOT NULL DEFAULT 0,
      estimated_cost REAL,
      notes_snapshot TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS submission_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      submission_id INTEGER NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
      item_id INTEGER,
      item_name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '',
      supplier_name TEXT NOT NULL DEFAULT '',
      supplier_note TEXT NOT NULL DEFAULT '',
      unit TEXT NOT NULL DEFAULT '',
      sku TEXT NOT NULL DEFAULT '',
      in_stock REAL,
      to_buy REAL,
      end_date TEXT,
      unit_cost REAL,
      item_note TEXT NOT NULL DEFAULT '',
      target_level REAL,
      sort_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_items_supplier ON items(supplier_id);
    CREATE INDEX IF NOT EXISTS idx_submissions_submitted ON submissions(submitted_at DESC);
    CREATE INDEX IF NOT EXISTS idx_lines_submission ON submission_lines(submission_id);
  `);

  ensureColumn(db, 'items', 'sku', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'submission_lines', 'sku', "TEXT NOT NULL DEFAULT ''");
}

function loadSeed() {
  const raw = fs.readFileSync(path.join(__dirname, 'seed.json'), 'utf8');
  return JSON.parse(raw);
}

function seedIfEmpty(db) {
  const itemCount = db.prepare('SELECT COUNT(*) AS n FROM items').get().n;
  const unitCount = db.prepare('SELECT COUNT(*) AS n FROM units').get().n;
  const supplierCount = db.prepare('SELECT COUNT(*) AS n FROM suppliers').get().n;
  if (itemCount > 0 || unitCount > 0 || supplierCount > 0) {
    return { seeded: false, items: itemCount, units: unitCount, suppliers: supplierCount };
  }

  const seed = loadSeed();
  const insertUnit = db.prepare('INSERT INTO units (name, sort_order) VALUES (?, ?)');
  const insertSupplier = db.prepare('INSERT INTO suppliers (name, note, sort_order) VALUES (?, ?, ?)');
  const insertItem = db.prepare(`
    INSERT INTO items (name, category, supplier_id, unit, unit_cost, sku, target_level, default_note, sort_order, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `);

  db.exec('BEGIN');
  try {
    seed.units.forEach((name, i) => insertUnit.run(name, i));

    const supplierOrder = [];
    const seen = new Set();
    for (const item of seed.items) {
      const name = (item.supplier || '').trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        supplierOrder.push(name);
      }
    }
    for (const name of Object.keys(seed.supplierNotes || {})) {
      if (!seen.has(name)) {
        seen.add(name);
        supplierOrder.push(name);
      }
    }

    const supplierIds = {};
    supplierOrder.forEach((name, i) => {
      const note = (seed.supplierNotes && seed.supplierNotes[name]) || '';
      const result = insertSupplier.run(name, note, i);
      supplierIds[name] = Number(result.lastInsertRowid);
    });

    seed.items.forEach((item, i) => {
      const supplierName = (item.supplier || '').trim();
      insertItem.run(
        item.name,
        item.category || '',
        supplierName ? supplierIds[supplierName] : null,
        item.unit,
        numOrNull(item.unitCost),
        String(item.sku || '').trim(),
        numOrNull(item.targetLevel),
        String(item.defaultNote || '').trim(),
        i
      );
    });

    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('seeded_at', new Date().toISOString());
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('seed_source', seed.source || '');
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('jfc_catalog_v1', new Date().toISOString());
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('target_levels_v1', new Date().toISOString());
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('target_levels_v2', new Date().toISOString());
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('drink_notes_v1', new Date().toISOString());
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('quantum_trading_catalog_v1', new Date().toISOString());
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return {
    seeded: true,
    items: seed.items.length,
    units: seed.units.length,
    suppliers: Object.keys(seed.supplierNotes || {}).length
  };
}

function applyJfcCatalog(db) {
  const applied = db.prepare('SELECT value FROM meta WHERE key = ?').get('jfc_catalog_v1');
  if (applied) return { applied: false };

  const seed = loadSeed();
  const jfc = db.prepare("SELECT id FROM suppliers WHERE name = 'JFC'").get();
  const findItem = db.prepare(`
    SELECT id FROM items
    WHERE name = ? AND supplier_id = ? AND active = 1
  `);
  const updateItem = db.prepare(`
    UPDATE items SET sku = ?, unit_cost = ?, unit = ?
    WHERE id = ?
  `);

  db.exec('BEGIN');
  try {
    if (jfc) {
      for (const item of seed.items) {
        if ((item.supplier || '').trim() !== 'JFC') continue;
        const sku = String(item.sku || '').trim();
        if (!sku) continue;
        let row = null;
        for (const candidate of itemLookupNames(item.name)) {
          row = findItem.get(candidate, jfc.id);
          if (row) break;
        }
        if (!row) continue;
        updateItem.run(sku, numOrNull(item.unitCost), item.unit, row.id);
      }
    }
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
      'jfc_catalog_v1',
      new Date().toISOString()
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { applied: true };
}

function applyTargetLevels(db) {
  const applied = db.prepare('SELECT value FROM meta WHERE key = ?').get('target_levels_v1');
  if (applied) return { applied: false };

  const seed = loadSeed();
  const updateItem = db.prepare(`
    UPDATE items SET target_level = ?, default_note = ?
    WHERE id = ?
  `);

  db.exec('BEGIN');
  try {
    for (const item of seed.items) {
      const row = findActiveItemByName(db, item.name);
      if (!row) continue;
      updateItem.run(
        numOrNull(item.targetLevel),
        String(item.defaultNote || '').trim(),
        row.id
      );
    }
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
      'target_levels_v1',
      new Date().toISOString()
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { applied: true };
}

function applyTargetLevelsV2(db) {
  const applied = db.prepare('SELECT value FROM meta WHERE key = ?').get('target_levels_v2');
  if (applied) return { applied: false };

  const seed = loadSeed();
  const renameItem = db.prepare('UPDATE items SET name = ? WHERE id = ?');
  const updateItem = db.prepare(`
    UPDATE items SET target_level = ?, default_note = ?, unit = ?
    WHERE id = ?
  `);

  db.exec('BEGIN');
  try {
    for (const item of seed.items) {
      if (!TARGET_LEVELS_V2_ITEMS.has(item.name)) continue;
      const row = findActiveItemByName(db, item.name);
      if (!row) continue;
      if (row.name !== item.name) {
        renameItem.run(item.name, row.id);
      }
      updateItem.run(
        numOrNull(item.targetLevel),
        String(item.defaultNote || '').trim(),
        item.name === 'Eggs' ? item.unit : row.unit,
        row.id
      );
    }
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
      'target_levels_v2',
      new Date().toISOString()
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { applied: true };
}

function applyDrinkNotes(db) {
  const applied = db.prepare('SELECT value FROM meta WHERE key = ?').get('drink_notes_v1');
  if (applied) return { applied: false };

  const seed = loadSeed();
  const updateItem = db.prepare(`
    UPDATE items SET default_note = ?
    WHERE id = ?
  `);

  db.exec('BEGIN');
  try {
    for (const item of seed.items) {
      if (!DRINK_NOTE_ITEMS.has(item.name)) continue;
      const row = findActiveItemByName(db, item.name);
      if (!row) continue;
      updateItem.run(String(item.defaultNote || '').trim(), row.id);
    }
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
      'drink_notes_v1',
      new Date().toISOString()
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { applied: true };
}

function applyQuantumTradingCatalog(db) {
  const applied = db.prepare('SELECT value FROM meta WHERE key = ?').get('quantum_trading_catalog_v1');
  if (applied) return { applied: false };

  const seed = loadSeed();
  const findSupplier = db.prepare('SELECT id FROM suppliers WHERE name = ?');
  const insertSupplier = db.prepare('INSERT INTO suppliers (name, note, sort_order) VALUES (?, ?, ?)');
  const findItem = db.prepare('SELECT id FROM items WHERE name = ? AND active = 1');
  const insertItem = db.prepare(`
    INSERT INTO items (name, category, supplier_id, unit, unit_cost, sku, target_level, default_note, sort_order, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `);

  db.exec('BEGIN');
  try {
    let supplier = findSupplier.get(QUANTUM_TRADING_SUPPLIER);
    if (!supplier) {
      const note = (seed.supplierNotes && seed.supplierNotes[QUANTUM_TRADING_SUPPLIER]) || '';
      const result = insertSupplier.run(QUANTUM_TRADING_SUPPLIER, note, nextSort(db, 'suppliers'));
      supplier = { id: Number(result.lastInsertRowid) };
    }

    for (const item of seed.items) {
      if ((item.supplier || '').trim() !== QUANTUM_TRADING_SUPPLIER) continue;
      if (findItem.get(item.name)) continue;
      ensureUnit(db, item.unit);
      insertItem.run(
        item.name,
        item.category || '',
        supplier.id,
        item.unit,
        numOrNull(item.unitCost),
        String(item.sku || '').trim(),
        numOrNull(item.targetLevel),
        String(item.defaultNote || '').trim(),
        nextSort(db, 'items')
      );
    }

    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
      'quantum_trading_catalog_v1',
      new Date().toISOString()
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { applied: true };
}

function catalog(db) {
  const units = db.prepare('SELECT id, name, sort_order AS sortOrder FROM units ORDER BY sort_order, name').all();
  const suppliers = db.prepare(`
    SELECT s.id, s.name, s.note, s.sort_order AS sortOrder,
           (SELECT COUNT(*) FROM items i WHERE i.supplier_id = s.id AND i.active = 1) AS itemCount
    FROM suppliers s
    ORDER BY s.sort_order, s.name
  `).all();
  const items = db.prepare(`
    SELECT i.id, i.name, i.category, i.supplier_id AS supplierId, i.unit,
           i.unit_cost AS unitCost, i.sku, i.target_level AS targetLevel,
           i.default_note AS defaultNote, i.sort_order AS sortOrder,
           COALESCE(s.name, '') AS supplier, COALESCE(s.note, '') AS supplierNote
    FROM items i
    LEFT JOIN suppliers s ON s.id = i.supplier_id
    WHERE i.active = 1
    ORDER BY COALESCE(s.sort_order, 9999), i.sort_order, i.name
  `).all();
  return { units, suppliers, items };
}

function listSubmissions(db) {
  return db.prepare(`
    SELECT id, staff_name AS staffName, check_date AS checkDate, submitted_at AS submittedAt,
           status, items_checked AS itemsChecked, items_to_buy AS itemsToBuy,
           estimated_cost AS estimatedCost
    FROM submissions
    ORDER BY submitted_at DESC, id DESC
  `).all();
}

function getSubmission(db, id) {
  const submission = db.prepare(`
    SELECT id, staff_name AS staffName, check_date AS checkDate, submitted_at AS submittedAt,
           status, items_checked AS itemsChecked, items_to_buy AS itemsToBuy,
           estimated_cost AS estimatedCost, notes_snapshot AS notesSnapshot
    FROM submissions WHERE id = ?
  `).get(id);
  if (!submission) return null;
  const lines = db.prepare(`
    SELECT id, item_id AS itemId, item_name AS itemName, category, supplier_name AS supplierName,
           supplier_note AS supplierNote, unit, sku, in_stock AS inStock, to_buy AS toBuy,
           end_date AS endDate, unit_cost AS unitCost, item_note AS itemNote,
           target_level AS targetLevel, sort_order AS sortOrder
    FROM submission_lines
    WHERE submission_id = ?
    ORDER BY sort_order, id
  `).all(id);
  let notes = {};
  try { notes = JSON.parse(submission.notesSnapshot || '{}'); } catch (e) { notes = {}; }
  delete submission.notesSnapshot;
  return { ...submission, notes, lines };
}

function latestStamp(db) {
  const row = db.prepare(`
    SELECT MAX(submitted_at) AS submittedAt, MAX(id) AS id, COUNT(*) AS n FROM submissions
  `).get();
  const statusRow = db.prepare(`
    SELECT COALESCE(SUM(CASE status WHEN 'New' THEN 1 WHEN 'Reviewed' THEN 2 ELSE 3 END), 0) AS statusSum
    FROM submissions
  `).get();
  return {
    latestId: row.id || 0,
    latestAt: row.submittedAt || null,
    count: row.n || 0,
    statusSum: statusRow.statusSum || 0
  };
}

function numOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(String(value).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function createSubmission(db, payload) {
  const staffName = String(payload.staffName || '').trim();
  if (!staffName) {
    const err = new Error('Staff name is required');
    err.status = 400;
    throw err;
  }
  const checkDate = String(payload.checkDate || '').trim() || new Date().toISOString().slice(0, 10);
  const incoming = Array.isArray(payload.lines) ? payload.lines : [];
  if (!incoming.length) {
    const err = new Error('Add at least one checked item before submitting');
    err.status = 400;
    throw err;
  }

  const itemsById = new Map(catalog(db).items.map((item) => [item.id, item]));
  const notes = {};
  for (const supplier of catalog(db).suppliers) notes[supplier.name] = supplier.note || '';

  const lines = [];
  incoming.forEach((line, index) => {
    const item = itemsById.get(Number(line.itemId));
    if (!item) return;
    const inStock = numOrNull(line.inStock);
    const toBuy = numOrNull(line.toBuy);
    const unitCost = numOrNull(line.unitCost);
    const endDate = line.endDate ? String(line.endDate).slice(0, 10) : null;
    const itemNote = String(line.itemNote || '').trim();
    if (inStock === null && toBuy === null && !endDate && !itemNote && unitCost === null) return;
    lines.push({
      itemId: item.id,
      itemName: item.name,
      category: item.category || '',
      supplierName: item.supplier || '',
      supplierNote: item.supplierNote || '',
      unit: item.unit,
      sku: item.sku || '',
      inStock,
      toBuy: toBuy === null ? 0 : toBuy,
      endDate,
      unitCost: unitCost === null ? item.unitCost : unitCost,
      itemNote: itemNote || item.defaultNote || '',
      targetLevel: item.targetLevel,
      sortOrder: item.sortOrder ?? index
    });
  });

  if (!lines.length) {
    const err = new Error('Add at least one checked item before submitting');
    err.status = 400;
    throw err;
  }

  const itemsChecked = lines.filter((line) => line.inStock !== null || (line.toBuy && line.toBuy > 0)).length;
  const buyLines = lines.filter((line) => line.toBuy > 0);
  const itemsToBuy = buyLines.length;
  let estimatedCost = 0;
  let costKnown = false;
  for (const line of buyLines) {
    if (line.unitCost !== null && line.unitCost !== undefined) {
      estimatedCost += line.toBuy * line.unitCost;
      costKnown = true;
    }
  }

  const submittedAt = new Date().toISOString();
  db.exec('BEGIN');
  try {
    const result = db.prepare(`
      INSERT INTO submissions (staff_name, check_date, submitted_at, status, items_checked, items_to_buy, estimated_cost, notes_snapshot)
      VALUES (?, ?, ?, 'New', ?, ?, ?, ?)
    `).run(staffName, checkDate, submittedAt, itemsChecked, itemsToBuy, costKnown ? estimatedCost : null, JSON.stringify(notes));
    const submissionId = Number(result.lastInsertRowid);
    const insertLine = db.prepare(`
      INSERT INTO submission_lines (
        submission_id, item_id, item_name, category, supplier_name, supplier_note, unit, sku,
        in_stock, to_buy, end_date, unit_cost, item_note, target_level, sort_order
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const line of lines) {
      insertLine.run(
        submissionId, line.itemId, line.itemName, line.category, line.supplierName, line.supplierNote,
        line.unit, line.sku, line.inStock, line.toBuy, line.endDate, line.unitCost, line.itemNote,
        line.targetLevel, line.sortOrder
      );
    }
    db.exec('COMMIT');
    return getSubmission(db, submissionId);
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function updateStatus(db, id, status) {
  if (!STATUSES.includes(status)) {
    const err = new Error('Status must be New, Reviewed, or Ordered');
    err.status = 400;
    throw err;
  }
  const result = db.prepare('UPDATE submissions SET status = ? WHERE id = ?').run(status, id);
  if (!result.changes) {
    const err = new Error('Submission not found');
    err.status = 404;
    throw err;
  }
  return getSubmission(db, id);
}

function deleteSubmission(db, id) {
  const result = db.prepare('DELETE FROM submissions WHERE id = ?').run(id);
  if (!result.changes) {
    const err = new Error('Submission not found');
    err.status = 404;
    throw err;
  }
  return { ok: true };
}

function nextSort(db, table) {
  const row = db.prepare(`SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM ${table}`).get();
  return row.n;
}

function createItem(db, payload) {
  const name = String(payload.name || '').trim();
  const unit = String(payload.unit || '').trim();
  if (!name) {
    const err = new Error('Item name is required');
    err.status = 400;
    throw err;
  }
  if (!unit) {
    const err = new Error('Unit is required');
    err.status = 400;
    throw err;
  }
  ensureUnit(db, unit);
  const supplierId = resolveSupplierId(db, payload);
  const result = db.prepare(`
    INSERT INTO items (name, category, supplier_id, unit, unit_cost, sku, target_level, default_note, sort_order, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `).run(
    name,
    String(payload.category || '').trim(),
    supplierId,
    unit,
    numOrNull(payload.unitCost),
    String(payload.sku || '').trim(),
    numOrNull(payload.targetLevel),
    String(payload.defaultNote || '').trim(),
    nextSort(db, 'items')
  );
  return catalog(db).items.find((item) => item.id === Number(result.lastInsertRowid));
}

function updateItem(db, id, payload) {
  const existing = db.prepare('SELECT * FROM items WHERE id = ? AND active = 1').get(id);
  if (!existing) {
    const err = new Error('Item not found');
    err.status = 404;
    throw err;
  }
  const name = payload.name !== undefined ? String(payload.name).trim() : existing.name;
  const unit = payload.unit !== undefined ? String(payload.unit).trim() : existing.unit;
  if (!name || !unit) {
    const err = new Error('Item name and unit are required');
    err.status = 400;
    throw err;
  }
  ensureUnit(db, unit);
  const supplierId = payload.supplierId !== undefined || payload.supplier !== undefined
    ? resolveSupplierId(db, payload)
    : existing.supplier_id;
  db.prepare(`
    UPDATE items SET name = ?, category = ?, supplier_id = ?, unit = ?, unit_cost = ?, sku = ?, target_level = ?, default_note = ?
    WHERE id = ?
  `).run(
    name,
    payload.category !== undefined ? String(payload.category).trim() : existing.category,
    supplierId,
    unit,
    payload.unitCost !== undefined ? numOrNull(payload.unitCost) : existing.unit_cost,
    payload.sku !== undefined ? String(payload.sku).trim() : (existing.sku || ''),
    payload.targetLevel !== undefined ? numOrNull(payload.targetLevel) : existing.target_level,
    payload.defaultNote !== undefined ? String(payload.defaultNote).trim() : existing.default_note,
    id
  );
  return catalog(db).items.find((item) => item.id === Number(id));
}

function deleteItem(db, id) {
  const result = db.prepare('UPDATE items SET active = 0 WHERE id = ? AND active = 1').run(id);
  if (!result.changes) {
    const err = new Error('Item not found');
    err.status = 404;
    throw err;
  }
  return { ok: true };
}

function resolveSupplierId(db, payload) {
  if (payload.supplierId) {
    const row = db.prepare('SELECT id FROM suppliers WHERE id = ?').get(Number(payload.supplierId));
    if (!row) {
      const err = new Error('Supplier not found');
      err.status = 400;
      throw err;
    }
    return row.id;
  }
  const name = String(payload.supplier || '').trim();
  if (!name) return null;
  const existing = db.prepare('SELECT id FROM suppliers WHERE name = ?').get(name);
  if (existing) return existing.id;
  const result = db.prepare('INSERT INTO suppliers (name, note, sort_order) VALUES (?, ?, ?)').run(
    name, '', nextSort(db, 'suppliers')
  );
  return Number(result.lastInsertRowid);
}

function ensureUnit(db, name) {
  const existing = db.prepare('SELECT id FROM units WHERE name = ?').get(name);
  if (existing) return existing.id;
  const result = db.prepare('INSERT INTO units (name, sort_order) VALUES (?, ?)').run(name, nextSort(db, 'units'));
  return Number(result.lastInsertRowid);
}

function createSupplier(db, payload) {
  const name = String(payload.name || '').trim();
  if (!name) {
    const err = new Error('Supplier name is required');
    err.status = 400;
    throw err;
  }
  const existing = db.prepare('SELECT id FROM suppliers WHERE name = ?').get(name);
  if (existing) {
    const err = new Error('That supplier already exists');
    err.status = 409;
    throw err;
  }
  const result = db.prepare('INSERT INTO suppliers (name, note, sort_order) VALUES (?, ?, ?)').run(
    name, String(payload.note || '').trim(), nextSort(db, 'suppliers')
  );
  return db.prepare('SELECT id, name, note, sort_order AS sortOrder FROM suppliers WHERE id = ?').get(Number(result.lastInsertRowid));
}

function updateSupplier(db, id, payload) {
  const existing = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(id);
  if (!existing) {
    const err = new Error('Supplier not found');
    err.status = 404;
    throw err;
  }
  const name = payload.name !== undefined ? String(payload.name).trim() : existing.name;
  if (!name) {
    const err = new Error('Supplier name is required');
    err.status = 400;
    throw err;
  }
  const clash = db.prepare('SELECT id FROM suppliers WHERE name = ? AND id != ?').get(name, id);
  if (clash) {
    const err = new Error('That supplier name is already used');
    err.status = 409;
    throw err;
  }
  db.prepare('UPDATE suppliers SET name = ?, note = ? WHERE id = ?').run(
    name,
    payload.note !== undefined ? String(payload.note).trim() : existing.note,
    id
  );
  return db.prepare('SELECT id, name, note, sort_order AS sortOrder FROM suppliers WHERE id = ?').get(id);
}

function deleteSupplier(db, id) {
  const used = db.prepare('SELECT COUNT(*) AS n FROM items WHERE supplier_id = ? AND active = 1').get(id).n;
  if (used) {
    const err = new Error('Move or delete this supplier’s items first');
    err.status = 409;
    throw err;
  }
  const result = db.prepare('DELETE FROM suppliers WHERE id = ?').run(id);
  if (!result.changes) {
    const err = new Error('Supplier not found');
    err.status = 404;
    throw err;
  }
  return { ok: true };
}

function createUnit(db, payload) {
  const name = String(payload.name || '').trim();
  if (!name) {
    const err = new Error('Unit name is required');
    err.status = 400;
    throw err;
  }
  const existing = db.prepare('SELECT id FROM units WHERE name = ?').get(name);
  if (existing) {
    const err = new Error('That unit already exists');
    err.status = 409;
    throw err;
  }
  const result = db.prepare('INSERT INTO units (name, sort_order) VALUES (?, ?)').run(name, nextSort(db, 'units'));
  return db.prepare('SELECT id, name, sort_order AS sortOrder FROM units WHERE id = ?').get(Number(result.lastInsertRowid));
}

function updateUnit(db, id, payload) {
  const existing = db.prepare('SELECT * FROM units WHERE id = ?').get(id);
  if (!existing) {
    const err = new Error('Unit not found');
    err.status = 404;
    throw err;
  }
  const name = String(payload.name || '').trim();
  if (!name) {
    const err = new Error('Unit name is required');
    err.status = 400;
    throw err;
  }
  const clash = db.prepare('SELECT id FROM units WHERE name = ? AND id != ?').get(name, id);
  if (clash) {
    const err = new Error('That unit name is already used');
    err.status = 409;
    throw err;
  }
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE units SET name = ? WHERE id = ?').run(name, id);
    db.prepare('UPDATE items SET unit = ? WHERE unit = ?').run(name, existing.name);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return db.prepare('SELECT id, name, sort_order AS sortOrder FROM units WHERE id = ?').get(id);
}

function deleteUnit(db, id) {
  const existing = db.prepare('SELECT * FROM units WHERE id = ?').get(id);
  if (!existing) {
    const err = new Error('Unit not found');
    err.status = 404;
    throw err;
  }
  const used = db.prepare('SELECT COUNT(*) AS n FROM items WHERE unit = ? AND active = 1').get(existing.name).n;
  if (used) {
    const err = new Error('This unit is still used by catalog items');
    err.status = 409;
    throw err;
  }
  db.prepare('DELETE FROM units WHERE id = ?').run(id);
  return { ok: true };
}

function csvEscape(value) {
  const text = value === null || value === undefined ? '' : String(value);
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function toCsv(headers, rows) {
  const lines = [headers.map(csvEscape).join(',')];
  for (const row of rows) lines.push(row.map(csvEscape).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function stockCsv(db) {
  const { items } = catalog(db);
  return toCsv(
    ['Name', 'Category', 'Supplier', 'Supplier Note', 'Unit Number', 'Unit', 'Unit Cost', 'Target Level', 'Default Note'],
    items.map((item) => [
      item.name, item.category, item.supplier, item.supplierNote, item.sku || '', item.unit,
      item.unitCost ?? '', item.targetLevel ?? '', item.defaultNote
    ])
  );
}

function submissionCsv(db, id, options = {}) {
  const submission = getSubmission(db, id);
  if (!submission) return null;
  const includePrices = options.includePrices !== false;
  const headers = includePrices
    ? ['Check Date', 'Submitted At', 'Staff Name', 'Status', 'Supplier', 'Supplier Note', 'Item', 'Unit Number', 'Unit', 'In Stock', 'To Buy', 'End Date', 'Unit Cost', 'Line Cost', 'Note']
    : ['Check Date', 'Submitted At', 'Staff Name', 'Status', 'Supplier', 'Supplier Note', 'Item', 'Unit Number', 'Unit', 'In Stock', 'To Buy', 'End Date', 'Note'];
  return toCsv(
    headers,
    submission.lines.map((line) => {
      const lineCost = line.toBuy > 0 && line.unitCost != null ? line.toBuy * line.unitCost : '';
      const base = [
        submission.checkDate, submission.submittedAt, submission.staffName, submission.status,
        line.supplierName, line.supplierNote, line.itemName, line.sku || '', line.unit,
        line.inStock ?? '', line.toBuy ?? '', line.endDate || ''
      ];
      return includePrices ? [...base, line.unitCost ?? '', lineCost, line.itemNote] : [...base, line.itemNote];
    })
  );
}

function shoppingListText(submission, supplierName) {
  const lines = (submission.lines || []).filter((line) => line.toBuy > 0);
  const groups = new Map();
  for (const line of lines) {
    const key = line.supplierName || 'No supplier';
    if (supplierName && key !== supplierName) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(line);
  }
  const parts = [
    `Sunday Stock Check — ${submission.checkDate} — ${submission.staffName}`,
    ''
  ];
  if (!groups.size) {
    parts.push('Nothing to buy.');
    return parts.join('\n');
  }
  for (const [supplier, rows] of groups) {
    const note = rows[0].supplierNote || (submission.notes && submission.notes[supplier]) || '';
    parts.push(note ? `${supplier} — ${note}` : supplier);
    for (const row of rows) {
      const skuBit = row.sku ? ` (${row.sku})` : '';
      const bits = [`- ${row.itemName}${skuBit}: buy ${row.toBuy} ${row.unit}`];
      if (row.inStock !== null && row.inStock !== undefined) bits.push(`(in stock ${row.inStock})`);
      if (row.itemNote) bits.push(`— ${row.itemNote}`);
      parts.push(bits.join(' '));
    }
    parts.push('');
  }
  return parts.join('\n').trim() + '\n';
}

module.exports = {
  STATUSES,
  openDatabase,
  catalog,
  listSubmissions,
  getSubmission,
  latestStamp,
  createSubmission,
  updateStatus,
  deleteSubmission,
  createItem,
  updateItem,
  deleteItem,
  createSupplier,
  updateSupplier,
  deleteSupplier,
  createUnit,
  updateUnit,
  deleteUnit,
  stockCsv,
  submissionCsv,
  shoppingListText,
  dbPath
};
