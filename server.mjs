import express from 'express';
import compression from 'compression';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import joinCommunityHandler from './netlify/functions/join-community.mjs';
import { getTrafficData, runTrafficSnapshot, startTrafficScheduler } from './src/lib/traffic-service.mjs';
import { getHfStats, startHfScheduler } from './src/lib/hf-service.mjs';
import { recordFeedback, getFeedbackLeaderboard } from './src/lib/demo-feedback.mjs';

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

// API: Manual trigger for traffic snapshot (optional token check)
app.post(['/api/traffic-snapshot', '/.netlify/functions/traffic-snapshot'], async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${secret}`) {
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }
  }

  const result = await runTrafficSnapshot();
  res.status(result.ok ? 200 : 500).json(result);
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
