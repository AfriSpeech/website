import fs from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const DEMO_DIR = path.join(DATA_DIR, 'tts-demo');
const DEMO_FILE = path.join(DEMO_DIR, 'feedback.json');
const MAX_LEADERBOARD = 50;

function emptyState() {
  return { updatedAt: null, languages: {} };
}

let state = emptyState();
let loaded = false;
let writeQueue = Promise.resolve();

function normalizeCode(value) {
  return String(value || '').trim().toLowerCase();
}

export function scoreLanguage(entry) {
  return Number(entry.up || 0) - Number(entry.down || 0);
}

export async function loadFeedback() {
  let raw;
  try {
    raw = await fs.readFile(DEMO_FILE, 'utf-8');
  } catch {
    loaded = true;
    state = emptyState();
    return state;
  }

  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      state = { ...emptyState(), ...parsed, languages: parsed.languages || {} };
    } else {
      state = emptyState();
    }
  } catch {
    state = emptyState();
  }

  loaded = true;
  return state;
}

function queueWrite(job) {
  writeQueue = writeQueue.then(job).catch((error) => {
    console.error('[tts-demo-feedback] save failed:', error);
  });
  return writeQueue;
}

async function save() {
  state.updatedAt = new Date().toISOString();
  await fs.mkdir(DEMO_DIR, { recursive: true });
  await fs.writeFile(DEMO_FILE, JSON.stringify(state, null, 2), 'utf-8');
}

export async function recordFeedback({ lang, rating, name = '', voice = '' }) {
  const code = normalizeCode(lang);
  if (!code) throw new Error('lang is required');
  if (rating !== 'up' && rating !== 'down') throw new Error('rating must be "up" or "down"');

  await loadFeedback();

  const entry = state.languages[code] || { code, name: name || code, up: 0, down: 0 };
  if (name) entry.name = String(name);
  if (voice) entry.voice = String(voice);
  entry[rating] += 1;

  state.languages[code] = entry;

  await queueWrite(save);

  return entry;
}

export async function getFeedbackLeaderboard({ limit = MAX_LEADERBOARD, rankedOnly = true } = {}) {
  await loadFeedback();

  const languages = Object.values(state.languages)
    .map((entry) => ({
      code: entry.code,
      name: entry.name || entry.code,
      voice: entry.voice || '',
      up: Number(entry.up || 0),
      down: Number(entry.down || 0),
      score: scoreLanguage(entry),
      votes: Number(entry.up || 0) + Number(entry.down || 0),
    }))
    .filter((entry) => entry.votes > 0)
    .filter((entry) => (rankedOnly ? entry.score > 0 : true))
    .sort((a, b) => b.score - a.score
      || b.votes - a.votes
      || String(a.name).localeCompare(String(b.name), 'en'));

  const top = languages.slice(0, Math.max(0, Math.min(Number(limit) || MAX_LEADERBOARD, MAX_LEADERBOARD)));

  return {
    updatedAt: state.updatedAt,
    languages: top,
    totals: {
      votes: languages.reduce((sum, entry) => sum + entry.votes, 0),
      positive: languages.reduce((sum, entry) => sum + entry.up, 0),
      negative: languages.reduce((sum, entry) => sum + entry.down, 0),
      languages: languages.length,
      rankedOnly,
      summary: languages.length === 1
        ? `1 ${rankedOnly ? 'ranked' : 'rated'} language`
        : `${languages.length} ${rankedOnly ? 'ranked' : 'rated'} languages`,
    },
  };
}