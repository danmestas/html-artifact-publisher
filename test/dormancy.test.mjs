import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startWorker, freePort } from './helpers/worker.mjs';

// Dormancy: a page unused for the quiet window, in a project equally quiet,
// is archived to R2 and its storage dropped. Its links keep working
// read-only; an edit, a comment or Wake rebuilds it with history and threads.
const work = mkdtempSync(join(tmpdir(), 'dormancy-'));
let app, cookie = '';
before(async () => {
  const port = await freePort();
  app = await startWorker(work, { DORMANCY_MODE: 'on', TEST_DORMANCY_SLEEP_HOLD_MS: '400', OWNER_EMAIL: 'owner@example.com', APP_ORIGIN: `http://127.0.0.1:${port}`, TEST_MAIL_TRANSPORT: 'loopback' }, { port });
  const post = (path, body) => fetch(app.base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: app.base }, body: JSON.stringify(body) });
  const { loginUrl } = await (await post('/api/auth/request', { email: 'owner@example.com' })).json();
  cookie = (await post('/api/auth/verify', { token: new URL(loginUrl).hash.slice(7) })).headers.get('Set-Cookie').split(';')[0];
});
after(() => { app?.stop(); rmSync(work, { recursive: true, force: true }); });

const b64 = text => Buffer.from(text).toString('base64');
const call = (path, { auth = `Bearer ${app.owner}`, method = 'GET', body } = {}) => fetch(app.base + path, {
  method, headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
});
const asOwner = (path, method = 'GET') => fetch(app.base + path, { method, headers: { Cookie: cookie, Origin: app.base } });
async function create(title, project) {
  const r = await call('/api/artifacts', { method: 'POST', body: { title, project, files: { 'index.html': b64(`<!doctype html><html><body>${title}</body></html>`), 'notes.txt': b64(`notes for ${title}`) } } });
  assert.equal(r.status, 201);
  const a = await r.json();
  const tok = u => u.split('#')[1];
  return { ...a, read: tok(a.viewerUrl), write: tok(a.editUrl), comment: tok(a.commentUrl) };
}
function registrySQL(sql, ...args) {
  for (const file of readdirSync(join(work, 'state'), { recursive: true })) {
    if (!String(file).endsWith('.sqlite')) continue;
    const db = new DatabaseSync(join(work, 'state', String(file)));
    try { if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='accounts'").get()) return db.prepare(sql).run(...args); }
    finally { db.close(); }
  }
  throw new Error('Registry database not found');
}
const quiet = (...pages) => {
  const old = Math.floor(Date.now() / 1000) - 70 * 86400;
  for (const p of pages) registrySQL('UPDATE artifacts SET last_used_at = ?, updated_at = ? WHERE id = ?', old, old, p.id);
};
const info = (a, token = a.read) => call(`/api/artifacts/${a.id}`, { auth: `Token ${token}` });
const threads = async (a, token = a.comment) => (await (await call(`/api/artifacts/${a.id}/tickets`, { auth: `Token ${token}` })).json()).tickets;
const comment = (a, token, text) => call(`/api/artifacts/${a.id}/tickets`, { method: 'POST', auth: `Token ${token}`, body: { text } });
const run = async () => (await asOwner('/api/admin/dormancy/run', 'POST')).json();

let quietPage, activeProjectPage, loosePage, sibling;
test('the pass picks pages quiet on both signals, and only those', async () => {
  quietPage = await create('Quiet page', 'acme/old');
  activeProjectPage = await create('Old page in a busy project', 'acme/busy');
  sibling = await create('New page in the busy project', 'acme/busy');
  loosePage = await create('Page with no project');
  assert.ok((await comment(quietPage, quietPage.comment, 'First thought')).status < 300);
  quiet(quietPage, activeProjectPage, loosePage);

  const report = await (await asOwner('/api/admin/dormancy')).json();
  const listed = report.candidates.map(c => c.id);
  assert.ok(listed.includes(quietPage.id) && listed.includes(loosePage.id));
  assert.ok(!listed.includes(activeProjectPage.id), 'a page in a project still being worked on stays live');
  assert.ok(!listed.includes(sibling.id));

  const result = await run();
  assert.equal(result.mode, 'on');
  assert.ok(result.slept.includes(quietPage.id) && result.slept.includes(loosePage.id), JSON.stringify(result));
  assert.ok(!result.slept.includes(activeProjectPage.id));
});

test('a dormant page answers its links read-only with its newest version', async () => {
  const shown = await info(quietPage);
  assert.equal(shown.status, 200);
  const details = await shown.json();
  assert.equal(details.dormant, true);
  assert.equal(details.title, 'Quiet page');
  const bundle = await (await call(`/api/artifacts/${quietPage.id}/bundle?at=`, { auth: `Token ${quietPage.read}` })).json();
  assert.equal(Buffer.from(bundle.files['index.html'], 'base64').toString(), '<!doctype html><html><body>Quiet page</body></html>');
  assert.equal(Buffer.from(bundle.files['notes.txt'], 'base64').toString(), 'notes for Quiet page');
  assert.equal((await info(quietPage, 'f'.repeat(64))).status, 404, 'a wrong token still finds nothing');
  assert.deepEqual(await threads(quietPage), [], 'past comments wait for the page to wake');
  const library = await (await asOwner('/api/admin/artifacts?limit=100')).json();
  assert.ok(library.artifacts.find(x => x.id === quietPage.id)?.dormantAt, 'the library marks it dormant');
  assert.equal((await comment(quietPage, quietPage.read, 'A reader cannot wake it')).status, 404);
  assert.equal((await info(quietPage)).status, 200);
  assert.equal((await (await info(quietPage)).json()).dormant, true, 'still dormant after the reader tried');
});

test('a comment through the comment link wakes it with its history and threads', async () => {
  const posted = await comment(quietPage, quietPage.comment, 'Second thought');
  assert.ok(posted.status < 300, await posted.text());
  const details = await (await info(quietPage)).json();
  assert.equal(details.dormant, undefined, 'awake again');
  const tickets = await threads(quietPage);
  assert.equal(new Set(tickets.map(t => t.ref)).size, tickets.length, 'thread numbers are not reused after waking');
  const texts = JSON.stringify(tickets);
  assert.ok(texts.includes('First thought') && texts.includes('Second thought'), 'the earlier thread survived the archive');
  const events = (await (await asOwner('/api/admin/activity?kind=artifacts&limit=100')).json()).events.filter(e => e.artifactId === quietPage.id).map(e => e.action);
  assert.ok(events.includes('dormant') && events.includes('woke'));
});

test('an edit wakes a dormant page and lands on top of its history', async () => {
  const before = await (await info(loosePage, loosePage.write)).json();
  assert.equal(before.dormant, true);
  const r = await call(`/api/artifacts/${loosePage.id}`, { method: 'PUT', auth: `Token ${loosePage.write}`, body: { parent: before.tip, files: { 'index.html': b64('<!doctype html><html><body>v2</body></html>') } } });
  assert.equal(r.status, 200, await r.text());
  const after = await (await info(loosePage, loosePage.write)).json();
  assert.equal(after.dormant, undefined);
  assert.notEqual(after.tip, before.tip);
  assert.ok(after.timeline.length > before.timeline.length, 'the new version follows the old ones');
});

test('Wake in the library wakes it for its owner, and nothing else does', async () => {
  quiet(loosePage);
  assert.ok((await run()).slept.includes(loosePage.id));
  assert.equal((await call(`/api/artifacts/${loosePage.id}/wake`, { method: 'POST', auth: `Token ${loosePage.read}` })).status, 404, 'a read link cannot wake it');
  assert.equal((await call(`/api/artifacts/${loosePage.id}/wake`, { method: 'POST', auth: 'Bearer wrong' })).status, 404);
  assert.equal((await (await info(loosePage)).json()).dormant, true);
  assert.equal((await asOwner(`/api/artifacts/${loosePage.id}/wake`, 'POST')).status, 200);
  assert.equal((await (await info(loosePage)).json()).dormant, undefined);
});

test('search, rename and a new deadline work on a dormant page', async () => {
  quiet(quietPage);
  assert.ok((await run()).slept.includes(quietPage.id));
  const search = await call(`/api/search?artifactId=${quietPage.id}&q=Quiet`, { auth: `Token ${quietPage.read}` });
  assert.equal(search.status, 200, 'its read link can still search it');
  const manage = body => fetch(`${app.base}/api/artifacts/${quietPage.id}/manage`, { method: 'PATCH', headers: { Cookie: cookie, Origin: app.base, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const deadline = new Date(Date.now() + 5 * 86400_000).toISOString().replace(/\.\d+Z$/, '.000Z');
  const r = await manage({ title: 'Quiet page, renamed', expiresAt: deadline });
  assert.ok(r.status < 300, await r.text());
  const shown = await (await info(quietPage)).json();
  assert.equal(shown.dormant, undefined, 'managing it woke it');
  assert.equal(shown.title, 'Quiet page, renamed');
  assert.equal(shown.expiresAt, deadline);
  assert.ok((await manage({ expiresAt: null })).status < 300);
});

test('a comment that arrives while the page is going to sleep wakes it and is kept', async () => {
  quiet(quietPage);
  const pass = run();
  await new Promise(resolve => setTimeout(resolve, 150));
  const [posted, read] = await Promise.all([comment(quietPage, quietPage.comment, 'Mid-sleep thought'), (async () => { await new Promise(r => setTimeout(r, 20)); return info(quietPage); })()]);
  assert.ok((await pass).slept.includes(quietPage.id), 'the pass had started on it');
  assert.ok(posted.status < 300, await posted.text());
  assert.equal(read.status, 200, 'a read caught mid-sleep still gets an answer');
  assert.equal((await (await info(quietPage)).json()).dormant, undefined);
  assert.ok(JSON.stringify(await threads(quietPage)).includes('Mid-sleep thought'));
});

test('a dormant page can still be deleted to the recycle bin and restored', async () => {
  quiet(loosePage);
  assert.ok((await run()).slept.includes(loosePage.id));
  assert.equal((await call(`/api/artifacts/${loosePage.id}`, { method: 'DELETE', auth: `Token ${loosePage.write}` })).status, 204);
  assert.equal((await info(loosePage)).status, 404);
  assert.equal((await call(`/api/bin/${loosePage.id}/restore`, { method: 'POST' })).status, 200);
  assert.equal((await info(loosePage)).status, 200);
});

test('in report mode, the default, the pass lists candidates and puts nothing to sleep', async () => {
  const work2 = mkdtempSync(join(tmpdir(), 'dormancy-report-'));
  const port = await freePort();
  const report = await startWorker(work2, { OWNER_EMAIL: 'owner@example.com', APP_ORIGIN: `http://127.0.0.1:${port}`, TEST_MAIL_TRANSPORT: 'loopback' }, { port });
  try {
    const post = (path, body) => fetch(report.base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: report.base }, body: JSON.stringify(body) });
    const { loginUrl } = await (await post('/api/auth/request', { email: 'owner@example.com' })).json();
    const owner = (await post('/api/auth/verify', { token: new URL(loginUrl).hash.slice(7) })).headers.get('Set-Cookie').split(';')[0];
    const made = await (await fetch(report.base + '/api/artifacts', { method: 'POST', headers: { Authorization: `Bearer ${report.owner}` }, body: JSON.stringify({ title: 'Old', files: { 'index.html': b64('<!doctype html><html><body>old</body></html>') } }) })).json();
    const old = Math.floor(Date.now() / 1000) - 70 * 86400;
    for (const file of readdirSync(join(work2, 'state'), { recursive: true })) {
      if (!String(file).endsWith('.sqlite')) continue;
      const db = new DatabaseSync(join(work2, 'state', String(file)));
      try { if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='accounts'").get()) db.prepare('UPDATE artifacts SET last_used_at = ?, updated_at = ? WHERE id = ?').run(old, old, made.id); }
      finally { db.close(); }
    }
    const result = await (await fetch(report.base + '/api/admin/dormancy/run', { method: 'POST', headers: { Cookie: owner, Origin: report.base } })).json();
    assert.equal(result.mode, 'report');
    assert.equal(result.candidates, 1);
    assert.deepEqual(result.slept, []);
    const shown = await (await fetch(`${report.base}/api/artifacts/${made.id}`, { headers: { Authorization: `Token ${made.viewerUrl.split('#')[1]}` } })).json();
    assert.equal(shown.dormant, undefined, 'still live');
  } finally { report.stop(); rmSync(work2, { recursive: true, force: true }); }
});
