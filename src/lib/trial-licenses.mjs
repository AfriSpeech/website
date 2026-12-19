import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

import { findLanguage, countryNamesFor } from '../data/languages.js';
import { isLicenseSigningConfigured, signLicenseToken } from './license-tokens.mjs';

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const TRIAL_DIR = path.join(DATA_DIR, 'trial-licenses');
const TRIAL_FILE = path.join(TRIAL_DIR, 'applications.json');
const MAX_LANGUAGES = 600;
const MAX_DURATION_DAYS = 366;
const SITE_ORIGIN = String(process.env.SITE_URL || 'https://www.afrispeech.org').replace(/\/+$/, '');
const DOCS_URL = `${SITE_ORIGIN}/docs`;

function emptyState() {
  return { applications: [] };
}

let state = emptyState();
let loaded = false;
let writeQueue = Promise.resolve();

const ADMIN_EMAIL = process.env.TRIAL_LICENSE_ADMIN_EMAIL || 'michseth@afrispeech.org';
const ADMIN_COOKIE = 'afrispeech_admin_session';
const LOGIN_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_RESEND_SECONDS = 30;

let loginLink = null;
const sessions = new Map();

function parseCookies(header = '') {
  return String(header || '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .reduce((acc, part) => {
      const index = part.indexOf('=');
      if (index > 0) acc[part.slice(0, index)] = decodeURIComponent(part.slice(index + 1));
      return acc;
    }, {});
}

function addSessionExpiry(token) {
  const expiresAt = Date.now() + SESSION_TTL_MS;
  sessions.set(token, expiresAt);
}

function cleanSessions() {
  const now = Date.now();
  for (const [token, expiresAt] of sessions.entries()) {
    if (expiresAt <= now) sessions.delete(token);
  }
}

export async function sendBrevoEmail({ to, subject, htmlContent }) {
  const key = process.env.BREVO_API_KEY || process.env.BRVO_API_KEY;
  if (!key) {
    console.error('[trial-license] Brevo email credentials are not configured.');
    return false;
  }

  try {
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': key,
        'content-type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        sender: {
          email: process.env.BREVO_FROM_EMAIL || 'community@afrispeech.org',
          name: 'AfriSpeech',
        },
        to,
        subject,
        htmlContent,
      }),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      console.error('[trial-license] Brevo email failed', response.status, detail.slice(0, 500));
      return false;
    }

    return true;
  } catch (error) {
    console.error('[trial-license] Brevo email request failed:', error.message);
    return false;
  }
}

function hashLoginToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export async function requestAdminLogin(baseUrl = 'https://www.afrispeech.org') {
  const now = Date.now();

  if (loginLink && loginLink.expiresAt > now && (now - loginLink.sentAt) / 1000 < LOGIN_RESEND_SECONDS) {
    throw new Error(`Please wait ${LOGIN_RESEND_SECONDS} seconds before requesting another link.`);
  }

  const token = crypto.randomBytes(32).toString('base64url');
  loginLink = {
    tokenHash: hashLoginToken(token),
    expiresAt: now + LOGIN_TTL_MS,
    sentAt: now,
  };
  const origin = String(baseUrl || 'https://www.afrispeech.org').replace(/\/+$/, '');
  const loginUrl = `${origin}/api/admin/trial-licenses/login?token=${encodeURIComponent(token)}`;

  const sent = await sendBrevoEmail({
    to: [{ email: ADMIN_EMAIL }],
    subject: 'Your AfriSpeech admin login link',
    htmlContent:
      `<p>Use this one-time link to log in to the AfriSpeech trial licence dashboard:</p>` +
      `<p><a href="${escapeHtml(loginUrl)}" style="display:inline-block;background:#173f2c;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:700">Open trial licence dashboard</a></p>` +
      `<p>The link expires in 10 minutes. If you did not request it, ignore this email.</p>` +
      `<p style="word-break:break-all">${escapeHtml(loginUrl)}</p>`,
  });

  if (!sent) {
    loginLink = null;
    throw new Error('Could not send the login link. Please try again.');
  }

  return { ok: true, email: ADMIN_EMAIL };
}

export function verifyAdminLoginToken(token) {
  cleanSessions();

  const attemptedHash = hashLoginToken(String(token || ''));
  if (!loginLink || loginLink.expiresAt <= Date.now()) {
    loginLink = null;
    throw new Error('The login link has expired. Request a new one.');
  }

  if (!safeEqual(attemptedHash, loginLink.tokenHash)) {
    throw new Error('The login link is invalid. Request a new one.');
  }

  const sessionToken = crypto.randomBytes(32).toString('base64url');
  addSessionExpiry(sessionToken);

  return { token: sessionToken, expiresAt: Date.now() + SESSION_TTL_MS, cookie: ADMIN_COOKIE };
}

export function revokeAdminSession(req) {
  const { cookie } = req.headers || {};
  const token = parseCookies(cookie)[ADMIN_COOKIE];
  if (token) sessions.delete(token);
}

export function isAdminAuthorized(req) {
  cleanSessions();

  const headerToken = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const cookieToken = parseCookies(req.headers.cookie)[ADMIN_COOKIE];

  return [headerToken, cookieToken].some((token) => token && sessions.has(token));
}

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

function oneYearLater(dateStr) {
  const date = new Date(`${dateStr}T00:00:00Z`);
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  date.setUTCFullYear(date.getUTCFullYear() + 1);
  if (date.getUTCMonth() !== month) date.setUTCDate(0);
  return date.toISOString().slice(0, 10);
}

function trialPeriod() {
  const licenseFrom = todayUtc();
  return { licenseFrom, licenseTo: oneYearLater(licenseFrom) };
}

function signTrialLicenseKey({ id, organization, licenseFrom, licenseTo, issuedAt }) {
  if (!isLicenseSigningConfigured()) {
    throw new Error('Licence signing is not configured on the website server.');
  }
  const expiresAt = new Date(`${licenseTo}T23:59:59Z`).toISOString();
  return signLicenseToken({
    license_id: id,
    customer: organization,
    plan: 'trial',
    features: ['tts'],
    issued_at: issuedAt || new Date().toISOString(),
    expires_at: expiresAt,
  });
}

function isOfflineSignedLicense(value) {
  return typeof value === 'string' && value.startsWith('ATS1.');
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function dayDiff(fromDate, toDate) {
  const from = new Date(`${fromDate}T00:00:00Z`);
  const to = new Date(`${toDate}T00:00:00Z`);
  return Math.round((to.getTime() - from.getTime()) / 86400000);
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export async function loadApplications() {
  if (loaded) return state;

  let raw;
  try {
    raw = await fs.readFile(TRIAL_FILE, 'utf-8');
  } catch {
    state = emptyState();
    loaded = true;
    return state;
  }

  try {
    const parsed = JSON.parse(raw);
    state = { applications: Array.isArray(parsed.applications) ? parsed.applications : [] };
  } catch {
    state = emptyState();
  }

  loaded = true;
  return state;
}

function queueWrite(job) {
  writeQueue = writeQueue.then(job).catch((error) => {
    console.error('[trial-license] save failed:', error);
  });
  return writeQueue;
}

async function save() {
  await fs.mkdir(TRIAL_DIR, { recursive: true });
  await fs.writeFile(TRIAL_FILE, JSON.stringify(state, null, 2), 'utf-8');
}

function parseLanguages(value) {
  const values = Array.isArray(value) ? value : String(value || '').split(',');
  const seen = new Set();
  const out = [];

  for (const code of values.slice(0, MAX_LANGUAGES + 50)) {
    const lang = findLanguage(code);
    if (!lang || seen.has(lang.code)) continue;
    seen.add(lang.code);
    out.push(lang);
    if (out.length >= MAX_LANGUAGES) break;
  }

  return out;
}

export async function createTrialApplication(body) {
  const organization = normalize(body.organization, 200);
  const useCase = normalize(body.useCase, 2000);
  const country = normalize(body.country, 80);
  const requesterName = normalize(body.requesterName, 200);
  const position = normalize(body.position, 200);
  const email = normalizeEmail(body.email);
  const languages = parseLanguages(body.languageCodes);
  const termsAccepted = body.termsAccepted === true || body.termsAccepted === 'true' || body.termsAccepted === 'on';

  if (!organization) throw new Error('Please enter your organisation name.');
  if (!requesterName) throw new Error('Please enter your name.');
  if (!position) throw new Error('Please enter your position.');
  if (!isEmail(email)) throw new Error('Please enter a valid work email address.');
  if (!country) throw new Error('Please enter your country.');
  if (!useCase) throw new Error('Please tell us what you will use the server for.');
  if (!languages.length) throw new Error('Please choose at least one language from the picker.');
  if (!termsAccepted) throw new Error('You must accept the Licence Terms of Use to apply.');

  await loadApplications();

  const { licenseFrom, licenseTo } = trialPeriod();
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const licenseKey = signTrialLicenseKey({ id, organization, licenseFrom, licenseTo, issuedAt: now });
  const application = {
    id,
    status: 'approved',
    plan: 'trial',
    submittedAt: now,
    approvedAt: now,
    approvedBy: 'auto',
    organization,
    useCase,
    country,
    requesterName,
    position,
    email,
    requestedFrom: licenseFrom,
    requestedTo: licenseTo,
    licenseFrom,
    licenseTo,
    licenseKey,
    keyIssuedAt: now,
    languageCodes: languages.map((l) => l.code),
    languageNames: languages.map((l) => l.name),
    spokenIn: spokenIn(languages),
    termsAccepted: true,
    termsVersion: '2026-12',
    approvalEmailSent: false,
    adminNotified: false,
    applicantNotified: false,
  };

  state.applications.unshift(application);
  await queueWrite(save);

  const [adminNotified, applicantNotified] = await Promise.all([
    sendAdminApplicationEmail(application),
    sendTrialLicenseEmail(application),
  ]);
  application.adminNotified = adminNotified;
  application.applicantNotified = applicantNotified;
  application.approvalEmailSent = applicantNotified;
  state.applications[0] = { ...application };
  await queueWrite(save);

  return application;
}

function spokenIn(languages) {
  const names = new Set();
  for (const lang of languages) {
    for (const country of countryNamesFor(lang).split('; ')) {
      if (country) names.add(country);
    }
  }
  return [...names].sort().join('; ');
}

export async function listApplications() {
  await loadApplications();
  return [...state.applications].sort((a, b) => {
    if (a.status !== b.status) return a.status === 'pending' ? -1 : 1;
    return String(b.submittedAt || '').localeCompare(String(a.submittedAt || ''));
  });
}

export async function approveTrialApplication(id) {
  await loadApplications();

  const application = state.applications.find((item) => item.id === id);
  if (!application) throw new Error('Application not found.');
  if (application.status === 'approved' && isOfflineSignedLicense(application.licenseKey)) return application;

  const fallback = trialPeriod();
  const licenseFrom = isValidDate(application.requestedFrom) ? application.requestedFrom : fallback.licenseFrom;
  const licenseTo = isValidDate(application.requestedTo) ? application.requestedTo : oneYearLater(licenseFrom);
  const now = new Date().toISOString();
  const licenseKey = isOfflineSignedLicense(application.licenseKey)
    ? application.licenseKey
    : signTrialLicenseKey({
        id: application.id,
        organization: application.organization,
        licenseFrom,
        licenseTo,
        issuedAt: now,
      });

  const updated = {
    ...application,
    status: 'approved',
    plan: application.plan || 'trial',
    approvedAt: application.approvedAt || now,
    approvedBy: application.approvedBy || 'admin',
    licenseFrom,
    licenseTo,
    licenseKey,
    keyIssuedAt: application.keyIssuedAt || now,
  };

  const emailSent = await sendTrialLicenseEmail(updated);
  updated.approvalEmailSent = emailSent;

  Object.assign(application, updated);

  await queueWrite(save);
  return application;
}

export async function rejectTrialApplication(id) {
  await loadApplications();
  const application = state.applications.find((item) => item.id === id);
  if (!application) throw new Error('Application not found.');
  if (application.status === 'approved') return application;

  application.status = 'rejected';
  application.rejectedAt = new Date().toISOString();
  await queueWrite(save);
  return application;
}

function escapeHtml(value) {
  const map = {
    38: String.fromCharCode(38) + String.fromCharCode(97, 109, 112, 59),
    60: String.fromCharCode(38) + String.fromCharCode(108, 116, 59),
    62: String.fromCharCode(38) + String.fromCharCode(103, 116, 59),
    34: String.fromCharCode(38) + String.fromCharCode(113, 117, 111, 116, 59),
    39: String.fromCharCode(38, 35, 51, 57, 59),
  };
  return String(value).replace(/[&<>"\x27]/g, c => map[c.charCodeAt(0)]);
}
export async function sendAdminApplicationEmail(application) {
  return sendBrevoEmail({
    to: [{ email: ADMIN_EMAIL }],
    subject: `New trial licence issued: ${application.organization}`,
    htmlContent:
      `<p>A new Africa-TTS Server trial licence was requested and issued automatically.</p>` +
      `<p><strong>Organization:</strong> ${escapeHtml(application.organization)}</p>` +
      `<p><strong>Requester:</strong> ${escapeHtml(application.requesterName)} (${escapeHtml(application.position)}), ${escapeHtml(application.country)}</p>` +
      `<p><strong>Email:</strong> ${escapeHtml(application.email)}</p>` +
      `<p><strong>Licence period:</strong> ${escapeHtml(application.licenseFrom)} to ${escapeHtml(application.licenseTo)}</p>` +
      `<p><strong>Licence key:</strong> ${escapeHtml(application.licenseKey || 'not issued')}</p>` +
      `<p><strong>Use case:</strong> ${escapeHtml(application.useCase)}</p>` +
      `<p><strong>Languages:</strong> ${escapeHtml(application.languageNames.join(', '))}</p>` +
      `<p>View all licences in the admin dashboard: /admin/trial-licenses</p>`,
  });
}

export async function sendTrialLicenseEmail(application) {
  const key = process.env.BREVO_API_KEY || process.env.BRVO_API_KEY;
  if (!key) {
    console.error('[trial-license] BREVO_API_KEY not configured');
    return false;
  }

  const from = process.env.BREVO_FROM_EMAIL || 'community@afrispeech.org';
  const fromDate = new Date(`${application.licenseFrom}T00:00:00Z`).toISOString().slice(0, 10);
  const toDate = new Date(`${application.licenseTo}T00:00:00Z`).toISOString().slice(0, 10);
  const setupUrl = `${DOCS_URL}#quickstart`;
  const activationUrl = `${DOCS_URL}#activation`;

  const message = {
    sender: { email: from, name: 'AfriSpeech' },
    to: [{ email: application.email, name: application.requesterName }],
    subject: 'Your free AfriSpeech Africa-TTS Server trial licence',
    htmlContent:
      `<p>Hi ${escapeHtml(application.requesterName)},</p>` +
      `<p>Your free one-year trial licence for <strong>Africa-TTS Server</strong> has been issued.</p>` +
      `<p><strong>Licence key:</strong></p>` +
      `<p style="font-family:monospace;font-size:16px;background:#f4f6f5;padding:12px 14px;border-radius:8px;word-break:break-all">${escapeHtml(application.licenseKey)}</p>` +
      `<p><strong>Licence duration:</strong> ${escapeHtml(fromDate)} to ${escapeHtml(toDate)} (one year, free)</p>` +
      `<p><strong>Licence scope:</strong> trial use of Africa-TTS Server for ${escapeHtml(application.organization)}. Does not permit API inference resale.</p>` +
      `<p><strong>Languages:</strong> ${escapeHtml(application.languageNames.join(', '))}</p>` +
      `<p><a href="${escapeHtml(setupUrl)}" style="display:inline-block;background:#1B4332;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:700">Set up Africa-TTS Server</a></p>` +
      `<p>Quick steps: install Africa-TTS Server, open the local browser dashboard, paste your licence key in the Licence tab, then click Activate. Full instructions, including API examples, are in the <a href="${escapeHtml(DOCS_URL)}">documentation</a> and the <a href="${escapeHtml(activationUrl)}">activation guide</a>.</p>` +
      `<p>Please keep this email as your licence confirmation. The trial starts on ${escapeHtml(fromDate)} and ends on ${escapeHtml(toDate)}.</p>` +
      `<p>— The AfriSpeech team</p>`,
  };

  try {
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': key,
        'content-type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(message),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      console.error('[trial-license] Brevo email failed', res.status, detail.slice(0, 500));
      return false;
    }

    return true;
  } catch (error) {
    console.error('[trial-license] Brevo email error:', error.message);
    return false;
  }
}

export function safeApplication(application) {
  return {
    id: application.id,
    status: application.status,
    plan: application.plan || 'trial',
    submittedAt: application.submittedAt,
    approvedAt: application.approvedAt || null,
    organization: application.organization,
    useCase: application.useCase,
    country: application.country,
    requesterName: application.requesterName,
    position: application.position,
    email: application.email,
    requestedFrom: application.requestedFrom,
    requestedTo: application.requestedTo,
    licenseFrom: application.licenseFrom,
    licenseTo: application.licenseTo,
    licenseKey: application.licenseKey || null,
    keyIssuedAt: application.keyIssuedAt || null,
    languageCodes: application.languageCodes,
    languageNames: application.languageNames,
    spokenIn: application.spokenIn,
    termsAccepted: application.termsAccepted,
    approvalEmailSent: application.approvalEmailSent,
  };
}

export { isValidDate, dayDiff, trialPeriod };