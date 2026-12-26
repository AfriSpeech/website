import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

import { findLanguage, countryNamesFor } from '../data/languages.js';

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
const PLANS = {
  commercial: 'Unlimited commercial licence (CC-BY-4.0)',
  hosting: 'Managed API hosting',
};
const LEGACY_PLAN_LABELS = {
  trial: 'Free one-year trial (110M model)',
  'commercial-40m': 'Commercial 40M model access',
};

function planLabel(plan) {
  return PLANS[plan] || LEGACY_PLAN_LABELS[plan] || plan;
}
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

export async function sendBrevoEmail({ to, subject, htmlContent, replyTo }) {
  const key = process.env.BREVO_API_KEY || process.env.BRVO_API_KEY;
  if (!key) {
    console.error('[trial-license] Brevo email credentials are not configured.');
    return false;
  }

  try {
    const payload = {
      sender: {
        email: process.env.BREVO_FROM_EMAIL || 'community@afrispeech.org',
        name: 'AfriSpeech',
      },
      to,
      subject,
      htmlContent,
    };
    if (replyTo && replyTo.email) payload.replyTo = replyTo;

    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': key,
        'content-type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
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
      `<p>Use this one-time link to log in to the AfriSpeech licence dashboard:</p>` +
      `<p><a href="${escapeHtml(loginUrl)}" style="display:inline-block;background:#173f2c;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:700">Open licence dashboard</a></p>` +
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
  const plan = normalize(body.plan, 40) || 'commercial';
  if (!PLANS[plan]) throw new Error('Please choose what you are requesting access to.');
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
  if (!isEmail(email)) throw new Error('Please enter a valid work email address.');
  if (!country) throw new Error('Please enter your country.');
  if (!languages.length) throw new Error('Please choose at least one language from the list.');
  if (!useCase) throw new Error('Please tell us the purpose for which the model will be used.');
  if (!termsAccepted) throw new Error('You must accept the Terms of Use to submit a request.');

  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const base = {
    id,
    plan,
    submittedAt: now,
    organization,
    useCase,
    country,
    requesterName,
    position,
    email,
    languageCodes: languages.map((l) => l.code),
    languageNames: languages.map((l) => l.name),
    spokenIn: spokenIn(languages),
    termsAccepted: true,
    termsVersion: '2026-12',
  };

  if (plan === 'hosting') {
    const request = { ...base, status: 'sent' };
    const sent = await sendHostingRequestEmail(request);
    if (!sent) throw new Error('Could not send your API hosting request. Please try again.');
    return request;
  }

  await loadApplications();

  const application = {
    ...base,
    status: 'pending',
    approvedAt: null,
    approvedBy: null,
    requestedFrom: null,
    requestedTo: null,
    licenseFrom: null,
    licenseTo: null,
    licenseRef: null,
    approvalEmailSent: false,
    adminNotified: false,
    applicantNotified: false,
  };

  state.applications.unshift(application);
  const adminNotified = await sendAdminApplicationEmail(application);
  application.adminNotified = adminNotified;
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
  if (application.status === 'approved') return application;
  if (application.status !== 'pending') throw new Error('Only pending requests can be approved.');

  const plan = application.plan || 'trial';
  const now = new Date().toISOString();

  if (plan === 'commercial') {
    const licenseFrom = todayUtc();
    const licenseRef = application.licenseRef
      || `ATCL-${licenseFrom.slice(0, 4)}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    Object.assign(application, {
      status: 'approved',
      approvedAt: now,
      approvedBy: 'admin',
      licenseFrom,
      licenseTo: null,
      licenseRef,
      applicantNotified: false,
      approvalEmailSent: false,
    });

    const emailSent = await sendCommercialLicenceEmail(application);
    application.approvalEmailSent = emailSent;
    application.applicantNotified = emailSent;
    await queueWrite(save);
    return application;
  }

  if (plan !== 'trial') throw new Error('This request cannot be approved here.');

  const { licenseFrom, licenseTo } = trialPeriod();
  Object.assign(application, {
    status: 'approved',
    plan: 'trial',
    approvedAt: now,
    approvedBy: 'admin',
    licenseFrom,
    licenseTo,
    applicantNotified: false,
    approvalEmailSent: false,
  });

  const emailSent = await sendTrialApprovalEmail(application);
  application.approvalEmailSent = emailSent;
  application.applicantNotified = emailSent;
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
  const plan = application.plan || 'commercial';
  const label = planLabel(plan);
  const subject = plan === 'commercial'
    ? `New commercial licence request: ${application.organization}`
    : `New ${label} request: ${application.organization}`;
  const rows = [
    `<p><strong>Request type:</strong> ${escapeHtml(label)}</p>`,
    `<p><strong>Organization:</strong> ${escapeHtml(application.organization)}</p>`,
    `<p><strong>Requester:</strong> ${escapeHtml(application.requesterName)}${application.position ? ` (${escapeHtml(application.position)})` : ''}, ${escapeHtml(application.country)}</p>`,
    `<p><strong>Email:</strong> ${escapeHtml(application.email)}</p>`,
  ];
  if (plan === 'trial' && application.requestedFrom) {
    rows.push(`<p><strong>Requested period:</strong> ${escapeHtml(application.requestedFrom)} to ${escapeHtml(application.requestedTo)}</p>`);
  }
  if (application.useCase) {
    rows.push(`<p><strong>Purpose:</strong> ${escapeHtml(application.useCase)}</p>`);
  }
  if ((application.languageNames || []).length) {
    rows.push(`<p><strong>Languages:</strong> ${escapeHtml(application.languageNames.join(', '))}</p>`);
  }
  rows.push(`<p>Review and approve it in the admin dashboard: <a href="${escapeHtml(SITE_ORIGIN)}/admin/trial-licenses">${escapeHtml(SITE_ORIGIN)}/admin/trial-licenses</a></p>`);
  return sendBrevoEmail({
    to: [{ email: ADMIN_EMAIL }],
    subject,
    htmlContent: rows.join(''),
  });
}

export async function sendHostingRequestEmail(request) {
  const rows = [
    `<p><strong>Request type:</strong> ${escapeHtml(planLabel(request.plan))}</p>`,
    `<p><strong>Organization:</strong> ${escapeHtml(request.organization)}</p>`,
    `<p><strong>Requester:</strong> ${escapeHtml(request.requesterName)}${request.position ? ` (${escapeHtml(request.position)})` : ''}, ${escapeHtml(request.country)}</p>`,
    `<p><strong>Email:</strong> ${escapeHtml(request.email)}</p>`,
    `<p><strong>Purpose:</strong> ${escapeHtml(request.useCase)}</p>`,
  ];
  if ((request.languageNames || []).length) {
    rows.push(`<p><strong>Languages:</strong> ${escapeHtml(request.languageNames.join(', '))}</p>`);
  }
  rows.push(`<p>Reply directly to this email to respond to ${escapeHtml(request.requesterName)}.</p>`);
  return sendBrevoEmail({
    to: [{ email: ADMIN_EMAIL }],
    replyTo: { email: request.email, name: request.requesterName },
    subject: `New API hosting request: ${request.organization}`,
    htmlContent: rows.join(''),
  });
}

export async function sendCommercialLicenceEmail(application) {
  const licenseUrl = `${SITE_ORIGIN}/licensing`;
  const termsUrl = `${SITE_ORIGIN}/terms`;

  return sendBrevoEmail({
    to: [{ email: application.email, name: application.requesterName }],
    subject: 'Your unlimited commercial licence for Africa-TTS',
    htmlContent:
      `<p>Hi ${escapeHtml(application.requesterName)},</p>` +
      `<p>Your <strong>unlimited commercial licence</strong> for Africa-TTS has been granted to ${escapeHtml(application.organization)}.</p>` +
      `<p><strong>Licence reference:</strong> ${escapeHtml(application.licenseRef || '')}<br>` +
      `<strong>Issued:</strong> ${escapeHtml(application.licenseFrom || '')}<br>` +
      `<strong>Term:</strong> unlimited</p>` +
      `<p><strong>Licence terms:</strong> Creative Commons Attribution 4.0 International (CC-BY-4.0) — give appropriate credit to AfriSpeech, link to the licence and keep any attribution notices.</p>` +
      `<p><strong>Covered:</strong> commercial use of every Africa-TTS model, including Africa TTS Turbo, in products, workflows, hosted services and internal tools. There are no fees or per-model charges.</p>` +
      `<p><strong>Get started:</strong> download the models from Hugging Face — ` +
      `<a href="https://huggingface.co/AfriSpeech/africa-tts">the standard model</a> and ` +
      `<a href="https://huggingface.co/AfriSpeech/africa-tts-40m">Africa TTS Turbo</a> — then install ` +
      `<code>pip install africa-tts</code> or use the native GGUF/audio.cpp path in the <a href="${escapeHtml(DOCS_URL)}">documentation</a>.</p>` +
      `<p><a href="${escapeHtml(DOCS_URL)}" style="display:inline-block;background:#1B4332;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:700">Read the setup docs</a></p>` +
      `<p>Use is subject to the <a href="${escapeHtml(termsUrl)}">Terms of Use</a> and the summary at <a href="${escapeHtml(licenseUrl)}">${escapeHtml(licenseUrl)}</a>. Keep this email as confirmation of your licence.</p>` +
      `<p>— The AfriSpeech team</p>`,
  });
}

export async function sendTrialApprovalEmail(application) {
  const fromDate = application.licenseFrom;
  const toDate = application.licenseTo;
  const setupUrl = `${DOCS_URL}#quickstart`;

  return sendBrevoEmail({
    to: [{ email: application.email, name: application.requesterName }],
    subject: 'Your Africa-TTS commercial licence has been approved',
    htmlContent:
      `<p>Hi ${escapeHtml(application.requesterName)},</p>` +
      `<p>Your <strong>Africa-TTS commercial licence</strong> has been approved for ${escapeHtml(application.organization)}.</p>` +
      `<p><strong>Trial period:</strong> ${escapeHtml(fromDate)} to ${escapeHtml(toDate)} (one year, free)</p>` +
      `<p><strong>Included:</strong> commercial use of every Africa-TTS model, including the standard 110M model and 40M Turbo, under CC-BY-4.0. The Python package, native GGUF/C API, mobile bundles and optional local server are all covered.</p>` +
      `<p><strong>Scope:</strong> use in products, workflows, hosted services and internal tools. Give appropriate credit to AfriSpeech, link to the licence and keep attribution notices.</p>` +
      `<p><a href="${escapeHtml(setupUrl)}" style="display:inline-block;background:#1B4332;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:700">Set up Africa-TTS</a></p>` +
      `<p>Install <code>africa-tts</code> with pip, or use the native GGUF/C API for offline and in-process apps. Full instructions are in the <a href="${escapeHtml(DOCS_URL)}">documentation</a>.</p>` +
      `<p><strong>Languages requested:</strong> ${escapeHtml(application.languageNames.join(', '))}</p>` +
      `<p>Please keep this email as your trial confirmation. The trial starts on ${escapeHtml(fromDate)} and ends on ${escapeHtml(toDate)}.</p>` +
      `<p>— The AfriSpeech team</p>`,
  });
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
    licenseRef: application.licenseRef || null,
    languageCodes: application.languageCodes,
    languageNames: application.languageNames,
    spokenIn: application.spokenIn,
    termsAccepted: application.termsAccepted,
    approvalEmailSent: application.approvalEmailSent,
    applicantNotified: application.applicantNotified,
  };
}

export { isValidDate, dayDiff, trialPeriod };