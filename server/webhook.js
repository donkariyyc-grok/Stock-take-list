'use strict';

const crypto = require('crypto');

const WEBHOOK_TIMEOUT_MS = 10000;

function webhookUrl() {
  return String(process.env.SUBMISSION_WEBHOOK_URL || '').trim();
}

function webhookSecret() {
  const secret = process.env.SUBMISSION_WEBHOOK_SECRET;
  if (secret === undefined || secret === null) return '';
  return String(secret);
}

function buyListFrom(submission) {
  return (submission.lines || [])
    .filter((line) => Number(line.toBuy) > 0)
    .map((line) => ({
      supplier: line.supplierName || '',
      itemName: line.itemName || '',
      sku: line.sku || '',
      toBuy: line.toBuy,
      unit: line.unit || '',
      inStock: line.inStock === undefined ? null : line.inStock,
      itemNote: line.itemNote || '',
      unitPrice: line.unitCost === undefined ? null : line.unitCost,
      unitCost: line.unitCost === undefined ? null : line.unitCost
    }));
}

function buildPayload(submission) {
  return {
    event: 'submission.created',
    submissionId: submission.id,
    staffName: submission.staffName,
    checkDate: submission.checkDate,
    submittedAt: submission.submittedAt,
    itemsChecked: submission.itemsChecked,
    itemsToBuy: submission.itemsToBuy,
    estimatedCost: submission.estimatedCost === undefined ? null : submission.estimatedCost,
    buyList: buyListFrom(submission)
  };
}

function signBody(secret, rawBody, timestamp) {
  const t = timestamp == null ? Math.floor(Date.now() / 1000) : timestamp;
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

function logWebhookError(err) {
  const message = err && err.message ? err.message : String(err);
  console.error(`Submission webhook failed: ${message}`);
}

function notifySubmission(submission) {
  try {
    const url = webhookUrl();
    if (!url) return;

    const rawBody = JSON.stringify(buildPayload(submission));
    const headers = { 'Content-Type': 'application/json' };
    const secret = webhookSecret();
    if (secret) {
      headers['X-StockCheck-Signature'] = signBody(secret, rawBody);
    }

    Promise.resolve()
      .then(() => fetch(url, {
        method: 'POST',
        headers,
        body: rawBody,
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS)
      }))
      .then((res) => {
        if (!res.ok) {
          logWebhookError(new Error(`HTTP ${res.status}`));
        }
      })
      .catch(logWebhookError);
  } catch (err) {
    logWebhookError(err);
  }
}

module.exports = {
  WEBHOOK_TIMEOUT_MS,
  notifySubmission,
  buildPayload,
  signBody
};
