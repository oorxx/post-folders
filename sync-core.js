// Post folders: shared sync engine. An identical copy lives in post-folders/ (the PC extension)
// and site/ (the iPhone app). Edit one, then copy it over the other.
//
// Two-way sync goes through a PRIVATE GitHub repository that only the user can see:
//   data.json     everything, in the same format as a backup file (so it can also be loaded as one)
//   folders.txt   folder names, one per line (the iPhone Share shortcut shows these to choose from)
//   inbox/*.txt   posts shared from the X app by the shortcut: a post link, then one folder name per line
// Each device keeps a small snapshot of the last sync ("base"), so it can tell what changed on this
// device and what changed elsewhere, and merge both: a folder added on one side and a post removed
// on the other both survive.
//
// Posts saved from a bare link get their author, text, date and a picture from FxTwitter
// (api.fxtwitter.com), once per post. Nothing else is sent anywhere.
(function (root) {
'use strict';

const API = 'https://api.github.com';
const FX = 'https://api.fxtwitter.com/status/';
const DATA = 'data.json', LIST = 'folders.txt', INBOX = 'inbox/';
// Links that aren't X posts (YouTube, Reddit, web pages…) are also kept in links.json: versions from
// before they existed only read and write data.json, and would drop them from it; links.json, which
// they never touch, keeps them safe until every device has updated.
const LINKS = 'links.json';
// Folders that fill themselves ("Add by itself"), in a file of their own: versions from before them leave it alone.
const RULES = 'rules.json';
const MAX_TEXT = 30000;
const RX = /https?:\/\/(?:www\.|mobile\.)?(?:x|twitter|fxtwitter|vxtwitter|fixupx|fixvx)\.com\/(?:i\/web|([A-Za-z0-9_]{1,15}))\/status(?:es)?\/(\d+)/;

// ---------- state ----------
// A state is {folders: {id: {id, name, created}}, idx: {postId: [folderIds]}, posts: {postId: details}}.
const empty = () => ({ folders: {}, idx: {}, posts: {} });
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const str = (v, n) => String(v == null ? '' : v).slice(0, n);
const newId = () => 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const pbs = u => /^https:\/\/pbs\.twimg\.com\//.test(u || '') ? String(u) : '';
// Profile pictures: always the 200 px size, whichever size the link came in.
const avUrl = u => /^https:\/\/pbs\.twimg\.com\/profile_images\//.test(u || '') && !/[\s"'<>]/.test(u) ? String(u).replace(/_(normal|bigger|mini|x96|400x400)(\.\w+)$/, '_200x200$2') : '';
// ---------- kinds of link ----------
// X posts keep their plain number as id (as always). Everything else gets a prefix: yt:, rd:, tt:, ig:,
// th:, or w: for any other web page (w: + a hash of its address, the same on every device).
const KINDS = { x: 'X', yt: 'YouTube', rd: 'Reddit', tt: 'TikTok', ig: 'Instagram', th: 'Threads', w: 'Web' };
const isId = id => /^(?:\d{1,25}|(?:yt|rd|tt|ig|th|w):[A-Za-z0-9_-]{1,64})$/.test(String(id));
const kindOf = id => { const m = /^([a-z]{1,3}):/.exec(String(id)); return m && KINDS[m[1]] ? m[1] : 'x'; };
const webUrl = u => /^https?:\/\/[^\s"'<>]{1,2000}$/i.test(u || '') ? String(u) : '';
// A TikTok profile (tiktok.com/@name), saved as a web page or through a share link: its name, or ''.
const ttUser = p => { const m = p && /^https?:\/\/(?:www\.|m\.)?tiktok\.com\/@([\w.]{1,40})\/?(?:[?#].*)?$/i.exec(p.url || ''); return m && /^(?:tt|w)$/.test(kindOf(p.id)) ? m[1] : ''; };
const siteOf = p => ttUser(p) ? 'tt' : kindOf(p && p.id);   // what a card says it's from
function hash(s) {   // two FNV-1a passes, 64 bits as base 36
  let a = 0x811c9dc5, b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 16777619) >>> 0; b = Math.imul(b ^ c, 2246822519) >>> 0; }
  return a.toString(36) + b.toString(36);
}
// The same page shared from different places should be one item: drop the #part and tracking tags.
function normUrl(u) {
  for (const k of [...u.searchParams.keys()]) if (/^(utm_\w+|fbclid|gclid|dclid|mc_eid|igshid|igsh|ref_src|_ga)$/i.test(k)) u.searchParams.delete(k);
  u.hash = '';
  return u.toString();
}
// Find the first link in a piece of text and say what it is: {id, url, handle?} or null.
function parseLink(text) {
  const s = String(text || '');
  // The first link in the text is the one saved (an X link later on doesn't win).
  const m = s.match(/https?:\/\/[^\s"'<>]+/i);
  const x = (m ? m[0] : s).match(RX);
  if (x) return { id: x[2], handle: x[1] || '', url: postUrl(x[2], x[1] || '') };
  if (!m) return null;
  // Drop punctuation stuck to the end, but keep a ")" that closes a "(" in the link, as in Mercury_(planet).
  let raw = m[0].replace(/[.,!?;:]+$/, '');
  while (raw.endsWith(')') && raw.split(')').length > raw.split('(').length) raw = raw.slice(0, -1).replace(/[.,!?;:]+$/, '');
  let u;
  try { u = new URL(raw); } catch { return null; }
  const h = u.hostname.toLowerCase().replace(/^(?:www|m|mobile|music|old|new)\./, ''), p = u.pathname;
  let k;
  if (h === 'youtube.com' || h === 'youtube-nocookie.com') {
    let v = u.searchParams.get('v');
    const s2 = /^\/(shorts|live|embed)\/([\w-]{11})/.exec(p);
    if (s2) v = s2[2];
    if (/^[\w-]{11}$/.test(v || '')) return { id: 'yt:' + v, url: s2 && s2[1] === 'shorts' ? `https://www.youtube.com/shorts/${v}` : `https://www.youtube.com/watch?v=${v}` };
  }
  if (h === 'youtu.be' && (k = /^\/([\w-]{11})/.exec(p))) return { id: 'yt:' + k[1], url: `https://www.youtube.com/watch?v=${k[1]}` };
  if (/(?:^|\.)reddit\.com$/.test(h) && (k = /^\/r\/(\w{1,30})\/comments\/([a-z0-9]{1,12})(?:\/([^/?#]*))?/i.exec(p)))
    return { id: 'rd:' + k[2].toLowerCase(), handle: k[1], url: `https://www.reddit.com/r/${k[1]}/comments/${k[2].toLowerCase()}/${k[3] ? k[3] + '/' : ''}` };
  if (/(?:^|\.)reddit\.com$/.test(h) && (k = /^\/comments\/([a-z0-9]{1,12})/i.exec(p))) return { id: 'rd:' + k[1].toLowerCase(), url: `https://www.reddit.com/comments/${k[1].toLowerCase()}/` };
  if (/(?:^|\.)reddit\.com$/.test(h) && (k = /^\/gallery\/([a-z0-9]{1,12})/i.exec(p))) return { id: 'rd:' + k[1].toLowerCase(), url: `https://www.reddit.com/comments/${k[1].toLowerCase()}/` };
  if (h === 'redd.it' && (k = /^\/([a-z0-9]{1,12})\/?$/i.exec(p))) return { id: 'rd:' + k[1].toLowerCase(), url: `https://www.reddit.com/comments/${k[1].toLowerCase()}/` };
  if (/(?:^|\.)tiktok\.com$/.test(h)) {
    if ((k = /^\/@([\w.]{1,40})\/(?:video|photo)\/(\d{5,25})/.exec(p))) return { id: 'tt:' + k[2], handle: k[1], url: `https://www.tiktok.com/@${k[1]}/video/${k[2]}` };
    // Short share links (vm.tiktok.com/ABC, tiktok.com/t/ABC) can't be opened up without visiting them.
    if ((k = /^\/(?:t\/)?([A-Za-z0-9]{5,20})\/?$/.exec(p)) && (h !== 'tiktok.com' || /^\/t\//.test(p))) return { id: 'tt:' + k[1], url: `https://${u.hostname}${p}` };
  }
  if (h === 'instagram.com' && (k = /^\/(?:[\w.]{1,30}\/)?(p|reels?|tv)\/([\w-]{5,40})/.exec(p)))
    return { id: 'ig:' + k[2], url: `https://www.instagram.com/${k[1] === 'p' ? 'p' : 'reel'}/${k[2]}/` };
  if (/^threads\.(?:net|com)$/.test(h) && (k = /^\/@([\w.]{1,30})\/post\/([\w-]{5,40})/.exec(p)))
    return { id: 'th:' + k[2], handle: k[1], url: `https://www.threads.com/@${k[1]}/post/${k[2]}` };
  if (!/^https?:$/.test(u.protocol)) return null;
  const url = normUrl(u);
  return { id: 'w:' + hash(url), url };
}
const postUrl = (id, handle) => handle ? `https://x.com/${handle}/status/${id}` : `https://x.com/i/web/status/${id}`;

// Clean one post's details (from a file, another device or a look-up).
const STAT_KEYS = ['v', 'l', 'r', 'c', 's', 'q'];
function cleanStats(st) {
  if (!st || typeof st !== 'object') return null;
  const o = {};
  for (const k of STAT_KEYS) { if (st[k] == null || st[k] === '') continue; const n = Number(st[k]); if (Number.isFinite(n) && n >= 0 && n < 1e13) o[k] = Math.round(n); }
  return Object.keys(o).length ? o : null;
}
function cleanPost(id, p) {
  p = p && typeof p === 'object' ? p : {};
  const x = kindOf(id) === 'x';
  const handle = (x ? /^[A-Za-z0-9_]{1,15}$/ : /^[\w.-]{1,40}$/).test(p.handle || '') ? p.handle : '';
  const url = x ? (/^https:\/\/(?:www\.)?(?:x|twitter)\.com\/[^\s"'<>]*$/.test(p.url || '') ? String(p.url) : postUrl(id, handle))
    : webUrl(p.url) || (parseLink(p.url || '') || {}).url || '';
  const out = {
    id, handle, name: str(p.name, 80), text: str(p.text, MAX_TEXT), partial: !!p.partial,
    time: str(p.time, 40), thumb: x ? pbs(p.thumb) : webUrl(p.thumb), video: !!p.video,
    saved: +p.saved > 0 ? +p.saved : Date.now(), url
  };
  if (+p.w > 0 && +p.h > 0) { out.w = Math.round(+p.w); out.h = Math.round(+p.h); }
  if (+p.lk > 0) out.lk = +p.lk;
  if (+p.lkv > 0) out.lkv = Math.round(+p.lkv);
  const av = x ? avUrl(p.av) : /^https:\/\//.test(p.av || '') ? webUrl(p.av) : '';
  if (av) out.av = av;
  if (p.pk && picPath(id)) out.pk = 1;   // a copy of its picture is kept in the repository (see picPath)
  if (!x && p.title) out.title = str(p.title, 300);
  if (!x && p.site) out.site = str(p.site, 80);
  // Seen: when you marked it (a positive time), or when you unmarked it (the same, negative).
  // The latest change wins when two devices disagree.
  if (Number.isFinite(+p.seen) && +p.seen !== 0) out.seen = Math.round(+p.seen);
  // Counts (views, likes, reposts, comments, saves, quotes) and when they were read.
  const st = cleanStats(p.st);
  if (st && +p.sa > 0) { out.st = st; out.sa = Math.round(+p.sa); }
  // In Recently deleted: when it went there (da), and the folders it came from (bf), to restore it.
  if (+p.da > 0) {
    out.da = Math.round(+p.da);
    out.bf = (Array.isArray(p.bf) ? p.bf : []).map(String).filter(f => f && f !== TRASH && f.length <= 40).slice(0, 50);
  }
  return out;
}

// Build a state from a backup-format object ({folders:[...], idx:{...}, posts:{...}}).
function fromBackup(b) {
  const s = empty();
  if (!b || typeof b !== 'object') return s;
  for (const f of Array.isArray(b.folders) ? b.folders : []) {
    if (!f || f.id == null || String(f.id) === '') continue;
    const id = String(f.id);
    s.folders[id] = { id, name: str(f.name || 'Folder', 40), created: +f.created || 0 };
  }
  const idx = b.idx && typeof b.idx === 'object' ? b.idx : {}, posts = b.posts && typeof b.posts === 'object' ? b.posts : {};
  for (const id of Object.keys(idx)) {
    if (!isId(id) || !Array.isArray(idx[id])) continue;
    const fs = [...new Set(idx[id].map(String))].filter(f => own(s.folders, f));
    if (!fs.length) continue;
    s.idx[id] = fs.sort();
    s.posts[id] = cleanPost(id, own(posts, id) ? posts[id] : null);
  }
  return s;
}
function toBackup(s) {
  const folders = Object.values(s.folders).map(f => ({ id: f.id, name: f.name, created: f.created || 0 }));
  folders.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const idx = {}, posts = {};
  for (const id of Object.keys(s.idx).sort()) { idx[id] = s.idx[id]; posts[id] = s.posts[id]; }
  return { app: 'post-folders', version: 1, folders, idx, posts };
}
// The first line lets the Share shortcut make a folder. The shortcut asks for its name and sends it as
// one more line; with no name typed, the post goes into "New folder from X", which the apps then ask
// you to name. LV changes whenever this format does, so every folders.txt is rewritten once.
const NEW_FOLDER = '＋ New Folder…', LV = 3;
const NEW_NAME = 'New folder from X';
// Posts looked up since profile pictures were added carry lkv: LKV (see needsLookup).
const LKV = 7;   // 3: counts (likes, views…) were added; 4: YouTube details are taken from YouTube itself; 5: TikTok's are read again (its pages had outgrown what was read); 6: and TikTok slideshows; 7: and profiles
const LKV_X = 3;   // X posts didn't change at 4
const isNewLine = s => /^[+＋]\s*new folder/i.test(s);
const listText = s => NEW_FOLDER + '\n' + [...new Set(Object.values(s.folders).filter(f => f.id !== TRASH).map(f => String(f.name).replace(/[\r\n]+/g, ' ').trim()))]
  .filter(n => n && !isNewLine(n)).sort((a, b) => a.localeCompare(b)).map(n => n + '\n').join('');

const ytPlain = p => kindOf(p.id) === 'yt' && !/^https:\/\/i\.ytimg\.com\//.test(p.thumb || '');   // without its own picture
// A look-up that found nothing new still has to be remembered (by day), or it would run again at every sync.
const missed = p => +p.lk > 0 && ((+p.sa > 0 && p.lk - p.sa > 864e5) || (kindOf(p.id) === 'tt' && !p.pk) || ytPlain(p)) ? ['lk' + Math.floor(p.lk / 864e5)] : [];
// What matters for "did anything change": folder names, which folders each post is in, and its details.
const dh = p => p ? [String(p.text || '').length, p.name || '', p.handle || '', p.time || '', kindOf(p.id) === 'tt' ? (p.thumb ? 1 : 0) : p.thumb || '', p.partial ? 1 : 0, p.video ? 1 : 0, p.lk ? 1 : 0, p.w || 0,
  // Whether there's a profile picture, and whether it was looked up under the current rules: flags, not
  // the link itself, so two devices holding different links to the same picture don't keep swapping them.
  // The same goes for TikTok's pictures, whose links are new at every look-up.
  p.av ? 1 : 0, (+p.lkv || 0) >= LKV ? 1 : 0, +p.seen || 0, p.title || '', p.site || '', +p.sa || 0, ...(+p.da > 0 ? ['bin' + p.da] : []), ...(p.pk ? ['pk'] : []), ...missed(p)].join('|') : '';   // bin: only when there, so nothing else changes
function snap(s) {
  const f = {}, p = {};
  for (const id of Object.keys(s.folders)) f[id] = s.folders[id].name;
  for (const id of Object.keys(s.idx)) p[id] = { f: [...s.idx[id]].sort(), h: dh(s.posts[id]) };
  return { f, p };
}
const fpSnap = b => JSON.stringify([
  Object.keys(b.f).sort().map(k => [k, b.f[k]]),
  Object.keys(b.p).sort().map(k => [k, b.p[k].f, b.p[k].h])
]);
const fp = s => fpSnap(snap(s));

// ---------- merge ----------
// Fill in whatever one copy of a post has and the other lacks; the longer text wins.
function mergeDetails(a, b) {
  if (!a) return b ? { ...b } : null;
  if (!b) return { ...a };
  const m = { ...b, ...a };
  for (const k of ['name', 'time', 'thumb', 'w', 'h', 'av', 'title', 'site']) if (!a[k] && b[k]) m[k] = b[k];
  // Names and pictures can differ between look-ups and pages: the later look-up counts, and on a tie the
  // repository's copy (b), so two devices with different answers settle instead of taking turns.
  if ((+b.lk || 0) >= (+a.lk || 0)) {
    if (b.handle) { m.handle = b.handle; if (b.url) m.url = b.url; }
    for (const k of ['title', 'name', 'time', 'site']) if (b[k]) m[k] = b[k];
    if (b.thumb) { m.thumb = b.thumb; for (const k of ['w', 'h']) if (b[k]) m[k] = b[k]; else delete m[k]; }
  }
  if (!a.handle && b.handle) { m.handle = b.handle; m.url = b.url; }
  if (b.video) m.video = true;
  if (b.lk) m.lk = Math.max(a.lk || 0, b.lk);
  if (b.lkv) m.lkv = Math.max(a.lkv || 0, b.lkv);
  const at = String(a.text || ''), bt = String(b.text || '');
  if (bt.length > at.length) { m.text = bt; m.partial = !!b.partial; }
  else if (bt.length === at.length && a.partial && !b.partial) m.partial = false;
  if (a.saved && b.saved) m.saved = Math.min(a.saved, b.saved);
  if ((+b.sa || 0) > (+a.sa || 0) && b.st) { m.st = b.st; m.sa = b.sa; } else if (a.st) { m.st = a.st; m.sa = a.sa; } else { delete m.st; delete m.sa; }
  const as = +a.seen || 0, bs = +b.seen || 0;
  if (as || bs) m.seen = Math.abs(bs) > Math.abs(as) ? bs : as;
  // The latest move to Recently deleted wins (with the folders it came from).
  if ((+b.da || 0) > (+a.da || 0)) { m.da = b.da; m.bf = b.bf || []; } else if (+a.da > 0) { m.da = a.da; m.bf = a.bf || []; } else { delete m.da; delete m.bf; }
  return m;
}

// ---------- Recently deleted ----------
// A folder like any other (so an older version just shows it as a folder called "Recently deleted"),
// with a fixed id. Deleting a post moves it there; after KEEP_DAYS it's removed for good.
const TRASH = 'trash', TRASH_NAME = 'Recently deleted', KEEP_DAYS = 30;
const binned = (S, id) => Array.isArray(S.idx[id]) && S.idx[id].length === 1 && S.idx[id][0] === TRASH;
// Tidy a state after it changed: a post that is in Recently deleted and also in a real folder (deleted
// on one device while filed on another) is back; one there longer than KEEP_DAYS goes for good.
function tidyBin(S, now) {
  now = now || Date.now();
  let changed = false;
  for (const id of Object.keys(S.idx)) {
    const f = S.idx[id];
    if (!Array.isArray(f)) continue;
    if (!f.includes(TRASH)) {
      // Out of the bin (restored on another device): no bin marks left behind.
      const p = S.posts[id];
      if (p && (p.da || p.bf)) { delete p.da; delete p.bf; changed = true; }
      continue;
    }
    const p = S.posts[id];
    if (f.length > 1) {
      S.idx[id] = f.filter(x => x !== TRASH);
      if (p) { delete p.da; delete p.bf; }
      changed = true;
    } else if (!p || !(+p.da > 0)) {
      // There without a delete date: filed there by hand (by an older version, where it's just a folder).
      // Never deleted, so it isn't counted down: it goes to Inbox instead.
      let inbox = Object.values(S.folders).find(x => x.id !== TRASH && String(x.name).toLowerCase() === 'inbox');
      if (!inbox) { inbox = { id: newId(), name: 'Inbox', created: now }; S.folders[inbox.id] = inbox; }
      S.idx[id] = [inbox.id];
      changed = true;
    } else if (now - p.da > KEEP_DAYS * 864e5) {
      delete S.idx[id]; delete S.posts[id]; changed = true;
    }
  }
  if (Object.values(S.idx).some(f => f.includes(TRASH)) && !own(S.folders, TRASH)) {
    S.folders[TRASH] = { id: TRASH, name: TRASH_NAME, created: now }; changed = true;
  }
  return changed;
}

// Without a last-sync snapshot, a folder here that only matches a folder there by name (made on each
// device separately) is taken to be the same folder: this device's copy is renamed to the other's id.
function sameNames(L, R) {
  const taken = new Set(Object.keys(L.folders)), map = {};
  for (const id of Object.keys(L.folders)) {
    if (own(R.folders, id) || id === TRASH) continue;   // Recently deleted is never matched by name, either way
    const name = String(L.folders[id].name).toLowerCase();
    const hit = Object.keys(R.folders).find(r => r !== TRASH && !taken.has(r) && String(R.folders[r].name).toLowerCase() === name);
    if (hit) { map[id] = hit; taken.add(hit); }
  }
  if (!Object.keys(map).length) return L;
  const out = { folders: {}, idx: {}, posts: L.posts };
  for (const id of Object.keys(L.folders)) { const to = map[id] || id; out.folders[to] = { ...L.folders[id], id: to }; }
  for (const p of Object.keys(L.idx)) out.idx[p] = [...new Set(L.idx[p].map(f => map[f] || f))];
  return out;
}

// Three-way merge of this device (L) and the repository (R) against the last sync (base).
// Without a base (first sync) nothing is deleted: both sides are simply combined.
function merge(L, R, base) {
  const B = base || null, M = empty();
  if (!B) L = sameNames(L, R);
  // Did side S put any post into folder fid since the last sync?
  const added = (S, fid) => Object.keys(S.idx).some(p => S.idx[p].includes(fid) && !(own(B.p, p) && B.p[p].f.includes(fid)));
  for (const id of new Set([...Object.keys(L.folders), ...Object.keys(R.folders)])) {
    const l = L.folders[id], r = R.folders[id], inB = !!B && own(B.f, id), bn = inB ? B.f[id] : undefined;
    if (l && r) M.folders[id] = { ...r, ...l, name: inB && l.name === bn ? r.name : l.name };
    // A folder deleted on one side goes, unless the other side renamed it or put new posts in it meanwhile.
    else if (l) { if (!inB || l.name !== bn || added(L, id)) M.folders[id] = { ...l }; }
    else if (r) { if (!inB || r.name !== bn || added(R, id)) M.folders[id] = { ...r }; }
  }
  const ids = new Set([...Object.keys(L.idx), ...Object.keys(R.idx), ...(B ? Object.keys(B.p) : [])]);
  for (const id of ids) {
    const l = new Set(L.idx[id] || []), r = new Set(R.idx[id] || []);
    const b = new Set(B && own(B.p, id) ? B.p[id].f : []);
    const out = [];
    for (const x of new Set([...l, ...r])) {
      const keep = !B || (l.has(x) && r.has(x)) || (l.has(x) && !b.has(x)) || (r.has(x) && !b.has(x));
      if (keep && own(M.folders, x)) out.push(x);
    }
    if (!out.length) continue;
    const d = mergeDetails(L.idx[id] ? L.posts[id] : null, R.idx[id] ? R.posts[id] : null);
    if (!d) continue;
    M.idx[id] = out.sort();
    M.posts[id] = { ...d, id };
  }
  return M;
}

// ---------- folders that fill themselves ----------
// Rules are {folderId: {q, at}}: q is what the user typed (people or words, with commas between them), at is when.
// An empty q is a rule that was turned off; it is kept for a while so the other device hears of it.
const RULE_LEN = 200, RULE_KEEP = 180 * 864e5;
const plain = s => String(s || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
const cleanRule = q => str(q, RULE_LEN).replace(/\s+/g, ' ').trim().replace(/^[,\s]+|[,\s]+$/g, '');
function cleanRules(o) {
  const out = {};
  for (const id of Object.keys(o && typeof o === 'object' && !Array.isArray(o) ? o : {})) {
    const v = o[id];
    if (id && id !== TRASH && id.length <= 40 && v && typeof v === 'object' && +v.at > 0) out[id] = { q: cleanRule(v.q), at: Math.round(+v.at) };
  }
  return out;
}
const rulesKey = o => { const k = Object.keys(o).sort(); return k.length ? JSON.stringify(k.map(id => [id, o[id].q, o[id].at])) : ''; };
// The latest change to a folder's rule counts, whichever device it was made on.
function mergeRules(a, b) {
  const out = { ...cleanRules(a) };
  for (const [id, v] of Object.entries(cleanRules(b))) if (!own(out, id) || v.at > out[id].at || (v.at === out[id].at && v.q > out[id].q)) out[id] = v;
  return out;
}
// Only rules of folders there still are. L: this device's folders, whose ids can have changed at the first sync (sameNames).
function keepRules(rules, folders, L, now) {
  const out = {};
  for (const [id, v] of Object.entries(rules)) {
    if (!v.q && now - v.at > RULE_KEEP) continue;
    if (own(folders, id)) { if (!own(out, id) || v.at > out[id].at) out[id] = v; continue; }
    const name = L && own(L, id) && String(L[id].name).toLowerCase(), to = name && Object.values(folders).find(f => f.id !== TRASH && String(f.name).toLowerCase() === name);
    if (to && !own(rules, to.id)) out[to.id] = v;
  }
  return out;
}
// Storing what a sync worked out (next, from prev), without losing a change made here meanwhile (cur).
function newRules(cur, next, prev) {
  const out = mergeRules(cur, next);
  for (const id of Object.keys(prev)) if (!own(next, id) && own(out, id) && out[id].at <= prev[id].at) delete out[id];
  return out;
}
// Two folders became one, or one is gone: its rule moves along or goes too. null: there was none.
function moveRule(all, from, to) {
  const rules = cleanRules(all), was = rules[from];
  if (!own(rules, from)) return null;
  delete rules[from];
  if (to && was.q) rules[to] = { q: cleanRule([own(rules, to) && rules[to].q, was.q].filter(Boolean).join(', ')), at: Date.now() };
  return rules;
}
// Does a post belong to what was typed? One of the things between commas is enough. @name is only the person who
// posted it; anything else is that person's name, or those words in the post (whole words, a plural s is fine).
function ruleHits(q, p) {
  if (!p) return false;
  const handle = plain(p.handle), name = plain(p.name).replace(/^@/, '');
  let text = null;
  for (let t of cleanRule(q).split(',')) {
    t = plain(t);
    const at = t.startsWith('@');
    if (at) t = t.slice(1).trim();
    if (!t) continue;
    if (t === handle || t === name) return true;
    if (at) continue;
    if (text === null) text = plain([p.name, p.title, p.text].filter(Boolean).join(' \n '));
    for (let i = text.indexOf(t); i >= 0; i = text.indexOf(t, i + 1)) {
      const end = i + t.length;
      if (/[\p{L}\p{N}]/u.test(t[0]) && i && /[\p{L}\p{N}]/u.test(text[i - 1])) continue;
      if (!/[\p{L}\p{N}]/u.test(t[t.length - 1]) || /^s?(?![\p{L}\p{N}])/u.test(text.slice(end, end + 2))) return true;
    }
  }
  return false;
}
// The folders a new save also goes into. was: what was known of it before its details were looked up; what it matched
// then was already done (and perhaps taken back), so only a new match counts.
function autoFolders(rules, p, folders, was) {
  return Object.keys(rules || {}).filter(id => id !== TRASH && own(folders, id) && rules[id].q && (+p.saved || 0) >= rules[id].at && ruleHits(rules[id].q, p) && !(was && ruleHits(rules[id].q, was)));
}
// During a sync: links shared from a phone, and saves whose details have just been looked up for the first time.
// Changes M; gives what was added as [[postId, folderId], …].
function fillFolders(M, rules, before) {
  const added = [];
  if (Object.values(rules).some(r => r.q)) for (const [id, was] of before) {
    const p = M.posts[id];
    if (!p || !own(M.idx, id) || binned(M, id) || (was && !(+p.lk > 0))) continue;
    const more = autoFolders(rules, p, M.folders, was).filter(f => !M.idx[id].includes(f));
    if (more.length) { M.idx[id] = [...M.idx[id], ...more].sort(); for (const f of more) added.push([id, f]); }
  }
  return added;
}
// A sync that has to go round again: a post deleted here since a rule added it to a folder stays deleted (otherwise that
// folder, which this device hadn't seen yet, would bring it back).
function undoFill(M, L, added) {
  for (const [id, f] of added) {
    if (!own(M.idx, id) || (own(L.idx, id) && !binned(L, id))) continue;
    M.idx[id] = M.idx[id].filter(x => x !== f);
    if (!M.idx[id].length) { delete M.idx[id]; delete M.posts[id]; }
  }
}
// The posts a sync may look up for the first time, as they are before it.
const unread = M => Object.keys(M.idx).filter(id => M.posts[id] && !(+M.posts[id].lk > 0)).map(id => [id, M.posts[id]]);

// ---------- inbox (posts shared from the X app) ----------
function parseInbox(text) {
  text = String(text || '');
  const link = parseLink(text);
  if (!link) return null;
  // Apps often share "Look at this https://…": a line holding a link is the link, not a folder name.
  const names = text.split(/\r?\n/).map(s => s.trim()).filter(s => s && !isNewLine(s) && !/https?:\/\//i.test(s));
  const nf = text.split(/\r?\n/).some(s => isNewLine(s.trim()));
  return { id: link.id, handle: link.handle || '', url: link.url, names: names.map(n => n.slice(0, 40)), nf };
}
function applyInbox(M, items, now) {
  for (const it of items) {
    const fids = [];
    // A name that isn't one of your folders yet is the one typed in the shortcut: that's the new folder.
    // Without one, a fresh "New folder from X" (named so the apps can spot it and ask for a name).
    const typed = it.names.some(n => !Object.values(M.folders).some(x => x.id !== TRASH && String(x.name).toLowerCase() === n.toLowerCase()));
    if (it.nf && !typed) {
      const taken = new Set(Object.values(M.folders).filter(x => x.id !== TRASH).map(x => String(x.name).toLowerCase()));
      let name = NEW_NAME;
      for (let n = 2; taken.has(name.toLowerCase()); n++) name = NEW_NAME + ' ' + n;
      const f = { id: newId(), name, created: now };
      M.folders[f.id] = f;
      fids.push(f.id);
    }
    for (const name of it.names.length || it.nf ? it.names : ['Inbox']) {
      let f = Object.values(M.folders).find(x => x.id !== TRASH && String(x.name).toLowerCase() === name.toLowerCase());   // never into Recently deleted
      if (!f) { f = { id: newId(), name, created: now }; M.folders[f.id] = f; }
      fids.push(f.id);
    }
    M.idx[it.id] = [...new Set([...(M.idx[it.id] || []), ...fids])].sort();
    if (!M.posts[it.id]) M.posts[it.id] = cleanPost(it.id, { handle: it.handle, url: it.url, saved: now });
  }
}

// ---------- FxTwitter look-ups ----------
// Returns details, null if the post doesn't exist (or is private), undefined when offline (try later),
// or 'odd' for any other answer (counted, so a post isn't looked up forever).
async function lookup(id, fetchFn) {
  let r;
  try { r = await fetchFn(FX + id, { headers: { Accept: 'application/json' } }); } catch { return undefined; }
  let j = null;
  try { j = await r.json(); } catch {}
  const t = j && j.tweet;
  if (!t) {
    const code = j && (+j.code || 0), msg = String((j && j.message) || '');
    if (r.status === 404 || r.status === 401 || code === 404 || code === 401 || /NOT_FOUND|PRIVATE/i.test(msg)) return null;
    return 'odd';
  }
  const media = (t.media && Array.isArray(t.media.all)) ? t.media.all : [];
  const first = media[0];
  const thumb = first ? pbs(first.type === 'photo' ? first.url : first.thumbnail_url) : '';
  const out = {
    handle: (t.author && t.author.screen_name) || '', name: str(t.author && t.author.name, 80),
    text: str(t.text, MAX_TEXT), partial: false,
    time: t.created_timestamp ? new Date(t.created_timestamp * 1000).toISOString() : '',
    thumb, video: media.some(x => x && (x.type === 'video' || x.type === 'gif')),
    av: avUrl(t.author && t.author.avatar_url),
    st: { v: t.views, l: t.likes, r: t.retweets, c: t.replies, s: t.bookmarks, q: t.quotes }
  };
  if (thumb && first.width > 0 && first.height > 0) { out.w = first.width; out.h = first.height; }
  return out;
}
const oddTries = new Map();
// A post needs a look-up when it has no details at all, or no profile picture and hasn't been looked
// up since pictures were added (LKV): then it's looked up once, and only gaps are filled in.
// Other links are looked up once (lk). YouTube can be asked from anywhere; TikTok, Reddit, Instagram,
// Threads and web pages only from the PC extension (pages = true), as those sites don't answer web apps.
const ANYWHERE = new Set(['yt']);
// Counts: X anywhere; TikTok, Reddit and YouTube views from the PC. Read once for every post, then
// again weekly for two months after it was saved, while they still change.
const STATS = new Set(['x', 'tt', 'rd', 'yt']), DAY = 864e5;
const wantsStats = (p, pages) => {
  const k = kindOf(p.id);
  if (!STATS.has(k) || (k !== 'x' && !pages)) return false;
  if (!p.sa) return (+p.lkv || 0) < LKV_X;
  return Date.now() - (+p.saved || 0) < 60 * DAY && Date.now() - Math.max(+p.sa || 0, +p.lk || 0) > 7 * DAY;
};
// A YouTube video saved with the site's generic details (its logo, "YouTube") is looked up once more.
// (and again if another device brought those details back), daily for two weeks, then weekly.
const stale = p => Date.now() - (+p.lk || 0) > (Date.now() - (+p.saved || 0) < 14 * DAY ? DAY : 7 * DAY);
const ytJunk = p => ytPlain(p) && ((+p.lkv || 0) < 5 || stale(p));
// TikToks looked up before version 5 got nothing, so they're read once more; one still without a kept
// picture is tried again daily for two weeks after it was saved, then weekly.
const ttJunk = p => siteOf(p) === 'tt' && !p.pk && ((+p.lkv || 0) < (p.thumb && !ttUser(p) ? 5 : 7) || stale(p));
const needsLookup = (p, pages) => !!p && (wantsStats(p, pages) || ytJunk(p) || (pages && ttJunk(p)) || (kindOf(p.id) !== 'x' ? !p.lk && (!!pages || ANYWHERE.has(kindOf(p.id))) : ((!p.lk && !p.name && !p.text) || (!p.av && (+p.lkv || 0) < LKV_X))));
// hold: posts not to ask for until a given time (id -> time; 'tt' = all of them), kept by the PC
// between syncs, so a check page from TikTok isn't answered with more visits.
// A link whose site can't be reached waits there too, so it doesn't hold up the others.
const held = (p, hold) => !!hold && Math.max(siteOf(p) === 'tt' && hold.get('tt') || 0, hold.get(p.id) || 0) > Date.now();
async function enrich(M, fetchFn, budget, pages, hold) {
  let n = 0, down = 0;
  const t0 = Date.now();
  for (const id of Object.keys(M.idx)) {
    if (n >= budget || Date.now() - t0 > 25000) break;   // slow sites: sync what there is, the rest next time
    const p = M.posts[id];
    if (!needsLookup(p, pages) || held(p, hold)) continue;
    n++;
    const d = kindOf(id) === 'x' ? await lookup(id, fetchFn) : await lookupLink(id, p, fetchFn, pages);
    if (d === undefined) {   // offline: try the rest later. Or only this site is gone: go on with the others
      if (!hold || (typeof navigator === 'object' && navigator && navigator.onLine === false)) break;
      hold.set(id, Date.now() + 10 * 60000);
      if (++down >= 3) break;
      continue;
    }
    down = 0;
    if (d && typeof d === 'object' && cleanStats(d.st)) d.sa = Date.now();
    if (d === 'odd' && hold && siteOf(p) === 'tt') { hold.set(id, Date.now() + DAY); hold.set('tt', Date.now() + 15 * 60000); continue; }
    if (d === 'odd') {
      // Counted only in memory, so a passing hiccup doesn't change anything; a post that keeps
      // getting odd answers is marked after 4 so it isn't looked up forever.
      const tries = (oddTries.get(id) || 0) + 1;
      oddTries.set(id, tries);
      if (tries >= 4) M.posts[id] = { ...p, lk: Date.now(), lkv: LKV };
      continue;
    }
    M.posts[id] = d ? { ...mergeDetails(p, cleanPost(id, { ...d, saved: p.saved, url: kindOf(id) === 'x' ? d.url : p.url })), lk: Date.now(), lkv: LKV } : { ...p, lk: Date.now(), lkv: LKV };
    if (d && !p.handle && d.handle && kindOf(id) === 'x') M.posts[id].url = postUrl(id, d.handle);
    // A short TikTok link (tiktok.com/t/…): keep the video's real address, which can also be played here.
    if (d && d.real && kindOf(id) === 'tt') M.posts[id].url = d.real;
    // For YouTube, TikTok and Reddit the site's own answer is right: it replaces whatever the page gave
    // when it was saved (which can be another page's title and picture on sites that don't reload).
    if (d && typeof d === 'object' && (d.prof || ['yt', 'tt', 'rd'].includes(kindOf(id)))) {
      const c = cleanPost(id, { ...d, saved: p.saved, url: p.url }), q = M.posts[id];
      for (const k of ['title', 'name', 'thumb', ...(d.prof ? ['handle', 'text', 'av', 'site'] : [])]) if (c[k]) q[k] = c[k];
      if (c.thumb) { if (c.w) { q.w = c.w; q.h = c.h; } else { delete q.w; delete q.h; } }
    }
  }
  return n;
}

// Only the counts of one post, for keeping them fresh: { st, sa }; { at } when there are none to be had
// (gone, private, or the site doesn't say), so the old ones stay; undefined: couldn't ask just now.
const hasCounts = p => !!p && STATS.has(kindOf(p.id)) && !ttUser(p);
const oddRun = {};   // odd answers in a row, per site
async function counts(p, fetchFn, pages, hold) {
  const k = kindOf(p.id);
  if (!STATS.has(k) || (k !== 'x' && !pages) || held(p, hold) || (hold && hold.get(k) > Date.now())) return undefined;
  const d = k === 'x' ? await lookup(p.id, fetchFn) : await lookupLink(p.id, p, fetchFn, pages);
  if (d === undefined) return undefined;
  // An odd answer: leave this post alone for a while; and its whole site, if it's TikTok (a check page) or
  // the third in a row (too many questions).
  oddRun[k] = d === 'odd' ? (oddRun[k] || 0) + 1 : 0;
  if (d === 'odd') {
    if (hold) { hold.set(p.id, Date.now() + (k === 'tt' ? DAY : DAY / 4)); if (k === 'tt' || oddRun[k] >= 3) hold.set(k, Date.now() + 15 * 60000); }
    return undefined;
  }
  const st = cleanStats(d && d.st);
  return st ? { st, sa: Date.now() } : { at: Date.now() };
}

// ---------- other links ----------
// Same answers as lookup(): details, null (gone or private), undefined (offline), 'odd'.
// Sent without your logins, except to Instagram and Threads (login: true), which show nothing to a stranger.
async function getUrl(fetchFn, u, json, login, max = 400000, got = {}) {   // got.url: where it ended up
  let r;
  try { r = await fetchFn(u, { headers: { Accept: json ? 'application/json' : 'text/html' }, credentials: login ? 'include' : 'omit' }); } catch { return undefined; }
  got.url = r.url || u;
  if (r.status === 404 || r.status === 410 || r.status === 401 || r.status === 400) return null;
  if (!r.ok) return 'odd';
  try {
    if (json) return await r.json();
    const t = await r.text();
    return t.slice(0, max);
  } catch (e) { return !json || /Abort|Timeout/.test((e && e.name) || '') ? undefined : 'odd'; }   // cut off part-way: as if it couldn't be reached
}
const ent = s => String(s || '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|#39);/gi, (m, e) => {
  e = e.toLowerCase();
  if (e[0] === '#') { const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1); try { return String.fromCodePoint(n); } catch { return ''; } }
  return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e] || "'";
});
// The title, description, picture and site name a page gives for link previews (Open Graph tags).
function pageInfo(html, base) {
  const head = html.slice(0, 300000);
  const meta = k => {
    for (const m of head.matchAll(/<meta\b[^>]*>/gi)) {
      const tag = m[0], key = /(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(tag);
      if (key && key[1].toLowerCase() === k) { const c = /content\s*=\s*("([^"]*)"|'([^']*)')/i.exec(tag); if (c) return ent(c[2] != null ? c[2] : c[3]).trim(); }
    }
    return '';
  };
  const abs = u => { if (!u) return ''; try { const x = new URL(u, base); return x.protocol === 'https:' ? x.href : ''; } catch { return ''; } };
  const tt = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head);
  return {
    title: str(meta('og:title') || meta('twitter:title') || (tt ? ent(tt[1]).replace(/\s+/g, ' ').trim() : ''), 300),
    text: str(meta('og:description') || meta('description') || meta('twitter:description'), 2000),
    thumb: abs(meta('og:image') || meta('og:image:url') || meta('twitter:image')),
    site: str(meta('og:site_name'), 80),
    time: str(meta('article:published_time'), 40),
    video: /^video/i.test(meta('og:type'))
  };
}
async function lookupLink(id, p, fetchFn, pages) {
  const kind = kindOf(id), key = id.slice(id.indexOf(':') + 1);
  if (kind === 'yt') {
    const j = await getUrl(fetchFn, 'https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + key), true);
    const out = { site: 'YouTube', thumb: `https://i.ytimg.com/vi/${key}/hqdefault.jpg`, w: 480, h: 360, video: true };
    if (j && typeof j === 'object') { out.title = str(j.title, 300); out.name = str(j.author_name, 80); }
    else if (!pages) return j;   // the iPhone has nothing else to ask
    if (pages) {
      // The video's page carries its view count (the PC can read it; the iPhone can't), and its
      // title and channel too, for when the embed service refuses.
      const html = await getUrl(fetchFn, 'https://www.youtube.com/watch?v=' + key, false, false, 3e6);
      if (typeof html === 'string') {
        const d = /"videoDetails":\{[^]*?"viewCount":"(\d+)"/.exec(html), l = /"likeCount":"?(\d+)/.exec(html);
        if (d) out.st = { v: +d[1], ...(l ? { l: +l[1] } : {}) };
        if (!out.title) {
          const vd = /"videoDetails":\{"videoId":"[\w-]{11}","title":"((?:[^"\\]|\\.)*)"/.exec(html), au = /"ownerChannelName":"((?:[^"\\]|\\.)*)"/.exec(html);
          const un = s => { try { return JSON.parse('"' + s + '"'); } catch { return s; } };
          if (vd) out.title = str(un(vd[1]), 300);
          if (au) out.name = str(un(au[1]), 80);
        }
      }
      if (!out.title && !out.st) return (j === null || html === null) ? null : 'odd';
    }
    return out;
  }
  if (kind === 'tt' || ttUser({ id, url: p.url })) {
    // TikTok's page carries the post's details as JSON (its embed service no longer does).
    // The details end past 420,000 characters, so nearly the whole page is needed.
    const got = {};
    let html = await getUrl(fetchFn, p.url || '', false, false, 3e6, got);
    // A slideshow's own page leaves its details out; the same post at a video address has them.
    const slides = /^https:\/\/www\.tiktok\.com\/@([\w.]{1,40})\/photo\/(\d{5,25})/.exec(got.url || '');
    if (typeof html === 'string' && slides) html = await getUrl(fetchFn, `https://www.tiktok.com/@${slides[1]}/video/${slides[2]}`, false, false, 3e6);
    if (typeof html !== 'string') return html;
    let s = null, d = null;
    try {
      const m = html.match(/id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/);
      d = m && JSON.parse(m[1]);
      const v = d && d.__DEFAULT_SCOPE__ && d.__DEFAULT_SCOPE__['webapp.video-detail'];
      s = v && v.itemInfo && v.itemInfo.itemStruct;
    } catch {}
    // A profile: its name, bio and round picture. (The page's own title is the same for every one.)
    const ud = !s && d && d.__DEFAULT_SCOPE__ && d.__DEFAULT_SCOPE__['webapp.user-detail'], us = ud && ud.userInfo && ud.userInfo.user;
    if (us && /^[\w.]{1,40}$/.test(us.uniqueId || '')) return { prof: true, title: 'TikTok profile', name: str(us.nickname || us.uniqueId, 80), handle: us.uniqueId, text: str(us.signature, MAX_TEXT),
      av: webUrl(us.avatarMedium || us.avatarLarger || us.avatarThumb), site: 'TikTok', ...(kind === 'tt' ? { real: 'https://www.tiktok.com/@' + us.uniqueId } : {}) };
    if (!s) return d && d.__DEFAULT_SCOPE__ ? null : 'odd';   // a real TikTok page without the video: gone or private. Otherwise a check page
    const a = s.author || {}, vid = s.video || {}, im = s.imagePost && (s.imagePost.cover || (s.imagePost.images || [])[0]);
    const still = im && im.imageURL && (im.imageURL.urlList || [])[0];   // a photo post
    const out = { text: str(s.desc, MAX_TEXT), name: str(a.nickname, 80), handle: /^[\w.]{1,40}$/.test(a.uniqueId || '') ? a.uniqueId : '',
      time: +s.createTime > 0 ? new Date(s.createTime * 1000).toISOString() : '', thumb: webUrl(vid.cover || vid.originCover || still), video: !s.imagePost, site: 'TikTok' };
    if (+vid.width > 0 && +vid.height > 0) { out.w = +vid.width; out.h = +vid.height; }
    else if (im && +im.imageWidth > 0 && +im.imageHeight > 0) { out.w = +im.imageWidth; out.h = +im.imageHeight; }
    if (!/^\d+$/.test(key) && out.handle && /^\d{5,25}$/.test(s.id || '')) out.real = `https://www.tiktok.com/@${out.handle}/video/${s.id}`;
    if (/^https:\/\//.test(a.avatarThumb || '')) out.av = webUrl(a.avatarThumb);
    const n = { ...(s.stats || {}), ...(s.statsV2 || {}) };
    out.st = { v: n.playCount, l: n.diggCount, r: n.shareCount, c: n.commentCount, s: n.collectCount };
    return out;
  }
  if (kind === 'rd') {
    const j = await getUrl(fetchFn, `https://www.reddit.com/comments/${key}.json?raw_json=1&limit=1`, true);
    if (j === 'odd' || (j && !Array.isArray(j))) {
      // Refused (Reddit sometimes blocks this): its embed service still gives the title.
      const e = await getUrl(fetchFn, 'https://www.reddit.com/oembed?url=' + encodeURIComponent(p.url || `https://www.reddit.com/comments/${key}/`), true);
      if (!e || typeof e !== 'object') return e;
      return { title: str(ent(e.title), 300), name: e.author_name ? str('u/' + e.author_name, 80) : '', site: 'Reddit' };
    }
    if (!j || typeof j !== 'object') return j;
    const d = j[0] && j[0].data && j[0].data.children && j[0].data.children[0] && j[0].data.children[0].data;
    if (!d) return 'odd';
    const img = d.preview && d.preview.images && d.preview.images[0] && d.preview.images[0].source;
    const out = { title: str(d.title, 300), text: str(d.selftext, MAX_TEXT), name: d.author ? 'u/' + d.author : '', handle: d.subreddit || '', site: 'Reddit',
      time: d.created_utc ? new Date(d.created_utc * 1000).toISOString() : '', video: !!d.is_video,
      thumb: img ? webUrl(ent(img.url)) : /^https:/.test(d.thumbnail || '') ? webUrl(d.thumbnail) : '' };
    if (img && img.width > 0 && img.height > 0) { out.w = img.width; out.h = img.height; }
    out.st = { l: d.score, c: d.num_comments };
    return out;
  }
  // Instagram, Threads, any web page: the page's own preview tags.
  if (!webUrl(p.url)) return null;
  const html = await getUrl(fetchFn, p.url, false, kind === 'ig' || kind === 'th');
  if (typeof html !== 'string') return html;
  const i = pageInfo(html, p.url);
  if (kind === 'ig' || kind === 'th') { i.site = kind === 'ig' ? 'Instagram' : 'Threads'; }
  return i;
}

// ---------- kept pictures ----------
// TikTok's picture links stop working after two days. The PC keeps a small copy of each picture and
// puts it in your private repository (pics/), where every device can get it. pk on a post: it's there.
const PICS = 'pics/';
const picPath = id => { const m = /^(tt|w):(\w{5,25})$/.exec(id); return m ? PICS + m[1] + '-' + m[2] + '.webp' : ''; };
// The picture to keep a copy of: a TikTok's, or a TikTok profile's round one. '' for anything else.
const picUrl = p => ttUser(p) ? p.av || '' : kindOf(p.id) === 'tt' ? p.thumb || '' : '';
// The picture; null when it isn't there; undefined when it couldn't be fetched just now.
async function fetchPic(cfg, id, fetchFn) {
  const path = picPath(id);
  if (!path || !cfg || !validRepo(cfg.repo) || !validKey(cfg.token)) return null;
  try {
    const r = await (fetchFn || ((u, o) => fetch(u, o)))(`${API}/repos/${cfg.repo}/contents/${path}`, { headers: { Authorization: `Bearer ${cleanKey(cfg.token)}`, Accept: 'application/vnd.github.raw' }, cache: 'no-store' });
    return r.ok ? new Blob([await r.arrayBuffer()], { type: 'image/webp' }) : r.status === 404 ? null : undefined;
  } catch { return undefined; }
}

// ---------- GitHub ----------
const cleanKey = k => String(k || '').trim().replace(/^bearer\s+/i, '').replace(/\s+/g, '');
const validKey = k => /^[\x21-\x7e]{10,300}$/.test(cleanKey(k));
function github(repo, token, fetchFn, api) {
  token = cleanKey(token);
  const base = `${api || API}/repos/${repo}`;
  return async (path, opt = {}, raw = false) => {
    const headers = { Authorization: `Bearer ${token}`, Accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json' };
    if (opt.body) headers['Content-Type'] = 'application/json';
    let r;
    try { r = await fetchFn(base + path, { ...opt, headers, cache: 'no-store' }); }
    catch { const e = new Error('offline'); e.status = 0; throw e; }
    if (!r.ok) {
      const e = new Error('GitHub ' + r.status); e.status = r.status;
      try { e.detail = (await r.json()).message || ''; } catch {}
      throw e;
    }
    if (raw) return r.text();
    return r.status === 204 ? null : r.json();
  };
}
const b64 = s => { const u = new TextEncoder().encode(s); let bin = ''; for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(bin); };
const validRepo = r => /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(r || '');

function describe(e) {
  const s = e && e.status;
  if (e && e.message === 'public') return 'That repository is public. Make it private first, so only you can see your folders.';
  if (e && e.message === 'repo') return 'Write the repository as yourname/repository-name.';
  if (e && e.message === 'key') return "That access key doesn't look right. Copy it again from GitHub and paste only the key.";
  if (s === 0) return "Offline. It'll sync when you're back online.";
  if (s === 401) return "The access key isn't valid or has expired. Make a new one and paste it here.";
  if (s === 403 && /rate limit/i.test((e && e.detail) || '')) return 'GitHub asked to slow down. It will try again in a few minutes.';
  if (s === 403) return "The access key can't change that repository. Give it Contents: Read and write.";
  if (s === 404) return "Can't find that repository. Check its name, and that the access key may use it.";
  return "Couldn't sync just now. It will try again.";
}

// links.json: the folders, and only the links that aren't X posts.
function linksOnly(M) {
  const b = toBackup(M);
  for (const id of Object.keys(b.idx)) if (kindOf(id) === 'x') { delete b.idx[id]; delete b.posts[id]; }
  return b;
}

// ---------- the sync ----------
// The adapter connects this engine to one app's storage:
//   loadCfg() / saveCfg(cfg)    cfg = {repo, token, branch, previews}
//   loadBase() / saveBase(base) snapshot of the last sync
//   read()                      the current state
//   write(next, prev)           store `next`, but only if the data still equals `prev`; resolve true if written
//   loadRules() / saveRules(next, prev)   the rules of folders that fill themselves (store newRules(now, next, prev))
// The answer's `also` lists what those rules added: [[postId, folderId], …].
async function syncNow(ad, opts = {}) {
  const fetchFn = opts.fetch || ((u, o) => fetch(u, o));
  const cfg = (await ad.loadCfg()) || {};
  const previews = cfg.previews !== false;
  const budget = opts.lookups == null ? 12 : opts.lookups;
  const due = p => needsLookup(p, opts.pages) && !held(p, opts.hold);
  // Pictures this device has a copy of: opts.pics = { ids(), get(id) -> base64 }.
  const mine = opts.pics ? await opts.pics.ids().catch(() => []) : [];

  const loadRules = async () => cleanRules(ad.loadRules ? await ad.loadRules() : null);
  let told = [];   // what the rules added
  const mineThen = new Set();   // of those, the posts this device had when a rule added them

  // Sync is off: only fill in previews for posts saved from a link.
  if (!cfg.repo || !cfg.token) {
    if (!previews) return { state: 'off' };
    for (let attempt = 0; attempt < 3; attempt++) {
      const L = await ad.read();
      if (!Object.keys(L.idx).some(id => due(L.posts[id]))) break;
      const M = JSON.parse(JSON.stringify(L)), before = unread(M);
      await enrich(M, fetchFn, budget, opts.pages, opts.hold);
      told = fillFolders(M, await loadRules(), before);
      if (fp(M) === fp(L) || await ad.write(M, L)) break;
      told = [];
    }
    return { state: 'off', ...(told.length ? { also: told } : {}) };
  }
  if (!validRepo(cfg.repo)) throw new Error('repo');
  if (!validKey(cfg.token)) throw new Error('key');
  const call = github(cfg.repo, cfg.token, fetchFn, opts.api);

  for (let attempt = 0; attempt < 5; attempt++) {
    if (!cfg.branch) {
      const info = await call('');
      if (!info.private) throw new Error('public');
      cfg.branch = info.default_branch || 'main';
      await ad.saveCfg(cfg);
    }
    const stored = await ad.loadBase();
    let base = stored && stored.repo === cfg.repo ? stored : null;
    const L = await ad.read(), LR = await loadRules();

    let commit = null;
    try { commit = (await call(`/git/ref/heads/${encodeURIComponent(cfg.branch)}`)).object.sha; }
    catch (e) { if (e.status !== 404 && e.status !== 409) throw e; }
    if (!commit) {
      // A brand-new, empty repository: the first file has to go in through the contents API.
      await call(`/contents/${DATA}`, { method: 'PUT', body: JSON.stringify({ message: 'Start Post folders sync', content: b64(JSON.stringify(toBackup(L))) }) });
      cfg.branch = '';
      continue;
    }
    // A repository deleted and made again under the same name no longer has the last-synced commit:
    // then the old snapshot means nothing there, so combine without it (nothing is deleted).
    if (base && base.commit && base.commit !== commit) {
      try { await call(`/git/commits/${base.commit}`); }
      catch (e) { if (e.status === 404 || e.status === 422) base = null; else throw e; }
    }
    const pending = (previews && Object.keys(L.idx).some(id => due(L.posts[id]))) || mine.some(id => own(L.idx, id) && L.posts[id] && !L.posts[id].pk);
    if (base && base.commit === commit && base.lv === LV && fpSnap(base) === fp(L) && !pending && (!ad.loadRules || base.rk === rulesKey(LR))) {
      return { state: 'ok', at: Date.now(), posts: Object.keys(L.idx).length, folders: Object.keys(L.folders).length, inbox: 0 };
    }

    const tree = await call(`/git/trees/${commit}?recursive=1`);
    const files = Array.isArray(tree.tree) ? tree.tree : [];
    const dataE = files.find(x => x.path === DATA && x.type === 'blob');
    const listE = files.find(x => x.path === LIST && x.type === 'blob');
    const linksE = files.find(x => x.path === LINKS && x.type === 'blob');
    const inboxAll = files.filter(x => x.type === 'blob' && x.path.startsWith(INBOX));
    const inboxE = inboxAll.slice(0, 50), more = inboxAll.length > 50;
    let R = empty(), parsed = null;
    if (dataE) {
      try { parsed = JSON.parse(await call(`/git/blobs/${dataE.sha}`, {}, true)); } catch (e) { if (e.status != null) throw e; }
      R = fromBackup(parsed);
    }
    let linksOk = !linksE, dropped = false;
    if (linksE) {
      // What an older version dropped from data.json is still here (with its folders, if they're gone too).
      let lj = null;
      try { lj = JSON.parse(await call(`/git/blobs/${linksE.sha}`, {}, true)); } catch (e) { if (e.status != null) throw e; }
      const X = fromBackup(lj);
      linksOk = !!lj && Array.isArray(lj.folders);
      for (const id of Object.keys(X.idx)) {
        if (own(R.idx, id)) continue;
        for (const f of X.idx[id]) if (!own(R.folders, f)) R.folders[f] = X.folders[f];
        R.idx[id] = X.idx[id]; R.posts[id] = X.posts[id];
        dropped = true;   // data.json lacks it: write it back
      }
    }
    // If data.json is missing or damaged, its emptiness doesn't mean "everything was deleted":
    // combine without the last-sync snapshot, so nothing on this device is removed.
    const valid = !!parsed && typeof parsed === 'object' && Array.isArray(parsed.folders);
    const M = merge(L, R, valid ? base : null);
    // A damaged file counts as empty: the rules here are then written again.
    const rulesE = files.find(x => x.path === RULES && x.type === 'blob');
    let RR = {};
    if (rulesE) { try { RR = cleanRules(JSON.parse(await call(`/git/blobs/${rulesE.sha}`, {}, true))); } catch (e) { if (e.status != null) throw e; } }
    const items = [];
    for (const e of inboxE) {
      try { const it = parseInbox(await call(`/git/blobs/${e.sha}`, {}, true)); if (it) items.push(it); }
      catch (err) { if (err.status !== 404) throw err; }
    }
    undoFill(M, L, told.filter(x => mineThen.has(x[0])));
    const had = new Set(Object.keys(M.idx).filter(id => !binned(M, id)));
    applyInbox(M, items, Date.now());
    tidyBin(M, Date.now());
    const MR = keepRules(mergeRules(LR, RR), M.folders, L.folders, Date.now());
    const before = new Map(unread(M));
    for (const it of items) if (!had.has(it.id)) before.set(it.id, null);   // new: nothing was matched yet
    if (previews) await enrich(M, fetchFn, budget, opts.pages, opts.hold);
    const filled = fillFolders(M, ad.loadRules ? MR : {}, before);
    told.push(...filled);
    for (const [id] of filled) if (own(L.idx, id)) mineThen.add(id);

    // Pictures not in the repository yet, a few at a time. One that fails is tried at a later sync.
    const there = new Set(files.filter(x => x.path.startsWith(PICS)).map(x => x.path)), pics = [];
    for (const id of mine) {
      if (pics.length >= 20) break;
      const path = picPath(id);
      if (!path || !own(M.idx, id) || !M.posts[id]) continue;
      if (!there.has(path)) {
        try {
          const content = await opts.pics.get(id);
          if (!content) continue;
          pics.push({ path, mode: '100644', type: 'blob', sha: (await call('/git/blobs', { method: 'POST', body: JSON.stringify({ content, encoding: 'base64' }) })).sha });
        } catch { break; }
      }
      if (!M.posts[id].pk) M.posts[id] = { ...M.posts[id], pk: 1 };
    }
    // Marked as kept, but the file isn't there (a new repository, a post brought back): not marked any
    // more, so the PC adds it again.
    if (!tree.truncated) {
      for (const x of pics) there.add(x.path);
      for (const id of Object.keys(M.idx)) if (M.posts[id] && M.posts[id].pk && !there.has(picPath(id))) { M.posts[id] = { ...M.posts[id] }; delete M.posts[id].pk; }
    }

    let head = commit;
    const others = Object.keys(M.idx).some(id => kindOf(id) !== 'x');
    if (fp(M) !== fp(R) || pics.length || inboxE.length || !valid || !listE || !linksOk || dropped || (others && !linksE) || !(base && base.lv === LV) || (ad.loadRules && rulesKey(MR) !== rulesKey(RR))) {   // folders.txt too: a new repository starts with data.json only
      const blob = await call('/git/blobs', { method: 'POST', body: JSON.stringify({ content: JSON.stringify(toBackup(M)), encoding: 'utf-8' }) });
      const list = await call('/git/blobs', { method: 'POST', body: JSON.stringify({ content: listText(M), encoding: 'utf-8' }) });
      const entries = [
        { path: DATA, mode: '100644', type: 'blob', sha: blob.sha },
        { path: LIST, mode: '100644', type: 'blob', sha: list.sha },
        { path: LINKS, mode: '100644', type: 'blob', sha: (await call('/git/blobs', { method: 'POST', body: JSON.stringify({ content: JSON.stringify(linksOnly(M)), encoding: 'utf-8' }) })).sha },
        ...(ad.loadRules && rulesKey(MR) !== rulesKey(RR) ? [{ path: RULES, mode: '100644', type: 'blob', sha: (await call('/git/blobs', { method: 'POST', body: JSON.stringify({ content: JSON.stringify(MR), encoding: 'utf-8' }) })).sha }] : []),
        ...inboxE.map(e => ({ path: e.path, mode: '100644', type: 'blob', sha: null })),
        ...pics,
        // Pictures of posts that are gone for good go too.
        ...(kept => files.map(x => x.path).filter(x => /^pics\/(?:tt|w)-\w{5,25}\.webp$/.test(x) && !kept.has(x)).map(path => ({ path, mode: '100644', type: 'blob', sha: null })))(new Set(Object.keys(M.idx).map(picPath)))
      ];
      const t = await call('/git/trees', { method: 'POST', body: JSON.stringify({ base_tree: tree.sha, tree: entries }) });
      const c = await call('/git/commits', { method: 'POST', body: JSON.stringify({ message: 'Sync from ' + (opts.device || 'a device'), tree: t.sha, parents: [commit] }) });
      try { await call(`/git/refs/heads/${encodeURIComponent(cfg.branch)}`, { method: 'PATCH', body: JSON.stringify({ sha: c.sha, force: false }) }); }
      catch (e) { if (e.status === 422 || e.status === 409) continue; throw e; }   // another device synced first: start over
      head = c.sha;
    }
    // Only store the result if nothing changed on this device meanwhile; otherwise go round again.
    // The repository now holds M (this device's L plus the changes from elsewhere), so L becomes the
    // base: what differs between L and now is this device's new edit (a post saved and removed again
    // stays removed), and what differs between L and M came from elsewhere (so it isn't lost).
    const rk = ad.loadRules ? { rk: rulesKey(MR) } : {};
    if (ad.loadRules && rulesKey(MR) !== rulesKey(LR)) await ad.saveRules(MR, LR);
    if (fp(M) !== fp(L) && !(await ad.write(M, L))) {
      await ad.saveBase({ repo: cfg.repo, commit: head, lv: LV, ...snap(L), ...rk });
      continue;
    }
    await ad.saveBase({ repo: cfg.repo, commit: more ? '' : head, lv: LV, ...snap(M), ...rk });   // '' = look again next time
    told = told.filter(([id, f], i) => own(M.idx, id) && M.idx[id].includes(f) && told.findIndex(x => x[0] === id && x[1] === f) === i);
    return { state: 'ok', at: Date.now(), posts: Object.keys(M.idx).length, folders: Object.keys(M.folders).length, inbox: items.length, ...(told.length ? { also: told } : {}) };
  }
  return { state: 'busy' };
}

// One sync at a time per device; a request during a sync runs once more afterwards.
let running = null, again = false;
function sync(ad, opts) {
  if (running) { again = true; return running; }
  running = (async () => {
    let res;
    try {
      do {
        again = false;
        try { res = await syncNow(ad, opts); }
        catch (e) { res = { state: 'error', at: Date.now(), message: describe(e), status: e && e.status }; }
      } while (again);
    } finally { running = null; }
    return res;
  })();
  return running;
}

const PF = { ttUser, siteOf, picUrl, picPath, fetchPic, RX, KINDS, kindOf, isId, parseLink, pageInfo, lookupLink, MAX_TEXT, NEW_FOLDER, NEW_NAME, empty, cleanPost, fromBackup, toBackup, listText, snap, fp, merge, mergeDetails, parseInbox, applyInbox, lookup, needsLookup, counts, hasCounts, enrich, describe, validRepo, validKey, cleanKey, sync, syncNow, newId, TRASH, TRASH_NAME, KEEP_DAYS, tidyBin, binned, cleanRule, cleanRules, rulesKey, mergeRules, newRules, moveRule, ruleHits, autoFolders };
// Everything to show in the viewer for a post, looked up when it's opened (nothing is stored):
// X: every photo, and videos/GIFs as a playable MP4 (the best one up to 1280 wide); YouTube: its
// player. null: nothing playable here (open it on the site); undefined: couldn't reach the look-up.
PF.bestMp4 = function bestMp4(m) {
  const all = [...(m.formats || []), ...(m.variants || [])]
    .filter(f => f && /^https:\/\/video\.twimg\.com\//.test(f.url || '') && /\.mp4(\?|$)/.test(f.url) && (f.container === 'mp4' || /mp4/.test(f.content_type || '') || !f.container));
  // The best one there is: most pixels, then the highest bitrate.
  const px = u => { const x = /\/(\d+)x(\d+)\//.exec(u); return x ? x[1] * x[2] : 0; };
  all.sort((a, b) => px(b.url) - px(a.url) || (+b.bitrate || 0) - (+a.bitrate || 0));
  const best = all[0];
  return best ? best.url : (/^https:\/\/video\.twimg\.com\/.*\.mp4/.test(m.url || '') ? m.url : '');
};
// Playing a saved link inside the app: each platform's own official embedded player (no logins, no
// copying their videos). {type:'embed', src, w, h} or null when the link isn't something we can play.
// EMBEDS is also the list the PC's player page (play.html) accepts, so nothing else can be framed.
PF.EMBEDS = [
  /^https:\/\/www\.instagram\.com\/p\/[\w-]{5,40}\/embed\/(\?[\w=&]*)?$/,
  /^https:\/\/www\.tiktok\.com\/player\/v1\/\d{5,25}(\?[\w=&]*)?$/,
  /^https:\/\/embed\.reddit\.com\/r\/\w{1,30}\/comments\/[a-z0-9]{1,12}\/(\?[\w=&]*)?$/,
  /^https:\/\/www\.threads\.com\/@[\w.]{1,30}\/post\/[\w-]{5,40}\/embed(\?[\w=&]*)?$/,
  /^https:\/\/player\.vimeo\.com\/video\/\d{1,15}(\?[\w=&]*)?$/,
  /^https:\/\/www\.dailymotion\.com\/embed\/video\/[a-zA-Z0-9]{5,12}(\?[\w=&]*)?$/,
  /^https:\/\/streamable\.com\/e\/[a-z0-9]{3,12}(\?[\w=&]*)?$/,
  /^https:\/\/www\.facebook\.com\/plugins\/video\.php\?href=[\w%.\-]{10,400}(&[\w=&]*)?$/,
  /^https:\/\/(clips|player)\.twitch\.tv\/(embed)?\?(clip|video|channel)=[\w-]{2,100}(&[\w=&.]*)?$/,   // + &parent=<host>, which Twitch needs
  /^https:\/\/open\.spotify\.com\/embed\/(track|episode|album|playlist|show)\/\w{10,30}(\?[\w=&]*)?$/,
  /^https:\/\/w\.soundcloud\.com\/player\/\?url=[\w%.\-]{10,400}(&[\w=&]*)?$/,
  /^https:\/\/www\.loom\.com\/embed\/[a-f0-9]{20,40}(\?[\w=&]*)?$/,
];
PF.embedOk = src => PF.EMBEDS.some(r => r.test(String(src || '')));
PF.embedOf = function embedOf(id, url) {
  const kind = PF.kindOf(id), code = String(id).replace(/^[a-z]{1,3}:/, '');
  const e = (src, w, h) => ({ type: 'embed', src, w, h });
  let u = null; try { u = new URL(url); } catch {}
  const path = u ? u.pathname : '', host = u ? u.hostname.replace(/^(www|m|mobile)\./, '') : '';
  if (kind === 'ig' && /^[\w-]{5,40}$/.test(code)) return e(`https://www.instagram.com/p/${code}/embed/`, 10, 16);
  // A short TikTok link has its number in the address the look-up found.
  const tt = kind !== 'tt' ? '' : /^\d{5,25}$/.test(code) ? code : host === 'tiktok.com' ? (/^\/@[\w.]{1,40}\/(?:video|photo)\/(\d{5,25})/.exec(path) || [])[1] : '';
  if (tt) return e(`https://www.tiktok.com/player/v1/${tt}?autoplay=1&rel=0&description=1`, 9, 16);
  if (kind === 'rd') {
    const k = /^\/r\/(\w{1,30})\/comments\/([a-z0-9]{1,12})/i.exec(path);
    if (k) return e(`https://embed.reddit.com/r/${k[1]}/comments/${k[2].toLowerCase()}/?embed=true&theme=dark&showmedia=true`, 4, 5);
    return null;
  }
  if (kind === 'th') { const k = /^\/@([\w.]{1,30})\/post\/([\w-]{5,40})/.exec(path); if (k) return e(`https://www.threads.com/@${k[1]}/post/${k[2]}/embed`, 4, 5); return null; }
  if (kind !== 'w' || !u) return null;
  let k;
  if (host === 'vimeo.com' && (k = /^\/(?:video\/)?(\d{1,15})(?:\/|$)/.exec(path))) return e(`https://player.vimeo.com/video/${k[1]}?autoplay=1`, 16, 9);
  if (host === 'dailymotion.com' && (k = /^\/video\/([a-zA-Z0-9]{5,12})/.exec(path))) return e(`https://www.dailymotion.com/embed/video/${k[1]}?autoplay=1`, 16, 9);
  if (host === 'dai.ly' && (k = /^\/([a-zA-Z0-9]{5,12})/.exec(path))) return e(`https://www.dailymotion.com/embed/video/${k[1]}?autoplay=1`, 16, 9);
  if (host === 'streamable.com' && (k = /^\/(?:e\/)?([a-z0-9]{3,12})\/?$/.exec(path))) return e(`https://streamable.com/e/${k[1]}?autoplay=1`, 16, 9);
  if ((host === 'facebook.com' && /\/(videos?|watch|reel|share\/[vr])\b/.test(path + u.search)) || host === 'fb.watch')
    return e(`https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(u.href)}&show_text=false&autoplay=true`, 16, 9);
  if (host === 'clips.twitch.tv' && (k = /^\/([\w-]{2,100})/.exec(path))) return e(`https://clips.twitch.tv/embed?clip=${k[1]}`, 16, 9);
  if (host === 'twitch.tv') {
    if ((k = /^\/\w+\/clip\/([\w-]{2,100})/.exec(path))) return e(`https://clips.twitch.tv/embed?clip=${k[1]}`, 16, 9);
    if ((k = /^\/videos\/(\d{1,15})/.exec(path))) return e(`https://player.twitch.tv/?video=${k[1]}`, 16, 9);
    if ((k = /^\/(\w{2,30})\/?$/.exec(path))) return e(`https://player.twitch.tv/?channel=${k[1]}`, 16, 9);
  }
  if (host === 'open.spotify.com' && (k = /^\/(?:intl-\w+\/)?(track|episode|album|playlist|show)\/(\w{10,30})/.exec(path))) return e(`https://open.spotify.com/embed/${k[1]}/${k[2]}`, 16, 9);
  if (host === 'soundcloud.com' && /^\/[\w-]+\/[\w-]+/.test(path)) return e(`https://w.soundcloud.com/player/?url=${encodeURIComponent(u.origin + path)}&auto_play=true&visual=true`, 16, 9);
  if (host === 'loom.com' && (k = /^\/share\/([a-f0-9]{20,40})/.exec(path))) return e(`https://www.loom.com/embed/${k[1]}?autoplay=1`, 16, 9);
  if (/\.(mp4|webm|mov|m4v)$/i.test(path)) return { type: 'video', src: u.href, w: 16, h: 9 };   // a plain video file
  return null;
};
PF.canPlay = (id, url) => PF.kindOf(id) === 'yt' || !!PF.embedOf(id, url);
PF.mediaOf = async function mediaOf(fetchFn, id, url) {
  const kind = PF.kindOf(id);
  if (kind === 'yt') {
    const v = String(id).slice(3);
    if (!/^[\w-]{6,20}$/.test(v)) return null;
    return [{ type: 'yt', v, src: 'https://www.youtube-nocookie.com/embed/' + v + '?autoplay=1&playsinline=1&rel=0', w: 16, h: 9 }];
  }
  if (kind !== 'x') { const m = PF.embedOf(id, url); return m ? [m] : null; }
  let j = null;
  try { j = await (await fetchFn(FX + id, { headers: { Accept: 'application/json' } })).json(); } catch { return undefined; }
  const t = j && j.tweet;
  if (!t) return undefined;
  const list = (t.media && Array.isArray(t.media.all)) ? t.media.all : [];
  const out = [];
  for (const m of list) {
    if (!m) continue;
    const w = +m.width || 0, h = +m.height || 0;
    if (m.type === 'photo') { const u = pbs(m.url); if (u) out.push({ type: 'photo', src: u, w, h }); }
    else if (m.type === 'video' || m.type === 'gif') {
      const src = PF.bestMp4(m);
      if (src) out.push({ type: m.type, src, poster: pbs(m.thumbnail_url) || '', w, h });
    }
  }
  return out.length ? out : null;
};
if (typeof module === 'object' && module.exports) module.exports = PF;
else root.PF = PF;
})(typeof self !== 'undefined' ? self : globalThis);
