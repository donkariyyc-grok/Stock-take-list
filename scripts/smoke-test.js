'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3456;
const dbFile = path.join(os.tmpdir(), `sunday-stock-check-test-${Date.now()}.db`);

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function json(url, options) {
  const res = await fetch(url, options);
  const body = await res.json();
  if (!res.ok) throw new Error(`${url} -> ${res.status} ${body.error || ''}`);
  return body;
}

async function waitForHealth() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const health = await json(`http://127.0.0.1:${PORT}/api/health`);
      if (health.ok) return health;
    } catch (e) {}
    await wait(150);
  }
  throw new Error('Server did not become healthy');
}

async function main() {
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), STOCK_DB_PATH: dbFile },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });

  try {
    const health = await waitForHealth();
    if (health.items !== 93) throw new Error(`Expected 93 items, got ${health.items}`);
    if (health.units !== 19) throw new Error(`Expected 19 units, got ${health.units}`);
    if (health.suppliers !== 15) throw new Error(`Expected 15 suppliers, got ${health.suppliers}`);

    const catalog = await json(`http://127.0.0.1:${PORT}/api/catalog`);
    const names = catalog.items.map((item) => item.name);
    for (const required of ['Cooking oil', 'Eggs', 'Rice', 'Onions', 'Spring Roll', 'Pork Lion - Katsu']) {
      if (!names.includes(required)) throw new Error(`Missing seed item ${required}`);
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
    const unitNames = catalog.units.map((u) => u.name);
    for (const unit of ['kg', 'Each', 'Roll', 'Bucket', 'dozen']) {
      if (!unitNames.includes(unit)) throw new Error(`Missing unit ${unit}`);
    }

    const rice = catalog.items.find((item) => item.name === 'Rice');
    const onions = catalog.items.find((item) => item.name === 'Onions');
    const submitted = await json(`http://127.0.0.1:${PORT}/api/submissions`, {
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

    const list = await json(`http://127.0.0.1:${PORT}/api/submissions`);
    if (!list.submissions.length || list.submissions[0].id !== submitted.id) {
      throw new Error('History did not return the new submission first');
    }

    const reviewed = await json(`http://127.0.0.1:${PORT}/api/submissions/${submitted.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'Reviewed' })
    });
    if (reviewed.status !== 'Reviewed') throw new Error('Status did not update');

    const csvRes = await fetch(`http://127.0.0.1:${PORT}/api/export/submissions/${submitted.id}.csv`);
    const csv = await csvRes.text();
    if (!csv.includes('Rice') || !csv.includes('Onions') || !csv.includes('Maria')) {
      throw new Error('Submission CSV missing expected rows');
    }

    const stockRes = await fetch(`http://127.0.0.1:${PORT}/api/export/stock.csv`);
    const stockCsv = await stockRes.text();
    const stockLines = stockCsv.trim().split(/\r?\n/);
    if (stockLines.length !== 94) throw new Error(`Stock CSV should have 93 items, got ${stockLines.length - 1}`);

    const live = await json(`http://127.0.0.1:${PORT}/api/live`);
    if (!live.submissions.length) throw new Error('Live banner payload empty');

    console.log('Smoke test passed');
    console.log(`Seeded ${health.items} items, ${health.units} units, ${health.suppliers} suppliers`);
  } catch (err) {
    console.error(output);
    throw err;
  } finally {
    child.kill('SIGTERM');
    for (const extra of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(dbFile + extra); } catch (e) {}
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
