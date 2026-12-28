'use strict';

const path = require('path');
const express = require('express');
const dbApi = require('./db');
const auth = require('./auth');
const webhook = require('./webhook');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

const db = dbApi.openDatabase();
const app = express();
const clients = new Set();

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

function sendError(res, err) {
  const status = err.status || 500;
  res.status(status).json({ error: err.message || 'Server error' });
}

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try { res.write(payload); } catch (e) { clients.delete(res); }
  }
}

function stripSubmissionSummary(row) {
  return { ...row, estimatedCost: null };
}

function listSubmissionsFor(req) {
  const rows = dbApi.listSubmissions(db);
  return auth.isOwner(req) ? rows : rows.map(stripSubmissionSummary);
}

function livePayload(req) {
  return {
    locked: !auth.isOwner(req),
    ...dbApi.latestStamp(db),
    submissions: listSubmissionsFor(req).slice(0, 8)
  };
}

function stripItemPrices(item) {
  return { ...item, unitCost: null, unitPrice: null };
}

function catalogFor(req) {
  const cat = dbApi.catalog(db);
  if (auth.isOwner(req)) return cat;
  return { ...cat, items: cat.items.map(stripItemPrices) };
}

function stripSubmissionPrices(submission) {
  if (!submission) return submission;
  return {
    ...submission,
    estimatedCost: null,
    lines: (submission.lines || []).map((line) => ({
      ...line,
      unitCost: null,
      unitPrice: null,
      lineCost: null
    }))
  };
}

function submissionFor(req, submission) {
  return auth.isOwner(req) ? submission : stripSubmissionPrices(submission);
}

app.get('/api/health', (req, res) => {
  const cat = dbApi.catalog(db);
  res.json({
    ok: true,
    items: cat.items.length,
    units: cat.units.length,
    suppliers: cat.suppliers.length
  });
});

app.get('/api/owner/status', (req, res) => {
  auth.status(req, res);
});

app.post('/api/owner/unlock', (req, res) => {
  auth.unlock(req, res);
});

app.post('/api/owner/lock', (req, res) => {
  auth.lock(req, res);
});

app.get('/api/catalog', (req, res) => {
  res.json(catalogFor(req));
});

app.get('/api/items', (req, res) => {
  res.json({ items: catalogFor(req).items });
});

app.get('/api/live', (req, res) => {
  res.json(livePayload(req));
});

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  res.write(`event: hello\ndata: ${JSON.stringify(livePayload(req))}\n\n`);
  clients.add(res);
  const ping = setInterval(() => {
    try { res.write(': ping\n\n'); } catch (e) { clearInterval(ping); clients.delete(res); }
  }, 20000);
  req.on('close', () => {
    clearInterval(ping);
    clients.delete(res);
  });
});

app.get('/api/submissions', (req, res) => {
  res.json({ submissions: listSubmissionsFor(req) });
});

app.get('/api/submissions/:id', (req, res) => {
  const submission = dbApi.getSubmission(db, Number(req.params.id));
  if (!submission) return res.status(404).json({ error: 'Submission not found' });
  res.json(submissionFor(req, submission));
});

app.post('/api/submissions', (req, res) => {
  try {
    const submission = dbApi.createSubmission(db, req.body || {});
    broadcast('submission', { updated: true });
    res.status(201).json(submissionFor(req, submission));
    webhook.notifySubmission(submission);
  } catch (err) {
    sendError(res, err);
  }
});

app.patch('/api/submissions/:id', auth.requireOwner, (req, res) => {
  try {
    const submission = dbApi.updateStatus(db, Number(req.params.id), String(req.body.status || ''));
    broadcast('status', { updated: true });
    res.json(submission);
  } catch (err) {
    sendError(res, err);
  }
});

app.delete('/api/submissions/:id', auth.requireOwner, (req, res) => {
  try {
    const result = dbApi.deleteSubmission(db, Number(req.params.id));
    broadcast('status', { updated: true });
    res.json(result);
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/items', auth.requireOwner, (req, res) => {
  try {
    const item = dbApi.createItem(db, req.body || {});
    broadcast('catalog', { updated: true });
    res.status(201).json(item);
  } catch (err) {
    sendError(res, err);
  }
});

app.patch('/api/items/:id', auth.requireOwner, (req, res) => {
  try {
    const item = dbApi.updateItem(db, Number(req.params.id), req.body || {});
    broadcast('catalog', { updated: true });
    res.json(item);
  } catch (err) {
    sendError(res, err);
  }
});

app.delete('/api/items/:id', auth.requireOwner, (req, res) => {
  try {
    const result = dbApi.deleteItem(db, Number(req.params.id));
    broadcast('catalog', { updated: true });
    res.json(result);
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/suppliers', auth.requireOwner, (req, res) => {
  try {
    const supplier = dbApi.createSupplier(db, req.body || {});
    broadcast('catalog', { updated: true });
    res.status(201).json(supplier);
  } catch (err) {
    sendError(res, err);
  }
});

app.patch('/api/suppliers/:id', auth.requireOwner, (req, res) => {
  try {
    const supplier = dbApi.updateSupplier(db, Number(req.params.id), req.body || {});
    broadcast('catalog', { updated: true });
    res.json(supplier);
  } catch (err) {
    sendError(res, err);
  }
});

app.delete('/api/suppliers/:id', auth.requireOwner, (req, res) => {
  try {
    const result = dbApi.deleteSupplier(db, Number(req.params.id));
    broadcast('catalog', { updated: true });
    res.json(result);
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/units', auth.requireOwner, (req, res) => {
  try {
    const unit = dbApi.createUnit(db, req.body || {});
    broadcast('catalog', { updated: true });
    res.status(201).json(unit);
  } catch (err) {
    sendError(res, err);
  }
});

app.patch('/api/units/:id', auth.requireOwner, (req, res) => {
  try {
    const unit = dbApi.updateUnit(db, Number(req.params.id), req.body || {});
    broadcast('catalog', { updated: true });
    res.json(unit);
  } catch (err) {
    sendError(res, err);
  }
});

app.delete('/api/units/:id', auth.requireOwner, (req, res) => {
  try {
    const result = dbApi.deleteUnit(db, Number(req.params.id));
    broadcast('catalog', { updated: true });
    res.json(result);
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/export/stock.csv', auth.requireOwner, (req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="sunday-stock-list.csv"');
  res.send(dbApi.stockCsv(db));
});

app.get('/api/export/submissions/:id.csv', (req, res) => {
  const csv = dbApi.submissionCsv(db, Number(req.params.id), { includePrices: auth.isOwner(req) });
  if (!csv) return res.status(404).json({ error: 'Submission not found' });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="sunday-stock-check-${req.params.id}.csv"`);
  res.send(csv);
});

app.get('/api/export/submissions/:id.txt', (req, res) => {
  const submission = dbApi.getSubmission(db, Number(req.params.id));
  if (!submission) return res.status(404).json({ error: 'Submission not found' });
  const supplier = req.query.supplier ? String(req.query.supplier) : '';
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(dbApi.shoppingListText(submission, supplier || undefined));
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

if (require.main === module) {
  app.listen(PORT, HOST, () => {
    const cat = dbApi.catalog(db);
    console.log(`Sunday Stock Check running on http://${HOST}:${PORT}`);
    console.log(`Catalog: ${cat.items.length} items, ${cat.units.length} units, ${cat.suppliers.length} suppliers`);
    console.log(`Database: ${dbApi.dbPath()}`);
    if (auth.pinConfigured()) {
      console.log('Owner PIN: configured (Setup and prices are locked)');
    } else {
      console.log('Owner PIN: OWNER_PIN is not set; Setup and prices stay locked');
    }
  });
}

module.exports = { app, db };
