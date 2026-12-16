// Tests for sync.js. Run with: node test/sync.test.js  (Node 18+, no dependencies)
const assert = require('assert');
const S = require('../sync.js');

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.error('FAIL ' + name + '\n     ' + (e.stack || e)); process.exitCode = 1; }
}
const T = (id, extra) => ({ id, title: 'task ' + id, done: false, ...extra });
const st = (tasks, projects, settings) => ({ tasks: tasks || [], projects: projects || [], settings: settings || {} });
const ids = l => l.map(x => x.id);

// A fake GitHub contents API that keeps one file and a sha, and returns 409
// when the sha in a PUT doesn't match, like the real one.
function fakeGitHub(initialText) {
  const gh = { text: initialText, sha: initialText ? 'sha0' : null, n: 0, puts: 0, beforePut: null };
  const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body, text: async () => JSON.stringify(body) });
  gh.fetch = async (url, opts = {}) => {
    if (/\/repos\/[^/]+\/[^/]+$/.test(url)) return json(200, { private: true });
    if (!opts.method || opts.method === 'GET') {
      if (gh.text == null) return json(404, {});
      return json(200, { type: 'file', sha: gh.sha, content: S.b64encode(gh.text) });
    }
    if (gh.beforePut) { const f = gh.beforePut; gh.beforePut = null; f(); }
    const body = JSON.parse(opts.body);
    if ((body.sha || null) !== gh.sha) return json(409, {});
    gh.text = S.b64decode(body.content); gh.sha = 'sha' + (++gh.n); gh.puts++;
    return json(200, { content: { sha: gh.sha } });
  };
  gh.state = () => S.fromFile(gh.text);
  return gh;
}
function fakeDevice(state) {
  const d = { state, base: null };
  d.io = {
    getLocal: () => JSON.parse(JSON.stringify(d.state)),
    applyLocal: s => { d.state = JSON.parse(JSON.stringify({ tasks: s.tasks, projects: s.projects, settings: s.settings })); },
    getBase: () => d.base,
    setBase: (state, sha, key) => { d.base = { key, sha, state: JSON.parse(JSON.stringify(state)) }; },
  };
  return d;
}
const cfg = { repo: 'me/data', path: 'tasks.json', token: 'x', enabled: true };

(async () => {
  /* ---- merge3 ---- */
  await test('no base: union of both sides', () => {
    const m = S.merge3(null, st([T('a')]), st([T('b')]));
    assert.deepStrictEqual(ids(m.tasks).sort(), ['a', 'b']);
  });
  await test('remote-only edit is taken even without updatedAt', () => {
    const base = st([T('a', { updatedAt: 5 })]);
    const remote = st([T('a', { updatedAt: 5, title: 'edited by Claude' })]);
    const m = S.merge3(base, base, remote);
    assert.strictEqual(m.tasks[0].title, 'edited by Claude');
  });
  await test('local-only edit is kept', () => {
    const base = st([T('a', { updatedAt: 5 })]);
    const local = st([T('a', { updatedAt: 9, done: true })]);
    assert.strictEqual(S.merge3(base, local, base).tasks[0].done, true);
  });
  await test('both edited: newer updatedAt wins', () => {
    const base = st([T('a', { updatedAt: 1 })]);
    const local = st([T('a', { updatedAt: 3, title: 'L' })]);
    const remote = st([T('a', { updatedAt: 2, title: 'R' })]);
    assert.strictEqual(S.merge3(base, local, remote).tasks[0].title, 'L');
    remote.tasks[0].updatedAt = 4;
    assert.strictEqual(S.merge3(base, local, remote).tasks[0].title, 'R');
  });
  await test('deletion on one side removes the item', () => {
    const base = st([T('a'), T('b')]);
    assert.deepStrictEqual(ids(S.merge3(base, st([T('a')]), base).tasks), ['a']);   // deleted locally
    assert.deepStrictEqual(ids(S.merge3(base, base, st([T('b')])).tasks), ['b']);   // deleted remotely
  });
  await test('delete vs edit: the edit survives', () => {
    const base = st([T('a')]);
    assert.deepStrictEqual(ids(S.merge3(base, st([]), st([T('a', { title: 'x' })])).tasks), ['a']);
    assert.deepStrictEqual(ids(S.merge3(base, st([T('a', { title: 'x' })]), st([])).tasks), ['a']);
  });
  await test('independent changes on both sides combine', () => {
    const base = st([T('a'), T('b')]);
    const local = st([T('a', { done: true }), T('b'), T('c')]);
    const remote = st([T('a'), T('b', { title: 'R' }), T('d')]);
    const m = S.merge3(base, local, remote);
    const by = Object.fromEntries(m.tasks.map(t => [t.id, t]));
    assert.deepStrictEqual(Object.keys(by).sort(), ['a', 'b', 'c', 'd']);
    assert.strictEqual(by.a.done, true);
    assert.strictEqual(by.b.title, 'R');
  });
  await test('project order: local reorder kept, remote additions appended', () => {
    const P = id => ({ id, name: id, color: '#fff' });
    const base = st([], [P('x'), P('y'), P('z')]);
    const local = st([], [P('z'), P('x'), P('y')]);
    const remote = st([], [P('x'), P('y'), P('z'), P('w')]);
    assert.deepStrictEqual(ids(S.merge3(base, local, remote).projects), ['z', 'x', 'y', 'w']);
  });
  await test('settings merge per key', () => {
    const base = st([], [], { weight: 0.5, tau: 5 });
    const m = S.merge3(base, st([], [], { weight: 1, tau: 5 }), st([], [], { weight: 0.5, tau: 9 }));
    assert.deepStrictEqual(m.settings, { weight: 1, tau: 9 });
  });

  /* ---- stampChanges ---- */
  await test('stampChanges stamps only new and changed items', () => {
    const prev = [T('a', { updatedAt: 1 }), T('b', { updatedAt: 1 })];
    const next = [T('a', { updatedAt: 1 }), T('b', { updatedAt: 1, done: true }), T('c')];
    assert.strictEqual(S.stampChanges(prev, next, 42), true);
    assert.deepStrictEqual(next.map(t => t.updatedAt), [1, 42, 42]);
    assert.strictEqual(S.stampChanges(next.map(t => ({ ...t })), next, 99), false);
  });

  /* ---- encoding ---- */
  await test('base64 round-trips UTF-8 (emoji, accents)', () => {
    const s = 'Réviser 📝 — naïve “quotes”';
    assert.strictEqual(S.b64decode(S.b64encode(s)), s);
  });

  /* ---- full sync against a fake GitHub ---- */
  await test('first sync with no file uploads local data unchanged', async () => {
    const gh = fakeGitHub(null);
    const phone = fakeDevice(st([T('a'), T('b')], [{ id: 'p', name: 'General', color: '#fff' }], { weight: 0.5 }));
    const r = await S.syncOnce(cfg, { ...phone.io, fetch: gh.fetch });
    assert.strictEqual(r.pushed, true);
    assert.deepStrictEqual(ids(gh.state().tasks), ['a', 'b']);
    assert.deepStrictEqual(ids(phone.state.tasks), ['a', 'b']);
    assert.strictEqual(gh.state().settings.weight, 0.5);
  });
  await test('an edit to the file (no updatedAt bump) reaches the phone; no needless write', async () => {
    const gh = fakeGitHub(null);
    const phone = fakeDevice(st([T('a', { updatedAt: 1 })]));
    await S.syncOnce(cfg, { ...phone.io, fetch: gh.fetch });
    const f = gh.state(); f.tasks[0].title = 'renamed'; f.tasks.push(T('new')); gh.text = S.toFile(f); gh.sha = 'claude';
    const puts = gh.puts;
    const r = await S.syncOnce(cfg, { ...phone.io, fetch: gh.fetch });
    assert.strictEqual(r.pushed, false);
    assert.strictEqual(gh.puts, puts);
    assert.strictEqual(phone.state.tasks[0].title, 'renamed');
    assert.deepStrictEqual(ids(phone.state.tasks), ['a', 'new']);
  });
  await test('deleting on the phone deletes in the file', async () => {
    const gh = fakeGitHub(null);
    const phone = fakeDevice(st([T('a'), T('b')]));
    await S.syncOnce(cfg, { ...phone.io, fetch: gh.fetch });
    phone.state.tasks = phone.state.tasks.filter(t => t.id !== 'a');
    await S.syncOnce(cfg, { ...phone.io, fetch: gh.fetch });
    assert.deepStrictEqual(ids(gh.state().tasks), ['b']);
  });
  await test('write race: file changes between read and write -> retry merges both', async () => {
    const gh = fakeGitHub(null);
    const phone = fakeDevice(st([T('a')]));
    await S.syncOnce(cfg, { ...phone.io, fetch: gh.fetch });
    phone.state.tasks.push(T('phone-new'));
    gh.beforePut = () => { const f = gh.state(); f.tasks.push(T('claude-new')); gh.text = S.toFile(f); gh.sha = 'other'; };
    const r = await S.syncOnce(cfg, { ...phone.io, fetch: gh.fetch });
    assert.strictEqual(r.pushed, true);
    assert.deepStrictEqual(ids(gh.state().tasks).sort(), ['a', 'claude-new', 'phone-new']);
    assert.deepStrictEqual(ids(phone.state.tasks).sort(), ['a', 'claude-new', 'phone-new']);
  });
  await test('two devices converge', async () => {
    const gh = fakeGitHub(null);
    const phone = fakeDevice(st([T('a')]));
    await S.syncOnce(cfg, { ...phone.io, fetch: gh.fetch });
    const laptop = fakeDevice(st([]));
    await S.syncOnce(cfg, { ...laptop.io, fetch: gh.fetch });
    laptop.state.tasks.push(T('l'));
    phone.state.tasks[0] = { ...phone.state.tasks[0], done: true, updatedAt: Date.now() };
    await S.syncOnce(cfg, { ...laptop.io, fetch: gh.fetch });
    await S.syncOnce(cfg, { ...phone.io, fetch: gh.fetch });
    await S.syncOnce(cfg, { ...laptop.io, fetch: gh.fetch });
    assert.deepStrictEqual(S.stateKey(phone.state), S.stateKey(laptop.state));
    assert.strictEqual(phone.state.tasks.find(t => t.id === 'a').done, true);
  });
  await test('missing repo / no access is an error, not a fresh upload', async () => {
    const fetch = async url => ({ status: 404, ok: false, json: async () => ({}) });
    const phone = fakeDevice(st([T('a')]));
    await assert.rejects(S.syncOnce(cfg, { ...phone.io, fetch }), /Repo not found/);
  });

  console.log(`\n${passed} passed`);
})();
