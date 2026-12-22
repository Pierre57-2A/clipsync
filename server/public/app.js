import { authToken, encKey, accountId, encryptText, encryptBytes, decryptText, decryptBytes } from '/crypto.js';
import * as db from '/db.js';

const $ = (s) => document.querySelector(s);

// --- Réglages du comportement ----------------------------------------------

const CFG_KEY = 'clipsync.config';
const DEVS_KEY = 'clipsync.appareils';

// 7 jours glissants : chaque élément part 7 jours après son arrivée. Le relais
// garde les fichiers aussi longtemps, pour qu'une image de la veille s'ouvre.
const DAY = 24 * 60 * 60 * 1000;
const KEEP_MS = 7 * DAY;

// Place que l'historique s'autorise sur l'appareil. Au-delà, les octets des
// éléments les plus anciens sont libérés : la fiche reste, le fichier redevient
// téléchargeable depuis le relais tant qu'il y est.
const BLOB_CAP = 300 * 1024 * 1024;

// Une image se pré-charge pour afficher sa vignette ; au-delà de cette taille
// on attend que l'utilisateur la demande.
const AUTO_IMG_MAX = 12 * 1024 * 1024;

const MAX_FILE = 100 * 1024 * 1024;
const SWIPE_TRIGGER = 88;

// Le client Windows envoie parfois la même copie 2 à 5 fois en une seconde :
// le même contenu, du même appareil, dans cette fenêtre, compte pour un seul
// élément (« 3 fois »).
const DUP_WINDOW = 15_000;

// --- Configuration : une phrase, un appareil --------------------------------

const rand = (n) => Math.random().toString(36).slice(2, 2 + n);
const uid = () => Date.now().toString(36) + '-' + rand(6);

function detectDeviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  // iPadOS se déclare « Macintosh » : seul le tactile le trahit.
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android' : 'Tablette Android';
  if (/Macintosh|Mac OS X/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'PC Windows';
  if (/CrOS/.test(ua)) return 'Chromebook';
  if (/Linux|X11/.test(ua)) return 'Linux';
  return 'Navigateur';
}

function detectPlatform() {
  const n = detectDeviceName();
  if (n === 'iPhone' || n === 'iPad') return 'ios';
  if (n.startsWith('Android') || n === 'Tablette Android') return 'android';
  if (n === 'Mac') return 'mac';
  if (n === 'PC Windows') return 'windows';
  return 'web';
}

const freshConfig = (phrase = '') => ({ phrase, deviceId: 'web-' + rand(10), deviceName: detectDeviceName(), hidden: [] });

// Passage à la v2 : les environnements disparaissent. On garde l'actif (c'est
// lui qui parle aux PC), avec son identifiant d'appareil pour que les autres le
// reconnaissent ; les autres et leur historique sont effacés.
function loadConfig() {
  let cfg = null;
  try { cfg = JSON.parse(localStorage.getItem(CFG_KEY)); } catch {}
  if (cfg && cfg.deviceId) {
    if (!Array.isArray(cfg.hidden)) cfg.hidden = [];
    return { cfg, keepEnvId: null };
  }

  let envs = [];
  try { envs = JSON.parse(localStorage.getItem('clipsync.envs')) || []; } catch {}
  if (!Array.isArray(envs)) envs = [];
  envs = envs.filter((e) => e && e.id);
  const activeId = localStorage.getItem('clipsync.env');
  const keep = envs.find((e) => e.id === activeId && e.phrase) ?? envs.find((e) => e.phrase) ?? envs[0] ?? null;

  if (keep) {
    cfg = {
      phrase: keep.phrase || '',
      deviceId: keep.deviceId || freshConfig().deviceId,
      deviceName: keep.deviceName || detectDeviceName(),
      hidden: Array.isArray(keep.hidden) ? keep.hidden : [],
    };
  } else {
    // Config d'avant les environnements.
    let old = null;
    try { old = JSON.parse(localStorage.getItem('clipsync.cfg')); } catch {}
    cfg = freshConfig(old?.phrase || '');
    if (old?.deviceId) cfg.deviceId = old.deviceId;
    if (old?.deviceName) cfg.deviceName = old.deviceName;
  }
  localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
  for (const k of ['clipsync.envs', 'clipsync.env', 'clipsync.cfg', 'clipsync.hist']) localStorage.removeItem(k);

  return { cfg, keepEnvId: keep?.id ?? null };
}

const { cfg, keepEnvId } = loadConfig();
if (keepEnvId) db.keepOnlyEnv(keepEnvId);
const saveCfg = () => localStorage.setItem(CFG_KEY, JSON.stringify(cfg));

// --- État -------------------------------------------------------------------

let entries = [];
// Les appareils connus la dernière fois, pour que les onglets soient là dès
// l'ouverture, avant la réponse du relais.
let deviceList = lireAppareils();
let onglet = null; // l'appareil affiché, null = tous : c'est aussi la cible d'un envoi
let query = '';
let lien = 'attente'; // 'attente' | 'ok' | 'coupe'
let envoiEnCours = false;
let file = Promise.resolve(); // les messages du relais, traités dans l'ordre
let ws = null;
let key = null, token = null, acct = null;
let generation = 0; // invalide les sockets d'une phrase qu'on vient de changer

const wsURL = (location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host + '/ws';
const httpBase = location.origin;

function lireAppareils() {
  try {
    const l = JSON.parse(localStorage.getItem(DEVS_KEY));
    return Array.isArray(l) ? l.filter((d) => d?.deviceId).map((d) => ({ ...d, online: false })) : [];
  } catch { return []; }
}

// --- Petits utilitaires -----------------------------------------------------

const ICONS = {
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.2-3.2"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  ok: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="3"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  down: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>',
  open: '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  image: '<rect width="18" height="18" x="3" y="3" rx="3"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
};
const icon = (n, s = 22, w = 2) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[n]}</svg>`;

function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  // Une boîte de dialogue ouverte vit dans le « top layer » : un toast resté
  // dans le body passerait dessous. On le déplace dans la boîte active.
  const dlg = document.querySelector('dialog[open]');
  (dlg ?? document.body).appendChild(t);
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

const hhmm = (ts) => new Date(ts).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

function fmtSize(n) {
  if (n == null) return '';
  if (n < 1024) return n + ' o';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' Ko';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1).replace('.', ',') + ' Mo';
  return (n / 1024 / 1024 / 1024).toFixed(2).replace('.', ',') + ' Go';
}

// « part demain », « part dans 5 h »…
function fmtLeft(ms) {
  const h = ms / 3_600_000;
  if (h < 1) return `part dans ${Math.max(1, Math.round(ms / 60_000))} min`;
  if (h < 24) return `part dans ${Math.max(1, Math.floor(h))} h`;
  const d = Math.round(h / 24);
  return d === 1 ? 'part demain' : `part dans ${d} j`;
}

function dayLabel(ts) {
  const today = new Date(new Date().toDateString());
  const diff = Math.round((today - new Date(new Date(ts).toDateString())) / DAY);
  if (diff === 0) return 'Aujourd’hui';
  if (diff === 1) return 'Hier';
  const s = new Date(ts).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric' });
  return s[0].toUpperCase() + s.slice(1);
}

const MIMES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  heic: 'image/heic', heif: 'image/heif', avif: 'image/avif', bmp: 'image/bmp', svg: 'image/svg+xml',
  pdf: 'application/pdf', zip: 'application/zip', mp4: 'video/mp4', mov: 'video/quicktime',
  mp3: 'audio/mpeg', txt: 'text/plain', csv: 'text/csv',
};
function guessMime(name = '') {
  const ext = String(name).split('.').pop()?.toLowerCase();
  return MIMES[ext] ?? '';
}

const isLink = (t) => /^https?:\/\/\S+$/i.test(String(t).trim());

// --- Connexion --------------------------------------------------------------

async function ensureKeys() {
  token = await authToken(cfg.phrase);
  key = await encKey(cfg.phrase);
  acct = await accountId(cfg.phrase);
}

async function connect() {
  const mine = ++generation;
  try { ws?.close(); } catch {}
  ws = null;

  if (!cfg.phrase) return;

  await ensureKeys();
  if (mine !== generation) return;

  const sock = new WebSocket(wsURL);
  ws = sock;
  sock.onopen = () => {
    if (mine !== generation) { try { sock.close(); } catch {} return; }
    sock.send(JSON.stringify({
      type: 'hello', accountId: acct, token,
      deviceId: cfg.deviceId, deviceName: cfg.deviceName, platform: detectPlatform(),
      // On accepte de recevoir ce qui est arrivé pendant qu'on était fermé.
      caps: ['queue'],
    }));
    lien = 'ok';
    renderHead();
  };
  sock.onmessage = (e) => {
    if (mine !== generation) return;
    // Un message à la fois : deux copies arrivées dans la même milliseconde
    // doivent se voir l'une l'autre pour être regroupées.
    file = file.then(() => handle(JSON.parse(e.data))).catch(() => {});
  };
  sock.onclose = () => {
    if (mine !== generation) return;
    // Une coupure se répare presque toujours au premier essai (iPhone qui se
    // réveille) : on n'annonce la panne que si cet essai échoue aussi.
    lien = lien === 'ok' ? 'attente' : 'coupe';
    renderHead();
    setTimeout(() => { if (mine === generation) connect(); }, 3000);
  };
  sock.onerror = () => {};
}

setInterval(() => { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'heartbeat' })); }, 30000);

function wsSend(msg) {
  if (ws && ws.readyState === 1) { ws.send(JSON.stringify(msg)); return true; }
  return false;
}

async function handle(msg) {
  switch (msg.type) {
    case 'welcome':
    case 'devices':
      deviceList = msg.devices || [];
      localStorage.setItem(DEVS_KEY, JSON.stringify(deviceList));
      renderHead();
      renderDevices();
      break;
    case 'clip': await onClip(msg); break;
    case 'sent': break;
    case 'applied': toast(`Prêt à coller sur ${msg.by?.name || 'le PC'}`); break;
    case 'removed': toast('Cet appareil a été retiré depuis un autre'); break;
    case 'error': toast('Erreur : ' + msg.message); break;
  }
}

const visibleDevices = () => {
  const hidden = new Set(cfg.hidden);
  // Toujours dans le même ordre, sinon les onglets bougent à chaque reconnexion.
  return deviceList.filter((d) => !hidden.has(d.deviceId)).sort((a, b) => (a.name || '').localeCompare(b.name || '', 'fr'));
};

// Un appareil éteint ne reçoit que si le relais garde ses envois pour lui : un
// iPhone oui, un PC Windows non (il colle tout seul ce qu'il reçoit).
const joignable = (d) => d.online || d.queues;

// --- Réception --------------------------------------------------------------

// Ce qui permet de reconnaître deux envois identiques sans comparer les octets.
function signature(e) {
  if (e.kind === 'text') return 't:' + e.text;
  if (!e.dims && e.size == null) return null; // trop peu d'indices pour être sûr
  return `${e.kind}:${e.dims || ''}:${e.size ?? ''}:${e.filename || ''}`;
}

async function mergeDuplicate(candidate, messageId) {
  const sig = signature(candidate);
  if (!sig) return false;
  const last = entries.find((e) => e.dir === 'in' && e.peer === candidate.peer);
  if (!last || signature(last) !== sig) return false;
  if (Math.abs(candidate.ts - (last.lastTs || last.ts)) > DUP_WINDOW) return false;
  last.dup = (last.dup || 1) + 1;
  last.lastTs = candidate.ts;
  if (messageId) last.dupIds = [...(last.dupIds || []), messageId];
  // Les copies en trop ont aussi leur fichier sur le relais : on s'en souvient
  // pour les effacer avec l'élément.
  if (candidate.fileId) last.dupFileIds = [...(last.dupFileIds || []), candidate.fileId];
  await db.putEntry(last);
  renderList();
  return true;
}

async function onClip(msg) {
  // Un clip rejoué depuis la file d'attente ne doit pas apparaître deux fois.
  if (msg.messageId && entries.some((e) => e.msgId === msg.messageId || e.dupIds?.includes(msg.messageId))) return;

  const peer = msg.from?.name || 'un appareil';
  const pid = msg.from?.deviceId || null;
  const ts = msg.ts || Date.now();

  if (msg.contentType === 'text') {
    const text = msg.enc === 'v1' ? await decryptText(key, msg.text) : msg.text;
    if (text == null) return;
    const entry = { dir: 'in', kind: 'text', peer, pid, ts, text, msgId: msg.messageId };
    if (await mergeDuplicate(entry, msg.messageId)) return;
    annoncer(await addEntry(entry, true), msg.queued);
    return;
  }
  if (!msg.fileId) return;

  const filename = msg.meta?.filename || (msg.contentType === 'image' ? 'image.png' : 'fichier');
  let mime = msg.fileType && msg.fileType !== 'application/octet-stream' ? msg.fileType : guessMime(filename);
  if (!mime) mime = msg.contentType === 'image' ? 'image/png' : 'application/octet-stream';
  const dims = msg.meta?.width && msg.meta?.height ? `${msg.meta.width}x${msg.meta.height}` : null;

  // Le type réel décide de l'affichage : une image envoyée « en fichier »
  // s'affiche quand même en vignette.
  const partial = {
    dir: 'in', peer, pid, ts, msgId: msg.messageId,
    kind: mime.startsWith('image/') ? 'image' : 'file',
    filename, size: msg.meta?.size ?? null, dims, mime,
    fileId: msg.fileId, enc: msg.enc,
  };
  if (await mergeDuplicate(partial, msg.messageId)) return;
  const entry = await addEntry(partial, true);
  annoncer(entry, msg.queued);

  if (entry.kind === 'image' && (entry.size == null || entry.size <= AUTO_IMG_MAX)) {
    fetchBytes(entry).then((b) => { if (b) renderList(); });
  }
}

// La bulle qui se pose suffit quand on la voit ; sinon (remonté dans le fil,
// autre onglet, recherche) on le dit.
function annoncer(e, rejeu) {
  if (rejeu || (colle && visibleEntries().includes(e))) return;
  toast(`${e.kind === 'text' ? 'Texte reçu' : e.kind === 'image' ? 'Image reçue' : 'Fichier reçu'} de ${e.peer}`);
}

async function fetchFile(fileId) {
  try {
    const res = await fetch(httpBase + '/files/' + fileId, {
      headers: { 'x-account-id': acct, 'x-token': token },
    });
    if (!res.ok) return null;
    return new Uint8Array(await res.arrayBuffer());
  } catch { return null; }
}

// Récupère les octets depuis le relais, les déchiffre et les garde en local.
async function fetchBytes(entry) {
  if (!entry.fileId) return null;
  if (!token) await ensureKeys();
  const raw = await fetchFile(entry.fileId);
  if (!raw) return null;
  const bytes = entry.enc === 'v1' ? await decryptBytes(key, raw) : raw;
  if (!bytes) return null;
  await saveBytes(entry, bytes);
  return bytes;
}

async function saveBytes(entry, bytes) {
  if (bytes.byteLength > BLOB_CAP) return; // ne tiendra jamais dans le budget
  const buf = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.slice().buffer;
  try {
    await db.putBlob(entry.id, buf, entry.mime || 'application/octet-stream');
    entry.hasBlob = true;
    if (entry.size == null) entry.size = bytes.byteLength;
    await db.putEntry(entry);
    if (await db.enforceBlobCap(BLOB_CAP)) await reloadEntries();
  } catch {
    toast('Stockage local plein'); // quota navigateur : la fiche reste, pas les octets
  }
}

async function getBytes(entry) {
  const rec = await db.getBlob(entry.id);
  if (rec?.buf) return new Uint8Array(rec.buf);
  return fetchBytes(entry);
}

// --- Historique -------------------------------------------------------------

const freshIds = new Set();

async function addEntry(partial, fresh = false) {
  const entry = { id: uid(), ts: Date.now(), hasBlob: false, ...partial };
  await db.putEntry(entry);
  entries.push(entry);
  entries.sort((a, b) => b.ts - a.ts); // un rejeu peut être plus vieux que l'existant
  if (fresh) freshIds.add(entry.id);
  renderAll();
  return entry;
}

const imgURLs = new Map();
const imgEls = new Map(); // l'image d'une bulle est réutilisée d'un rendu à l'autre, sans clignoter
function forgetUrl(id) {
  const u = imgURLs.get(id);
  if (u) { URL.revokeObjectURL(u); imgURLs.delete(id); }
  imgEls.delete(id);
}
function forgetOrphanUrls() {
  const alive = new Set(entries.map((e) => e.id));
  for (const id of [...imgEls.keys(), ...imgURLs.keys()]) if (!alive.has(id)) forgetUrl(id);
}

async function reloadEntries() {
  entries = await db.allEntries();
  forgetOrphanUrls();
  renderAll();
}

// Effacer un élément l'efface partout : sur cet appareil (fiche + octets) et
// sur le relais, sans attendre les 7 jours. Hors ligne, le relais le fera seul.
function deleteRemote(list) {
  const ids = list.flatMap((e) => [e.fileId, ...(e.dupFileIds || [])]).filter(Boolean);
  if (!ids.length || !token) return;
  for (const id of ids) {
    fetch(httpBase + '/files/' + encodeURIComponent(id), {
      method: 'DELETE',
      headers: { 'x-account-id': acct, 'x-token': token },
    }).catch(() => {});
  }
}

async function removeEntry(entry) {
  forgetUrl(entry.id);
  deleteRemote([entry]);
  await db.deleteEntry(entry.id);
  entries = entries.filter((e) => e.id !== entry.id);
  renderAll();
  toast('Supprimé partout');
}

async function purgeOld() {
  if (await db.purgeBefore(Date.now() - KEEP_MS)) await reloadEntries();
  else renderAll(); // les « part dans … » avancent
}

// --- Rendu ------------------------------------------------------------------

const fil = $('#fil');
// Collé en bas du fil : ce qui arrive se montre. Remonté dans l'historique : on
// ne bouge pas sous le doigt.
let colle = true;
fil.addEventListener('scroll', () => { colle = fil.scrollHeight - fil.scrollTop - fil.clientHeight < 90; }, { passive: true });
const enBas = () => { fil.scrollTop = fil.scrollHeight; colle = true; };
addEventListener('resize', () => { if (colle) enBas(); });

function renderAll() {
  renderList();
  if ($('#settings').open) renderStorage();
}

function searchText(e) {
  return [e.text, e.filename, e.peer, e.kind === 'image' ? 'image' : e.kind === 'file' ? 'fichier' : 'texte']
    .filter(Boolean).join(' ').toLowerCase();
}

// Les anciens éléments ne connaissent que le nom de l'appareil, pas son identifiant.
const avec = (e, d) => (e.dir === 'in' ? e.pid === d.deviceId : e.pids?.includes(d.deviceId))
  || e.peer === d.name || (e.dir === 'out' && !e.pids && e.peer === 'tous');

function visibleEntries() {
  const q = query.trim().toLowerCase();
  return entries.filter((e) => (!onglet || avec(e, onglet)) && (!q || searchText(e).includes(q)));
}

function renderList() {
  const list = visibleEntries();
  const y = fil.scrollTop;
  if (!list.length) {
    fil.replaceChildren(el('p', 'rien', query.trim() ? 'Rien ne correspond.' : 'Rien pour l’instant. Ce que tu copies sur tes PC arrive ici, et y reste 7 jours.'));
    freshIds.clear();
    return;
  }
  const dernier = list.find((e) => e.dir === 'in')?.id;
  const mienne = list.some((e) => e.dir === 'out' && freshIds.has(e.id));
  const jours = new Map();
  for (const e of [...list].reverse()) { // du plus ancien au plus récent
    const k = new Date(e.ts).toDateString();
    if (!jours.has(k)) jours.set(k, []);
    jours.get(k).push(e);
  }
  const frag = document.createDocumentFragment();
  for (const groupe of jours.values()) {
    const reste = groupe[0].ts + KEEP_MS - Date.now();
    frag.appendChild(el('div', 'sep', dayLabel(groupe[0].ts) + (reste < 2 * DAY ? `, <em>${fmtLeft(reste)}</em>` : '')));
    for (const e of groupe) frag.appendChild(renderBubble(e, e.id === dernier));
  }
  fil.replaceChildren(frag);
  if (colle || mienne) enBas(); else fil.scrollTop = y;
  freshIds.clear();
}

const legende = (e) => [
  e.dir === 'in' ? e.peer || 'un appareil' : 'à ' + (e.peer || 'tous'),
  hhmm(e.ts), e.dup > 1 ? `${e.dup} fois` : '',
].filter(Boolean).join(', ');
const verbe = (e) => (e.kind === 'text' ? 'Copier' : e.hasBlob ? 'Enregistrer' : e.kind === 'image' ? 'Afficher' : 'Télécharger');

const ouverts = new Set(); // les textes longs dépliés

function renderBubble(e, dernier) {
  const rang = el('div', 'rg' + (e.dir === 'out' ? ' moi' : '') + (freshIds.has(e.id) ? ' neuf' : ''));
  rang.dataset.id = e.id;
  const bu = el('div', 'bu');
  const q = el('span', 'q');
  q.textContent = legende(e);
  const lig = el('div', 'lig');
  const bul = el('div', 'bul');
  bul.tabIndex = 0;
  bul.setAttribute('role', 'button');
  bul.onkeydown = (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); bul.click(); } if (ev.key === 'Delete') removeEntry(e); };
  lig.appendChild(bul);
  bu.append(q, lig);

  // L'action confirme là où on a touché : la légende, et le bouton s'il y en a un.
  const pr = dernier ? el('button', 'pr') : null;
  const etat = (txt, ok) => {
    q.textContent = txt || legende(e);
    if (pr) pr.innerHTML = icon(ok ? 'ok' : e.kind === 'text' ? 'copy' : 'down', 21, 2.2) + (txt || verbe(e));
  };
  let retour;
  const dire = (txt, ok) => { clearTimeout(retour); etat(txt, ok); if (ok) retour = setTimeout(() => etat(), 1500); };
  const agir = async () => {
    if (e.kind === 'text') {
      try { await navigator.clipboard.writeText(e.text); dire('Copié', true); }
      catch { toast('Touche encore une fois pour copier'); }
      return;
    }
    if (rang.classList.contains('occupe')) return;
    rang.classList.add('occupe');
    dire('Récupération…');
    const bytes = await getBytes(e);
    rang.classList.remove('occupe');
    if (!bytes) { etat(); toast('Indisponible, le fichier a expiré'); return; }
    if (bul.dataset.vide) { // image pas encore vue : on la montre d'abord
      delete bul.dataset.vide;
      poserImage(bul, e);
      etat();
      return;
    }
    enregistrer(e, bytes);
    dire('Enregistré', true);
  };
  bul.onclick = () => {
    const sel = getSelection();
    if (sel.isCollapsed || !bul.contains(sel.anchorNode)) agir(); // un bout de texte choisi au doigt reste choisi
  };

  if (e.kind === 'text') {
    bul.textContent = isLink(e.text) ? e.text.trim().replace(/^https?:\/\//i, '').replace(/\/$/, '') : e.text;
    bul.setAttribute('aria-label', 'Copier : ' + e.text.slice(0, 120));
    if (isLink(e.text)) bul.classList.add('lien');
    if (e.text.length > 340 || e.text.split('\n').length > 9) {
      bul.classList.add('long');
      const voir = el('button', 'voir');
      voir.type = 'button';
      const poser = () => { bul.classList.toggle('tout', ouverts.has(e.id)); voir.textContent = ouverts.has(e.id) ? 'Réduire' : 'Tout afficher'; };
      voir.onclick = () => { if (!ouverts.delete(e.id)) ouverts.add(e.id); poser(); };
      poser();
      bu.appendChild(voir);
    }
  } else if (e.kind === 'image') {
    bul.classList.add('im');
    bul.setAttribute('aria-label', 'Enregistrer l’image');
    cadrer(bul, e);
    if (e.hasBlob) poserImage(bul, e);
    else {
      bul.dataset.vide = '1';
      bul.innerHTML = `<span>${icon('image', 28)}Afficher l’image${e.size ? ', ' + fmtSize(e.size) : ''}</span>`;
    }
  } else {
    bul.classList.add('fi');
    bul.setAttribute('aria-label', `Enregistrer ${e.filename || 'le fichier'}`);
    bul.innerHTML = icon('file', 26);
    const m = el('span'), n = el('b');
    n.textContent = e.filename || 'fichier';
    m.append(n, el('small', '', fmtSize(e.size)));
    bul.appendChild(m);
  }

  const ouvrir = (cls, html) => {
    const b = el('button', cls, html);
    b.type = 'button';
    b.setAttribute('aria-label', 'Ouvrir le lien');
    b.onclick = () => window.open(e.text.trim(), '_blank', 'noopener');
    return b;
  };
  const link = e.kind === 'text' && isLink(e.text);
  if (dernier) {
    const faire = el('div', 'faire');
    pr.type = 'button';
    pr.onclick = agir;
    etat();
    faire.appendChild(pr);
    if (link) faire.appendChild(ouvrir('', icon('open', 19) + 'Ouvrir'));
    bu.appendChild(faire);
  } else if (link) lig.appendChild(ouvrir('rond', icon('open', 19)));

  const sup = el('span', 'sup', 'Supprimer');
  sup.setAttribute('aria-hidden', 'true');
  rang.append(sup, bu);
  attachSwipe(rang, bu, e);
  return rang;
}

// La bulle prend la forme de l'image avant qu'elle soit chargée : le fil ne
// saute pas. Au-delà de 1,3 fois plus haute que large, elle est recadrée.
function cadrer(bul, e) {
  const [w, h] = String(e.wh || e.dims || '').split('x').map(Number);
  bul.style.aspectRatio = w && h ? String(Math.min(3, Math.max(1 / 1.3, w / h))) : '3 / 2';
}

// Les octets ne se chargent que près de l'écran : 7 jours d'images d'un coup,
// c'est trop pour la mémoire d'un téléphone.
const guetteur = new IntersectionObserver((vues) => {
  for (const v of vues) {
    if (!v.isIntersecting) continue;
    guetteur.unobserve(v.target);
    const e = entries.find((x) => x.id === v.target.dataset.id);
    if (e) imageUrl(e).then((u) => { if (u) v.target.src = u; });
  }
}, { root: fil, rootMargin: '800px 0px' });

function poserImage(bul, e) {
  let img = imgEls.get(e.id);
  if (!img) {
    img = el('img');
    img.alt = e.filename || 'image';
    img.dataset.id = e.id;
    img.draggable = false;
    img.onload = () => {
      const wh = `${img.naturalWidth}x${img.naturalHeight}`;
      if (e.dims || e.wh || !img.naturalWidth) return;
      e.wh = wh;
      db.putEntry(e).catch(() => {});
      if (img.parentElement) cadrer(img.parentElement, e);
      if (colle) enBas();
    };
    imgEls.set(e.id, img);
  }
  bul.replaceChildren(img);
  if (!img.src) guetteur.observe(img);
}

async function imageUrl(e) {
  if (imgURLs.has(e.id)) return imgURLs.get(e.id);
  const rec = await db.getBlob(e.id);
  if (!rec?.buf) return null;
  const url = URL.createObjectURL(new Blob([rec.buf], { type: rec.mime || 'image/png' }));
  imgURLs.set(e.id, url);
  return url;
}

function enregistrer(entry, bytes) {
  const url = URL.createObjectURL(new Blob([bytes], { type: entry.mime || 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = entry.filename || 'fichier';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// Glisser vers la gauche = supprimer. Relâcher au-delà du seuil déclenche, en
// deçà ça revient en place.
function attachSwipe(wrap, item, entry) {
  let pointer = null, x0 = 0, y0 = 0, dx = 0, axis = null, active = false, bouge = false;

  const move = (v) => { item.style.transform = v ? `translateX(${v}px)` : ''; };
  const reset = () => {
    item.style.transition = '';
    move(0);
    wrap.classList.remove('arme', 'glisse');
    dx = 0; axis = null; pointer = null;
  };

  item.addEventListener('pointerdown', (ev) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    bouge = false;
    if (ev.target.closest('button')) return;
    pointer = ev.pointerId; x0 = ev.clientX; y0 = ev.clientY;
    dx = 0; axis = null; active = true;
    item.style.transition = 'none';
  });

  item.addEventListener('pointermove', (ev) => {
    if (!active || ev.pointerId !== pointer) return;
    const mx = Math.min(0, ev.clientX - x0);
    const my = ev.clientY - y0;
    if (!axis) {
      if (Math.abs(ev.clientX - x0) < 10 && Math.abs(my) < 10) return;
      if (Math.abs(my) >= Math.abs(ev.clientX - x0)) { active = false; reset(); return; } // c'est un défilement
      axis = 'x';
      bouge = true;
      try { item.setPointerCapture(pointer); } catch {}
    }
    // Résistance passé le seuil : on sent que l'action est armée.
    dx = -mx > SWIPE_TRIGGER ? -(SWIPE_TRIGGER + (-mx - SWIPE_TRIGGER) * 0.35) : mx;
    move(dx);
    wrap.classList.toggle('glisse', dx < 0);
    wrap.classList.toggle('arme', dx < -SWIPE_TRIGGER);
  });

  const finish = (ev) => {
    if (!active || (pointer !== null && ev.pointerId !== pointer)) return;
    active = false;
    const fired = dx < -SWIPE_TRIGGER;
    reset();
    if (fired) removeEntry(entry);
  };
  item.addEventListener('pointerup', finish);
  item.addEventListener('pointercancel', () => { active = false; reset(); });
  // Le relâchement d'un glissement n'est pas un toucher : il ne copie rien.
  item.addEventListener('click', (ev) => { if (bouge) { bouge = false; ev.stopPropagation(); } }, true);
}

// --- Appareils ----------------------------------------------------------------

function renderHead() {
  const list = visibleDevices();
  // Un appareil affiché peut manquer à la liste (relais qui redémarre) : on reste
  // dessus, éteint. Revenir à « Tous » enverrait à tout le monde sans le dire.
  if (onglet) onglet = list.find((d) => d.deviceId === onglet.deviceId) ?? { ...onglet, online: false, queues: false };

  const enLigne = list.filter((d) => d.online);
  $('#title').textContent = onglet ? onglet.name : 'Tous mes appareils';
  $('#status').textContent = !navigator.onLine ? 'Pas de réseau'
    : lien === 'attente' ? 'Connexion…'
    : lien === 'coupe' ? 'Serveur injoignable, nouvel essai…'
    : onglet ? (onglet.online ? 'en ligne' : onglet.queues ? 'fermé, recevra en s’ouvrant' : 'éteint')
    : enLigne.length > 1 ? `${enLigne.length} appareils en ligne`
    : enLigne.length ? `${enLigne[0].name} en ligne` : 'Aucun appareil en ligne';

  const tabs = $('#tabs');
  tabs.hidden = !list.length;
  const tab = (d) => {
    const on = d ? onglet?.deviceId === d.deviceId : !onglet;
    const b = el('button', on ? 'on' : '', d ? `<i class="pt${d.online && lien === 'ok' ? '' : ' off'}"></i>` : '');
    b.type = 'button';
    b.setAttribute('aria-pressed', String(on));
    const n = el('span');
    n.textContent = d ? d.name || '?' : 'Tous';
    b.appendChild(n);
    b.onclick = () => { onglet = d; colle = true; renderHead(); renderList(); };
    return b;
  };
  const x = tabs.scrollLeft;
  tabs.replaceChildren(tab(null), ...list.map(tab));
  tabs.scrollLeft = x;
  renderSend();
}

// Ce que dit le bouton d'envoi : pendant la connexion on peut déjà envoyer, le
// relais répondra à qui c'est arrivé.
function renderSend() {
  const list = visibleDevices();
  const non = !navigator.onLine ? 'Pas de réseau'
    : lien === 'coupe' ? 'Serveur injoignable'
    : lien === 'attente' ? ''
    : onglet ? (joignable(onglet) ? '' : 'Cet appareil est éteint')
    : list.some(joignable) ? '' : 'Aucun appareil en ligne';
  $('#send').disabled = envoiEnCours || !!non;
  $('#sendFiles').disabled = envoiEnCours || !!non;
  if (!envoiEnCours) $('#sendLbl').textContent = non || 'Envoyer mon presse-papiers';
}

let aOublier = null; // « Oublier » demande un second toucher

function renderDevices() {
  const list = visibleDevices();
  $('#cfgDevices').replaceChildren(...list.map((d) => {
    const row = el('div', 'ap', `<i class="pt${d.online ? '' : ' off'}"></i>`);
    const n = el('b');
    n.textContent = d.name || '?';
    const sur = aOublier === d.deviceId;
    const b = el('button', sur ? 'sur' : '', sur ? 'Oublier vraiment' : 'Oublier');
    b.type = 'button';
    b.onclick = () => { if (sur) removeDevice(d); else { aOublier = d.deviceId; renderDevices(); } };
    row.append(n, b);
    return row;
  }));
  if (!list.length) $('#cfgDevices').appendChild(el('p', '', 'Aucun autre appareil avec cette phrase.'));

  const n = cfg.hidden.length;
  $('#cfgUnhide').hidden = !n;
  $('#cfgUnhide').textContent = `Réafficher ${n > 1 ? `les ${n} appareils oubliés` : 'l’appareil oublié'}`;
}

// S'il tourne encore avec la même phrase il se reconnectera, mais reste masqué ici.
function removeDevice(d) {
  aOublier = null;
  wsSend({ type: 'remove-device', deviceId: d.deviceId });
  cfg.hidden = [...new Set([...cfg.hidden, d.deviceId])];
  saveCfg();
  deviceList = deviceList.filter((x) => x.deviceId !== d.deviceId);
  localStorage.setItem(DEVS_KEY, JSON.stringify(deviceList));
  if (onglet?.deviceId === d.deviceId) onglet = null;
  renderDevices();
  renderHead();
  renderList();
}

$('#cfgUnhide').onclick = () => {
  cfg.hidden = [];
  saveCfg();
  wsSend({ type: 'list-devices' });
  renderDevices();
  renderHead();
};

// --- Envoi ------------------------------------------------------------------

function sending(label, frac) {
  envoiEnCours = true;
  $('#send').classList.add('prog');
  $('#sendLbl').textContent = label;
  $('#sendFill').style.transform = `scaleX(${frac})`;
  renderSend();
}
function sendingDone() {
  envoiEnCours = false;
  $('#send').classList.remove('prog');
  const f = $('#sendFill');
  f.style.transition = 'none';
  f.style.transform = 'scaleX(0)';
  requestAnimationFrame(() => { f.style.transition = ''; });
  renderSend();
}

// Upload des octets (déjà chiffrés) via XHR pour avoir la progression.
function uploadBlob(bytes, onProgress) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', httpBase + '/files');
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.setRequestHeader('x-account-id', acct);
    xhr.setRequestHeader('x-token', token);
    xhr.setRequestHeader('x-file-type', 'application/octet-stream');
    if (onProgress) xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => { try { resolve((JSON.parse(xhr.responseText) || {}).fileId || null); } catch { resolve(null); } };
    xhr.onerror = () => resolve(null);
    xhr.send(bytes);
  });
}

async function postClip(payload) {
  try {
    const res = await fetch(httpBase + '/clip', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-account-id': acct, 'x-token': token },
      body: JSON.stringify({ ...payload, deviceName: cfg.deviceName, deviceId: cfg.deviceId }),
    });
    if (res.status === 401) { toast('Phrase refusée par le serveur'); return null; }
    if (!res.ok) { toast('Échec de l’envoi'); return null; }
    return await res.json();
  } catch { toast('Serveur injoignable, rien n’est parti'); return null; }
}

// À qui c'est vraiment arrivé, d'après la réponse du relais. Rien dans le fil
// si personne ne l'a eu : une bulle affichée est une bulle partie.
function livraison(res) {
  if (!res) return null;
  const recu = [...(res.targets || []), ...(res.queuedTargets || [])];
  if (!recu.length) { toast('Aucun appareil en ligne, rien n’est parti'); return null; }
  const noms = visibleDevices().filter((d) => recu.includes(d.deviceId)).map((d) => d.name);
  if (res.queued && !res.delivered) toast(`${noms[0] || 'L’appareil'} le recevra en s’ouvrant`);
  return { pids: recu, peer: !noms.length || noms.length === visibleDevices().length && noms.length > 1 ? 'tous' : noms.join(' et ') };
}

async function sendText(text, target = 'all') {
  if (!text) { toast('Rien à envoyer'); return; }
  if (!token) await ensureKeys();
  sending('Chiffrement…', 0.4);
  const res = await postClip({
    contentType: 'text',
    text: await encryptText(key, text),
    enc: 'v1',
    targets: target === 'all' ? 'all' : [target],
  });
  const a = livraison(res);
  if (!a) { sendingDone(); return; }
  sending('Envoyé', 1);
  await addEntry({ dir: 'out', kind: 'text', text, ...a }, true);
  setTimeout(sendingDone, 350);
}

// `contentType` distingue la source : le presse-papiers voyage en « image »
// (le PC le recolle directement), le sélecteur de fichiers en « file » (le PC
// l'enregistre). L'affichage, lui, ne regarde que le type MIME.
async function sendBinary(blob, filename, contentType, target = 'all') {
  if (!blob) { toast('Rien à envoyer'); return; }
  if (blob.size > MAX_FILE) { toast(`Trop lourd : ${filename} (max 100 Mo)`); return; }
  if (!token) await ensureKeys();

  const mime = blob.type || guessMime(filename) || 'application/octet-stream';
  const raw = new Uint8Array(await blob.arrayBuffer());
  sending('Chiffrement…', 0.05);
  const enc = await encryptBytes(key, raw);

  const fileId = await uploadBlob(enc, (p) => sending(`Envoi, ${Math.round(p * 100)} %`, 0.05 + p * 0.9));
  if (!fileId) { sendingDone(); toast('Échec de l’envoi : ' + filename); return; }

  const res = await postClip({
    contentType, fileId, fileType: mime, enc: 'v1',
    meta: { filename, size: blob.size },
    targets: target === 'all' ? 'all' : [target],
  });
  const a = livraison(res);
  if (!a) { deleteRemote([{ fileId }]); sendingDone(); return; }
  sending('Envoyé', 1);
  const entry = await addEntry({
    dir: 'out', kind: mime.startsWith('image/') ? 'image' : 'file',
    filename, size: blob.size, mime, fileId, enc: 'v1', ...a,
  }, true);
  await saveBytes(entry, raw); // pour pouvoir le retélécharger depuis l'historique
  renderList();
  setTimeout(sendingDone, 350);
}

async function sendClipboard(target = 'all') {
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const imgType = item.types.find((t) => t.startsWith('image/'));
      if (imgType) {
        const blob = await item.getType(imgType);
        await sendBinary(blob, 'presse-papiers.' + (imgType.split('/')[1] || 'png'), 'image', target);
        return;
      }
    }
    for (const item of items) {
      if (item.types.includes('text/plain')) {
        const txt = await (await item.getType('text/plain')).text();
        if (txt) { await sendText(txt, target); return; }
      }
    }
    toast('Presse-papiers vide');
    return;
  } catch { /* read() indisponible → readText */ }

  try {
    const txt = await navigator.clipboard.readText();
    if (txt) { await sendText(txt, target); return; }
    toast('Presse-papiers vide');
  } catch {
    toast('Réessaie, puis touche « Coller »');
  }
}

function sendFailed() { sendingDone(); toast('Échec de l’envoi'); }

const cible = () => onglet?.deviceId ?? 'all';

$('#send').onclick = () => sendClipboard(cible()).catch(sendFailed);

$('#sendFiles').onclick = () => $('#fileInput').click();
$('#fileInput').onchange = async (e) => {
  const files = [...(e.target.files || [])];
  e.target.value = '';
  const target = cible();
  try { for (const f of files) await sendBinary(f, f.name, 'file', target); } catch { sendFailed(); }
};

// --- Recherche ----------------------------------------------------------------

function chercher(ouvre) {
  $('#searchBox').hidden = !ouvre;
  $('#searchBtn').innerHTML = icon(ouvre ? 'x' : 'search');
  $('#searchBtn').setAttribute('aria-expanded', String(ouvre));
  $('#searchBtn').setAttribute('aria-label', ouvre ? 'Fermer la recherche' : 'Chercher');
  if (ouvre) $('#search').focus({ preventScroll: true });
  else { query = ''; $('#search').value = ''; colle = true; renderList(); }
}
$('#searchBtn').onclick = () => chercher($('#searchBox').hidden);
$('#search').addEventListener('input', (e) => { query = e.target.value; colle = true; renderList(); });
$('#search').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); if (e.key === 'Escape') chercher(false); });

// --- Première ouverture -------------------------------------------------------

function montrer() {
  $('#prem').hidden = !!cfg.phrase;
  $('#app').hidden = !cfg.phrase;
  if (!cfg.phrase) return;
  renderHead();
  colle = true;
  renderList();
}

$('#premGo').textContent = /^(iPhone|iPad|Mac)$/.test(detectDeviceName()) ? `Relier cet ${detectDeviceName()}`.replace('cet Mac', 'ce Mac') : 'Relier cet appareil';
$('#prem').onsubmit = (e) => {
  e.preventDefault();
  const phrase = $('#premPhrase').value;
  if (!phrase) { $('#premPhrase').focus(); return; }
  cfg.phrase = phrase;
  saveCfg();
  $('#premPhrase').value = '';
  $('#premPhrase').blur();
  montrer();
  connect();
};

for (const b of document.querySelectorAll('[data-eye]')) {
  b.innerHTML = icon('eye', 21);
  b.onclick = () => { const i = $('#' + b.dataset.eye); i.type = i.type === 'password' ? 'text' : 'password'; };
}
$('#searchBtn').innerHTML = icon('search');
$('#settingsBtn').innerHTML = icon('gear');
$('#cfgClose').innerHTML = icon('x');
$('#sendFiles').innerHTML = icon('plus', 24, 2.3);
$('#searchBox [data-i]').innerHTML = icon('search', 19);

// --- Réglages ---------------------------------------------------------------

function renderStorage() {
  const octets = entries.filter((e) => e.hasBlob).reduce((n, e) => n + (e.size || 0), 0);
  $('#histTitle').textContent = 'Historique, 7 jours' + (octets ? ', ' + fmtSize(octets) : '');
  const jours = [6, 5, 4, 3, 2, 1, 0].map((i) => {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const jour = d.toDateString();
    return {
      n: entries.filter((e) => new Date(e.ts).toDateString() === jour).length,
      lbl: i ? d.toLocaleDateString('fr-FR', { weekday: 'short' }).replace('.', '') : 'auj.',
    };
  });
  const max = Math.max(1, ...jours.map((j) => j.n));
  $('#ret').innerHTML = jours.map((j) => `<div><i style="height:${Math.max(8, (j.n / max) * 100)}%"></i>${j.lbl}</div>`).join('');
}

const dlg = $('#settings');
const modifie = () => {
  $('#cfgSave').hidden = !$('#cfgPhrase').value || ($('#cfgPhrase').value === cfg.phrase && $('#cfgName').value.trim() === cfg.deviceName);
};
$('#cfgPhrase').addEventListener('input', modifie);
$('#cfgName').addEventListener('input', modifie);

$('#settingsBtn').onclick = () => {
  $('#cfgPhrase').value = cfg.phrase;
  $('#cfgPhrase').type = 'password';
  $('#cfgName').value = cfg.deviceName;
  aOublier = null;
  modifie();
  renderDevices();
  renderStorage();
  dlg.showModal();
};
$('#cfgClose').onclick = () => dlg.close();
dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); }); // toucher le voile

$('#cfgSave').onclick = async () => {
  if ($('#cfgPhrase').value !== cfg.phrase) {
    // Une autre phrase, ce sont d'autres appareils.
    deviceList = [];
    localStorage.removeItem(DEVS_KEY);
    onglet = null;
    lien = 'attente';
  }
  cfg.phrase = $('#cfgPhrase').value;
  cfg.deviceName = $('#cfgName').value.trim() || detectDeviceName();
  saveCfg();
  dlg.close();
  renderHead();
  renderList();
  await connect();
};

// Vider : il faut maintenir le bouton, pas de suppression sur un simple toucher.
$('#cfgClear').addEventListener('pointerdown', (ev) => {
  ev.preventDefault();
  const b = ev.currentTarget, fill = b.querySelector('.fill'), t0 = performance.now();
  let done = false, raf;
  fill.style.transition = 'none';
  const step = (now) => {
    const p = Math.min(1, (now - t0) / 900);
    fill.style.transform = `scaleX(${p})`;
    if (p < 1) { raf = requestAnimationFrame(step); return; }
    done = true;
    clearAll().then(() => { fill.style.transition = 'transform .25s'; fill.style.transform = 'scaleX(0)'; });
  };
  raf = requestAnimationFrame(step);
  const end = () => {
    removeEventListener('pointerup', end);
    removeEventListener('pointercancel', end);
    if (done) return;
    cancelAnimationFrame(raf);
    fill.style.transition = 'transform .25s';
    fill.style.transform = 'scaleX(0)';
    if (performance.now() - t0 < 300) toast('Maintiens le bouton enfoncé');
  };
  addEventListener('pointerup', end);
  addEventListener('pointercancel', end);
});

async function clearAll() {
  const n = entries.length;
  deleteRemote(entries);
  await db.clearHistory();
  await reloadEntries();
  $('#settings').close();
  toast(n ? 'Historique effacé' : 'Historique déjà vide');
}

// --- Démarrage --------------------------------------------------------------

(async function start() {
  navigator.storage?.persist?.().catch(() => {});
  await db.purgeBefore(Date.now() - KEEP_MS);
  await reloadEntries();
  montrer();

  setInterval(purgeOld, 60_000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    purgeOld();
    // Au retour dans l'app, pas d'attente : on se reconnecte tout de suite. Une
    // connexion encore ouverte est gardée, elle peut avoir des clips à livrer.
    if (cfg.phrase && (!ws || ws.readyState > 1)) connect();
  });
  addEventListener('online', () => {
    renderHead();
    if (cfg.phrase && (!ws || ws.readyState > 1)) connect();
  });
  addEventListener('offline', renderHead);

  if ('serviceWorker' in navigator) {
    // Nouvelle version installée pendant que l'app tourne : on recharge une fois
    // pour l'afficher tout de suite (sauf au tout premier lancement).
    const hadController = !!navigator.serviceWorker.controller;
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloading) return;
      reloading = true;
      location.reload();
    });
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  connect();
})();
