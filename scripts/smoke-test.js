'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3456;
const CLOSED_PORT = 3457;
const TEST_PIN = '4321';
const dbFile = path.join(os.tmpdir(), `sunday-stock-check-test-${Date.now()}.db`);
const closedDbFile = path.join(os.tmpdir(), `sunday-stock-check-closed-${Date.now()}.db`);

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
    env: { ...process.env, PORT: String(port), STOCK_DB_PATH: dbPath, ...extraEnv },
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

async function withServer(port, dbPath, extraEnv, fn) {
  const child = startServer(port, dbPath, extraEnv);
  try {
    await waitForHealth(port);
    await fn();
  } catch (err) {
    console.error(child._output());
    throw err;
  } finally {
    child.kill('SIGTERM');
    cleanupDb(dbPath);
  }
}

async function ownerChecks(base, cookie) {
  const headers = cookie ? { Cookie: cookie } : {};
  await expectStatus(`${base}/api/submissions`, cookie ? 200 : 401, { headers });
  await expectStatus(`${base}/api/export/stock.csv`, cookie ? 200 : 401, { headers });
}

async function main() {
  await withServer(PORT, dbFile, { OWNER_PIN: TEST_PIN }, async () => {
    const base = `http://127.0.0.1:${PORT}`;
    const health = await json(`${base}/api/health`);
    if (health.items !== 93) throw new Error(`Expected 93 items, got ${health.items}`);
    if (health.units !== 19) throw new Error(`Expected 19 units, got ${health.units}`);
    if (health.suppliers !== 15) throw new Error(`Expected 15 suppliers, got ${health.suppliers}`);

    const catalog = await json(`${base}/api/catalog`);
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

    const lockedStatus = await json(`${base}/api/owner/status`);
    if (!lockedStatus.configured || lockedStatus.unlocked) {
      throw new Error('Owner should start locked when OWNER_PIN is set');
    }

    const rice = catalog.items.find((item) => item.name === 'Rice');
    const onions = catalog.items.find((item) => item.name === 'Onions');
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

    const liveLocked = await json(`${base}/api/live`);
    if ((liveLocked.submissions || []).length) {
      throw new Error('Locked live payload leaked submissions');
    }

    await expectStatus(`${base}/api/submissions`, 401);
    await expectStatus(`${base}/api/submissions/${submitted.id}`, 401);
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
    await expectStatus(`${base}/api/export/submissions/${submitted.id}.csv`, 401);
    await expectStatus(`${base}/api/export/submissions/${submitted.id}.txt`, 401);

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

    const list = await json(`${base}/api/submissions`, { headers: ownerHeaders });
    if (!list.submissions.length || list.submissions[0].id !== submitted.id) {
      throw new Error('History did not return the new submission first');
    }

    const detail = await json(`${base}/api/submissions/${submitted.id}`, { headers: ownerHeaders });
    if (detail.staffName !== 'Maria') throw new Error('Owner could not view a submission');

    const reviewed = await json(`${base}/api/submissions/${submitted.id}`, {
      method: 'PATCH',
      headers: ownerHeaders,
      body: JSON.stringify({ status: 'Reviewed' })
    });
    if (reviewed.status !== 'Reviewed') throw new Error('Status did not update');

    const csvRes = await fetch(`${base}/api/export/submissions/${submitted.id}.csv`, { headers: { Cookie: unlocked.cookie } });
    const csv = await csvRes.text();
    if (!csvRes.ok || !csv.includes('Rice') || !csv.includes('Onions') || !csv.includes('Maria')) {
      throw new Error('Submission CSV missing expected rows');
    }

    const stockRes = await fetch(`${base}/api/export/stock.csv`, { headers: { Cookie: unlocked.cookie } });
    const stockCsv = await stockRes.text();
    const stockLines = stockCsv.trim().split(/\r?\n/);
    if (!stockRes.ok || stockLines.length !== 94) {
      throw new Error(`Stock CSV should have 93 items, got ${stockLines.length - 1}`);
    }

    const live = await json(`${base}/api/live`, { headers: { Cookie: unlocked.cookie } });
    if (!live.submissions.length) throw new Error('Unlocked live banner payload empty');

    const created = await json(`${base}/api/items`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ name: 'PIN test item', unit: 'kg', category: 'Test' })
    });
    if (!created.id) throw new Error('Owner could not create an item');
    await json(`${base}/api/items/${created.id}`, { method: 'DELETE', headers: ownerHeaders });

    await json(`${base}/api/owner/lock`, {
      method: 'POST',
      headers: ownerHeaders,
      body: '{}'
    });
    const afterLock = await json(`${base}/api/owner/status`, { headers: { Cookie: unlocked.cookie } });
    if (afterLock.unlocked) throw new Error('Lock did not clear the owner session');
    await ownerChecks(base, '');
    await expectStatus(`${base}/api/submissions`, 401, { headers: { Cookie: unlocked.cookie } });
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
    await expectStatus(`${base}/api/submissions`, 401);
    await expectStatus(`${base}/api/export/stock.csv`, 401);
  });

  console.log('Smoke test passed');
  console.log('Owner PIN lock, Check submit, unlock, and fail-closed behavior verified');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
