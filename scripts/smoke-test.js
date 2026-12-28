'use strict';

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 3456;
const CLOSED_PORT = 3457;
const MIGRATE_PORT = 3458;
const WEBHOOK_PORT = 3459;
const WEBHOOK_FAIL_PORT = 3460;
const WEBHOOK_LISTEN_PORT = 3461;
const V2_MIGRATE_PORT = 3462;
const TEST_PIN = '4321';
const TEST_WEBHOOK_SECRET = 'smoke-webhook-secret';
const QUANTUM_SUPPLIER = '2690115 Alberta Ltd. (Quantum trading)';
const QUANTUM_ITEMS = [
  ['26 oz rectangular kraft paper container (300pc/box)', 'Salmon don to-go'],
  ['SH12 Deli container with hold (250sets/box) - 12oz', 'Miso soup, udon soup'],
  ['JHR170 Clear rectangular PP Lid (300pc/box)', 'Salmon don to-go'],
  ['NB1100L - Lid (300pcs/box)', 'Udon cover'],
  ['NB1100 - PP BOWL (300pcs/box)', 'Udon bowl'],
  ['F74 - Lid (2500pc/box) - 3.25oz', 'Sauce togo'],
  ['LH32 - Red bento box (300pcs/box)', 'Bento togo'],
  ['LH32L - Lid for red bento box (300pcs/box)', 'Bento to go'],
  ['T12K - Large Bag (500pcs/box)', ''],
  ['37oz Round Kraft Paper Bowl (300pc/box)', ''],
  ['T08K - Small Bag (500pcs/box)', ''],
  ['EP188 (150pcs/box)', 'Tempura to go box'],
  ['EP61 (250pcs/box)', 'Takoyaki, Spring Roll']
];
const dbFile = path.join(os.tmpdir(), `sunday-stock-check-test-${Date.now()}.db`);
const closedDbFile = path.join(os.tmpdir(), `sunday-stock-check-closed-${Date.now()}.db`);
const migrateDbFile = path.join(os.tmpdir(), `sunday-stock-check-migrate-${Date.now()}.db`);
const webhookDbFile = path.join(os.tmpdir(), `sunday-stock-check-webhook-${Date.now()}.db`);
const webhookFailDbFile = path.join(os.tmpdir(), `sunday-stock-check-webhook-fail-${Date.now()}.db`);
const v2MigrateDbFile = path.join(os.tmpdir(), `sunday-stock-check-v2-migrate-${Date.now()}.db`);

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cookieFrom(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const line = list.find((entry) => entry.startsWith('ssc_owner='));
  return line ? line.split(';')[0] : '';
}

async function request(url, options = {}) {
  const res = await fetch(url, options);
  const type = res.headers.get('content-type') || '';
  const body = type.includes('application/json') ? await res.json() : await res.text();
  return { res, body, cookie: cookieFrom(res) };
}

async function json(url, options) {
  const { res, body } = await request(url, options);
  if (!res.ok) throw new Error(`${url} -> ${res.status} ${body.error || ''}`);
  return body;
}

async function expectStatus(url, status, options) {
  const { res, body } = await request(url, options);
  if (res.status !== status) {
    throw new Error(`${url} expected ${status}, got ${res.status} ${body.error || body || ''}`);
  }
  return body;
}

async function waitForHealth(port) {
  for (let i = 0; i < 40; i += 1) {
    try {
      const health = await json(`http://127.0.0.1:${port}/api/health`);
      if (health.ok) return health;
    } catch (e) {}
    await wait(150);
  }
  throw new Error(`Server on ${port} did not become healthy`);
}

function startServer(port, dbPath, extraEnv) {
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      STOCK_DB_PATH: dbPath,
      SUBMISSION_WEBHOOK_URL: '',
      SUBMISSION_WEBHOOK_SECRET: '',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  child._output = () => output;
  return child;
}

function cleanupDb(file) {
  for (const extra of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(file + extra); } catch (e) {}
  }
}

async function withServer(port, dbPath, extraEnv, fn, options = {}) {
  const child = startServer(port, dbPath, extraEnv);
  try {
    await waitForHealth(port);
    await fn();
  } catch (err) {
    console.error(child._output());
    throw err;
  } finally {
    child.kill('SIGTERM');
    if (!options.keepDb) cleanupDb(dbPath);
  }
}

function originalSeedItems(seed) {
  return seed.items.filter((item) => item.supplier !== QUANTUM_SUPPLIER);
}

function assertQuantumCatalog(catalog, label) {
  const supplier = catalog.suppliers.find((row) => row.name === QUANTUM_SUPPLIER);
  if (!supplier) throw new Error(`${label} missing supplier ${QUANTUM_SUPPLIER}`);
  if (supplier.note) throw new Error(`${label} Quantum trading supplier note should stay empty`);
  if (supplier.itemCount !== QUANTUM_ITEMS.length) {
    throw new Error(`${label} expected ${QUANTUM_ITEMS.length} Quantum trading items, got ${supplier.itemCount}`);
  }
  const lastSupplier = catalog.suppliers[catalog.suppliers.length - 1];
  if (!lastSupplier || lastSupplier.name !== QUANTUM_SUPPLIER) {
    throw new Error(`${label} should list Quantum trading after the existing suppliers`);
  }
  const items = catalog.items.filter((item) => item.supplier === QUANTUM_SUPPLIER);
  if (items.length !== QUANTUM_ITEMS.length) {
    throw new Error(`${label} expected ${QUANTUM_ITEMS.length} Quantum trading catalog rows, got ${items.length}`);
  }
  QUANTUM_ITEMS.forEach(([name, note], index) => {
    const matches = catalog.items.filter((item) => item.name === name);
    if (matches.length !== 1) {
      throw new Error(`${label} expected one ${name} item, got ${matches.length}`);
    }
    const item = items[index];
    if (!item || item.name !== name) {
      throw new Error(`${label} Quantum trading item ${index + 1} should be ${name}`);
    }
    if (item.unit !== 'box' || item.sku || item.unitCost != null || item.targetLevel != null || item.defaultNote !== note) {
      throw new Error(`${label} ${name} should use box, empty SKU/cost/target, and note "${note}"`);
    }
  });
}

async function ownerChecks(base, cookie) {
  const headers = cookie ? { Cookie: cookie } : {};
  await expectStatus(`${base}/api/export/stock.csv`, cookie ? 200 : 401, { headers });
  if (!cookie) {
    await expectStatus(`${base}/api/items`, 401, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Owner check item', unit: 'kg' })
    });
  }
}

function assertItemsHidePrices(items, label) {
  if (!Array.isArray(items) || !items.length) {
    throw new Error(`${label} returned no items`);
  }
  for (const item of items) {
    if (item.unitCost != null || item.unitPrice != null) {
      throw new Error(`${label} leaked a unit price for ${item.name}`);
    }
  }
}

function assertSubmissionHidesPrices(submission, label) {
  if (submission.estimatedCost != null) {
    throw new Error(`${label} leaked estimatedCost`);
  }
  for (const line of submission.lines || []) {
    if (line.unitCost != null || line.unitPrice != null || line.lineCost != null) {
      throw new Error(`${label} leaked a line price for ${line.itemName}`);
    }
  }
}

function parseSignature(header) {
  const parts = {};
  for (const piece of String(header || '').split(',')) {
    const index = piece.indexOf('=');
    if (index === -1) continue;
    parts[piece.slice(0, index).trim()] = piece.slice(index + 1).trim();
  }
  return parts;
}

function expectedSignature(secret, timestamp, rawBody) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

function startWebhookListener(port, handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      Promise.resolve(handler(req, rawBody))
        .then(() => {
          res.statusCode = 200;
          res.end('ok');
        })
        .catch((err) => {
          res.statusCode = 500;
          res.end(err.message || 'error');
        });
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });
}

async function waitFor(predicate, message, attempts = 40) {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await wait(50);
  }
  throw new Error(message);
}

async function main() {
  await withServer(PORT, dbFile, { OWNER_PIN: TEST_PIN }, async () => {
    const base = `http://127.0.0.1:${PORT}`;
    const health = await json(`${base}/api/health`);
    if (health.items !== 106) throw new Error(`Expected 106 items, got ${health.items}`);
    if (health.units !== 19) throw new Error(`Expected 19 units, got ${health.units}`);
    if (health.suppliers !== 16) throw new Error(`Expected 16 suppliers, got ${health.suppliers}`);

    const catalog = await json(`${base}/api/catalog`);
    const names = catalog.items.map((item) => item.name);
    for (const required of ['Cooking oil', 'Eggs', 'Rice', 'Onions', 'Spring Roll', 'Pork Loin - Katsu', 'White miso']) {
      if (!names.includes(required)) throw new Error(`Missing seed item ${required}`);
    }
    for (const stale of ['Pork Lion - Katsu', 'While miso']) {
      if (names.includes(stale)) throw new Error(`Stale item name still present: ${stale}`);
    }
    const jfc = catalog.suppliers.find((s) => s.name === 'JFC');
    if (!jfc || jfc.note !== 'Previous Day 11am cut off, Every Monday order') {
      throw new Error('JFC cut-off note missing');
    }
    const anc = catalog.suppliers.find((s) => s.name === 'ANC');
    if (!anc || anc.note !== 'Day Before, $300 minumum') {
      throw new Error('ANC cut-off note missing');
    }
    const mike = catalog.suppliers.find((s) => s.name === 'City Fish - Mike');
    if (!mike || !mike.note.includes('Comes Frozen')) {
      throw new Error('City Fish - Mike note missing');
    }
    assertQuantumCatalog(catalog, 'Fresh catalog');
    const unitNames = catalog.units.map((u) => u.name);
    for (const unit of ['kg', 'Each', 'Roll', 'Bucket', 'dozen']) {
      if (!unitNames.includes(unit)) throw new Error(`Missing unit ${unit}`);
    }

    const lockedStatus = await json(`${base}/api/owner/status`);
    if (!lockedStatus.configured || lockedStatus.unlocked) {
      throw new Error('Owner should start locked when OWNER_PIN is set');
    }

    const rice = catalog.items.find((item) => item.name === 'Rice');
    const onions = catalog.items.find((item) => item.name === 'Onions');
    const udon = catalog.items.find((item) => item.name === 'UDON');
    const edamame = catalog.items.find((item) => item.name === 'Edamame');
    const sichimi = catalog.items.find((item) => item.name === 'Sichimi');
    const chili = catalog.items.find((item) => item.name === 'Chili Oil');
    const jfcItems = catalog.items.filter((item) => item.supplier === 'JFC');
    if (jfcItems.length !== 35) throw new Error(`Expected 35 JFC items, got ${jfcItems.length}`);
    if (!rice || rice.sku !== 'J03503' || rice.unit !== 'case') {
      throw new Error('Rice should have JFC unit number J03503 and case unit');
    }
    if (!udon || udon.sku !== 'J04660' || udon.unit !== 'box') {
      throw new Error('UDON should keep box unit');
    }
    if (!edamame || edamame.sku !== 'J74000' || edamame.unit !== 'bag') {
      throw new Error('Edamame should keep bag unit');
    }
    if (!sichimi || sichimi.sku !== 'T02740' || sichimi.unit !== 'bag') {
      throw new Error('Sichimi should keep bag unit');
    }
    if (!chili || chili.sku || chili.unitCost != null) {
      throw new Error('Chili Oil should stay without an invented SKU or price');
    }
    assertItemsHidePrices(catalog.items, 'Unauthenticated catalog');
    const publicItems = await json(`${base}/api/items`);
    assertItemsHidePrices(publicItems.items, 'Unauthenticated GET /api/items');

    const eggs = catalog.items.find((item) => item.name === 'Eggs');
    const mixGreen = catalog.items.find((item) => item.name === 'Mix Green');
    const greenOnions = catalog.items.find((item) => item.name === 'Green Onions');
    const coke = catalog.items.find((item) => item.name === 'Coke');
    const iceTea = catalog.items.find((item) => item.name === 'Ice Tea');
    const cranberry = catalog.items.find((item) => item.name === 'Cranberry Juice');
    const cucumber = catalog.items.find((item) => item.name === 'Cucumber');
    const crab = catalog.items.find((item) => item.name === 'Crab Stick');
    const gyu = catalog.items.find((item) => item.name === 'Gyu');
    const buta = catalog.items.find((item) => item.name === 'Buta');
    const takoyaki = catalog.items.find((item) => item.name === 'Takoyaki');
    const pork = catalog.items.find((item) => item.name === 'Pork Loin - Katsu');
    const sugar = catalog.items.find((item) => item.name === 'Sugar');
    const garbageSmall = catalog.items.find((item) => item.name === 'Garbage Bag (Small)');
    const whiteMiso = catalog.items.find((item) => item.name === 'White miso');
    const carrot = catalog.items.find((item) => item.name === 'Carrot');
    const kitchenPaper = catalog.items.find((item) => item.name === 'Kitchen Paper');
    const panko = catalog.items.find((item) => item.name === 'Panko');
    const chicken = catalog.items.find((item) => item.name === 'Chicken (5 order/jar)');
    const konbu = catalog.items.find((item) => item.name === 'Konbu Powder');
    const ramune = catalog.items.find((item) => item.name === 'Ramune - Melon');
    const mochi = catalog.items.find((item) => item.name === 'Mochi - Green Tea');
    const tofu = catalog.items.find((item) => item.name === 'Traditional Tofu - Green');
    const shrimp = catalog.items.find((item) => item.name === 'White Shrimp 26/30 - Tempura');
    const oil = catalog.items.find((item) => item.name === 'Cooking oil');
    const yam = catalog.items.find((item) => item.name === 'Yam');
    if (!rice || rice.targetLevel !== 2 || rice.defaultNote !== 'Always keep 2') {
      throw new Error('Rice should keep target 2 from the binder');
    }
    if (!udon || udon.targetLevel !== 4 || udon.defaultNote !== 'Always keep 4 box') {
      throw new Error('UDON should keep target 4 box');
    }
    if (!oil || oil.targetLevel !== 7 || !oil.defaultNote.includes('6-7')) {
      throw new Error('Cooking oil should keep the 6-7 weekly target');
    }
    if (!mixGreen || mixGreen.targetLevel !== 20 || !mixGreen.defaultNote.includes('18-22')) {
      throw new Error('Mix Green should keep the 18-22 weekly range');
    }
    if (!greenOnions || greenOnions.targetLevel !== 3 || greenOnions.defaultNote !== 'Always keep 2-3') {
      throw new Error('Green Onions should keep the 2-3 range as target 3');
    }
    if (!coke || coke.targetLevel !== 1 || coke.defaultNote !== 'Order when 1 tray left') {
      throw new Error('Coke should order when 1 tray left');
    }
    if (!iceTea || iceTea.targetLevel !== 0.5 || iceTea.defaultNote !== 'Order when 1/2 tray left') {
      throw new Error('Ice Tea should order when 1/2 tray left');
    }
    if (!cranberry || cranberry.targetLevel !== 0.5 || cranberry.defaultNote !== 'Order when 1/2 left') {
      throw new Error('Cranberry Juice should order when 1/2 left');
    }
    if (!cucumber || cucumber.targetLevel !== 12 || !cucumber.defaultNote.includes('9-12')) {
      throw new Error('Cucumber should keep the 9-12 weekly range');
    }
    if (!gyu || gyu.targetLevel !== 4 || !buta || buta.targetLevel !== 4) {
      throw new Error('Gyu and Buta should both keep 4 bags');
    }
    if (!takoyaki || takoyaki.targetLevel !== 10 || takoyaki.defaultNote !== 'Always keep 10') {
      throw new Error('Takoyaki should keep target 10');
    }
    if (!konbu || konbu.targetLevel !== 4 || !konbu.defaultNote.includes('BC 3 weeks')) {
      throw new Error('Konbu Powder should keep 4 with the BC advance-order note');
    }
    if (!tofu || tofu.targetLevel !== 6 || tofu.defaultNote !== 'Order only when 6 left') {
      throw new Error('Traditional Tofu should order only when 6 left');
    }
    if (!eggs || eggs.unit !== 'box' || eggs.targetLevel !== 2 || eggs.defaultNote !== 'Order if 0.5 box left') {
      throw new Error('Eggs should use box unit, target 2, and the 0.5 box reorder note');
    }
    const numericTargets = catalog.items.filter((item) => item.targetLevel != null);
    if (numericTargets.length !== 59) {
      throw new Error(`Expected 59 items with numeric targetLevel, got ${numericTargets.length}`);
    }
    if (!sugar || sugar.targetLevel !== 0.75 || sugar.defaultNote !== 'Order if 0.25 bag left') {
      throw new Error('Sugar should keep decimal target 0.75');
    }
    if (!garbageSmall || garbageSmall.targetLevel !== 0.5 || garbageSmall.defaultNote !== 'Order if 0.25 box left') {
      throw new Error('Garbage Bag (Small) should keep decimal target 0.5');
    }
    if (!carrot || carrot.targetLevel !== 9 || carrot.defaultNote !== 'Order if 3 left') {
      throw new Error('Carrot should use target 9');
    }
    if (!kitchenPaper || kitchenPaper.targetLevel !== 8 || kitchenPaper.defaultNote !== 'Order if 2 roll left') {
      throw new Error('Kitchen Paper should use target 8');
    }
    if (!whiteMiso || whiteMiso.sku !== 'J18913' || whiteMiso.targetLevel != null || whiteMiso.defaultNote !== 'Order if 1/2 box left') {
      throw new Error('White miso should keep JFC SKU J18913 and the 1/2 box reorder note');
    }
    if (!panko || panko.targetLevel != null || panko.defaultNote !== 'Order if 0.25 blue box left' || panko.sku !== 'J20970') {
      throw new Error('Panko should keep a null target, JFC SKU, and the blue-box reorder note');
    }
    if (!chicken || chicken.targetLevel != null || chicken.defaultNote !== 'Order if 6 jar left (30 order)') {
      throw new Error('Chicken should keep a null target with the jar reorder note');
    }
    const drinkNote = 'Packing: 6 btl x 3. Unit: Bottle. Order only when around 6 bottle left (not including pop fridge).';
    const drinkItems = [
      ['Daruma', 'J21031'],
      ['Musk Melon', 'J49955'],
      ['Musk Mango', 'J49953'],
      ['Ramune - Original', 'J26461'],
      ['Ramune - Peach', 'J47763'],
      ['Ramune - Lychee', 'J47764'],
      ['Ramune - Melon', 'J26459'],
      ['Ramune - Watermelon', 'J73838']
    ];
    for (const [name, sku] of drinkItems) {
      const item = catalog.items.find((row) => row.name === name);
      if (!item || item.sku !== sku || item.unit !== 'case' || item.targetLevel != null || item.defaultNote !== drinkNote) {
        throw new Error(`${name} should keep case unit, SKU ${sku}, a null target, and the packing bottle note`);
      }
    }
    if (!ramune || ramune.targetLevel != null || ramune.defaultNote !== drinkNote) {
      throw new Error('Ramune should keep the bottle reorder note without a case target');
    }
    if (!mochi || mochi.targetLevel != null || mochi.defaultNote !== 'Order only when 1 box left') {
      throw new Error('Mochi should keep the box reorder note without a case target');
    }
    if (!shrimp || shrimp.targetLevel != null || shrimp.defaultNote !== 'Order if less than 0.5 box') {
      throw new Error('White Shrimp should keep the 0.5 box note without a tray target');
    }
    if (!crab || crab.targetLevel !== 3 || crab.defaultNote !== 'Order if 1 bag left. Buy a bunch when on sale') {
      throw new Error('Crab Stick should use target 3 and keep the sale reminder');
    }
    if (!pork || pork.targetLevel != null || pork.defaultNote !== 'Order if big metal tray has 1 left (3 package). Comes frozen, order earlier to defrost') {
      throw new Error('Pork Loin should keep a null target and the frozen defrost reminder');
    }
    if (!yam || yam.targetLevel !== 3 || yam.defaultNote !== 'Order if 0.5 to 1 left') {
      throw new Error('Yam should use target 3 and the 0.5 to 1 reorder note');
    }
    const catalogText = JSON.stringify(catalog);
    if (/403[-.\s]?\d{3}[-.\s]?\d{4}|587[-.\s]?\d{3}[-.\s]?\d{4}/.test(catalogText)) {
      throw new Error('Catalog must not include private phone numbers from the binder');
    }

    const appJs = await fetch(`${base}/app.js`).then((res) => res.text());
    if (!appJs.includes('item.defaultNote') || !appJs.includes('item-rule')) {
      throw new Error('Check view should display each item defaultNote');
    }
    if (!appJs.includes('staffNote') || !appJs.includes('lineChecked')) {
      throw new Error('Check view should not treat a prefilled defaultNote as a completed check');
    }
    const styles = await fetch(`${base}/styles.css`).then((res) => res.text());
    if (!styles.includes('.item-rule')) {
      throw new Error('Check view reorder notes need compact muted styling');
    }
    const pricedJfc = jfcItems.filter((item) => item.sku);
    if (pricedJfc.length !== 34) throw new Error(`Expected 34 JFC items with unit numbers, got ${pricedJfc.length}`);
    for (const extra of ['CALPICO CONCENTRATE PAPER PK 12/1L', 'LUX YAKISUSHI NORI HALF (BC) 40/200SHT']) {
      if (names.includes(extra)) throw new Error(`Extra JFC Buy Again item was added: ${extra}`);
    }
    const submitted = await json(`${base}/api/submissions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        staffName: 'Maria',
        checkDate: '2026-12-20',
        lines: [
          { itemId: rice.id, inStock: 1, toBuy: 2, unitCost: 28.5, itemNote: 'Need for Monday' },
          { itemId: onions.id, inStock: 0, toBuy: 3, endDate: '2026-12-22' }
        ]
      })
    });
    if (submitted.staffName !== 'Maria' || submitted.itemsToBuy !== 2 || submitted.status !== 'New') {
      throw new Error('Submission summary mismatch');
    }
    if (!submitted.id) throw new Error('Unauthenticated submission did not return an id');
    assertSubmissionHidesPrices(submitted, 'Unauthenticated POST /api/submissions');

    const liveLocked = await json(`${base}/api/live`);
    if (!(liveLocked.submissions || []).length) {
      throw new Error('History live payload should include submissions without a PIN');
    }
    if (liveLocked.submissions.some((row) => row.estimatedCost != null)) {
      throw new Error('Locked live payload leaked estimatedCost');
    }

    const publicList = await json(`${base}/api/submissions`);
    if (!publicList.submissions.length || publicList.submissions[0].id !== submitted.id) {
      throw new Error('History list should be readable without a PIN');
    }
    if (publicList.submissions.some((row) => row.estimatedCost != null)) {
      throw new Error('Unauthenticated History list leaked estimatedCost');
    }
    const publicDetail = await json(`${base}/api/submissions/${submitted.id}`);
    if (publicDetail.staffName !== 'Maria') throw new Error('Staff could not view a History submission');
    assertSubmissionHidesPrices(publicDetail, 'Unauthenticated GET /api/submissions/:id');
    const publicCsvRes = await fetch(`${base}/api/export/submissions/${submitted.id}.csv`);
    const publicCsv = await publicCsvRes.text();
    if (!publicCsvRes.ok || !publicCsv.includes('Rice') || publicCsv.includes('Unit Cost') || publicCsv.includes('Line Cost')) {
      throw new Error('Unauthenticated History CSV should omit price columns');
    }
    const publicTxtRes = await fetch(`${base}/api/export/submissions/${submitted.id}.txt`);
    const publicTxt = await publicTxtRes.text();
    if (!publicTxtRes.ok || !publicTxt.includes('Rice') || publicTxt.includes('28.5') || publicTxt.includes('$57')) {
      throw new Error('Unauthenticated History shopping list leaked a price');
    }
    await expectStatus(`${base}/api/submissions/${submitted.id}`, 401, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'Reviewed' })
    });
    await expectStatus(`${base}/api/submissions/${submitted.id}`, 401, { method: 'DELETE' });
    await expectStatus(`${base}/api/items`, 401, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Test item', unit: 'kg' })
    });
    await expectStatus(`${base}/api/items/${rice.id}`, 401, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Rice' })
    });
    await expectStatus(`${base}/api/items/${rice.id}`, 401, { method: 'DELETE' });
    await expectStatus(`${base}/api/suppliers`, 401, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Test supplier' })
    });
    await expectStatus(`${base}/api/units`, 401, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'crate' })
    });
    await expectStatus(`${base}/api/export/stock.csv`, 401);

    await expectStatus(`${base}/api/owner/unlock`, 401, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '0000' })
    });

    const unlocked = await request(`${base}/api/owner/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: TEST_PIN })
    });
    if (!unlocked.res.ok || !unlocked.body.unlocked) throw new Error('Correct PIN did not unlock');
    if (!unlocked.cookie) throw new Error('Unlock did not set a session cookie');
    const setCookie = (unlocked.res.headers.getSetCookie() || []).join(';');
    if (!/HttpOnly/i.test(setCookie) || !/SameSite=Lax/i.test(setCookie)) {
      throw new Error('Session cookie must be HttpOnly and SameSite=Lax');
    }
    const ownerHeaders = { Cookie: unlocked.cookie, 'Content-Type': 'application/json' };

    const unlockedStatus = await json(`${base}/api/owner/status`, { headers: { Cookie: unlocked.cookie } });
    if (!unlockedStatus.unlocked) throw new Error('Status did not report unlocked session');

    const ownerCatalog = await json(`${base}/api/catalog`, { headers: { Cookie: unlocked.cookie } });
    const ownerRice = ownerCatalog.items.find((item) => item.name === 'Rice');
    const ownerUdon = ownerCatalog.items.find((item) => item.name === 'UDON');
    const ownerEdamame = ownerCatalog.items.find((item) => item.name === 'Edamame');
    const ownerSichimi = ownerCatalog.items.find((item) => item.name === 'Sichimi');
    if (!ownerRice || ownerRice.unitCost !== 42) {
      throw new Error('Owner catalog should include Rice case price 42');
    }
    if (!ownerUdon || ownerUdon.unitCost !== 24) {
      throw new Error('Owner catalog should include UDON BOX price 24');
    }
    if (!ownerEdamame || ownerEdamame.unitCost !== 1.6) {
      throw new Error('Owner catalog should include Edamame piece price 1.6');
    }
    if (!ownerSichimi || ownerSichimi.unitCost !== 7) {
      throw new Error('Owner catalog should include Sichimi BAG price 7');
    }
    const ownerMiso = ownerCatalog.items.find((item) => item.name === 'White miso');
    if (!ownerMiso || ownerMiso.sku !== 'J18913' || ownerMiso.unitCost !== 48.9) {
      throw new Error('Owner catalog should keep White miso SKU J18913 and price 48.9');
    }
    const ownerItems = await json(`${base}/api/items`, { headers: { Cookie: unlocked.cookie } });
    const ownerItemsRice = (ownerItems.items || []).find((item) => item.name === 'Rice');
    if (!ownerItemsRice || ownerItemsRice.unitCost !== 42) {
      throw new Error('Authenticated owner GET /api/items should return unitPrice values');
    }

    const list = await json(`${base}/api/submissions`, { headers: ownerHeaders });
    if (!list.submissions.length || list.submissions[0].id !== submitted.id) {
      throw new Error('History did not return the new submission first');
    }

    const detail = await json(`${base}/api/submissions/${submitted.id}`, { headers: ownerHeaders });
    if (detail.staffName !== 'Maria') throw new Error('Owner could not view a submission');
    const storedRice = (detail.lines || []).find((line) => line.itemName === 'Rice');
    if (!storedRice || storedRice.unitCost !== 28.5) {
      throw new Error('Stored submission should keep the submitted Rice unit price');
    }
    if (detail.estimatedCost !== 57) {
      throw new Error(`Stored submission estimatedCost should be 57, got ${detail.estimatedCost}`);
    }
    if (list.submissions[0].estimatedCost !== 57) {
      throw new Error('History list should include estimatedCost for the owner');
    }

    const reviewed = await json(`${base}/api/submissions/${submitted.id}`, {
      method: 'PATCH',
      headers: ownerHeaders,
      body: JSON.stringify({ status: 'Reviewed' })
    });
    if (reviewed.status !== 'Reviewed') throw new Error('Status did not update');

    const csvRes = await fetch(`${base}/api/export/submissions/${submitted.id}.csv`, { headers: { Cookie: unlocked.cookie } });
    const csv = await csvRes.text();
    if (!csvRes.ok || !csv.includes('Rice') || !csv.includes('Onions') || !csv.includes('Maria') || !csv.includes('J03503')) {
      throw new Error('Submission CSV missing expected rows');
    }

    const stockRes = await fetch(`${base}/api/export/stock.csv`, { headers: { Cookie: unlocked.cookie } });
    const stockCsv = await stockRes.text();
    const stockLines = stockCsv.trim().split(/\r?\n/);
    if (!stockRes.ok || stockLines.length !== 107) {
      throw new Error(`Stock CSV should have 106 items, got ${stockLines.length - 1}`);
    }
    if (!stockCsv.includes('Unit Number') || !stockCsv.includes('J03503') || !stockCsv.includes('J04660')) {
      throw new Error('Stock CSV missing JFC unit numbers');
    }
    if (!stockCsv.includes(QUANTUM_SUPPLIER) || !stockCsv.includes('EP61 (250pcs/box)')) {
      throw new Error('Stock CSV missing Quantum trading supplier items');
    }

    const live = await json(`${base}/api/live`, { headers: { Cookie: unlocked.cookie } });
    if (!live.submissions.length) throw new Error('Unlocked live banner payload empty');

    const created = await json(`${base}/api/items`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ name: 'PIN test item', unit: 'kg', category: 'Test', sku: 'TEST01', unitCost: 3.5 })
    });
    if (!created.id || created.sku !== 'TEST01' || created.unitCost !== 3.5) {
      throw new Error('Owner could not create an item with unit number and cost');
    }
    const patched = await json(`${base}/api/items/${created.id}`, {
      method: 'PATCH',
      headers: ownerHeaders,
      body: JSON.stringify({ sku: 'TEST02', unitCost: 4 })
    });
    if (patched.sku !== 'TEST02' || patched.unitCost !== 4) {
      throw new Error('Owner could not edit unit number and cost');
    }
    await json(`${base}/api/items/${created.id}`, { method: 'DELETE', headers: ownerHeaders });

    await json(`${base}/api/owner/lock`, {
      method: 'POST',
      headers: ownerHeaders,
      body: '{}'
    });
    const afterLock = await json(`${base}/api/owner/status`, { headers: { Cookie: unlocked.cookie } });
    if (afterLock.unlocked) throw new Error('Lock did not clear the owner session');
    await ownerChecks(base, '');
    const historyAfterLock = await json(`${base}/api/submissions`, { headers: { Cookie: unlocked.cookie } });
    if (!historyAfterLock.submissions.length || historyAfterLock.submissions.some((row) => row.estimatedCost != null)) {
      throw new Error('History after owner lock should stay readable without prices');
    }
    const lockedAgain = await json(`${base}/api/items`, { headers: { Cookie: unlocked.cookie } });
    assertItemsHidePrices(lockedAgain.items, 'GET /api/items after owner lock');
  });

  await withServer(CLOSED_PORT, closedDbFile, { OWNER_PIN: '' }, async () => {
    const base = `http://127.0.0.1:${CLOSED_PORT}`;
    const status = await json(`${base}/api/owner/status`);
    if (status.configured || status.unlocked) {
      throw new Error('Missing OWNER_PIN must fail closed');
    }
    await expectStatus(`${base}/api/owner/unlock`, 503, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: TEST_PIN })
    });
    const catalog = await json(`${base}/api/catalog`);
    assertItemsHidePrices(catalog.items, 'Catalog without OWNER_PIN');
    const rice = catalog.items.find((item) => item.name === 'Rice');
    const submitted = await json(`${base}/api/submissions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        staffName: 'Luis',
        checkDate: '2026-12-20',
        lines: [{ itemId: rice.id, inStock: 1, toBuy: 1 }]
      })
    });
    if (submitted.staffName !== 'Luis') throw new Error('Check submit failed without OWNER_PIN');
    assertSubmissionHidesPrices(submitted, 'Submission without OWNER_PIN');
    const historyWithoutPin = await json(`${base}/api/submissions`);
    if (!historyWithoutPin.submissions.length || historyWithoutPin.submissions[0].staffName !== 'Luis') {
      throw new Error('History should be readable when OWNER_PIN is missing');
    }
    if (historyWithoutPin.submissions.some((row) => row.estimatedCost != null)) {
      throw new Error('History without OWNER_PIN leaked estimatedCost');
    }
    const detailWithoutPin = await json(`${base}/api/submissions/${submitted.id}`);
    assertSubmissionHidesPrices(detailWithoutPin, 'History detail without OWNER_PIN');
    await expectStatus(`${base}/api/export/stock.csv`, 401);
    await expectStatus(`${base}/api/items`, 401, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Should stay locked', unit: 'kg' })
    });
  });

  writeLegacyDatabase(migrateDbFile);
  await withServer(MIGRATE_PORT, migrateDbFile, { OWNER_PIN: TEST_PIN }, async () => {
    const base = `http://127.0.0.1:${MIGRATE_PORT}`;
    const health = await json(`${base}/api/health`);
    if (health.items !== 106) throw new Error(`Migrated DB should keep 106 items, got ${health.items}`);
    const catalog = await json(`${base}/api/catalog`);
    assertItemsHidePrices(catalog.items, 'Migrated unauthenticated catalog');
    assertQuantumCatalog(catalog, 'Migrated catalog');
    const rice = catalog.items.find((item) => item.name === 'Rice');
    const chili = catalog.items.find((item) => item.name === 'Chili Oil');
    if (!rice || rice.sku !== 'J03503' || rice.unit !== 'case') {
      throw new Error('Existing Rice item did not pick up JFC unit number');
    }
    if (!chili || chili.sku || chili.unitCost != null || chili.unit !== 'bottle') {
      throw new Error('Existing Chili Oil item was changed unexpectedly');
    }
    if (rice.targetLevel !== 2 || rice.defaultNote !== 'Always keep 2') {
      throw new Error('Existing Rice item did not pick up the seeded target level and note');
    }
    const eggs = catalog.items.find((item) => item.name === 'Eggs');
    const ramune = catalog.items.find((item) => item.name === 'Ramune - Original');
    const udon = catalog.items.find((item) => item.name === 'UDON');
    const pork = catalog.items.find((item) => item.name === 'Pork Loin - Katsu');
    const miso = catalog.items.find((item) => item.name === 'White miso');
    const sugar = catalog.items.find((item) => item.name === 'Sugar');
    if (!eggs || eggs.unit !== 'box' || eggs.targetLevel !== 2 || eggs.defaultNote !== 'Order if 0.5 box left') {
      throw new Error('Existing Eggs item did not pick up the box unit, target 2, and reorder note');
    }
    const drinkNote = 'Packing: 6 btl x 3. Unit: Bottle. Order only when around 6 bottle left (not including pop fridge).';
    if (!ramune || ramune.targetLevel != null || ramune.unit !== 'case' || ramune.defaultNote !== drinkNote) {
      throw new Error('Existing Ramune item should keep a null target with the packing bottle note');
    }
    if (!udon || udon.sku !== 'J04660' || udon.targetLevel !== 4) {
      throw new Error('Target-level sync overwrote JFC SKU');
    }
    if (!pork || pork.targetLevel != null || !pork.defaultNote.includes('frozen')) {
      throw new Error('Existing Pork Lion item was not renamed to Pork Loin - Katsu');
    }
    if (catalog.items.some((item) => item.name === 'Pork Lion - Katsu' || item.name === 'While miso')) {
      throw new Error('Migrated catalog still has a stale item name');
    }
    if (!miso || miso.sku !== 'J18913' || miso.defaultNote !== 'Order if 1/2 box left') {
      throw new Error('Existing While miso item did not keep SKU J18913 after the White miso rename');
    }
    if (!sugar || sugar.targetLevel !== 0.75) {
      throw new Error('Existing Sugar item did not pick up decimal target 0.75');
    }
    const numericTargets = catalog.items.filter((item) => item.targetLevel != null);
    if (numericTargets.length !== 59) {
      throw new Error(`Migrated DB should have 59 numeric target levels, got ${numericTargets.length}`);
    }
    const unlocked = await request(`${base}/api/owner/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: TEST_PIN })
    });
    if (!unlocked.cookie) throw new Error('Could not unlock migrated database');
    const ownerCatalog = await json(`${base}/api/catalog`, { headers: { Cookie: unlocked.cookie } });
    const ownerRice = ownerCatalog.items.find((item) => item.name === 'Rice');
    const ownerUdon = ownerCatalog.items.find((item) => item.name === 'UDON');
    const ownerMiso = ownerCatalog.items.find((item) => item.name === 'White miso');
    if (!ownerRice || ownerRice.unitCost !== 42) {
      throw new Error('Existing Rice item did not pick up JFC price after owner unlock');
    }
    if (!ownerUdon || ownerUdon.unitCost !== 24) {
      throw new Error('Target-level sync overwrote JFC price');
    }
    if (!ownerMiso || ownerMiso.unitCost !== 48.9 || ownerMiso.sku !== 'J18913') {
      throw new Error('White miso rename overwrote JFC SKU or price');
    }
    const list = await json(`${base}/api/submissions`, { headers: { Cookie: unlocked.cookie } });
    if (!list.submissions.length || list.submissions[0].staffName !== 'Aiko') {
      throw new Error('Existing check history was lost during JFC catalog sync');
    }
    const detail = await json(`${base}/api/submissions/${list.submissions[0].id}`, {
      headers: { Cookie: unlocked.cookie }
    });
    if (!detail.lines.some((line) => line.itemName === 'Rice' && Number(line.toBuy) === 2)) {
      throw new Error('Existing submission lines were lost during migration');
    }
  }, { keepDb: true });

  await withServer(MIGRATE_PORT, migrateDbFile, { OWNER_PIN: TEST_PIN }, async () => {
    const base = `http://127.0.0.1:${MIGRATE_PORT}`;
    const health = await json(`${base}/api/health`);
    if (health.items !== 106) throw new Error(`Restarted migrated DB duplicated items, got ${health.items}`);
    if (health.suppliers !== 2) throw new Error(`Restarted migrated DB should keep 2 suppliers, got ${health.suppliers}`);
    const catalog = await json(`${base}/api/catalog`);
    assertQuantumCatalog(catalog, 'Restarted migrated catalog');
  });

  writePostV1Database(v2MigrateDbFile);
  await withServer(V2_MIGRATE_PORT, v2MigrateDbFile, { OWNER_PIN: TEST_PIN }, async () => {
    const base = `http://127.0.0.1:${V2_MIGRATE_PORT}`;
    const health = await json(`${base}/api/health`);
    if (health.items !== 106) throw new Error(`V2 migrated DB should keep 106 items, got ${health.items}`);
    const catalog = await json(`${base}/api/catalog`);
    assertQuantumCatalog(catalog, 'Post-v1 migrated catalog');
    const eggs = catalog.items.find((item) => item.name === 'Eggs');
    const sugar = catalog.items.find((item) => item.name === 'Sugar');
    const garbageLarge = catalog.items.find((item) => item.name === 'Garbage Bag (Large)');
    const rice = catalog.items.find((item) => item.name === 'Rice');
    const coke = catalog.items.find((item) => item.name === 'Coke');
    const pork = catalog.items.find((item) => item.name === 'Pork Loin - Katsu');
    const miso = catalog.items.find((item) => item.name === 'White miso');
    const ramune = catalog.items.find((item) => item.name === 'Ramune - Original');
    const tempura = catalog.items.find((item) => item.name === 'Tempura Batter');
    if (!eggs || eggs.unit !== 'box' || eggs.targetLevel !== 2 || eggs.defaultNote !== 'Order if 0.5 box left') {
      throw new Error('Post-v1 Eggs item did not migrate to box / target 2');
    }
    if (!sugar || sugar.targetLevel !== 0.75 || sugar.defaultNote !== 'Order if 0.25 bag left') {
      throw new Error('Post-v1 Sugar item did not pick up decimal target 0.75');
    }
    if (!garbageLarge || garbageLarge.targetLevel !== 0.5) {
      throw new Error('Post-v1 Garbage Bag (Large) did not pick up decimal target 0.5');
    }
    if (!rice || rice.targetLevel !== 2 || rice.defaultNote !== 'Always keep 2' || rice.sku !== 'J03503') {
      throw new Error('V2 migration overwrote an existing Rice target, note, or SKU');
    }
    if (!coke || coke.targetLevel !== 1 || coke.defaultNote !== 'Order when 1 tray left') {
      throw new Error('V2 migration overwrote an existing Coke target or note');
    }
    if (!pork || pork.defaultNote !== 'Order if big metal tray has 1 left (3 package). Comes frozen, order earlier to defrost') {
      throw new Error('Post-v1 Pork Lion item was not renamed and updated');
    }
    if (!miso || miso.sku !== 'J18913' || miso.defaultNote !== 'Order if 1/2 box left') {
      throw new Error('Post-v1 While miso item did not keep SKU J18913 after rename');
    }
    if (catalog.items.some((item) => item.name === 'Pork Lion - Katsu' || item.name === 'While miso')) {
      throw new Error('Post-v1 migration left a stale item name');
    }
    const drinkNote = 'Packing: 6 btl x 3. Unit: Bottle. Order only when around 6 bottle left (not including pop fridge).';
    if (!ramune || ramune.targetLevel != null || ramune.unit !== 'case' || ramune.defaultNote !== drinkNote) {
      throw new Error('V2 migration should apply the packing bottle note to Ramune');
    }
    if (!tempura || tempura.defaultNote !== 'Always keep 2/3' || tempura.sku !== 'J70123') {
      throw new Error('V2 migration changed Tempura Batter');
    }
    const numericTargets = catalog.items.filter((item) => item.targetLevel != null);
    if (numericTargets.length !== 59) {
      throw new Error(`Post-v1 migration should have 59 numeric target levels, got ${numericTargets.length}`);
    }
    const unlocked = await request(`${base}/api/owner/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: TEST_PIN })
    });
    if (!unlocked.cookie) throw new Error('Could not unlock post-v1 migrated database');
    const ownerCatalog = await json(`${base}/api/catalog`, { headers: { Cookie: unlocked.cookie } });
    const ownerMiso = ownerCatalog.items.find((item) => item.name === 'White miso');
    const ownerRice = ownerCatalog.items.find((item) => item.name === 'Rice');
    if (!ownerMiso || ownerMiso.unitCost !== 48.9) {
      throw new Error('Post-v1 White miso rename overwrote JFC price');
    }
    if (!ownerRice || ownerRice.unitCost !== 42) {
      throw new Error('Post-v1 migration overwrote Rice price');
    }
    const list = await json(`${base}/api/submissions`, { headers: { Cookie: unlocked.cookie } });
    if (!list.submissions.length || list.submissions[0].staffName !== 'Aiko') {
      throw new Error('Existing check history was lost during target_levels_v2 sync');
    }
  });

  const received = [];
  const listener = await startWebhookListener(WEBHOOK_LISTEN_PORT, (req, rawBody) => {
    received.push({
      method: req.method,
      contentType: req.headers['content-type'] || '',
      signature: req.headers['x-stockcheck-signature'] || '',
      rawBody
    });
  });
  try {
    await withServer(WEBHOOK_PORT, webhookDbFile, {
      OWNER_PIN: TEST_PIN,
      SUBMISSION_WEBHOOK_URL: `http://127.0.0.1:${WEBHOOK_LISTEN_PORT}/hook`,
      SUBMISSION_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET
    }, async () => {
      const base = `http://127.0.0.1:${WEBHOOK_PORT}`;
      const catalog = await json(`${base}/api/catalog`);
      const rice = catalog.items.find((item) => item.name === 'Rice');
      const onions = catalog.items.find((item) => item.name === 'Onions');
      const eggs = catalog.items.find((item) => item.name === 'Eggs');
      const started = Date.now();
      const submitted = await json(`${base}/api/submissions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          staffName: 'Kenji',
          checkDate: '2026-12-27',
          lines: [
            { itemId: rice.id, inStock: 1, toBuy: 2, itemNote: 'Need for Monday' },
            { itemId: onions.id, inStock: 4, toBuy: 0 },
            { itemId: eggs.id, inStock: 0, toBuy: 1, itemNote: 'Two boxes' }
          ]
        })
      });
      if (Date.now() - started > 2000) {
        throw new Error('Submission waited on the webhook instead of returning immediately');
      }
      if (submitted.staffName !== 'Kenji' || submitted.itemsToBuy !== 2) {
        throw new Error('Webhook submission summary mismatch');
      }

      await waitFor(() => received.length > 0, 'Webhook POST was not received after submission');
      const hook = received[0];
      if (hook.method !== 'POST') throw new Error('Webhook must use POST');
      if (!hook.contentType.includes('application/json')) {
        throw new Error('Webhook must send Content-Type application/json');
      }
      const payload = JSON.parse(hook.rawBody);
      if (payload.event !== 'submission.created') throw new Error('Webhook event mismatch');
      if (payload.submissionId !== submitted.id) throw new Error('Webhook submissionId mismatch');
      if (payload.staffName !== 'Kenji' || payload.checkDate !== '2026-12-27') {
        throw new Error('Webhook staff or date mismatch');
      }
      if (payload.submittedAt !== submitted.submittedAt) throw new Error('Webhook submittedAt mismatch');
      if (payload.itemsChecked !== submitted.itemsChecked || payload.itemsToBuy !== 2) {
        throw new Error('Webhook item counts mismatch');
      }
      if (submitted.estimatedCost != null) {
        throw new Error('Unauthenticated webhook submission response leaked estimatedCost');
      }
      if (payload.estimatedCost !== 84) {
        throw new Error(`Webhook estimatedCost should stay 84, got ${payload.estimatedCost}`);
      }
      if (!Array.isArray(payload.buyList) || payload.buyList.length !== 2) {
        throw new Error('Webhook buyList should include only lines with toBuy > 0');
      }
      if (payload.buyList.some((line) => !(line.toBuy > 0))) {
        throw new Error('Webhook buyList included a line that does not need buying');
      }
      const riceBuy = payload.buyList.find((line) => line.itemName === 'Rice');
      const eggsBuy = payload.buyList.find((line) => line.itemName === 'Eggs');
      if (!riceBuy || riceBuy.sku !== 'J03503' || riceBuy.toBuy !== 2 || riceBuy.unit !== 'case' || riceBuy.inStock !== 1) {
        throw new Error('Webhook buyList Rice line mismatch');
      }
      if (riceBuy.supplier !== 'JFC' || riceBuy.itemNote !== 'Need for Monday') {
        throw new Error('Webhook buyList Rice supplier or note mismatch');
      }
      if (riceBuy.unitPrice !== 42 && riceBuy.unitCost !== 42) {
        throw new Error('Webhook buyList Rice line should include unitPrice 42');
      }
      const unlocked = await request(`${base}/api/owner/unlock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: TEST_PIN })
      });
      if (!unlocked.cookie) throw new Error('Could not unlock after webhook submission');
      const stored = await json(`${base}/api/submissions/${submitted.id}`, { headers: { Cookie: unlocked.cookie } });
      if (stored.estimatedCost !== 84) {
        throw new Error('Stored webhook submission should keep estimatedCost 84');
      }
      const storedRice = (stored.lines || []).find((line) => line.itemName === 'Rice');
      if (!storedRice || storedRice.unitCost !== 42) {
        throw new Error('Stored webhook submission should keep Rice unit price 42');
      }
      if (!eggsBuy || eggsBuy.toBuy !== 1 || eggsBuy.itemNote !== 'Two boxes') {
        throw new Error('Webhook buyList Eggs line mismatch');
      }
      const signature = parseSignature(hook.signature);
      if (!signature.t || !signature.v1) {
        throw new Error('Webhook signature header missing t or v1');
      }
      if (signature.v1 !== expectedSignature(TEST_WEBHOOK_SECRET, signature.t, hook.rawBody)) {
        throw new Error('Webhook HMAC signature did not match the raw JSON body');
      }
    });
  } finally {
    await closeServer(listener);
  }

  await withServer(WEBHOOK_FAIL_PORT, webhookFailDbFile, {
    OWNER_PIN: TEST_PIN,
    SUBMISSION_WEBHOOK_URL: 'http://127.0.0.1:1/unreachable',
    SUBMISSION_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET
  }, async () => {
    const base = `http://127.0.0.1:${WEBHOOK_FAIL_PORT}`;
    const catalog = await json(`${base}/api/catalog`);
    const rice = catalog.items.find((item) => item.name === 'Rice');
    const started = Date.now();
    const submitted = await json(`${base}/api/submissions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        staffName: 'Amina',
        checkDate: '2026-12-27',
        lines: [{ itemId: rice.id, inStock: 0, toBuy: 1 }]
      })
    });
    if (Date.now() - started > 2000) {
      throw new Error('Unreachable webhook delayed the staff submission response');
    }
    if (submitted.staffName !== 'Amina' || submitted.itemsToBuy !== 1) {
      throw new Error('Submission failed when the webhook was unreachable');
    }
  });

  console.log('Smoke test passed');
  console.log('Public History, owner PIN lock, hidden staff prices, Check submit, unlock, JFC unit numbers, drink notes, target levels, fail-closed behavior, and submission webhook verified');
}

function writeLegacyDatabase(file) {
  cleanupDb(file);
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE units (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      note TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '',
      supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
      unit TEXT NOT NULL,
      unit_cost REAL,
      target_level REAL,
      default_note TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE submissions (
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
    CREATE TABLE submission_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      submission_id INTEGER NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
      item_id INTEGER,
      item_name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '',
      supplier_name TEXT NOT NULL DEFAULT '',
      supplier_note TEXT NOT NULL DEFAULT '',
      unit TEXT NOT NULL DEFAULT '',
      in_stock REAL,
      to_buy REAL,
      end_date TEXT,
      unit_cost REAL,
      item_note TEXT NOT NULL DEFAULT '',
      target_level REAL,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  db.prepare('INSERT INTO units (name, sort_order) VALUES (?, ?)').run('case', 0);
  db.prepare('INSERT INTO units (name, sort_order) VALUES (?, ?)').run('bag', 1);
  db.prepare('INSERT INTO units (name, sort_order) VALUES (?, ?)').run('bottle', 2);
  db.prepare('INSERT INTO suppliers (name, note, sort_order) VALUES (?, ?, ?)').run('JFC', 'Previous Day 11am cut off, Every Monday order', 0);
  const seed = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'server', 'seed.json'), 'utf8'));
  const insertItem = db.prepare(`
    INSERT INTO items (name, category, supplier_id, unit, unit_cost, target_level, default_note, sort_order, active)
    VALUES (?, ?, ?, ?, NULL, NULL, '', ?, 1)
  `);
  originalSeedItems(seed).forEach((item, i) => {
    const supplierId = item.supplier === 'JFC' ? 1 : null;
    const unit = item.name === 'Rice' ? 'bag' : (item.name === 'Eggs' ? 'tray' : item.unit);
    insertItem.run(legacyItemName(item.name), item.category || '', supplierId, unit, i);
  });
  db.prepare(`
    INSERT INTO submissions (staff_name, check_date, submitted_at, status, items_checked, items_to_buy, estimated_cost, notes_snapshot)
    VALUES ('Aiko', '2026-12-13', '2026-12-13T18:00:00.000Z', 'Ordered', 1, 1, 56, '{}')
  `).run();
  db.prepare(`
    INSERT INTO submission_lines (
      submission_id, item_id, item_name, category, supplier_name, supplier_note, unit,
      in_stock, to_buy, end_date, unit_cost, item_note, target_level, sort_order
    ) VALUES (1, 1, 'Rice', '', 'JFC', 'Previous Day 11am cut off, Every Monday order', 'bag', 1, 2, NULL, 28, '', NULL, 0)
  `).run();
  db.close();
}

function legacyItemName(name) {
  if (name === 'Pork Loin - Katsu') return 'Pork Lion - Katsu';
  if (name === 'White miso') return 'While miso';
  return name;
}

function preV2Item(item) {
  const next = {
    name: legacyItemName(item.name),
    unit: item.unit,
    sku: item.sku || '',
    unitCost: item.unitCost,
    targetLevel: item.targetLevel,
    defaultNote: item.defaultNote || ''
  };
  const resets = {
    Eggs: { unit: 'tray', targetLevel: null, defaultNote: 'need 2 full box / week' },
    Yam: { targetLevel: null, defaultNote: '' },
    'White Vinegar': { targetLevel: null, defaultNote: '' },
    Siracha: { targetLevel: null, defaultNote: '' },
    'Sweet Chili Sauce': { targetLevel: null, defaultNote: '' },
    Sugar: { targetLevel: null, defaultNote: '' },
    Salt: { targetLevel: null, defaultNote: '' },
    'Corn Startch': { targetLevel: null, defaultNote: '' },
    'Dish Soap': { targetLevel: null, defaultNote: '' },
    Bleach: { targetLevel: null, defaultNote: '' },
    'Garbage Bag (Small)': { targetLevel: null, defaultNote: '' },
    'Garbage Bag (Large)': { targetLevel: null, defaultNote: '' },
    Carrot: { targetLevel: null, defaultNote: '' },
    Zuchini: { targetLevel: null, defaultNote: '' },
    Brocolli: { targetLevel: null, defaultNote: '' },
    'Red Pepper': { targetLevel: null, defaultNote: '' },
    'Egg Plants': { targetLevel: null, defaultNote: '' },
    Daikon: { targetLevel: null, defaultNote: '' },
    'Crab Stick': { targetLevel: null, defaultNote: 'Buy a bunch when on sale' },
    'Bean Sauce (Yakiniku Sauce)': { targetLevel: null, defaultNote: '' },
    Apple: { targetLevel: null, defaultNote: '' },
    Kale: { targetLevel: null, defaultNote: '' },
    Garlic: { targetLevel: null, defaultNote: '' },
    Ginger: { targetLevel: null, defaultNote: '' },
    Kimchi: { targetLevel: null, defaultNote: '' },
    'Kitchen Paper': { targetLevel: null, defaultNote: '' },
    'Toilet Paper': { targetLevel: null, defaultNote: '' },
    'Chicken (5 order/jar)': { defaultNote: '' },
    'Salmon (fillet)': { defaultNote: '' },
    Ikura: { defaultNote: '' },
    'Pork Loin - Katsu': { defaultNote: 'Comes frozen, order earlier to defrost' },
    Onions: { defaultNote: '' },
    'Egg Tofu - round one': { defaultNote: '' },
    'Soft Tofu (Miso tofu) - Purple': { defaultNote: '' },
    'White Shrimp 26/30 - Tempura': { defaultNote: 'Always Keep 1/2 box' },
    'Spring Roll': { defaultNote: '' },
    Panko: { defaultNote: '' },
    'TOGO soysauce': { defaultNote: '' },
    'White miso': { defaultNote: '' },
    Mirin: { defaultNote: '' },
    'Rice Vinegar': { defaultNote: '' },
    'Bulldog Tonkatsu Sauce': { defaultNote: '' },
    'Chili Oil': { defaultNote: '' },
    Sichimi: { defaultNote: '' },
    Edamame: { defaultNote: '' },
    'Shitaki - Mushroom': { defaultNote: '' },
    'Food Wrap - 18*2000': { defaultNote: '' },
    'Food Wrap - 12*2000': { defaultNote: '' }
  };
  const reset = resets[item.name];
  if (!reset) return next;
  return { ...next, ...reset, name: reset.name || next.name };
}

function writePostV1Database(file) {
  cleanupDb(file);
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE units (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      note TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE items (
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
    CREATE TABLE submissions (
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
    CREATE TABLE submission_lines (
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
    CREATE TABLE meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  const seed = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'server', 'seed.json'), 'utf8'));
  seed.units.forEach((name, i) => {
    db.prepare('INSERT INTO units (name, sort_order) VALUES (?, ?)').run(name, i);
  });
  db.prepare('INSERT INTO suppliers (name, note, sort_order) VALUES (?, ?, ?)').run('JFC', 'Previous Day 11am cut off, Every Monday order', 0);
  db.prepare('INSERT INTO suppliers (name, note, sort_order) VALUES (?, ?, ?)').run('Wholesale Club', 'Tuesday - Howard buy', 1);
  const insertItem = db.prepare(`
    INSERT INTO items (name, category, supplier_id, unit, unit_cost, sku, target_level, default_note, sort_order, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `);
  originalSeedItems(seed).forEach((item, i) => {
    const previous = preV2Item(item);
    const supplierId = item.supplier === 'JFC' ? 1 : (item.supplier === 'Wholesale Club' ? 2 : null);
    insertItem.run(
      previous.name,
      item.category || '',
      supplierId,
      previous.unit,
      previous.unitCost == null ? null : previous.unitCost,
      previous.sku,
      previous.targetLevel == null ? null : previous.targetLevel,
      previous.defaultNote,
      i
    );
  });
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('jfc_catalog_v1', '2026-12-20T00:00:00.000Z');
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('target_levels_v1', '2026-12-20T00:00:00.000Z');
  db.prepare(`
    INSERT INTO submissions (staff_name, check_date, submitted_at, status, items_checked, items_to_buy, estimated_cost, notes_snapshot)
    VALUES ('Aiko', '2026-12-13', '2026-12-13T18:00:00.000Z', 'Ordered', 1, 1, 56, '{}')
  `).run();
  db.prepare(`
    INSERT INTO submission_lines (
      submission_id, item_id, item_name, category, supplier_name, supplier_note, unit, sku,
      in_stock, to_buy, end_date, unit_cost, item_note, target_level, sort_order
    ) VALUES (1, 1, 'Rice', '', 'JFC', 'Previous Day 11am cut off, Every Monday order', 'case', 'J03503', 1, 2, NULL, 28, '', 2, 0)
  `).run();
  db.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
