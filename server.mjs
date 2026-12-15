import express from 'express';
import compression from 'compression';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import joinCommunityHandler from './netlify/functions/join-community.mjs';
import { getTrafficData, runTrafficSnapshot, startTrafficScheduler } from './src/lib/traffic-service.mjs';
import { getHfStats, startHfScheduler } from './src/lib/hf-service.mjs';
import { recordFeedback, getFeedbackLeaderboard } from './src/lib/demo-feedback.mjs';
import {
  createTrialApplication,
  listApplications,
  approveTrialApplication,
  rejectTrialApplication,
  isAdminAuthorized,
  requestAdminLogin,
  verifyAdminLogin,
  safeApplication,
} from './src/lib/trial-licenses.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const DIST_DIR = path.join(__dirname, 'dist');

// Middleware
app.use(compression());
app.use(express.json({ limit: '10mb' }));

// Global security headers (matching netlify.toml)
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Health check endpoint for Docker / Coolify
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', uptime: process.uptime() });
});

// API: Africa-TTS browser demo proxy. The demo uses a server-side route so the
// browser never needs an API key and the public demo stays same-origin, while it
// can support the full Africa TTS language catalogue including experimental
// languages. Configure the upstream with AFRICA_TTS_DEMO_API and, when the
// upstream requires auth, AFRICA_TTS_DEMO_API_KEY.
const TTS_DEMO_API = (process.env.AFRICA_TTS_DEMO_API || '').replace(/\/+$/, '');
const TTS_DEMO_API_KEY = process.env.AFRICA_TTS_DEMO_API_KEY || '';

const handleTtsDemo = async (req, res) => {
  const text = String(req.body?.text || '').trim();
  const lang = String(req.body?.lang || '').trim();
  const voiceWavBase64 = String(req.body?.voice_wav_base64 || '').trim();

  if (!text) return res.status(400).json({ error: 'text is required' });
  if (!lang) return res.status(400).json({ error: 'lang is required' });
  if (!TTS_DEMO_API) return res.status(503).json({ error: 'Demo TTS server is not configured.' });

  try {
    const upstreamHeaders = { 'content-type': 'application/json' };
    if (TTS_DEMO_API_KEY) upstreamHeaders.authorization = `Bearer ${TTS_DEMO_API_KEY}`;

    const payload = { text, lang, format: 'wav' };
    if (voiceWavBase64) payload.voice_wav_base64 = voiceWavBase64;

    const upstream = await fetch(`${TTS_DEMO_API}/v1/tts`, {
      method: 'POST',
      headers: upstreamHeaders,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(120000),
    });

    const body = Buffer.from(await upstream.arrayBuffer());
    const contentType = upstream.headers.get('content-type') || 'audio/wav';

    ['x-audio-seconds', 'x-compute-seconds', 'retry-after'].forEach((header) => {
      const value = upstream.headers.get(header);
      if (value) res.setHeader(header, value);
    });

    if (!upstream.ok) {
      return res.status(upstream.status).type(contentType).send(body);
    }

    return res.status(200).type(contentType).send(body);
  } catch (err) {
    console.error('[server] tts-demo error:', err);
    return res.status(502).json({ error: 'Could not reach the Africa TTS server.' });
  }
};

app.post('/api/tts-demo', handleTtsDemo);
app.post('/.netlify/functions/tts-demo', handleTtsDemo);

// API: Demo feedback + leaderboard. Feedback is recorded per language, not per
// audio file: the browser sends the language whose generated speech the user is
// rating when they click thumbs up/down.
const handleTtsDemoFeedback = async (req, res) => {
  const lang = String(req.body?.lang || '').trim();
  const rating = String(req.body?.rating || '').trim().toLowerCase();
  const name = String(req.body?.name || '').trim();
  const voice = String(req.body?.voice || '').trim();

  try {
    await recordFeedback({ lang, rating, name, voice });
    const leaderboard = await getFeedbackLeaderboard();
    return res.status(200).json(leaderboard);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Could not record feedback.' });
  }
};

app.post('/api/tts-demo-feedback', handleTtsDemoFeedback);
app.post('/.netlify/functions/tts-demo-feedback', handleTtsDemoFeedback);
app.get('/api/tts-demo-feedback', async (req, res) => {
  try {
    const scope = String(req.query.scope || '').toLowerCase();
    const rankedOnly = scope !== 'all';
    const leaderboard = await getFeedbackLeaderboard({ rankedOnly });
    return res.status(200).json(leaderboard);
  } catch (err) {
    return res.status(500).json({ error: 'Could not load feedback.' });
  }
});
app.get('/.netlify/functions/tts-demo-feedback', async (req, res) => {
  try {
    const scope = String(req.query.scope || '').toLowerCase();
    const rankedOnly = scope !== 'all';
    const leaderboard = await getFeedbackLeaderboard({ rankedOnly });
    return res.status(200).json(leaderboard);
  } catch (err) {
    return res.status(500).json({ error: 'Could not load feedback.' });
  }
});

// API: Join Community (supports both /.netlify/functions/join-community and /api/join-community)
const handleJoinCommunity = async (req, res) => {
  try {
    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.get('host') || 'localhost';
    const fullUrl = `${protocol}://${host}${req.originalUrl}`;

    const webReq = new Request(fullUrl, {
      method: req.method,
      headers: req.headers,
      body: JSON.stringify(req.body),
    });

    const webRes = await joinCommunityHandler(webReq);
    const body = await webRes.text();

    webRes.headers.forEach((val, key) => res.setHeader(key, val));
    res.status(webRes.status).send(body);
  } catch (err) {
    console.error('[server] join-community error:', err);
    res.status(500).json({ ok: false, error: 'Could not process request.' });
  }
};

app.post('/.netlify/functions/join-community', handleJoinCommunity);
app.post('/api/join-community', handleJoinCommunity);

// API: GitHub Traffic (supports both /.netlify/functions/github-traffic and /api/github-traffic)
const handleGithubTraffic = async (req, res) => {
  try {
    const force = req.query.refresh === '1';
    const data = await getTrafficData({ forceRefresh: force });
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(data);
  } catch (err) {
    console.error('[server] github-traffic error:', err);
    res.status(500).json({ configured: false, error: 'traffic unavailable' });
  }
};

app.get('/.netlify/functions/github-traffic', handleGithubTraffic);
app.get('/api/github-traffic', handleGithubTraffic);

// API: Hugging Face cumulative stats
app.get('/api/hf-stats', async (req, res) => {
  try {
    const force = req.query.refresh === '1';
    const data = await getHfStats({ forceRefresh: force });
    res.setHeader('Cache-Control', 'public, max-age=600');
    res.json(data);
  } catch (err) {
    console.error('[server] hf-stats error:', err);
    res.status(500).json({ error: 'hf stats unavailable' });
  }
});

// API: Trial commercial licence applications
app.post(['/api/trial-license', '/.netlify/functions/trial-license'], async (req, res) => {
  try {
    const application = await createTrialApplication(req.body || {});
    return res.status(201).json({
      ok: true,
      message: 'Trial licence application submitted. You will receive an email after review.',
      id: application.id,
      status: application.status,
    });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message || 'Could not submit application.' });
  }
});

app.post('/api/admin/trial-licenses/login/request', async (req, res) => {
  try {
    const result = await requestAdminLogin();
    return res.json({ ok: true, message: 'Login code sent.', email: result.email });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message || 'Could not send login code.' });
  }
});

app.post('/api/admin/trial-licenses/login/verify', (req, res) => {
  try {
    const session = verifyAdminLogin(String(req.body?.code || '').replace(/\D+/g, ''));
    const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.cookie(session.cookie, session.token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecure,
      maxAge: 12 * 60 * 60 * 1000,
    });
    return res.json({ ok: true, message: 'Logged in.', expiresAt: session.expiresAt });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message || 'Could not verify login code.' });
  }
});

app.post('/api/admin/trial-licenses/logout', (req, res) => {
  res.clearCookie('afrispeech_admin_session');
  return res.json({ ok: true, message: 'Logged out.' });
});

app.use('/api/admin/trial-licenses', (req, res, next) => {
  if (isAdminAuthorized(req)) return next();
  return res.status(401).json({ error: 'Unauthorized' });
});

app.get('/api/admin/trial-licenses', async (req, res) => {
  try {
    const applications = await listApplications();
    return res.json({ applications: applications.map(safeApplication) });
  } catch (err) {
    return res.status(500).json({ error: 'Could not load trial licence applications.' });
  }
});

app.post('/api/admin/trial-licenses/:id/approve', async (req, res) => {
  try {
    const application = await approveTrialApplication(req.params.id);
    return res.json({
      ok: true,
      application: safeApplication(application),
      emailSent: application.approvalEmailSent,
    });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message || 'Could not approve application.' });
  }
});

app.post('/api/admin/trial-licenses/:id/reject', async (req, res) => {
  try {
    const application = await rejectTrialApplication(req.params.id);
    return res.json({ ok: true, application: safeApplication(application) });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message || 'Could not reject application.' });
  }
});

app.get('/admin/trial-licenses', (req, res) => {
  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>AfriSpeech Admin</title>
  <style>
    body { font-family: Inter, system-ui, sans-serif; background:#fafafa; color:#101813; margin:0; }
    header, main { max-width: 1100px; margin: auto; padding: 24px; }
    h1 { color:#1B4332; }
    .card { background:#fff; border:1px solid #E4E4E7; border-radius:10px; padding:18px; margin-bottom:14px; }
    .row { display:flex; justify-content:space-between; gap:12px; flex-wrap:wrap; }
    .muted { color:#525D56; font-size:14px; }
    input { width:180px; padding:8px 10px; border:1px solid #D4DAD6; border-radius:8px; }
    button { border:0; border-radius:999px; padding:8px 14px; font-weight:600; cursor:pointer; }
    button:disabled { opacity:.6; cursor:not-allowed; }
    .primary { background:#1B4332; color:white; }
    .secondary { background:#eee; color:#333; }
    .status { font-size:12px; text-transform:uppercase; letter-spacing:.08em; color:#2D6A4F; }
    .error { color:#a3271d; font-size:14px; margin-top:8px; }
  </style>
</head>
<body>
<header>
  <h1>Admin Access</h1>
  <p class="muted">Enter your login code to continue.</p>
</header>
<main id="app"><p class="muted">Loading…</p></main>
<script>
  const app = document.getElementById('app');
  let applications = [];

  async function requestCode() {
    const button = document.getElementById('request-code');
    const message = document.getElementById('login-message');
    const error = document.getElementById('login-error');
    button.disabled = true;
    message.textContent = 'Sending code…';
    error.textContent = '';
    try {
      const res = await fetch('/api/admin/trial-licenses/login/request', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not send code.');
      message.textContent = 'Code sent to the admin email. Enter it below.';
      document.getElementById('code-entry').classList.remove('hidden');
    } catch (err) {
      error.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  }

  async function verifyCode() {
    const code = document.getElementById('otp-input').value.replace(/\\D+/g, '');
    const message = document.getElementById('login-message');
    const error = document.getElementById('login-error');
    if (!/^\d{6}$/.test(code)) {
      error.textContent = 'Enter the 6-digit code from your email.';
      return;
    }

    try {
      const res = await fetch('/api/admin/trial-licenses/login/verify', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not verify code.');
      await loadApplications();
    } catch (err) {
      error.textContent = err.message;
    }
  }

  function renderLogin() {
    app.replaceChildren();

    const section = document.createElement('section');
    section.className = 'card';

    const heading = document.createElement('h2');
    heading.textContent = 'Admin login';
    section.append(heading);

    const description = document.createElement('p');
    description.className = 'muted';
    description.textContent = 'Use the one-time code sent to michseth@afrispeech.org.';
    section.append(description);

    const requestRow = document.createElement('div');
    requestRow.className = 'row';
    requestRow.style.alignItems = 'center';
    requestRow.style.margin = '14px 0';

    const requestButton = document.createElement('button');
    requestButton.id = 'request-code';
    requestButton.className = 'primary';
    requestButton.type = 'button';
    requestButton.textContent = 'Send login code';

    const loginMessage = document.createElement('span');
    loginMessage.id = 'login-message';
    loginMessage.className = 'muted';

    requestRow.append(requestButton, loginMessage);
    section.append(requestRow);

    const codeRow = document.createElement('div');
    codeRow.id = 'code-entry';
    codeRow.className = 'row hidden';
    codeRow.style.alignItems = 'center';
    codeRow.style.margin = '14px 0';

    const otpInput = document.createElement('input');
    otpInput.id = 'otp-input';
    otpInput.type = 'text';
    otpInput.placeholder = '6-digit code';
    otpInput.inputMode = 'numeric';
    otpInput.autocomplete = 'one-time-code';

    const verifyButton = document.createElement('button');
    verifyButton.className = 'primary';
    verifyButton.type = 'button';
    verifyButton.textContent = 'Verify code';
    verifyButton.addEventListener('click', verifyCode);

    codeRow.append(otpInput, verifyButton);
    section.append(codeRow);

    const loginError = document.createElement('div');
    loginError.id = 'login-error';
    loginError.className = 'error';
    section.append(loginError);

    app.append(section);

    requestButton.addEventListener('click', requestCode);
    otpInput.addEventListener('input', () => {
      otpInput.value = otpInput.value.replace(/\\D+/g, '');
    });
    otpInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') verifyCode();
    });
  }

  function renderApplications() {
    app.replaceChildren();

    if (!applications.length) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = 'No trial licence applications yet.';
      app.append(empty);
      return;
    }

    applications.forEach((a) => {
      const card = document.createElement('div');
      card.className = 'card';

      const topRow = document.createElement('div');
      topRow.className = 'row';

      const titleBlock = document.createElement('div');
      const status = document.createElement('div');
      status.className = 'status';
      status.textContent = a.status;
      const name = document.createElement('h2');
      name.textContent = a.organization;
      titleBlock.append(status, name);

      const dates = document.createElement('div');
      dates.className = 'muted';
      dates.textContent = a.requestedFrom + ' to ' + a.requestedTo;

      topRow.append(titleBlock, dates);
      card.append(topRow);

      const requester = document.createElement('p');
      requester.className = 'muted';
      const requesterStrong = document.createElement('strong');
      requesterStrong.textContent = 'Requester: ';
      requester.append(requesterStrong, document.createTextNode(a.requesterName + ' (' + a.position + '), ' + a.country + ' — ' + a.email));
      card.append(requester);

      const useCase = document.createElement('p');
      const useCaseStrong = document.createElement('strong');
      useCaseStrong.textContent = 'Use case: ';
      useCase.append(useCaseStrong, document.createTextNode(a.useCase));
      card.append(useCase);

      const languages = document.createElement('p');
      languages.className = 'muted';
      const languagesStrong = document.createElement('strong');
      languagesStrong.textContent = 'Languages: ';
      languages.append(languagesStrong, document.createTextNode(a.languageNames.join(', ')));
      card.append(languages);

      if (a.status === 'approved' && a.licenseFrom) {
        const approved = document.createElement('p');
        approved.className = 'muted';
        const approvedStrong = document.createElement('strong');
        approvedStrong.textContent = 'Approved licence: ';
        approved.append(approvedStrong, document.createTextNode(a.licenseFrom + ' to ' + a.licenseTo));
        card.append(approved);
      }

      const actionRow = document.createElement('div');
      actionRow.className = 'row';
      actionRow.style.marginTop = '10px';
      actionRow.style.alignItems = 'center';

      const note = document.createElement('div');
      if (a.status === 'approved') {
        note.textContent = a.approvalEmailSent ? 'Approval email sent' : 'Approved, email failed';
      } else {
        note.textContent = 'Pending review';
      }

      const actions = document.createElement('div');
      if (a.status === 'pending') {
        const approveButton = document.createElement('button');
        approveButton.className = 'primary';
        approveButton.type = 'button';
        approveButton.textContent = 'Approve & email';
        approveButton.dataset.id = a.id;
        approveButton.addEventListener('click', (event) => window.approveApplication(event));

        const rejectButton = document.createElement('button');
        rejectButton.className = 'secondary';
        rejectButton.type = 'button';
        rejectButton.textContent = 'Reject';
        rejectButton.dataset.id = a.id;
        rejectButton.addEventListener('click', (event) => window.rejectApplication(event));

        actions.append(approveButton, rejectButton);
      }

      actionRow.append(note, actions);
      card.append(actionRow);
      app.append(card);
    });
  }

  async function loadApplications() {
    const res = await fetch('/api/admin/trial-licenses', { credentials: 'include' });
    if (res.status === 401) {
      renderLogin();
      return;
    }

    const data = await res.json();
    applications = data.applications || [];
    renderApplications();
  }

  window.approveApplication = async (event) => {
    const id = event.target.dataset.id;
    event.target.disabled = true;
    const res = await fetch('/api/admin/trial-licenses/' + id + '/approve', { method: 'POST', credentials: 'include' });
    const data = await res.json();
    if (!res.ok) alert(data.error || 'Approval failed.');
    await loadApplications();
  };

  window.rejectApplication = async (event) => {
    const id = event.target.dataset.id;
    event.target.disabled = true;
    await fetch('/api/admin/trial-licenses/' + id + '/reject', { method: 'POST', credentials: 'include' });
    await loadApplications();
  };

  loadApplications();
</script>
</body>
</html>`);
});
app.get(['/admin', '/admin/'], (req, res) => {
  res.redirect(301, '/admin/trial-licenses');
});


// Static assets with custom caching headers
app.use('/_astro', express.static(path.join(DIST_DIR, '_astro'), {
  maxAge: '1y',
  immutable: true,
}));

// Serve all other static files
app.use(express.static(DIST_DIR, {
  extensions: ['html'],
  maxAge: '1h',
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    }
  },
}));

// Fallback 404 handler
app.use((req, res) => {
  const notFoundPath = path.join(DIST_DIR, '404.html');
  if (fs.existsSync(notFoundPath)) {
    res.status(404).sendFile(notFoundPath);
  } else {
    res.status(404).send('404 Not Found');
  }
});

// Start listening
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[server] AfriSpeech website running on port ${PORT}`);
  startTrafficScheduler();
  startHfScheduler();
});

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('[server] SIGTERM signal received: closing HTTP server');
  server.close(() => {
    console.log('[server] HTTP server closed');
    process.exit(0);
  });
});
