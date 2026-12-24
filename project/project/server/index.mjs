// Serveur unique : sert le site (dossier dist/) + l'API de l'assistant IA, réservée aux élèves connectés.
import http from 'node:http';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const env = {};
if (existsSync('.env')) {
  for (const line of readFileSync('.env', 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const get = (k, d = '') => process.env[k] || env[k] || d;
let KEY = get('ANTHROPIC_API_KEY');
let GKEY = get('GEMINI_API_KEY');
// Tolérance : une clé collée au mauvais endroit est reconnue à son préfixe (Anthropic = sk-ant-..., Google = AQ.… ou AIza…).
if (KEY && !KEY.startsWith('sk-ant-')) { if (!GKEY) GKEY = KEY; KEY = ''; }
if (GKEY.startsWith('sk-ant-')) { if (!KEY) KEY = GKEY; GKEY = ''; }
// Deux modèles : un rapide pour les questions, un plus solide pour les exercices joints (photo, PDF, texte).
const MODEL = get('ANTHROPIC_MODEL', 'claude-haiku-5-5');
const MODEL_FILES = get('ANTHROPIC_MODEL_FILES', 'claude-sonnet-5-5');
const GMODEL = get('GEMINI_MODEL', 'gemini-flash-lite-latest');
const GMODEL_FILES = get('GEMINI_MODEL_FILES', 'gemini-flash-latest');
// Fournisseur IA : Anthropic (payant) ou Gemini (offre gratuite de Google AI Studio). AI_PROVIDER=gemini|anthropic force le choix.
const PROVIDER = get('AI_PROVIDER') || (KEY ? 'anthropic' : GKEY ? 'gemini' : '');
const READY = PROVIDER === 'gemini' ? Boolean(GKEY) : Boolean(KEY);
const SB_URL = get('VITE_SUPABASE_URL').replace(/\/$/, '');
const SB_KEY = get('VITE_SUPABASE_ANON_KEY');
const LIMIT = Number(get('AI_LIMIT_PER_HOUR', '30'));
const PORT = Number(get('PORT', '8787'));
const DIST = fileURLToPath(new URL('../dist/', import.meta.url));
const SYSTEM = "Tu es l'assistant pédagogique d'un lycée sénégalais (programme officiel, classes de Seconde, Première et Terminale, séries S1 et S2). Réponds en français, avec clarté et bienveillance. Pour un support de cours : titres précédés de # et ##, objectifs, cours détaillé, exemples résolus, exercices d'application, résumé « À retenir ». Pour un exercice joint : corrige en détaillant chaque étape et explique les erreurs fréquentes. Pour un sujet ou un corrigé : donne un barème. FORMULES : écris toujours les formules en LaTeX entre $...$ (ou $$...$$ pour une ligne seule), avec des accolades pour les indices et exposants (ex. $x^{2}$, $u_{n+1}$, $\\frac{a}{b}$). CHIMIE : utilise \\ce{} ; exemples : $\\ce{C4H10}$, $\\ce{CH4 + 2O2 -> CO2 + 2H2O}$, formule générale $\\ce{C_{n}H_{2n+2}}$, formule semi-développée $\\ce{CH3-CH(CH3)-CH3}$. N'utilise JAMAIS de schémas en caractères ASCII ni de blocs de code pour dessiner des molécules ; décris-les avec \\ce{}. Unités : $12\\ \\text{g/mol}$. Utilise du Markdown (titres #, listes, tableaux). Si tu n'es pas sûr d'un point, dis-le.";
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.pdf': 'application/pdf', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

// Convertit un message (format Anthropic) vers le format Gemini.
const toGemini = (m) => ({
  role: m.role === 'assistant' ? 'model' : 'user',
  parts: typeof m.content === 'string' ? [{ text: m.content }] : (m.content || []).map((b) => (b.type === 'text' ? { text: b.text } : { inlineData: { mimeType: b.source.media_type, data: b.source.data } })),
});

const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

// Vérifie la session Supabase de l'élève (évite qu'un inconnu utilise votre clé IA).
// La vérification est gardée 5 minutes en mémoire pour ne pas la refaire à chaque message.
const sessions = new Map();
async function userId(req) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token || !SB_URL) return null;
  const known = sessions.get(token);
  if (known && known.until > Date.now()) return known.id;
  const user = await authUser(req);
  if (!user) return null;
  if (sessions.size > 1000) sessions.clear();
  sessions.set(token, { id: user.id, until: Date.now() + 300e3 });
  return user.id;
}
const hits = new Map();
function allowed(id) {
  const now = Date.now(); const list = (hits.get(id) || []).filter((t) => now - t < 3600e3);
  if (list.length >= LIMIT) return false;
  list.push(now); hits.set(id, list); return true;
}

// Mode local : sert les PDF du dossier ressources/ (utile avant la mise en place de Supabase Storage).
const RES_DIR = fileURLToPath(new URL('../ressources/', import.meta.url));
function serveLocalPdf(req, res) {
  const name = decodeURIComponent((req.url || '').split('?')[0].replace(/^\/ressources\//, ''));
  const file = join(RES_DIR, name);
  if (!/^[a-z0-9\-]+\.pdf$/i.test(name) || !file.startsWith(RES_DIR) || !existsSync(file)) return send(res, 404, { error: 'Document introuvable' });
  res.writeHead(200, { 'content-type': 'application/pdf', 'cache-control': 'no-cache' });
  if (req.method === 'HEAD') return res.end();
  createReadStream(file).pipe(res);
}

function serveStatic(req, res) {
  if (!existsSync(DIST)) return send(res, 404, { error: 'Site non compilé : lance « npm run build ».' });
  const rel = normalize(decodeURIComponent((req.url || '/').split('?')[0])).replace(/^([/\\]*\.\.)+/, '');
  let file = join(DIST, rel);
  if (/^[/\\]professeur[/\\]?$/.test(rel)) file = join(DIST, 'professeur.html');
  if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
  const immutable = /[/\\]assets[/\\]/.test(file);
  res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache' });
  createReadStream(file).pipe(res);
}


// ---------- Espace professeur ----------
// Réservé aux comptes dont l'identifiant figure dans TEACHER_IDS ; l'écriture passe par la clé service_role (jamais dans le navigateur).
const SERVICE_KEY = get('SUPABASE_SERVICE_ROLE_KEY');
const TEACHER_IDS = get('TEACHER_IDS').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
let sbAdmin = null;
async function admin() {
  if (!sbAdmin && SB_URL && SERVICE_KEY) {
    const { createClient } = await import('@supabase/supabase-js');
    sbAdmin = createClient(SB_URL, SERVICE_KEY, { auth: { persistSession: false } });
  }
  return sbAdmin;
}
async function authUser(req) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token || !SB_URL) return null;
  try {
    const r = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: SB_KEY, authorization: `Bearer ${token}` } });
    if (!r.ok) return null;
    const u = await r.json();
    return { id: u.id, email: u.email || '' };
  } catch { return null; }
}
async function readJson(req) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 1e6) throw new Error('Requête trop volumineuse'); chunks.push(c); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}
const ID_RE = /^[a-z0-9-]{3,160}$/;
const PATH_RE = /^[a-z0-9-]{3,160}\.pdf$/;

async function teacherApi(req, res) {
  const user = await authUser(req);
  if (!user) return send(res, 401, { error: 'Connecte-toi.' });
  const teacher = TEACHER_IDS.includes(user.id.toLowerCase());
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/teacher/me') return send(res, 200, { teacher, id: user.id, email: user.email, configured: Boolean(SERVICE_KEY) });
  if (!teacher) return send(res, 403, { error: 'Accès réservé aux professeurs.' });
  const sb = await admin();
  if (!sb) return send(res, 503, { error: 'SUPABASE_SERVICE_ROLE_KEY manquante sur le serveur.' });
  try {
    if (req.method === 'POST' && url.pathname === '/api/teacher/sign-upload') {
      const { path } = await readJson(req);
      if (!PATH_RE.test(path || '')) return send(res, 400, { error: 'Nom de fichier invalide.' });
      const { data, error } = await sb.storage.from('ressources').createSignedUploadUrl(path, { upsert: true });
      if (error) return send(res, 500, { error: error.message });
      return send(res, 200, { path, token: data.token });
    }
    if (req.method === 'POST' && url.pathname === '/api/teacher/documents') {
      const { items } = await readJson(req);
      if (!Array.isArray(items) || !items.length || items.length > 10) return send(res, 400, { error: 'Requête invalide.' });
      const rows = [];
      for (const i of items) {
        if (!ID_RE.test(i.id || '') || !PATH_RE.test(i.path || '')) return send(res, 400, { error: 'Identifiant invalide.' });
        rows.push({ id: i.id, path: i.path, title: String(i.title || '').slice(0, 160), kind: String(i.kind || '').slice(0, 40), uploaded_by: user.id, uploaded_by_email: user.email });
      }
      const { error } = await sb.from('documents').upsert(rows);
      if (error) return send(res, 500, { error: error.message });
      return send(res, 200, { ok: true });
    }
    if (req.method === 'DELETE' && url.pathname === '/api/teacher/documents') {
      const id = url.searchParams.get('id') || '';
      if (!ID_RE.test(id)) return send(res, 400, { error: 'Identifiant invalide.' });
      const { data: row } = await sb.from('documents').select('path').eq('id', id).maybeSingle();
      const { error } = await sb.from('documents').delete().eq('id', id);
      if (error) return send(res, 500, { error: error.message });
      if (row?.path) {
        const { count } = await sb.from('documents').select('id', { count: 'exact', head: true }).eq('path', row.path);
        if (!count) await sb.storage.from('ressources').remove([row.path]);
      }
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/teacher/chapters') {
      const { class_id, subject_id, title } = await readJson(req);
      if (!/^[a-z0-9-]{2,60}$/.test(class_id || '') || !/^[a-z0-9-]{2,60}$/.test(subject_id || '')) return send(res, 400, { error: 'Classe ou matière invalide.' });
      const t = String(title || '').trim();
      if (t.length < 3 || t.length > 140) return send(res, 400, { error: 'Le titre doit faire entre 3 et 140 caractères.' });
      const { data } = await sb.from('custom_chapters').select('n').eq('class_id', class_id).eq('subject_id', subject_id).order('n', { ascending: false }).limit(1);
      const n = Math.max(100, data?.[0]?.n ?? 100) + 1;
      const { error } = await sb.from('custom_chapters').insert({ class_id, subject_id, n, title: t });
      if (error) return send(res, 500, { error: error.message });
      return send(res, 200, { ok: true, n });
    }
    return send(res, 404, { error: 'Introuvable' });
  } catch (e) { return send(res, 500, { error: String(e.message || e) }); }
}

// ---------- Assistant IA : réponse envoyée au fur et à mesure qu'elle est rédigée ----------
const SLOW_DOWN = 'Limite de l’IA atteinte pour le moment : réessaie dans une minute.';

function callAI(list, withFiles, signal) {
  if (PROVIDER === 'gemini') {
    const call = (model) => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': GKEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: list.map(toGemini),
        // Réflexion réduite sur le modèle « flash » : c'est elle qui retarde le début de la réponse.
        generationConfig: { maxOutputTokens: 8000, ...(model === 'gemini-flash-latest' && { thinkingConfig: { thinkingLevel: 'low' } }) },
      }),
    });
    const model = withFiles ? GMODEL_FILES : GMODEL;
    // Modèle principal saturé : on se rabat sur le modèle rapide.
    return call(model).then((r) => ([429, 503].includes(r.status) && model !== GMODEL ? call(GMODEL) : r));
  }
  const model = withFiles ? MODEL_FILES : MODEL;
  return fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', signal,
    headers: { 'content-type': 'application/json', 'x-api-key': KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model, max_tokens: 8000, system: SYSTEM, messages: list, stream: true,
      ...(/-5-5$/.test(model) && { output_config: { effort: 'low' } }),
      ...(model === 'claude-haiku-5-5' && { thinking: { type: 'disabled' } }),
    }),
  });
}

// Lit le flux du fournisseur (format « server-sent events ») et rend les événements un par un.
async function* events(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) if (line.startsWith('data:')) yield JSON.parse(line.slice(5));
  }
}

// Extrait le texte d'un événement, et signale la fin de la réponse.
function readEvent(e) {
  if (PROVIDER === 'gemini') {
    if (e.error) throw new Error(e.error.message);
    const c = e.candidates?.[0];
    return { text: (c?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join(''), end: c?.finishReason };
  }
  if (e.type === 'error') throw new Error(e.error?.message);
  return { text: e.delta?.type === 'text_delta' ? e.delta.text : '', end: e.delta?.stop_reason };
}

async function assistantApi(req, res, list) {
  const abort = new AbortController();
  res.on('close', () => abort.abort()); // l'élève a quitté la page : on arrête de générer
  const withFiles = Array.isArray(list.at(-1)?.content) && list.at(-1).content.some((b) => b.type !== 'text' || b.text.startsWith('Fichier «'));
  const r = await callAI(list, withFiles, AbortSignal.any([abort.signal, AbortSignal.timeout(180e3)]));
  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    return send(res, r.status === 429 ? 429 : 502, { error: r.status === 429 ? SLOW_DOWN : data?.error?.message || 'Erreur du service IA.' });
  }
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
  res.flushHeaders();
  try {
    let written = false; let end = '';
    for await (const e of events(r.body)) {
      const part = readEvent(e);
      if (part.text) { res.write(part.text); written = true; }
      if (part.end) end = part.end;
    }
    if (!end) throw new Error('Flux interrompu');
    if (!written) res.write('Je n’ai pas pu répondre à cette demande. Reformule-la.');
    else if (end === 'MAX_TOKENS' || end === 'max_tokens') res.write('\n\n*Réponse coupée car trop longue : écris « continue » pour avoir la suite.*');
    res.end();
  } catch (e) {
    console.error('Assistant :', e.message);
    res.destroy(); // coupe la connexion pour que le navigateur sache que la réponse est incomplète
  }
}

http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/api/health') return send(res, 200, { ok: true, ai: READY, provider: PROVIDER });
  if ((req.url || '').startsWith('/api/teacher/')) return teacherApi(req, res);
  if (req.url === '/api/assistant') {
    if (req.method !== 'POST') return send(res, 405, { error: 'Méthode non autorisée' });
    if (!READY) return send(res, 503, { error: 'Aucune clé IA : colle ta clé après GEMINI_API_KEY= (gratuit) ou ANTHROPIC_API_KEY= dans le fichier .env, enregistre, puis relance LANCER.bat.' });
    const id = await userId(req);
    if (!id) return send(res, 401, { error: 'Connecte-toi pour utiliser l’assistant.' });
    if (!allowed(id)) return send(res, 429, { error: `Limite atteinte (${LIMIT} demandes par heure). Réessaie plus tard.` });
    try {
      const chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > 25e6) return send(res, 413, { error: 'Fichier trop volumineux.' }); chunks.push(c); }
      const { messages } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      return await assistantApi(req, res, (messages || []).slice(-12));
    } catch (e) { return res.headersSent ? res.destroy() : send(res, 500, { error: String(e) }); }
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && (req.url || '').startsWith('/ressources/')) return serveLocalPdf(req, res);
  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res);
  send(res, 404, { error: 'Introuvable' });
}).listen(PORT, () => console.log(`Serveur prêt : http://localhost:${PORT} ${READY ? `(IA : ${PROVIDER})` : '(CLÉ IA MANQUANTE)'}`));
