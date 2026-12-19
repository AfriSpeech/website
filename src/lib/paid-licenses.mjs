import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { sendBrevoEmail } from './trial-licenses.mjs';
import { isLicenseSigningConfigured, signLicenseToken } from './license-tokens.mjs';

const PLAN_LABELS = {
  standard: 'Standard Licence',
  'api-hosting': 'API Hosting Licence',
};
const PLAN_FEATURES = {
  standard: ['tts'],
  'api-hosting': ['tts', 'api'],
};
const SITE_ORIGIN = String(process.env.SITE_URL || 'https://www.afrispeech.org').replace(/\/+$/, '');
const DOCS_URL = `${SITE_ORIGIN}/docs`;

function dataDir() {
  return process.env.DATA_DIR || path.join(process.cwd(), 'data');
}

function licensesDir() {
  return path.join(dataDir(), 'licenses');
}

function licensesFile() {
  return path.join(licensesDir(), 'paid-licenses.json');
}

function emptyState() {
  return { licenses: [] };
}

let state = emptyState();
let loaded = false;
let writeQueue = Promise.resolve();

function normalize(value, max = 2000) {
  return String(value || '').trim().slice(0, max);
}

function normalizeEmail(value) {
  return normalize(value, 254).toLowerCase();
}

function isEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function addDays(dateStr, days) {
  const date = new Date(`${dateStr}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function expiresAtIso(expiresOn) {
  return new Date(`${expiresOn}T23:59:59Z`).toISOString();
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]);
}

async function loadLicenses() {
  if (loaded) return state;
  let raw;
  try {
    raw = await fs.readFile(licensesFile(), 'utf8');
  } catch {
    state = emptyState();
    loaded = true;
    return state;
  }
  try {
    const parsed = JSON.parse(raw);
    state = { licenses: Array.isArray(parsed.licenses) ? parsed.licenses : [] };
  } catch {
    state = emptyState();
  }
  loaded = true;
  return state;
}

function queueWrite(job) {
  writeQueue = writeQueue.then(job).catch((error) => {
    console.error('[paid-license] save failed:', error);
  });
  return writeQueue;
}

async function save() {
  await fs.mkdir(licensesDir(), { recursive: true });
  await fs.writeFile(licensesFile(), JSON.stringify(state, null, 2), 'utf8');
}

function licenseRecord(application) {
  return {
    id: application.id,
    licenseId: application.licenseId,
    customer: application.customer,
    contactName: application.contactName || '',
    email: application.email || '',
    plan: application.plan,
    planLabel: application.planLabel || PLAN_LABELS[application.plan] || application.plan,
    features: application.features || [],
    licenseFrom: application.licenseFrom,
    licenseTo: application.licenseTo,
    issuedAt: application.issuedAt,
    expiresAt: application.expiresAt,
    deviceId: application.deviceId || '',
    notes: application.notes || '',
    licenseKey: application.licenseKey,
    token: application.token,
    emailSent: Boolean(application.emailSent),
    emailSentAt: application.emailSentAt || null,
    createdAt: application.createdAt,
  };
}

function sendPaidLicenseEmail(application) {
  const setupUrl = `${DOCS_URL}#quickstart`;
  const activationUrl = `${DOCS_URL}#activation`;
  const recipientName = application.contactName || application.customer;
  const planLabel = application.planLabel || PLAN_LABELS[application.plan] || application.plan;
  const deviceNote = application.deviceId
    ? `<p><strong>Device binding:</strong> this licence is locked to device <code>${escapeHtml(application.deviceId)}</code>.</p>`
    : `<p><strong>Device binding:</strong> not pre-bound. To lock the key to one machine, send us the Device ID shown in the server's Licence tab before use.</p>`;

  return sendBrevoEmail({
    to: [{ email: application.email, name: recipientName }],
    subject: `Your AfriSpeech Africa-TTS Server licence — ${planLabel}`,
    htmlContent:
      `<p>Hi ${escapeHtml(recipientName)},</p>` +
      `<p>Your <strong>${escapeHtml(planLabel)}</strong> for <strong>Africa-TTS Server</strong> is ready.</p>` +
      `<p><strong>Licence key:</strong></p>` +
      `<p style="font-family:monospace;font-size:13px;background:#f4f6f5;padding:12px 14px;border-radius:8px;word-break:break-all">${escapeHtml(application.licenseKey)}</p>` +
      `<p><strong>Licence ID:</strong> ${escapeHtml(application.licenseId)}<br>` +
      `<strong>Licence holder:</strong> ${escapeHtml(application.customer)}<br>` +
      `<strong>Licence period:</strong> ${escapeHtml(application.licenseFrom)} to ${escapeHtml(application.licenseTo)}</p>` +
      deviceNote +
      `<p><a href="${escapeHtml(setupUrl)}" style="display:inline-block;background:#1B4332;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:700">Set up Africa-TTS Server</a></p>` +
      `<p>Install Africa-TTS Server, open the local dashboard, go to the <strong>Licence</strong> tab, paste the key above and click <strong>Activate</strong>. Full instructions and API examples are in the <a href="${escapeHtml(DOCS_URL)}">documentation</a> and the <a href="${escapeHtml(activationUrl)}">activation guide</a>.</p>` +
      `<p>Please keep this email as your licence confirmation.</p>` +
      `<p>— The AfriSpeech team</p>`,
  });
}

export async function createPaidLicense(body = {}) {
  if (!isLicenseSigningConfigured()) {
    throw new Error('Licence signing is not configured on the website server.');
  }

  const customer = normalize(body.customer ?? body.organization, 200);
  const contactName = normalize(body.contactName, 200);
  const email = normalizeEmail(body.email);
  const plan = normalize(body.plan, 40).toLowerCase();
  const notes = normalize(body.notes ?? body.paymentReference, 1000);
  const deviceId = normalize(body.deviceId, 128);
  const emailCustomer = body.emailCustomer === true || body.emailCustomer === 'true' || body.emailCustomer === 'on';

  if (!customer) throw new Error('Please enter the customer or organisation name.');
  if (!PLAN_LABELS[plan]) throw new Error('Choose a paid licence plan.');
  if (email && !isEmail(email)) throw new Error('Please enter a valid customer email address.');
  if (emailCustomer && !email) throw new Error('Enter the customer email to email the licence key.');
  if (deviceId && (/\s/.test(deviceId) || deviceId.length < 3)) {
    throw new Error('Device ID must be at least 3 characters with no spaces.');
  }

  let expiresOn = normalize(body.expiresOn, 10);
  if (!expiresOn && body.days !== undefined && body.days !== null && body.days !== '') {
    const days = Number(body.days);
    if (!Number.isInteger(days) || days < 1 || days > 3650) {
      throw new Error('Validity days must be a whole number between 1 and 3650.');
    }
    expiresOn = addDays(todayUtc(), days);
  }
  if (!isValidDate(expiresOn)) throw new Error('Choose a valid expiry date.');
  const expiresAt = expiresAtIso(expiresOn);
  if (Date.parse(expiresAt) <= Date.now()) throw new Error('Expiry date must be in the future.');

  const issuedAt = new Date().toISOString();
  const licenseFrom = issuedAt.slice(0, 10);
  const licenseId = `LIC-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const features = PLAN_FEATURES[plan] || ['tts'];
  const payload = {
    license_id: licenseId,
    customer,
    plan,
    features,
    issued_at: issuedAt,
    expires_at: expiresAt,
  };
  if (deviceId) payload.device_id = deviceId;

  const licenseKey = signLicenseToken(payload);
  const application = {
    id: crypto.randomUUID(),
    licenseId,
    customer,
    contactName,
    email,
    plan,
    planLabel: PLAN_LABELS[plan],
    features,
    licenseFrom,
    licenseTo: expiresOn,
    issuedAt,
    expiresAt,
    deviceId,
    notes,
    token: licenseKey,
    licenseKey,
    emailSent: false,
    emailSentAt: null,
    createdAt: issuedAt,
  };

  await loadLicenses();
  state.licenses.unshift(application);
  await queueWrite(save);

  if (emailCustomer) {
    const emailSent = await sendPaidLicenseEmail(application);
    application.emailSent = emailSent;
    application.emailSentAt = emailSent ? new Date().toISOString() : null;
    const stored = state.licenses.find((item) => item.id === application.id);
    if (stored) {
      stored.emailSent = application.emailSent;
      stored.emailSentAt = application.emailSentAt;
    }
    await queueWrite(save);
  }

  return licenseRecord(application);
}

export async function listPaidLicenses() {
  await loadLicenses();
  return [...state.licenses]
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .map(licenseRecord);
}

export async function resendPaidLicenseEmail(id) {
  await loadLicenses();
  const application = state.licenses.find((item) => item.id === id);
  if (!application) throw new Error('Licence not found.');
  if (!application.email) throw new Error('This licence has no customer email address.');
  const emailSent = await sendPaidLicenseEmail(application);
  application.emailSent = emailSent;
  application.emailSentAt = emailSent ? new Date().toISOString() : null;
  await queueWrite(save);
  return { license: licenseRecord(application), emailSent };
}

export { isValidDate, addDays, expiresAtIso };
