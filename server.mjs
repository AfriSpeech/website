import express from 'express';
import compression from 'compression';
import path from 'node:path';
import fs from 'node:fs';
import { Readable } from 'node:stream';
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
  verifyAdminLoginToken,
  safeApplication,
} from './src/lib/trial-licenses.mjs';
import { createPaidLicense, listPaidLicenses, resendPaidLicenseEmail } from './src/lib/paid-licenses.mjs';
import { renderAdminPage } from './src/lib/admin-page.mjs';
import { licensePublicKey, verifyLicenseToken } from './src/lib/license-tokens.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

const APP_DEFAULT_ORIGIN = 'https://www.afrispeech.org';
const EXTRA_ADMIN_ORIGINS = String(process.env.ADMIN_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim().replace(/\/+$/, ''))
  .filter(Boolean);

function getRequestOrigin(req) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim().toLowerCase();
  const forwardedHost = String(req.headers['x-forwarded-host'] || req.headers.host || 'www.afrispeech.org').split(',')[0].trim().toLowerCase();
  const origin = `${forwardedProto === 'http' ? 'http' : 'https'}://${forwardedHost}`;
  const allowed = new Set([APP_DEFAULT_ORIGIN, 'http://localhost:3000', 'http://127.0.0.1:3000', ...EXTRA_ADMIN_ORIGINS]);
  return allowed.has(origin) ? origin : APP_DEFAULT_ORIGIN;
}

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

// API: Deliver the licensed 40M runtime bundle to a valid offline licence holder.
// The bundle lives in a private Hugging Face repo; this route keeps the raw model
// out of public downloads and streams it only after verifying the signed key.
const HF_TOKEN = process.env.HF_TOKEN || '';
const HF_40M_REPO = process.env.HF_40M_REPO || 'AfriSpeech/africa-tts-40m';
const HF_40M_FILE = process.env.HF_40M_FILE || 'runtime/africa-tts-40m-sherpa.zip';

app.post(['/api/runtime/model/africa-tts-40m', '/.netlify/functions/runtime-model-40m'],
  async (req, res) => {
    try {
      const model = String(req.params?.model || 'africa-tts-40m');
      if (model !== 'africa-tts-40m') return res.status(404).json({ error: 'Unknown model bundle.' });
      const licenseKey = String(req.body?.license_key || '').trim();
      if (!licenseKey) return res.status(400).json({ error: 'license_key is required.' });
      if (!HF_TOKEN) return res.status(503).json({ error: 'Model delivery is not configured.' });

      let payload;
      try {
        payload = verifyLicenseToken(licenseKey, licensePublicKey());
      } catch {
        return res.status(403).json({ error: 'Invalid licence key.' });
      }
      const plan = String(payload.plan || '');
      if (!['trial', 'standard', 'api-hosting'].includes(plan)) {
        return res.status(403).json({ error: 'This licence does not include the runtime model bundle.' });
      }
      const expires = Date.parse(payload.expires_at || '');
      if (!Number.isFinite(expires) || expires <= Date.now()) {
        return res.status(403).json({ error: 'Licence key has expired.' });
      }

      const upstream = await fetch(
        `https://huggingface.co/${HF_40M_REPO}/resolve/main/${HF_40M_FILE}`,
        { headers: { Authorization: `Bearer ${HF_TOKEN}`, Accept: 'application/zip' }, redirect: 'follow' },
      );
      if (!upstream.ok || !upstream.body) {
        return res.status(502).json({ error: `Could not fetch the model bundle (HTTP ${upstream.status}).` });
      }
      res.status(200);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Cache-Control', 'private, no-store');
      const length = upstream.headers.get('content-length');
      if (length) res.setHeader('Content-Length', length);
      const stream = Readable.fromWeb(upstream.body);
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    } catch (err) {
      console.error('[server] runtime model delivery error:', err);
      if (!res.headersSent) res.status(500).json({ error: 'Could not deliver the model bundle.' });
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
      message: 'Your free one-year trial licence has been issued. Your licence key is below and has been emailed to you.',
      id: application.id,
      status: application.status,
      plan: application.plan,
      licenseKey: application.licenseKey,
      licenseFrom: application.licenseFrom,
      licenseTo: application.licenseTo,
      emailSent: application.applicantNotified,
      docsUrl: '/docs',
    });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message || 'Could not submit application.' });
  }
});

app.post('/api/admin/trial-licenses/login/request', async (req, res) => {
  try {
    const result = await requestAdminLogin(getRequestOrigin(req));
    return res.json({ ok: true, message: 'Login link sent.', email: result.email });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message || 'Could not send login link.' });
  }
});

app.get('/api/admin/trial-licenses/login', (req, res) => {
  try {
    const session = verifyAdminLoginToken(req.query?.token);
    const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https' || getRequestOrigin(req).startsWith('https://');
    res.cookie(session.cookie, session.token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecure,
      maxAge: 12 * 60 * 60 * 1000,
    });
    return res.redirect(303, '/admin/trial-licenses/');
  } catch {
    return res.redirect(303, '/admin/trial-licenses/?login=failed');
  }
});

app.post('/api/admin/trial-licenses/logout', (req, res) => {
  res.clearCookie('afrispeech_admin_session');
  return res.json({ ok: true, message: 'Logged out.' });
});

app.use('/api/admin', (req, res, next) => {
  if (isAdminAuthorized(req)) return next();
  return res.status(401).json({ error: 'Unauthorized' });
});

app.get('/api/admin/paid-licenses', async (req, res) => {
  try {
    const licenses = await listPaidLicenses();
    return res.json({ licenses });
  } catch (err) {
    return res.status(500).json({ error: 'Could not load paid licences.' });
  }
});

app.post('/api/admin/paid-licenses', async (req, res) => {
  try {
    const license = await createPaidLicense(req.body || {});
    return res.status(201).json({ ok: true, license });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message || 'Could not generate paid licence.' });
  }
});

app.post('/api/admin/paid-licenses/:id/email', async (req, res) => {
  try {
    const result = await resendPaidLicenseEmail(req.params.id);
    return res.json({ ok: true, license: result.license, emailSent: result.emailSent });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message || 'Could not email paid licence.' });
  }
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

app.get(['/admin/trial-licenses', '/admin/licenses'], (req, res) => {
  res.type('html').send(renderAdminPage());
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
