const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

// Never touch a real leaderboard, even on a machine with Firebase configured.
delete process.env.FIREBASE_PROJECT_ID;
const { recordScore } = require('./server');

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dust-time-test-'));
  for (const file of ['index.html', 'server.js']) {
    fs.copyFileSync(path.join(__dirname, file), path.join(dir, file));
  }
  const { server } = require(path.join(dir, 'server.js'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  return {
    url,
    data: path.join(dir, 'data', 'leaderboard.json'),
    get: () => fetch(url + '/api/leaderboard'),
    post: (name, score) => fetch(url + '/api/leaderboard', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, score })
    })
  };
}

test('different Korean names both survive a submit and a fresh read', async (t) => {
  const { get, post } = await fixture(t);
  assert.deepEqual(await (await get()).json(), { entries: [] });
  await Promise.all([post('하늘', 90), post('바다', 80)]);
  const { entries } = await (await get()).json();
  assert.deepEqual(entries.map((e) => e.name), ['하늘', '바다']);
});

test('names typed by players reach the page as text, never as markup', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const source = html.slice(html.indexOf('function renderLeaderboard('), html.indexOf('function renderLeaderboardError('));
  const element = () => ({
    children: [],
    append(...nodes) { this.children.push(...nodes); },
    appendChild(node) { this.children.push(node); },
    set innerHTML(value) { assert.equal(value, '', 'only used to clear the list'); this.children = []; }
  });
  const render = new Function('document', source + '; return renderLeaderboard;')({ createElement: element });
  const list = element();
  const name = '<img src=x onerror=alert(1)>';
  render([{ name, score: 1200 }], list);
  assert.deepEqual(list.children[0].children.map((c) => c.textContent), ['1위', name, '1,200 g']);
});

test('a retry or lower result keeps the original score and time, even across Unicode forms', async (t) => {
  const { post } = await fixture(t);
  const original = await (await post('  은하  ', 91.8)).json();
  assert.equal(original.entries[0].score, 91);
  for (const score of [91, 20]) {
    const retry = await (await post('은하'.normalize('NFD'), score)).json();
    assert.equal(retry.updated, false);
    assert.deepEqual(retry.entries, original.entries);
  }
  const better = await (await post('은하', 200)).json();
  assert.equal(better.updated, true);
  assert.deepEqual(better.entries.map((e) => [e.name, e.score]), [['은하', 200]]);
});

test('parallel submissions leave the top five, with the earlier tie first', async (t) => {
  const { get, post } = await fixture(t);
  await post('먼저', 200);
  await Promise.all([200, 80, 60, 40, 30, 10].map((score, i) => post('플레이어' + i, score)));
  const { entries } = await (await get()).json();
  assert.equal(entries[0].name, '먼저');
  assert.deepEqual(entries.map((e) => e.score), [200, 200, 80, 60, 40]);
  assert.equal((await (await post('다음', 3)).json()).updated, false);
});

test('invalid input cannot replace a score; unreadable storage is never reset', async (t) => {
  const { data, get, post } = await fixture(t);
  await post('이름', 60);
  for (const score of [-1, null, '', true]) assert.equal((await post('이름', score)).status, 400);
  assert.equal((await (await get()).json()).entries[0].score, 60);
  fs.writeFileSync(data, '[{"name":');
  assert.equal((await get()).status, 500);
  assert.equal((await post('기록', 88)).status, 500);
  assert.equal(fs.readFileSync(data, 'utf8'), '[{"name":');
});

test('Firestore adapter uses distinct IDs for Korean names and reuses existing references', async () => {
  const docs = new Map([['legacy', { name: '나비', score: 80 }]]);
  const query = {
    orderBy() { return this; },
    limit() { return this; },
    doc: () => 'auto-' + docs.size
  };
  const tx = {
    get: async () => ({ docs: [...docs].map(([ref, row]) => ({ ref, data: () => row })) }),
    set: (ref, row) => docs.set(ref, row)
  };
  const db = { runTransaction: (fn) => fn(tx), collection: () => query };
  for (const name of ['해', '달', '나비']) {
    await recordScore({ name, score: 90, submittedAt: '2026-01-01T00:00:00Z' }, db);
  }
  assert.equal(docs.size, 3);
  assert.equal(docs.get('legacy').score, 90);
  assert.deepEqual([...docs.values()].map((row) => row.name), ['나비', '해', '달']);
});
