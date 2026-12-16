/* =====================================================================
 * Queue: GitHub sync
 *
 * Keeps the task list in one JSON file in a (private) GitHub repo, so the
 * same list can be read and edited from somewhere other than this phone.
 * localStorage stays the working copy; the file is synced to it.
 *
 * How a sync works (syncNow):
 *   1. GET the file from the GitHub contents API (or note that it's missing).
 *   2. Three-way merge: BASE (the file as we last synced it, kept in
 *      localStorage), LOCAL (what's on this device now) and REMOTE (the file
 *      now). For each task/project, by id:
 *        - only one side changed it since BASE  -> take that side's version
 *        - both changed it                      -> the newer updatedAt wins
 *        - one side deleted it, other untouched -> delete it
 *        - one side deleted it, other edited it -> keep the edited one
 *                                                  (never lose an edit)
 *      Settings are merged the same way, key by key. Because it's three-way,
 *      an edit made to the file by hand (or by Claude) is picked up even if
 *      it forgot to bump updatedAt.
 *   3. Apply the result locally, and PUT it back if it differs from REMOTE,
 *      passing the sha we read. If someone else wrote the file in between,
 *      GitHub answers 409/422; we then start over from step 1 (a few times).
 *
 * The pure functions (merge3, encode/decode) don't touch the DOM or the
 * network, so they're testable in Node: see test/sync.test.js.
 * ===================================================================== */
(function (root) {
  'use strict';

  const SCHEMA = 1;
  const SETTING_KEYS = ['weight', 'tau', 'overdueCap', 'undatedGrace', 'undatedRate'];

  /* ---------- Small helpers ---------- */

  // JSON with sorted keys, so two objects with the same content compare equal
  // regardless of key order. undefined values are dropped, like JSON.stringify.
  function canon(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(x => x === undefined ? 'null' : canon(x)).join(',') + ']';
    const keys = Object.keys(v).filter(k => v[k] !== undefined).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  }
  const same = (a, b) => canon(a) === canon(b);
  const byId = list => new Map((list || []).filter(x => x && x.id != null).map(x => [String(x.id), x]));
  const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));

  /* ---------- Stamping (called on every local save) ---------- */

  // Give every item that is new or changed since `prev` a fresh updatedAt.
  // Mutates `next` in place (it's the app's live array). Returns true if
  // anything changed at all (including deletions).
  function stampChanges(prev, next, now) {
    now = now || Date.now();
    const old = byId(prev);
    let changed = (prev || []).length !== (next || []).length;
    for (const item of next || []) {
      const o = old.get(String(item.id));
      if (!o) { item.updatedAt = now; changed = true; continue; }
      const { updatedAt: _a, ...rest } = item;
      const { updatedAt: _b, ...orest } = o;
      if (!same(rest, orest)) { item.updatedAt = now; changed = true; }
    }
    return changed;
  }

  /* ---------- Three-way merge ---------- */

  // Pick one version of a single item. Any of base/local/remote may be
  // undefined (= absent on that side).
  function pick(base, local, remote) {
    const lChanged = !same(local, base);
    const rChanged = !same(remote, base);
    if (!lChanged) return remote;            // only remote moved (or neither)
    if (!rChanged) return local;             // only local moved
    if (same(local, remote)) return local;   // both made the same change
    // Both sides changed it differently.
    if (local === undefined) return remote;  // local deleted, remote edited: keep the edit
    if (remote === undefined) return local;  // remote deleted, local edited: keep the edit
    const lt = Number(local.updatedAt) || 0;
    const rt = Number(remote.updatedAt) || 0;
    return lt > rt ? local : remote;         // newer wins; tie goes to the file
  }

  // Merge a list of {id,...} objects. Order: follow whichever side changed
  // its order (local preferred if both did), then append anything missing.
  function mergeList(base, local, remote) {
    const B = byId(base), L = byId(local), R = byId(remote);
    const ids = new Set([...B.keys(), ...L.keys(), ...R.keys()]);
    const out = new Map();
    for (const id of ids) {
      const v = pick(B.get(id), L.get(id), R.get(id));
      if (v !== undefined) out.set(id, v);
    }
    const order = l => (l || []).map(x => String(x.id));
    const lOrderChanged = !same(order(local), order(base));
    const primary = lOrderChanged ? local : remote;
    const secondary = lOrderChanged ? remote : local;
    const result = [];
    const seen = new Set();
    for (const src of [primary, secondary]) {
      for (const x of src || []) {
        const id = String(x.id);
        if (out.has(id) && !seen.has(id)) { result.push(clone(out.get(id))); seen.add(id); }
      }
    }
    return result;
  }

  function mergeSettings(base, local, remote) {
    base = base || {}; local = local || {}; remote = remote || {};
    const out = {};
    for (const k of new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)])) {
      const b = base[k], l = local[k], r = remote[k];
      let v;
      if (same(l, b)) v = r;
      else if (same(r, b)) v = l;
      else v = l;               // both changed a setting: this device wins
      if (v !== undefined) out[k] = v;
    }
    return out;
  }

  // base/local/remote are whole state objects: {tasks, projects, settings}.
  // base or remote may be null (never synced / file doesn't exist yet).
  function merge3(base, local, remote) {
    const e = { tasks: [], projects: [], settings: {} };
    base = base || e; remote = remote || e; local = local || e;
    return {
      schema: SCHEMA,
      tasks: mergeList(base.tasks, local.tasks, remote.tasks),
      projects: mergeList(base.projects, local.projects, remote.projects),
      settings: mergeSettings(base.settings, local.settings, remote.settings),
    };
  }

  // The parts of a state that matter for "did anything change" checks
  // (ignores the file's top-level updatedAt stamp).
  function stateKey(s) {
    s = s || {};
    return canon({ tasks: s.tasks || [], projects: s.projects || [], settings: s.settings || {} });
  }

  /* ---------- File encoding ---------- */

  function toFile(state) {
    return JSON.stringify({
      schema: SCHEMA,
      updatedAt: new Date().toISOString(),
      tasks: state.tasks || [],
      projects: state.projects || [],
      settings: state.settings || {},
    }, null, 2) + '\n';
  }

  function fromFile(text) {
    const j = JSON.parse(text);
    if (!j || typeof j !== 'object') throw new Error('File is not a JSON object');
    return {
      schema: j.schema || SCHEMA,
      tasks: Array.isArray(j.tasks) ? j.tasks : [],
      projects: Array.isArray(j.projects) ? j.projects : [],
      settings: (j.settings && typeof j.settings === 'object') ? j.settings : {},
    };
  }

  // GitHub's contents API speaks base64. Go through UTF-8 bytes so emoji and
  // accented characters survive.
  function b64encode(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  function b64decode(b64) {
    const bin = atob(String(b64).replace(/\s/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  /* ---------- GitHub API ---------- */

  function contentsUrl(cfg) {
    const path = String(cfg.path || 'tasks.json').replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
    let url = `https://api.github.com/repos/${cfg.repo}/contents/${path}`;
    if (cfg.branch) url += `?ref=${encodeURIComponent(cfg.branch)}`;
    return url;
  }
  function headers(cfg) {
    return {
      'Accept': 'application/vnd.github+json',
      'Authorization': `Bearer ${cfg.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    };
  }

  // -> {state, sha} or {state:null, sha:null} when the file doesn't exist.
  async function fetchRemote(cfg, fetchFn) {
    const resp = await fetchFn(contentsUrl(cfg), { headers: headers(cfg), cache: 'no-store' });
    if (resp.status === 404) {
      // Could be a missing file OR a repo the token can't see. Check the repo
      // so we don't mistake "no access" for "start a fresh file".
      const repoResp = await fetchFn(`https://api.github.com/repos/${cfg.repo}`, { headers: headers(cfg), cache: 'no-store' });
      if (!repoResp.ok) throw httpError(repoResp.status, 'Repo not found, or the token cannot see it');
      return { state: null, sha: null };
    }
    if (!resp.ok) throw httpError(resp.status, 'Could not read the file');
    const j = await resp.json();
    if (j.type !== 'file') throw new Error('That path is a folder, not a file');
    let text;
    if (j.content) text = b64decode(j.content);
    else {
      // Files over 1 MB come back without content; fetch the raw bytes.
      const raw = await fetchFn(contentsUrl(cfg), { headers: { ...headers(cfg), Accept: 'application/vnd.github.raw+json' }, cache: 'no-store' });
      if (!raw.ok) throw httpError(raw.status, 'Could not read the file');
      text = await raw.text();
    }
    return { state: fromFile(text), sha: j.sha };
  }

  async function putRemote(cfg, state, sha, fetchFn) {
    const body = {
      message: 'Queue: sync tasks',
      content: b64encode(toFile(state)),
    };
    if (sha) body.sha = sha;
    if (cfg.branch) body.branch = cfg.branch;
    const resp = await fetchFn(contentsUrl(cfg).split('?')[0], {
      method: 'PUT', headers: { ...headers(cfg), 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (resp.status === 409 || resp.status === 422) return { conflict: true };
    if (!resp.ok) throw httpError(resp.status, 'Could not save the file');
    const j = await resp.json();
    return { sha: j.content && j.content.sha };
  }

  function httpError(status, msg) {
    const hint = status === 401 ? ' (token invalid or expired)'
      : status === 403 ? ' (token lacks permission, or rate limited)' : '';
    const e = new Error(`${msg}: HTTP ${status}${hint}`);
    e.status = status;
    return e;
  }

  /* ---------- One full sync ----------
   * io = {
   *   getLocal()        -> current local state {tasks, projects, settings}
   *   applyLocal(state) -> replace local state with the merged one
   *   getBase()         -> {state, sha} from the last successful sync, or null
   *   setBase(state, sha)
   *   fetch             -> window.fetch (injectable for tests)
   * }
   */
  async function syncOnce(cfg, io) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const remote = await fetchRemote(cfg, io.fetch);
      const baseRec = io.getBase();
      // Only trust the stored base if it was taken from this same file.
      const base = baseRec && baseRec.key === baseKey(cfg) ? baseRec.state : null;
      const local = io.getLocal();
      const merged = merge3(base, local, remote.state);

      if (stateKey(merged) !== stateKey(local)) io.applyLocal(merged);

      if (remote.state && stateKey(merged) === stateKey(remote.state)) {
        io.setBase(merged, remote.sha, baseKey(cfg));
        return { pushed: false };
      }
      const put = await putRemote(cfg, merged, remote.sha, io.fetch);
      if (put.conflict) continue; // someone wrote in between: re-read and re-merge
      io.setBase(merged, put.sha, baseKey(cfg));
      return { pushed: true };
    }
    throw new Error('The file kept changing while saving; will retry later');
  }

  function baseKey(cfg) { return `${cfg.repo}|${cfg.branch || ''}|${cfg.path || 'tasks.json'}`; }

  const api = { SCHEMA, SETTING_KEYS, canon, stampChanges, merge3, stateKey, toFile, fromFile, b64encode, b64decode, fetchRemote, putRemote, syncOnce, baseKey };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.QueueSync = api;
})(typeof self !== 'undefined' ? self : this);
