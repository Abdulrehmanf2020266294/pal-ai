/* Pal AI - frontend. Firebase Auth + Firestore on the client, Groq via our own server. */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  getAuth, onAuthStateChanged, signInWithPopup, GoogleAuthProvider,
  signInWithEmailAndPassword, createUserWithEmailAndPassword, sendPasswordResetEmail, signOut,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
  getFirestore, collection, doc, getDoc, getDocs, setDoc, addDoc, deleteDoc,
  query, orderBy, serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

const $ = (id) => document.getElementById(id);
const show = (el, on = true) => el.classList.toggle('hidden', !on);

/* ---------- State ---------- */
const DEFAULT_SETTINGS = {
  palName: 'Pal', userName: '', tone: 'friendly', language: 'English', instructions: '', accent: '#ec4899',
};
const TONES = {
  friendly: 'warm, friendly and encouraging, like a good friend',
  professional: 'professional, clear and precise',
  playful: 'playful, witty and a little cheeky (but still helpful)',
  concise: 'extremely concise - short, direct answers with no filler',
  teacher: 'patient and explanatory, like a great teacher who uses simple examples',
};
const ACCENTS = [
  ['#ec4899', '#db2777'], ['#f43f5e', '#e11d48'], ['#d946ef', '#c026d3'], ['#fb7185', '#f43f5e'],
];
const MAX_FILE_CHARS = 100000;

let auth, db, user = null;
let settings = { ...DEFAULT_SETTINGS };
let memories = [];     // {id, text}
let files = [];        // {id, name, chunks[], projectId|null}
let projects = [];     // {id, name, instructions}
let chats = [];        // {id, title, messages[], attachments[], projectId|null, updatedAt}
let current = null;    // current chat object
let activeProject = null; // project id the sidebar is focused on
let pending = [];      // files attached to the next message: {name, text}
let streaming = null;  // AbortController while a reply is streaming
let authMode = 'login';

/* ---------- Boot ---------- */
(async function boot() {
  let cfg;
  try { cfg = await (await fetch('/api/config')).json(); }
  catch { return showSetup(['The server is not reachable. Run npm start.']); }

  const missing = [];
  if (!cfg.firebaseReady) missing.push('Firebase web config (FIREBASE_API_KEY, FIREBASE_AUTH_DOMAIN, FIREBASE_PROJECT_ID, FIREBASE_APP_ID)');
  if (!cfg.groqReady) missing.push('GROQ_API_KEY');
  if (missing.length) return showSetup(missing);

  const fbApp = initializeApp(cfg.firebase);
  auth = getAuth(fbApp);
  db = getFirestore(fbApp);
  bindAuthUI();
  onAuthStateChanged(auth, async (u) => {
    user = u;
    if (!u) { show($('app'), false); show($('auth'), true); return; }
    show($('auth'), false);
    await loadUserData();
    show($('app'), true);
    renderAll();
    newChat();
  });
})();

function showSetup(list) {
  $('setup-missing').innerHTML = list.map((m) => `<li>${esc(m)}</li>`).join('');
  show($('setup'), true);
}

/* ---------- Auth UI ---------- */
function bindAuthUI() {
  const err = (m) => { $('auth-error').textContent = m; show($('auth-error'), Boolean(m)); };
  $('google-btn').onclick = async () => {
    err('');
    try { await signInWithPopup(auth, new GoogleAuthProvider()); }
    catch (e) { err(friendlyAuthError(e)); }
  };
  $('auth-form').onsubmit = async (e) => {
    e.preventDefault(); err('');
    const email = $('auth-email').value.trim(), pass = $('auth-pass').value;
    try {
      if (authMode === 'login') await signInWithEmailAndPassword(auth, email, pass);
      else await createUserWithEmailAndPassword(auth, email, pass);
    } catch (e2) { err(friendlyAuthError(e2)); }
  };
  $('auth-switch').onclick = (e) => {
    e.preventDefault();
    authMode = authMode === 'login' ? 'signup' : 'login';
    $('auth-submit').textContent = authMode === 'login' ? 'Log in' : 'Create account';
    $('auth-switch-text').textContent = authMode === 'login' ? 'New here?' : 'Already have an account?';
    $('auth-switch').textContent = authMode === 'login' ? 'Create an account' : 'Log in';
    $('auth-pass').autocomplete = authMode === 'login' ? 'current-password' : 'new-password';
    err('');
  };
  $('auth-reset').onclick = async (e) => {
    e.preventDefault(); err('');
    const email = $('auth-email').value.trim();
    if (!email) return err('Type your email above first, then click "Forgot password?".');
    try { await sendPasswordResetEmail(auth, email); err('Reset link sent - check your inbox.'); }
    catch (e2) { err(friendlyAuthError(e2)); }
  };
  $('logout').onclick = () => { stopVoiceMode(); signOut(auth); };
}

function friendlyAuthError(e) {
  const c = e.code || '';
  if (c.includes('invalid-credential') || c.includes('wrong-password') || c.includes('user-not-found')) return 'Wrong email or password.';
  if (c.includes('email-already-in-use')) return 'That email already has an account. Try logging in.';
  if (c.includes('weak-password')) return 'Password must be at least 6 characters.';
  if (c.includes('invalid-email')) return 'That email address looks wrong.';
  if (c.includes('popup-closed')) return 'Google sign-in was closed before finishing.';
  if (c.includes('too-many-requests')) return 'Too many attempts. Wait a minute and try again.';
  if (c.includes('operation-not-allowed')) return 'This sign-in method is not enabled in Firebase yet.';
  if (c.includes('unauthorized-domain')) return 'This domain is not authorized in Firebase Auth settings.';
  return e.message || 'Something went wrong.';
}

/* ---------- Firestore ---------- */
const col = (name) => collection(db, 'users', user.uid, name);
const docRef = (name, id) => doc(db, 'users', user.uid, name, id);

async function loadUserData() {
  const [s, m, f, c, p] = await Promise.all([
    getDoc(doc(db, 'users', user.uid, 'meta', 'settings')),
    getDocs(query(col('memories'), orderBy('createdAt', 'asc'))),
    getDocs(query(col('files'), orderBy('createdAt', 'asc'))),
    getDocs(query(col('chats'), orderBy('updatedAt', 'desc'))),
    getDocs(query(col('projects'), orderBy('createdAt', 'asc'))),
  ]);
  settings = { ...DEFAULT_SETTINGS, ...(s.exists() ? s.data() : {}) };
  if (!settings.userName && user.displayName) settings.userName = user.displayName.split(' ')[0];
  memories = m.docs.map((d) => ({ id: d.id, text: d.data().text }));
  files = f.docs.map((d) => ({ id: d.id, ...d.data(), projectId: d.data().projectId || null }));
  chats = c.docs.map((d) => ({ id: d.id, ...d.data(), projectId: d.data().projectId || null, attachments: d.data().attachments || [] }));
  projects = p.docs.map((d) => ({ id: d.id, ...d.data() }));
}

async function saveSettings() { await setDoc(doc(db, 'users', user.uid, 'meta', 'settings'), settings); }

async function saveChat(chat) {
  chat.updatedAt = Date.now();
  const data = {
    title: chat.title, messages: chat.messages, updatedAt: chat.updatedAt,
    projectId: chat.projectId || null, attachments: chat.attachments || [],
  };
  if (!chat.id) {
    const ref = await addDoc(col('chats'), data);
    chat.id = ref.id;
    chats.unshift(chat);
  } else {
    await setDoc(docRef('chats', chat.id), data);
    chats = [chat, ...chats.filter((c) => c.id !== chat.id)];
  }
  renderChatList();
}

/* ---------- Rendering ---------- */
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
const projectById = (id) => projects.find((p) => p.id === id);

function applyTheme() {
  const pair = ACCENTS.find((a) => a[0] === settings.accent) || ACCENTS[0];
  document.documentElement.style.setProperty('--pink', pair[0]);
  document.documentElement.style.setProperty('--pink-d', pair[1]);
}

function renderAll() {
  applyTheme();
  const name = settings.palName || 'Pal';
  $('brand-name').textContent = name;
  $('welcome-title').textContent = settings.userName ? `Hi ${settings.userName}, I'm ${name}` : `Hi, I'm ${name}`;
  $('input').placeholder = `Message ${name}...`;
  $('user-name').textContent = settings.userName || user.email || 'You';
  $('user-avatar').textContent = (settings.userName || user.email || 'U')[0].toUpperCase();
  const sugg = [
    'Remember that I study computer science',
    'Help me plan my study week',
    'Explain recursion like I am 12',
    'Always answer me in short bullet points',
  ];
  $('suggestions').innerHTML = sugg.map((s) => `<button class="suggestion">${esc(s)}</button>`).join('');
  $('suggestions').querySelectorAll('button').forEach((b) => (b.onclick = () => { $('input').value = b.textContent; send(); }));
  renderSidebar();
}

function renderSidebar() { renderProjects(); renderChatList(); }

function renderProjects() {
  const inProject = Boolean(activeProject && projectById(activeProject));
  show($('projects-block'), !inProject);
  show($('project-banner'), inProject);
  $('chats-label').textContent = inProject ? 'Project chats' : 'Chats';
  if (inProject) $('proj-name').textContent = '📁 ' + projectById(activeProject).name;
  const list = $('project-list');
  if (!projects.length) { list.innerHTML = '<div class="project-empty">Group chats, files and instructions. Click ＋ to start one.</div>'; return; }
  list.innerHTML = '';
  projects.forEach((p) => {
    const n = chats.filter((c) => c.projectId === p.id).length;
    const el = document.createElement('div');
    el.className = 'project-item';
    el.innerHTML = `<span>📁</span><span class="t">${esc(p.name)}</span><span class="count">${n}</span>`;
    el.onclick = () => enterProject(p.id);
    list.appendChild(el);
  });
}

function renderChatList() {
  const list = $('chat-list');
  const visible = chats.filter((c) => (activeProject ? c.projectId === activeProject : !c.projectId));
  if (!visible.length) { list.innerHTML = '<div class="empty small" style="margin:6px 0">No chats yet</div>'; return; }
  list.innerHTML = '';
  visible.forEach((c) => {
    const el = document.createElement('div');
    el.className = 'chat-item' + (current && current.id === c.id ? ' active' : '');
    el.innerHTML = `<span class="t">${esc(c.title || 'New chat')}</span><button class="del" title="Delete chat" aria-label="Delete chat">🗑</button>`;
    el.onclick = () => openChat(c);
    el.querySelector('.del').onclick = async (ev) => {
      ev.stopPropagation();
      if (!confirm('Delete this chat?')) return;
      await deleteDoc(docRef('chats', c.id));
      chats = chats.filter((x) => x.id !== c.id);
      if (current && current.id === c.id) newChat(); else renderSidebar();
    };
    list.appendChild(el);
  });
}

function setTitle() {
  const p = current && current.projectId ? projectById(current.projectId) : null;
  $('chat-title').textContent = (p ? `📁 ${p.name} · ` : '') + (current ? current.title : 'New chat');
}

function renderMarkdown(text) {
  const html = DOMPurify.sanitize(marked.parse(text, { breaks: true, gfm: true }));
  const wrap = document.createElement('div');
  wrap.innerHTML = html;
  wrap.querySelectorAll('pre').forEach((pre) => {
    const b = document.createElement('button');
    b.className = 'copy-btn'; b.type = 'button'; b.textContent = 'Copy';
    b.onclick = () => { navigator.clipboard.writeText(pre.innerText.replace(/^Copy\n?/, '')); b.textContent = 'Copied'; setTimeout(() => (b.textContent = 'Copy'), 1200); };
    pre.appendChild(b);
  });
  wrap.querySelectorAll('a').forEach((a) => { a.target = '_blank'; a.rel = 'noopener noreferrer'; });
  return wrap.innerHTML;
}

function addActions(bubble, text) {
  const body = bubble.parentElement;
  body.querySelector('.msg-actions')?.remove();
  const bar = document.createElement('div');
  bar.className = 'msg-actions';
  bar.innerHTML = '<button type="button" data-a="speak" title="Read aloud">🔊 Listen</button><button type="button" data-a="copy" title="Copy">⧉ Copy</button>';
  bar.querySelector('[data-a=speak]').onclick = () => { stopSpeaking(); speak(text); };
  bar.querySelector('[data-a=copy]').onclick = (e) => { navigator.clipboard.writeText(text); e.target.textContent = '✓ Copied'; setTimeout(() => (e.target.textContent = '⧉ Copy'), 1200); };
  body.appendChild(bar);
}

function addMessageEl(role, content, fileNames = []) {
  show($('welcome'), false);
  const el = document.createElement('div');
  el.className = 'msg ' + role;
  if (role === 'assistant') {
    el.innerHTML = `<img class="ava" src="/logo.svg" alt=""><div class="abody"><div class="bubble"></div></div>`;
    const bubble = el.querySelector('.bubble');
    if (content) { bubble.innerHTML = renderMarkdown(content); }
    $('messages').appendChild(el);
    if (content) addActions(bubble, content);
    scrollDown();
    return bubble;
  }
  el.innerHTML = `<div class="bubble"></div>`;
  const b = el.querySelector('.bubble');
  b.textContent = content;
  fileNames.forEach((n) => { const c = document.createElement('div'); c.className = 'file-chip'; c.textContent = '📎 ' + n; b.appendChild(c); });
  $('messages').appendChild(el);
  scrollDown();
  return b;
}

function scrollDown() { const m = $('messages'); m.scrollTop = m.scrollHeight; }

/* ---------- Chats & projects navigation ---------- */
function newChat() {
  if (streaming) streaming.abort();
  stopSpeaking();
  current = { id: null, title: 'New chat', messages: [], attachments: [], projectId: activeProject || null };
  pending = []; renderChips();
  setTitle();
  $('messages').querySelectorAll('.msg').forEach((m) => m.remove());
  const p = activeProject ? projectById(activeProject) : null;
  $('welcome-title').textContent = p ? `📁 ${p.name}` : (settings.userName ? `Hi ${settings.userName}, I'm ${settings.palName || 'Pal'}` : `Hi, I'm ${settings.palName || 'Pal'}`);
  show($('welcome'), true);
  closeMenu();
  renderSidebar();
  $('input').focus();
}

function openChat(chat) {
  if (streaming) streaming.abort();
  stopSpeaking();
  current = chat;
  pending = []; renderChips();
  setTitle();
  $('messages').querySelectorAll('.msg').forEach((m) => m.remove());
  show($('welcome'), !chat.messages.length);
  chat.messages.forEach((m) => addMessageEl(m.role, m.content, m.files || []));
  closeMenu();
  renderSidebar();
}

function enterProject(id) { activeProject = id; newChat(); }
$('proj-back').onclick = () => { activeProject = null; newChat(); };
$('proj-edit').onclick = () => { closeMenu(); openModal('project', activeProject); };
$('new-project').onclick = () => { closeMenu(); openModal('project'); };

/* ---------- Prompt building: persona + project + memory + knowledge + attachments ---------- */
const STOP = new Set('the a an and or but of to in on for with is are was were be been it this that i you me my we they he she at as by from do does did can could would should what how why when where who which about into your our their so if not no yes'.split(' '));
const tokens = (s) => (s.toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter((w) => !STOP.has(w));

function knowledgeSources() {
  const pid = current.projectId;
  const lib = files.filter((f) => !f.projectId || f.projectId === pid).map((f) => ({ name: f.name, chunks: f.chunks || [] }));
  const att = (current.attachments || []).map((a) => ({ name: a.name, chunks: a.chunks || [] }));
  return [...lib, ...att];
}

function retrieve(queryText, k = 4) {
  const q = new Set(tokens(queryText));
  if (!q.size) return [];
  const scored = [];
  knowledgeSources().forEach((f) => f.chunks.forEach((chunk) => {
    const t = tokens(chunk);
    let score = 0;
    t.forEach((w) => { if (q.has(w)) score++; });
    if (score > 0) scored.push({ file: f.name, chunk, score: score / Math.sqrt(t.length + 1) });
  }));
  return scored.sort((a, b) => b.score - a.score).slice(0, k);
}

function buildSystemPrompt(userText, fresh) {
  const name = settings.palName || 'Pal';
  const proj = current.projectId ? projectById(current.projectId) : null;
  const parts = [
    `You are ${name}, a personal AI companion inside a web app. Be ${TONES[settings.tone] || TONES.friendly}.`,
    `Reply in ${settings.language || 'English'} unless the user writes in another language. Use Markdown (lists, code blocks) when it helps.`,
    settings.userName ? `The user's name is ${settings.userName}.` : '',
    `The app automatically saves things the user asks you to remember. When they teach you something or ask you to remember it, confirm briefly and naturally. Never claim you cannot remember things. You CAN read files the user attaches - their text is provided below.`,
  ];
  if (settings.instructions.trim()) parts.push(`Standing instructions from the user (always follow):\n${settings.instructions.trim()}`);
  if (proj) parts.push(`This chat belongs to the project "${proj.name}".${proj.instructions ? ' Project instructions (follow them):\n' + proj.instructions : ''}`);
  if (memories.length) parts.push(`What you know about the user:\n${memories.map((m) => '- ' + m.text).join('\n')}`);

  if (fresh.length) {
    const budget = 14000;
    const each = Math.floor(budget / fresh.length);
    parts.push('The user just attached these files. Their content:\n' + fresh.map((f) => `=== ${f.name} ===\n${f.text.slice(0, each)}${f.text.length > each ? '\n[...file continues, more is searchable in later messages...]' : ''}`).join('\n\n'));
  } else {
    let hits = retrieve(userText);
    if (!hits.length && (current.attachments || []).length) {
      const last = current.attachments[current.attachments.length - 1];
      hits = last.chunks.slice(0, 3).map((c) => ({ file: last.name, chunk: c }));
    }
    if (hits.length) parts.push(`Relevant excerpts from the user's files (use them if helpful, mention the file name):\n${hits.map((h) => `[${h.file}] ${h.chunk}`).join('\n---\n')}`);
  }
  return parts.filter(Boolean).join('\n\n');
}

/* ---------- Sending ---------- */
async function send() {
  if (streaming) { streaming.abort(); return; }
  const input = $('input');
  let text = input.value.trim();
  if (!text && !pending.length) return;
  if (!text) text = 'Please read the attached file(s) and give me a short summary.';
  input.value = ''; autosize();
  stopSpeaking();

  const fresh = pending;
  pending = []; renderChips();
  fresh.forEach((f) => current.attachments.push({ name: f.name, chunks: chunkText(f.text) }));
  const fileNames = fresh.map((f) => f.name);

  current.messages.push({ role: 'user', content: text, ...(fileNames.length ? { files: fileNames } : {}) });
  addMessageEl('user', text, fileNames);
  if (current.messages.length === 1) {
    current.title = text.length > 42 ? text.slice(0, 42) + '...' : text;
    setTitle();
  }

  const bubble = addMessageEl('assistant', '');
  bubble.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
  setStreaming(true);
  learnFrom(text);

  const history = current.messages.slice(-20).map((m) => ({ role: m.role, content: m.content }));
  const payload = [{ role: 'system', content: buildSystemPrompt(text, fresh) }, ...history];
  const ctrl = new AbortController();
  streaming = ctrl;
  let full = '', failed = false;
  try {
    const token = await user.getIdToken();
    const res = await fetch('/api/chat', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ messages: payload }),
    });
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      throw new Error(e.error || 'Something went wrong.');
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const d = line.slice(5).trim();
        if (d === '[DONE]') continue;
        try {
          const delta = JSON.parse(d).choices?.[0]?.delta?.content;
          if (delta) { full += delta; bubble.innerHTML = renderMarkdown(full); scrollDown(); }
        } catch { /* partial JSON chunk */ }
      }
    }
  } catch (e) {
    if (e.name !== 'AbortError') {
      failed = true;
      bubble.innerHTML = `<span class="msg-error">${esc(e.message)}</span>`;
      if (!full) { current.messages.pop(); streaming = null; setStreaming(false); voiceStatus(''); return; }
    }
  }
  streaming = null; setStreaming(false);
  if (!full && !failed) bubble.innerHTML = '<span class="muted">(stopped)</span>';
  if (full) {
    current.messages.push({ role: 'assistant', content: full });
    addActions(bubble, full);
    if (voiceMode) speak(full, () => { if (voiceMode) startListening(); });
  }
  try { await saveChat(current); } catch (e) { console.error('Save failed', e); showToast('⚠️ Could not save this chat (file too big?)'); }
}

function setStreaming(on) {
  const b = $('send');
  b.classList.toggle('stop', on);
  b.textContent = on ? '■' : '➤';
  b.setAttribute('aria-label', on ? 'Stop' : 'Send');
}

/* ---------- Teach Pal through chat ---------- */
async function learnFrom(text) {
  if (text.length < 8) return;
  try {
    const token = await user.getIdToken();
    const res = await fetch('/api/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ text, existing: memories.map((m) => m.text) }),
    });
    const { memories: found = [] } = await res.json();
    let added = 0;
    for (const t of found) {
      if (memories.some((m) => m.text.toLowerCase() === t.toLowerCase())) continue;
      const ref = await addDoc(col('memories'), { text: t, createdAt: serverTimestamp() });
      memories.push({ id: ref.id, text: t });
      added++;
    }
    if (added) showToast('🧠 Saved to memory');
  } catch { /* memory is best-effort */ }
}

function showToast(msg) {
  const t = $('memory-toast');
  t.textContent = msg;
  show(t, true);
  clearTimeout(showToast.id);
  showToast.id = setTimeout(() => show(t, false), 2800);
}

/* ---------- Files: reading, chunking, attaching ---------- */
async function extractText(file) {
  if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
    let out = '';
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      out += (await page.getTextContent()).items.map((it) => it.str).join(' ') + '\n';
    }
    return out;
  }
  return file.text();
}

function chunkText(text, size = 900, overlap = 150) {
  const chunks = [];
  for (let i = 0; i < text.length; i += size - overlap) chunks.push(text.slice(i, i + size).trim());
  return chunks.filter((c) => c.length > 30);
}

async function readFileClean(file) {
  if (/^(image|audio|video)\//.test(file.type)) throw new Error('Images, audio and video are not supported yet - use text, code or PDF files.');
  const text = (await extractText(file)).replace(/[ \t]+\n/g, '\n').trim();
  if (text.length < 20) throw new Error('No readable text found in that file (scanned PDFs are not supported).');
  return text.slice(0, MAX_FILE_CHARS);
}

$('attach').onclick = () => $('attach-input').click();
$('attach-input').onchange = async (e) => {
  const list = [...e.target.files];
  e.target.value = '';
  for (const f of list) {
    try {
      if (pending.length >= 3) throw new Error('Max 3 files per message.');
      showToast('Reading ' + f.name + '...');
      pending.push({ name: f.name, text: await readFileClean(f) });
      renderChips();
    } catch (err) { showToast('⚠️ ' + f.name + ': ' + err.message); }
  }
  $('input').focus();
};

function renderChips() {
  const box = $('attach-chips');
  show(box, pending.length > 0);
  box.innerHTML = '';
  pending.forEach((f, i) => {
    const c = document.createElement('span');
    c.className = 'chip';
    c.innerHTML = `<span>📎 ${esc(f.name)}</span><button type="button" aria-label="Remove file">✕</button>`;
    c.querySelector('button').onclick = () => { pending.splice(i, 1); renderChips(); };
    box.appendChild(c);
  });
}

/* ---------- Voice: speak (browser TTS) ---------- */
let voiceMode = false;
let speakToken = 0;

function plainForSpeech(md) {
  return md
    .replace(/```[\s\S]*?```/g, ' (code block skipped) ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' link ')
    .replace(/[#*_>~|]/g, ' ')
    .replace(/^\s*[-+]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function speak(markdown, onDone) {
  if (!('speechSynthesis' in window)) { onDone && onDone(); return; }
  const text = plainForSpeech(markdown);
  if (!text) { onDone && onDone(); return; }
  const parts = text.match(/[^.!?\n]+[.!?]*\s*/g) || [text];
  const chunks = [];
  let cur = '';
  parts.forEach((p) => { if ((cur + p).length > 180) { if (cur) chunks.push(cur); cur = p; } else cur += p; });
  if (cur) chunks.push(cur);
  const my = ++speakToken;
  speechSynthesis.cancel();
  voiceStatus('🔊 Pal is speaking... (tap 🎤 or the button to interrupt)');
  chunks.forEach((c, i) => {
    const u = new SpeechSynthesisUtterance(c);
    u.rate = 1.03;
    const v = pickVoice();
    if (v) { u.voice = v; u.lang = v.lang; }
    u.onend = () => { if (my === speakToken && i === chunks.length - 1) { voiceStatus(''); onDone && onDone(); } };
    u.onerror = () => { if (my === speakToken && i === chunks.length - 1) { voiceStatus(''); } };
    speechSynthesis.speak(u);
  });
}

function pickVoice() {
  const voices = speechSynthesis.getVoices();
  if (!voices.length) return null;
  const want = /^(en)/i;
  return voices.find((v) => want.test(v.lang) && /samantha|google us english|zira|aria|jenny|female/i.test(v.name))
    || voices.find((v) => want.test(v.lang) && v.default)
    || voices.find((v) => want.test(v.lang)) || null;
}
if ('speechSynthesis' in window) speechSynthesis.onvoiceschanged = () => {};

function stopSpeaking() {
  speakToken++;
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  if (!recording) voiceStatus('');
}

function voiceStatus(msg) { const s = $('voice-status'); s.textContent = msg; show(s, Boolean(msg)); }

/* ---------- Voice: listen (mic -> Groq Whisper) ---------- */
let recording = false, mediaRec = null, mediaStream = null, audioCtx = null, vadTimer = null;

async function startListening() {
  if (recording) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) { showToast('⚠️ This browser cannot record audio. Try Chrome.'); stopVoiceMode(); return; }
  stopSpeaking();
  try { mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch { showToast('⚠️ Microphone blocked. Allow it in the address bar.'); stopVoiceMode(); return; }

  const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((m) => MediaRecorder.isTypeSupported(m));
  const chunks = [];
  mediaRec = new MediaRecorder(mediaStream, mime ? { mimeType: mime } : undefined);
  mediaRec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };

  let heard = false, lastVoice = 0;
  const startedAt = Date.now();
  mediaRec.onstop = async () => {
    clearInterval(vadTimer);
    mediaStream.getTracks().forEach((t) => t.stop());
    audioCtx && audioCtx.close().catch(() => {});
    recording = false;
    $('mic').classList.remove('recording');
    const blob = new Blob(chunks, { type: mediaRec.mimeType || 'audio/webm' });
    if (!heard || blob.size < 2000) {
      voiceStatus(voiceMode ? '🎧 Voice chat is on - tap 🎤 and speak' : '');
      if (voiceMode) showToast("I didn't hear anything");
      return;
    }
    voiceStatus('✍️ Understanding you...');
    try {
      const token = await user.getIdToken();
      const res = await fetch('/api/transcribe', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': blob.type }, body: blob });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not transcribe.');
      voiceStatus(voiceMode ? '🎧 Voice chat is on' : '');
      const said = (data.text || '').trim();
      if (said.length < 2) { showToast("Couldn't catch that"); return; }
      $('input').value = ($('input').value ? $('input').value + ' ' : '') + said;
      autosize();
      if (voiceMode) send(); else $('input').focus();
    } catch (e) { voiceStatus(''); showToast('⚠️ ' + e.message); }
  };

  // Voice-activity detection: stop automatically after ~1.5s of silence once the user has spoken
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 1024;
  audioCtx.createMediaStreamSource(mediaStream).connect(analyser);
  const data = new Uint8Array(analyser.fftSize);
  vadTimer = setInterval(() => {
    analyser.getByteTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) { const v = (data[i] - 128) / 128; sum += v * v; }
    const rms = Math.sqrt(sum / data.length);
    const now = Date.now();
    if (rms > 0.035) { heard = true; lastVoice = now; }
    if ((heard && now - lastVoice > 1500) || (!heard && now - startedAt > 8000) || now - startedAt > 60000) stopRecording();
  }, 100);

  mediaRec.start();
  recording = true;
  $('mic').classList.add('recording');
  voiceStatus('🎤 Listening... just talk, I will stop when you pause');
}

function stopRecording() { if (mediaRec && mediaRec.state !== 'inactive') mediaRec.stop(); }

$('mic').onclick = () => {
  if (recording) { stopRecording(); return; }
  if (speakToken && 'speechSynthesis' in window && speechSynthesis.speaking) stopSpeaking();
  startListening();
};

function stopVoiceMode() {
  voiceMode = false;
  $('voice-toggle').classList.remove('on');
  $('voice-toggle').setAttribute('aria-pressed', 'false');
  stopSpeaking();
  if (recording) { mediaRec.onstop = null; clearInterval(vadTimer); stopRecording(); mediaStream && mediaStream.getTracks().forEach((t) => t.stop()); recording = false; $('mic').classList.remove('recording'); }
  voiceStatus('');
}

$('voice-toggle').onclick = () => {
  if (voiceMode) { stopVoiceMode(); return; }
  voiceMode = true;
  $('voice-toggle').classList.add('on');
  $('voice-toggle').setAttribute('aria-pressed', 'true');
  voiceStatus('🎧 Voice chat is on');
  startListening();
};

/* ---------- Composer ---------- */
function autosize() { const i = $('input'); i.style.height = 'auto'; i.style.height = Math.min(i.scrollHeight, 180) + 'px'; }
$('input').addEventListener('input', autosize);
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
});
$('composer').addEventListener('submit', (e) => { e.preventDefault(); send(); });
$('new-chat').onclick = newChat;

/* ---------- Mobile menu ---------- */
const closeMenu = () => $('app').classList.remove('menu-open');
$('menu-btn').onclick = () => $('app').classList.add('menu-open');
$('backdrop').onclick = closeMenu;

/* ---------- Modals ---------- */
document.querySelectorAll('[data-open]').forEach((b) => (b.onclick = () => { closeMenu(); openModal(b.dataset.open); }));
$('modal-close').onclick = closeModal;
$('modal').addEventListener('click', (e) => { if (e.target === $('modal')) closeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });
function closeModal() { show($('modal'), false); }

/* Reusable file manager (global knowledge + project files) */
function fileManagerHTML(list, status) {
  return `
    <input id="k-file" type="file" accept=".txt,.md,.pdf,.csv,.json,.js,.py,.html,.css,text/plain,application/pdf" hidden>
    <button id="k-pick" class="btn btn-outline" type="button">Upload a file</button>
    ${status ? `<div class="muted small">${esc(status)}</div>` : ''}
    <div class="list">${list.length ? list.map((f) => `<div class="list-item"><span class="grow">📄 ${esc(f.name)} <span class="muted small">(${f.chunks.length} parts)</span></span><button class="btn btn-danger btn-sm" data-delfile="${f.id}" type="button">Remove</button></div>`).join('') : '<div class="empty">No files yet.</div>'}</div>`;
}
function bindFileManager(body, projectId, redraw) {
  $('k-pick').onclick = () => $('k-file').click();
  $('k-file').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    redraw('Reading ' + f.name + '...');
    try {
      const text = await readFileClean(f);
      const chunks = chunkText(text);
      const ref = await addDoc(col('files'), { name: f.name, chunks, projectId: projectId || null, createdAt: serverTimestamp() });
      files.push({ id: ref.id, name: f.name, chunks, projectId: projectId || null });
      redraw('Added ' + f.name);
    } catch (err) { redraw('Could not add file: ' + err.message); }
  };
  body.querySelectorAll('[data-delfile]').forEach((b) => (b.onclick = async () => {
    await deleteDoc(docRef('files', b.dataset.delfile));
    files = files.filter((x) => x.id !== b.dataset.delfile);
    redraw();
  }));
}

function openModal(kind, arg) {
  const body = $('modal-body');
  show($('modal'), true);

  if (kind === 'settings') {
    $('modal-title').textContent = 'Customize Pal';
    body.innerHTML = `
      <div><label for="s-pal">Pal's name</label><input id="s-pal" type="text" maxlength="24" value="${esc(settings.palName)}"></div>
      <div><label for="s-user">What should Pal call you?</label><input id="s-user" type="text" maxlength="30" value="${esc(settings.userName)}"></div>
      <div><label for="s-tone">Personality</label>
        <select id="s-tone">${Object.keys(TONES).map((t) => `<option value="${t}" ${settings.tone === t ? 'selected' : ''}>${t[0].toUpperCase() + t.slice(1)}</option>`).join('')}</select></div>
      <div><label for="s-lang">Reply language</label><input id="s-lang" type="text" maxlength="30" value="${esc(settings.language)}"></div>
      <div><label for="s-inst">Your own instructions for Pal</label>
        <textarea id="s-inst" class="field" rows="4" maxlength="1200" placeholder="e.g. Keep answers short. Explain code with comments. Call me boss.">${esc(settings.instructions)}</textarea></div>
      <div><label>Accent colour</label><div class="swatches">${ACCENTS.map((a) => `<button type="button" class="swatch ${settings.accent === a[0] ? 'on' : ''}" data-c="${a[0]}" style="background:${a[0]}" aria-label="Accent ${a[0]}"></button>`).join('')}</div></div>
      <button id="s-save" class="btn btn-primary">Save</button>`;
    let accent = settings.accent;
    body.querySelectorAll('.swatch').forEach((s) => (s.onclick = () => {
      accent = s.dataset.c;
      body.querySelectorAll('.swatch').forEach((x) => x.classList.toggle('on', x === s));
    }));
    $('s-save').onclick = async () => {
      settings = {
        palName: $('s-pal').value.trim() || 'Pal', userName: $('s-user').value.trim(), tone: $('s-tone').value,
        language: $('s-lang').value.trim() || 'English', instructions: $('s-inst').value, accent,
      };
      await saveSettings(); renderAll(); closeModal();
    };
  }

  if (kind === 'memory') {
    $('modal-title').textContent = 'What Pal knows about you';
    const draw = () => {
      body.innerHTML = `
        <p class="muted small" style="margin:0">Pal learns these from your chats (try “remember that…”). Edit or delete anything you like.</p>
        <div class="row"><input id="m-new" type="text" placeholder="Teach Pal something..." maxlength="200"><button id="m-add" class="btn btn-primary btn-sm">Add</button></div>
        <div class="list">${memories.length ? memories.map((m) => `<div class="list-item"><span class="grow">${esc(m.text)}</span><button class="btn btn-danger btn-sm" data-del="${m.id}">Delete</button></div>`).join('') : '<div class="empty">Nothing yet. Chat with Pal and it will start learning.</div>'}</div>
        ${memories.length ? '<button id="m-clear" class="btn btn-danger btn-sm">Forget everything</button>' : ''}`;
      $('m-add').onclick = async () => {
        const t = $('m-new').value.trim(); if (!t) return;
        const ref = await addDoc(col('memories'), { text: t, createdAt: serverTimestamp() });
        memories.push({ id: ref.id, text: t }); draw();
      };
      $('m-new').onkeydown = (e) => { if (e.key === 'Enter') $('m-add').click(); };
      body.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => {
        await deleteDoc(docRef('memories', b.dataset.del));
        memories = memories.filter((m) => m.id !== b.dataset.del); draw();
      }));
      const clear = $('m-clear');
      if (clear) clear.onclick = async () => {
        if (!confirm('Delete all memories?')) return;
        await Promise.all(memories.map((m) => deleteDoc(docRef('memories', m.id))));
        memories = []; draw();
      };
    };
    draw();
  }

  if (kind === 'knowledge') {
    $('modal-title').textContent = 'Knowledge files';
    const draw = (status = '') => {
      const lib = files.filter((f) => !f.projectId);
      body.innerHTML = `<p class="muted small" style="margin:0">Files here are available in <b>every</b> chat. Pal searches them when answering. To use a file in just one chat, attach it with 📎 in the message box; for a group of chats, put it in a Project.</p>` + fileManagerHTML(lib, status);
      bindFileManager(body, null, draw);
    };
    draw();
  }

  if (kind === 'project') {
    let pid = arg || null;
    const draw = (status = '') => {
      const p = pid ? projectById(pid) : null;
      $('modal-title').textContent = p ? 'Project settings' : 'New project';
      body.innerHTML = `
        <div><label for="p-name">Project name</label><input id="p-name" type="text" maxlength="40" placeholder="e.g. Final year thesis" value="${esc(p ? p.name : '')}"></div>
        <div><label for="p-inst">Project instructions <span class="muted small">(Pal follows these in every chat inside this project)</span></label>
          <textarea id="p-inst" class="field" rows="4" maxlength="2000" placeholder="e.g. You are my thesis supervisor. Be strict about references. Use APA style.">${esc(p ? p.instructions || '' : '')}</textarea></div>
        <div class="row" style="gap:10px"><button id="p-save" class="btn btn-primary" type="button">${p ? 'Save changes' : 'Create project'}</button>${p ? '<button id="p-del" class="btn btn-danger" type="button">Delete project</button>' : ''}</div>
        ${p ? `<hr style="border:0;border-top:1px solid var(--line);width:100%"><div><label>Project files</label><p class="muted small" style="margin:0 0 8px">Pal can read these in every chat of this project.</p></div>${fileManagerHTML(files.filter((f) => f.projectId === pid), status)}` : '<p class="muted small" style="margin:0">After creating the project you can add files to it.</p>'}`;
      $('p-save').onclick = async () => {
        const name = $('p-name').value.trim();
        if (!name) { $('p-name').focus(); return; }
        const data = { name, instructions: $('p-inst').value.trim() };
        if (pid) {
          await setDoc(docRef('projects', pid), { ...data, createdAt: p.createdAt || serverTimestamp() }, { merge: true });
          Object.assign(p, data);
          renderSidebar(); setTitle(); closeModal();
        } else {
          const ref = await addDoc(col('projects'), { ...data, createdAt: serverTimestamp() });
          projects.push({ id: ref.id, ...data });
          pid = ref.id;
          enterProject(pid);
          draw('Project created - add files below if you like.');
        }
      };
      if (p) {
        bindFileManager(body, pid, draw);
        $('p-del').onclick = async () => {
          const myChats = chats.filter((c) => c.projectId === pid);
          const myFiles = files.filter((f) => f.projectId === pid);
          if (!confirm(`Delete "${p.name}" with its ${myChats.length} chat(s) and ${myFiles.length} file(s)? This cannot be undone.`)) return;
          await Promise.all([
            ...myChats.map((c) => deleteDoc(docRef('chats', c.id))),
            ...myFiles.map((f) => deleteDoc(docRef('files', f.id))),
            deleteDoc(docRef('projects', pid)),
          ]);
          chats = chats.filter((c) => c.projectId !== pid);
          files = files.filter((f) => f.projectId !== pid);
          projects = projects.filter((x) => x.id !== pid);
          activeProject = null; closeModal(); newChat();
        };
      }
    };
    draw();
  }
}
