'use strict';

const crypto = require('crypto');

const COOKIE_NAME = 'ssc_owner';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 8;
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000;

const attempts = new Map();
const sessions = new Map();

function ownerPin() {
  const pin = process.env.OWNER_PIN;
  if (pin === undefined || pin === null) return null;
  const value = String(pin);
  return value.length ? value : null;
}

function pinConfigured() {
  return ownerPin() !== null;
}

function sessionSecret() {
  const pin = ownerPin();
  if (!pin) return null;
  return crypto.createHash('sha256').update(`sunday-stock-check-owner:${pin}`).digest();
}

function pinsEqual(given, expected) {
  const left = crypto.createHash('sha256').update(String(given)).digest();
  const right = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(left, right);
}

function sign(payload) {
  const secret = sessionSecret();
  if (!secret) return null;
  return crypto.createHmac('sha256', secret).update(payload).digest('base64url');
}

function pruneSessions() {
  const now = Date.now();
  for (const [id, exp] of sessions) {
    if (exp < now) sessions.delete(id);
  }
}

function createSession() {
  pruneSessions();
  const id = crypto.randomBytes(16).toString('hex');
  const exp = Date.now() + SESSION_TTL_MS;
  sessions.set(id, exp);
  return { id, exp };
}

function encodeSession(session) {
  const payload = Buffer.from(JSON.stringify({ role: 'owner', sid: session.id, exp: session.exp }), 'utf8').toString('base64url');
  const signature = sign(payload);
  if (!signature) return null;
  return `${payload}.${signature}`;
}

function decodeSession(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  const expected = sign(payload);
  if (!expected) return null;
  const given = Buffer.from(signature);
  const want = Buffer.from(expected);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data || data.role !== 'owner' || !data.sid || !Number.isFinite(data.exp) || data.exp < Date.now()) return null;
    const storedExp = sessions.get(data.sid);
    if (!storedExp || storedExp < Date.now()) return null;
    return data;
  } catch (e) {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(value);
    } catch (e) {
      cookies[key] = value;
    }
  }
  return cookies;
}

function isSecureRequest(req) {
  if (req.secure) return true;
  const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return forwarded === 'https';
}

function cookieFlags(req, maxAgeSec) {
  const parts = [
    `${COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  return parts;
}

function readSession(req) {
  if (!pinConfigured()) return null;
  const cookies = parseCookies(req);
  return decodeSession(cookies[COOKIE_NAME]);
}

function setSessionCookie(req, res) {
  const token = encodeSession(createSession());
  if (!token) return false;
  const flags = cookieFlags(req, Math.floor(SESSION_TTL_MS / 1000));
  flags[0] = `${COOKIE_NAME}=${encodeURIComponent(token)}`;
  res.setHeader('Set-Cookie', flags.join('; '));
  return true;
}

function clearSessionCookie(req, res) {
  const flags = cookieFlags(req, 0);
  flags[0] = `${COOKIE_NAME}=`;
  res.setHeader('Set-Cookie', flags.join('; '));
}

function isOwner(req) {
  return Boolean(readSession(req));
}

function requireOwner(req, res, next) {
  if (!isOwner(req)) {
    return res.status(401).json({ error: 'Owner PIN required' });
  }
  next();
}

function clientKey(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

function tooManyAttempts(req) {
  const key = clientKey(req);
  const now = Date.now();
  const record = attempts.get(key);
  if (!record || now - record.start > ATTEMPT_WINDOW_MS) return false;
  return record.count >= MAX_ATTEMPTS;
}

function noteFailedAttempt(req) {
  const key = clientKey(req);
  const now = Date.now();
  const record = attempts.get(key);
  if (!record || now - record.start > ATTEMPT_WINDOW_MS) {
    attempts.set(key, { start: now, count: 1 });
    return;
  }
  record.count += 1;
}

function clearAttempts(req) {
  attempts.delete(clientKey(req));
}

function unlock(req, res) {
  if (!pinConfigured()) {
    return res.status(503).json({ error: 'Owner PIN is not configured' });
  }
  if (tooManyAttempts(req)) {
    return res.status(429).json({ error: 'Too many PIN attempts. Try again later.' });
  }
  const given = String((req.body && req.body.pin) || '');
  if (!given || !pinsEqual(given, ownerPin())) {
    noteFailedAttempt(req);
    return res.status(401).json({ error: 'Wrong PIN' });
  }
  clearAttempts(req);
  setSessionCookie(req, res);
  return res.json({ unlocked: true, configured: true });
}

function lock(req, res) {
  const session = readSession(req);
  if (session && session.sid) sessions.delete(session.sid);
  clearSessionCookie(req, res);
  return res.json({ unlocked: false, configured: pinConfigured() });
}

function status(req, res) {
  return res.json({
    configured: pinConfigured(),
    unlocked: isOwner(req)
  });
}

module.exports = {
  COOKIE_NAME,
  pinConfigured,
  isOwner,
  requireOwner,
  unlock,
  lock,
  status
};
