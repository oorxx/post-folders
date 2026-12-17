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
const postUrl = (id, handle) => handle ? `https://x.com/${handle}/status/${id}` : `https://x.com/i/web/status/${id}`;

// Clean one post's details (from a file, another device or a look-up).
function cleanPost(id, p) {
  p = p && typeof p === 'object' ? p : {};
  const handle = /^[A-Za-z0-9_]{1,15}$/.test(p.handle || '') ? p.handle : '';
  const url = /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/[^\s"'<>]*$/.test(p.url || '') ? String(p.url) : postUrl(id, handle);
  const out = {
    id, handle, name: str(p.name, 80), text: str(p.text, MAX_TEXT), partial: !!p.partial,
    time: str(p.time, 40), thumb: pbs(p.thumb), video: !!p.video,
    saved: +p.saved > 0 ? +p.saved : Date.now(), url
  };
  if (+p.w > 0 && +p.h > 0) { out.w = Math.round(+p.w); out.h = Math.round(+p.h); }
  if (+p.lk > 0) out.lk = +p.lk;
  if (+p.lkv > 0) out.lkv = Math.round(+p.lkv);
  const av = avUrl(p.av);
  if (av) out.av = av;
  // Seen: when you marked it (a positive time), or when you unmarked it (the same, negative).
  // The latest change wins when two devices disagree.
  if (Number.isFinite(+p.seen) && +p.seen !== 0) out.seen = Math.round(+p.seen);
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
    if (!/^\d{1,25}$/.test(id) || !Array.isArray(idx[id])) continue;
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
const LKV = 2;
const isNewLine = s => /^[+＋]\s*new folder/i.test(s);
const listText = s => NEW_FOLDER + '\n' + [...new Set(Object.values(s.folders).map(f => String(f.name).replace(/[\r\n]+/g, ' ').trim()))]
  .filter(n => n && !isNewLine(n)).sort((a, b) => a.localeCompare(b)).map(n => n + '\n').join('');

// What matters for "did anything change": folder names, which folders each post is in, and its details.
const dh = p => p ? [String(p.text || '').length, p.name || '', p.handle || '', p.time || '', p.thumb || '', p.partial ? 1 : 0, p.video ? 1 : 0, p.lk ? 1 : 0, p.w || 0,
  // Whether there's a profile picture, and whether it was looked up under the current rules: flags, not
  // the link itself, so two devices holding different links to the same picture don't keep swapping them.
  p.av ? 1 : 0, (+p.lkv || 0) >= LKV ? 1 : 0, +p.seen || 0].join('|') : '';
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
  for (const k of ['name', 'time', 'thumb', 'w', 'h', 'av']) if (!a[k] && b[k]) m[k] = b[k];
  if (!a.handle && b.handle) { m.handle = b.handle; m.url = b.url; }
  if (b.video) m.video = true;
  if (b.lk) m.lk = Math.max(a.lk || 0, b.lk);
  if (b.lkv) m.lkv = Math.max(a.lkv || 0, b.lkv);
  const at = String(a.text || ''), bt = String(b.text || '');
  if (bt.length > at.length) { m.text = bt; m.partial = !!b.partial; }
  else if (bt.length === at.length && a.partial && !b.partial) m.partial = false;
  if (a.saved && b.saved) m.saved = Math.min(a.saved, b.saved);
  const as = +a.seen || 0, bs = +b.seen || 0;
  if (as || bs) m.seen = Math.abs(bs) > Math.abs(as) ? bs : as;
  return m;
}

// Without a last-sync snapshot, a folder here that only matches a folder there by name (made on each
// device separately) is taken to be the same folder: this device's copy is renamed to the other's id.
function sameNames(L, R) {
  const taken = new Set(Object.keys(L.folders)), map = {};
  for (const id of Object.keys(L.folders)) {
    if (own(R.folders, id)) continue;
    const name = String(L.folders[id].name).toLowerCase();
    const hit = Object.keys(R.folders).find(r => !taken.has(r) && String(R.folders[r].name).toLowerCase() === name);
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

// ---------- inbox (posts shared from the X app) ----------
function parseInbox(text) {
  text = String(text || '');
  const m = text.match(RX);
  if (!m) return null;
  const names = text.split(/\r?\n/).map(s => s.trim()).filter(s => s && !isNewLine(s) && !/^https?:\/\//i.test(s) && !RX.test(s));
  const nf = text.split(/\r?\n/).some(s => isNewLine(s.trim()));
  return { id: m[2], handle: m[1] || '', names: names.map(n => n.slice(0, 40)), nf };
}
function applyInbox(M, items, now) {
  for (const it of items) {
    const fids = [];
    // A name that isn't one of your folders yet is the one typed in the shortcut: that's the new folder.
    // Without one, a fresh "New folder from X" (named so the apps can spot it and ask for a name).
    const typed = it.names.some(n => !Object.values(M.folders).some(x => String(x.name).toLowerCase() === n.toLowerCase()));
    if (it.nf && !typed) {
      const taken = new Set(Object.values(M.folders).map(x => String(x.name).toLowerCase()));
      let name = NEW_NAME;
      for (let n = 2; taken.has(name.toLowerCase()); n++) name = NEW_NAME + ' ' + n;
      const f = { id: newId(), name, created: now };
      M.folders[f.id] = f;
      fids.push(f.id);
    }
    for (const name of it.names.length || it.nf ? it.names : ['Inbox']) {
      let f = Object.values(M.folders).find(x => String(x.name).toLowerCase() === name.toLowerCase());
      if (!f) { f = { id: newId(), name, created: now }; M.folders[f.id] = f; }
      fids.push(f.id);
    }
    M.idx[it.id] = [...new Set([...(M.idx[it.id] || []), ...fids])].sort();
    if (!M.posts[it.id]) M.posts[it.id] = cleanPost(it.id, { handle: it.handle, saved: now });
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
    av: avUrl(t.author && t.author.avatar_url)
  };
  if (thumb && first.width > 0 && first.height > 0) { out.w = first.width; out.h = first.height; }
  return out;
}
const oddTries = new Map();
// A post needs a look-up when it has no details at all, or no profile picture and hasn't been looked
// up since pictures were added (LKV): then it's looked up once, and only gaps are filled in.
const needsLookup = p => !!p && ((!p.lk && !p.name && !p.text) || (!p.av && (+p.lkv || 0) < LKV));
async function enrich(M, fetchFn, budget) {
  let n = 0;
  for (const id of Object.keys(M.idx)) {
    if (n >= budget) break;
    const p = M.posts[id];
    if (!needsLookup(p)) continue;
    n++;
    const d = await lookup(id, fetchFn);
    if (d === undefined) break;   // offline: try the rest later
    if (d === 'odd') {
      // Counted only in memory, so a passing hiccup doesn't change anything; a post that keeps
      // getting odd answers is marked after 4 so it isn't looked up forever.
      const tries = (oddTries.get(id) || 0) + 1;
      oddTries.set(id, tries);
      if (tries >= 4) M.posts[id] = { ...p, lk: Date.now(), lkv: LKV };
      continue;
    }
    M.posts[id] = d ? { ...mergeDetails(p, cleanPost(id, { ...d, saved: p.saved })), lk: Date.now(), lkv: LKV } : { ...p, lk: Date.now(), lkv: LKV };
    if (d && !p.handle && d.handle) M.posts[id].url = postUrl(id, d.handle);
  }
  return n;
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

// ---------- the sync ----------
// The adapter connects this engine to one app's storage:
//   loadCfg() / saveCfg(cfg)    cfg = {repo, token, branch, previews}
//   loadBase() / saveBase(base) snapshot of the last sync
//   read()                      the current state
//   write(next, prev)           store `next`, but only if the data still equals `prev`; resolve true if written
async function syncNow(ad, opts = {}) {
  const fetchFn = opts.fetch || ((u, o) => fetch(u, o));
  const cfg = (await ad.loadCfg()) || {};
  const previews = cfg.previews !== false;
  const budget = opts.lookups == null ? 12 : opts.lookups;

  // Sync is off: only fill in previews for posts saved from a link.
  if (!cfg.repo || !cfg.token) {
    if (!previews) return { state: 'off' };
    for (let attempt = 0; attempt < 3; attempt++) {
      const L = await ad.read();
      if (!Object.keys(L.idx).some(id => needsLookup(L.posts[id]))) break;
      const M = JSON.parse(JSON.stringify(L));
      await enrich(M, fetchFn, budget);
      if (fp(M) === fp(L) || await ad.write(M, L)) break;
    }
    return { state: 'off' };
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
    const L = await ad.read();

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
    const pending = previews && Object.keys(L.idx).some(id => needsLookup(L.posts[id]));
    if (base && base.commit === commit && base.lv === LV && fpSnap(base) === fp(L) && !pending) {
      return { state: 'ok', at: Date.now(), posts: Object.keys(L.idx).length, folders: Object.keys(L.folders).length, inbox: 0 };
    }

    const tree = await call(`/git/trees/${commit}?recursive=1`);
    const files = Array.isArray(tree.tree) ? tree.tree : [];
    const dataE = files.find(x => x.path === DATA && x.type === 'blob');
    const listE = files.find(x => x.path === LIST && x.type === 'blob');
    const inboxAll = files.filter(x => x.type === 'blob' && x.path.startsWith(INBOX));
    const inboxE = inboxAll.slice(0, 50), more = inboxAll.length > 50;
    let R = empty(), parsed = null;
    if (dataE) {
      try { parsed = JSON.parse(await call(`/git/blobs/${dataE.sha}`, {}, true)); } catch (e) { if (e.status != null) throw e; }
      R = fromBackup(parsed);
    }
    // If data.json is missing or damaged, its emptiness doesn't mean "everything was deleted":
    // combine without the last-sync snapshot, so nothing on this device is removed.
    const valid = !!parsed && typeof parsed === 'object' && Array.isArray(parsed.folders);
    const M = merge(L, R, valid ? base : null);
    const items = [];
    for (const e of inboxE) {
      try { const it = parseInbox(await call(`/git/blobs/${e.sha}`, {}, true)); if (it) items.push(it); }
      catch (err) { if (err.status !== 404) throw err; }
    }
    applyInbox(M, items, Date.now());
    if (previews) await enrich(M, fetchFn, budget);

    let head = commit;
    if (fp(M) !== fp(R) || inboxE.length || !valid || !listE || !(base && base.lv === LV)) {   // folders.txt too: a new repository starts with data.json only
      const blob = await call('/git/blobs', { method: 'POST', body: JSON.stringify({ content: JSON.stringify(toBackup(M)), encoding: 'utf-8' }) });
      const list = await call('/git/blobs', { method: 'POST', body: JSON.stringify({ content: listText(M), encoding: 'utf-8' }) });
      const entries = [
        { path: DATA, mode: '100644', type: 'blob', sha: blob.sha },
        { path: LIST, mode: '100644', type: 'blob', sha: list.sha },
        ...inboxE.map(e => ({ path: e.path, mode: '100644', type: 'blob', sha: null }))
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
    if (fp(M) !== fp(L) && !(await ad.write(M, L))) {
      await ad.saveBase({ repo: cfg.repo, commit: head, lv: LV, ...snap(L) });
      continue;
    }
    await ad.saveBase({ repo: cfg.repo, commit: more ? '' : head, lv: LV, ...snap(M) });   // '' = look again next time
    return { state: 'ok', at: Date.now(), posts: Object.keys(M.idx).length, folders: Object.keys(M.folders).length, inbox: items.length };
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

const PF = { RX, MAX_TEXT, NEW_FOLDER, NEW_NAME, empty, cleanPost, fromBackup, toBackup, listText, snap, fp, merge, mergeDetails, parseInbox, applyInbox, lookup, needsLookup, enrich, describe, validRepo, validKey, cleanKey, sync, syncNow, newId };
if (typeof module === 'object' && module.exports) module.exports = PF;
else root.PF = PF;
})(typeof self !== 'undefined' ? self : globalThis);
