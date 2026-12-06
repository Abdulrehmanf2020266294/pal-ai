import express from 'express';
import dotenv from 'dotenv';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const {
  GROQ_API_KEY,
  GROQ_CHAT_MODEL = 'openai/gpt-oss-120b',
  GROQ_FAST_MODEL = 'openai/gpt-oss-20b',
  GROQ_WHISPER_MODEL = 'whisper-large-v3-turbo',
  FIREBASE_API_KEY,
  FIREBASE_AUTH_DOMAIN,
  FIREBASE_PROJECT_ID,
  FIREBASE_APP_ID,
  PORT = 3000,
  RATE_LIMIT_PER_MIN = 40,
} = process.env;

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

/* ---------- Public config for the browser (Firebase web config is not secret) ---------- */
app.get('/api/config', (_req, res) => {
  const firebase = {
    apiKey: FIREBASE_API_KEY,
    authDomain: FIREBASE_AUTH_DOMAIN,
    projectId: FIREBASE_PROJECT_ID,
    appId: FIREBASE_APP_ID,
  };
  res.json({
    firebaseReady: Object.values(firebase).every(Boolean),
    groqReady: Boolean(GROQ_API_KEY),
    firebase,
  });
});

/* ---------- Auth: verify the Firebase ID token without a service account ---------- */
const tokenCache = new Map(); // token -> { uid, exp }
async function verifyToken(idToken) {
  const cached = tokenCache.get(idToken);
  if (cached && cached.exp > Date.now()) return cached.uid;
  const r = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    }
  );
  if (!r.ok) return null;
  const data = await r.json();
  const uid = data.users?.[0]?.localId;
  if (uid) tokenCache.set(idToken, { uid, exp: Date.now() + 5 * 60 * 1000 });
  return uid || null;
}

const hits = new Map(); // uid -> [timestamps]
function rateLimited(uid) {
  const now = Date.now();
  const list = (hits.get(uid) || []).filter((t) => now - t < 60_000);
  list.push(now);
  hits.set(uid, list);
  return list.length > Number(RATE_LIMIT_PER_MIN);
}

async function requireUser(req, res, next) {
  try {
    if (!GROQ_API_KEY) return res.status(500).json({ error: 'GROQ_API_KEY is missing in .env' });
    const idToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!idToken) return res.status(401).json({ error: 'Please log in.' });
    const uid = await verifyToken(idToken);
    if (!uid) return res.status(401).json({ error: 'Session expired. Please log in again.' });
    if (rateLimited(uid)) return res.status(429).json({ error: 'Slow down a little - too many messages this minute.' });
    req.uid = uid;
    next();
  } catch (e) {
    res.status(500).json({ error: 'Auth check failed.' });
  }
}

function cleanMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages
    .filter((m) => m && ['system', 'user', 'assistant'].includes(m.role) && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content.slice(0, 24000) }))
    .slice(-40);
}

/* ---------- Streaming chat ---------- */
app.post('/api/chat', requireUser, async (req, res) => {
  const messages = cleanMessages(req.body.messages);
  if (!messages.length) return res.status(400).json({ error: 'No messages.' });

  const controller = new AbortController();
  res.on('close', () => controller.abort());

  try {
    const upstream = await fetch(GROQ_URL, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GROQ_API_KEY}` },
      body: JSON.stringify({
        model: GROQ_CHAT_MODEL,
        messages,
        stream: true,
        temperature: 0.7,
        max_tokens: 4096,
        reasoning_effort: 'low',
        include_reasoning: false,
      }),
    });
    if (!upstream.ok || !upstream.body) {
      const text = await upstream.text().catch(() => '');
      let msg = 'The AI service returned an error.';
      if (upstream.status === 429) msg = 'Groq rate limit reached. Try again in a moment.';
      else if (upstream.status === 401) msg = 'Groq API key is invalid.';
      console.error('Groq error', upstream.status, text.slice(0, 300));
      return res.status(502).json({ error: msg });
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (e) {
    if (e.name !== 'AbortError') {
      console.error(e);
      if (!res.headersSent) res.status(500).json({ error: 'Could not reach the AI service.' });
    }
  }
});

/* ---------- "Teach Pal through chat": pull durable facts out of a user message ---------- */
app.post('/api/extract', requireUser, async (req, res) => {
  const text = String(req.body.text || '').slice(0, 2000);
  const existing = Array.isArray(req.body.existing) ? req.body.existing.slice(0, 60).map(String) : [];
  if (!text) return res.json({ memories: [] });

  const system = `You decide what a personal AI assistant should remember about its user.
From the user's message, extract ONLY durable facts, preferences, goals or standing instructions worth remembering long-term
(e.g. name, job, studies, likes/dislikes, "always answer briefly", "call me Sam").
Ignore one-off questions, small talk, and anything already in the existing memories.
Write each memory as a short third-person sentence like "User is studying computer science".
If the user explicitly says "remember ..." always capture it.
Reply with JSON only: {"memories": ["...", "..."]}. Use an empty list when there is nothing to remember.

Existing memories:
${existing.map((m) => '- ' + m).join('\n') || '(none)'}`;

  try {
    const r = await fetch(GROQ_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GROQ_API_KEY}` },
      body: JSON.stringify({
        model: GROQ_FAST_MODEL,
        temperature: 0,
        max_tokens: 600,
        reasoning_effort: 'low',
        include_reasoning: false,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: text },
        ],
      }),
    });
    if (!r.ok) return res.json({ memories: [] });
    const data = await r.json();
    const parsed = JSON.parse(data.choices?.[0]?.message?.content || '{}');
    const memories = (parsed.memories || [])
      .map((m) => (typeof m === 'string' ? m : m?.content || m?.text || m?.memory || ''))
      .filter((m) => typeof m === 'string' && m.trim().length > 2)
      .map((m) => m.trim().slice(0, 200))
      .slice(0, 3);
    res.json({ memories });
  } catch {
    res.json({ memories: [] });
  }
});

/* ---------- Voice: speech -> text with Groq Whisper ---------- */
app.post('/api/transcribe', requireUser, express.raw({ type: 'audio/*', limit: '15mb' }), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.length < 1000) return res.status(400).json({ error: 'No audio received.' });
  const type = (req.headers['content-type'] || 'audio/webm').split(';')[0];
  const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : type.includes('wav') ? 'wav' : 'webm';
  try {
    const form = new FormData();
    form.append('file', new Blob([req.body], { type }), `speech.${ext}`);
    form.append('model', GROQ_WHISPER_MODEL);
    form.append('response_format', 'json');
    form.append('temperature', '0');
    const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${GROQ_API_KEY}` },
      body: form,
    });
    if (!r.ok) {
      console.error('Whisper error', r.status, (await r.text()).slice(0, 300));
      return res.status(502).json({ error: 'Could not understand the audio. Try again.' });
    }
    const data = await r.json();
    res.json({ text: (data.text || '').trim() });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Speech service unreachable.' });
  }
});

app.listen(PORT, () => {
  console.log(`\n  Pal AI is running -> http://localhost:${PORT}`);
  if (!GROQ_API_KEY) console.log('  ! GROQ_API_KEY missing in .env');
  if (!FIREBASE_API_KEY) console.log('  ! Firebase config missing in .env');
  console.log('');
});
