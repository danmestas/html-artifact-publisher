import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startWorker, freePort } from './helpers/worker.mjs';

// The signals the lifecycle reads: when a page was last used by name, and
// which repository it came from. Both are recorded by the publisher itself.
const exec = promisify(execFile);
const work = mkdtempSync(join(tmpdir(), 'lifecycle-signals-'));
let app, cookie = '';
before(async () => {
  const port = await freePort();
  app = await startWorker(work, { OWNER_EMAIL: 'owner@example.com', APP_ORIGIN: `http://127.0.0.1:${port}`, TEST_MAIL_TRANSPORT: 'loopback' }, { port });
  const post = (path, body) => fetch(app.base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: app.base }, body: JSON.stringify(body) });
  const { loginUrl } = await (await post('/api/auth/request', { email: 'owner@example.com' })).json();
  cookie = (await post('/api/auth/verify', { token: new URL(loginUrl).hash.slice(7) })).headers.get('Set-Cookie').split(';')[0];
});
after(() => { app?.stop(); rmSync(work, { recursive: true, force: true }); });

const html = text => Buffer.from(`<!doctype html><html><body>${text}</body></html>`).toString('base64');
const call = (path, { auth = `Bearer ${app.owner}`, method = 'GET', body } = {}) => fetch(app.base + path, {
  method, headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
});
const entry = async id => (await (await fetch(`${app.base}/api/admin/artifacts?limit=100`, { headers: { Cookie: cookie, Origin: app.base } })).json()).artifacts.find(a => a.id === id);
/** Set a Registry column directly, to stand in for the passage of time. */
function registrySQL(sql, ...args) {
  for (const file of readdirSync(join(work, 'state'), { recursive: true })) {
    if (!String(file).endsWith('.sqlite')) continue;
    const db = new DatabaseSync(join(work, 'state', String(file)));
    try { if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='accounts'").get()) return db.prepare(sql).run(...args); }
    finally { db.close(); }
  }
  throw new Error('Registry database not found');
}

test('an omitted lifespan keeps the artifact, and a project is stored and validated', async () => {
  const r = await call('/api/artifacts', { method: 'POST', body: { title: 'Kept', project: 'acme/site', files: { 'index.html': html('Kept') } } });
  assert.equal(r.status, 201);
  const a = await r.json();
  assert.equal(a.expiresAt ?? null, null, 'no deadline unless one is asked for');
  const listed = await entry(a.id);
  assert.equal(listed.project, 'acme/site');
  assert.ok(listed.lastUsedAt, 'publishing is a use');
  for (const project of ['', ' x', '../../etc', 'a/../b', 'a'.repeat(201), 3]) {
    assert.equal((await call('/api/artifacts', { method: 'POST', body: { title: 'Bad', project, files: { 'index.html': html('Bad') } } })).status, 400, JSON.stringify(project));
  }
});

test('updates, comments and named opens record use; anonymous reads do not', async () => {
  const a = await (await call('/api/artifacts', { method: 'POST', body: { title: 'Used', files: { 'index.html': html('Used') } } })).json();
  const read = a.viewerUrl.split('#')[1], write = a.editUrl.split('#')[1], comment = a.commentUrl.split('#')[1];
  const old = Math.floor(Date.now() / 1000) - 10 * 86400;
  const age = () => registrySQL('UPDATE artifacts SET last_used_at = ? WHERE id = ?', old, a.id);
  const usedAt = async () => Date.parse((await entry(a.id)).lastUsedAt) / 1000;

  age();
  assert.equal((await call(`/api/artifacts/${a.id}`, { auth: `Token ${read}` })).status, 200);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(await usedAt(), old, 'an anonymous read link is not a named use');

  assert.equal((await fetch(`${app.base}/api/artifacts/${a.id}`, { headers: { Cookie: cookie, Origin: app.base } })).status, 200);
  await new Promise(r => setTimeout(r, 300));
  assert.ok(await usedAt() > old, 'a signed-in account opening it is');

  age();
  const posted = await call(`/api/artifacts/${a.id}/tickets`, { method: 'POST', auth: `Token ${comment}`, body: { text: 'Looks good' } });
  assert.ok(posted.status < 300, await posted.text());
  await new Promise(r => setTimeout(r, 300));
  assert.ok(await usedAt() > old, 'a comment through the comment link is');

  age();
  const tip = (await (await call(`/api/artifacts/${a.id}`, { auth: `Token ${write}` })).json()).tip;
  assert.equal((await call(`/api/artifacts/${a.id}`, { method: 'PUT', auth: `Token ${write}`, body: { parent: tip, files: { 'index.html': html('Used v2') }, project: 'acme/later' } })).status, 200);
  assert.ok(await usedAt() > old, 'an update is');
  assert.equal((await entry(a.id)).project, 'acme/later', 'an update fills in a missing project');
  const tip2 = (await (await call(`/api/artifacts/${a.id}`, { auth: `Token ${write}` })).json()).tip;
  await call(`/api/artifacts/${a.id}`, { method: 'PUT', auth: `Token ${write}`, body: { parent: tip2, files: { 'index.html': html('Used v3') }, project: 'other/repo' } });
  assert.equal((await entry(a.id)).project, 'acme/later', 'but never moves a page to another project');
});

test('the CLI keeps by default and sends the page folder\'s git origin as the project', async () => {
  const dir = mkdtempSync(join(work, 'repo-'));
  writeFileSync(join(dir, 'page.html'), '<!doctype html><html><body>From git</body></html>');
  await exec('git', ['init', '-q'], { cwd: dir });
  await exec('git', ['remote', 'add', 'origin', 'git@github.com:acme/widgets.git'], { cwd: dir });
  const cli = new URL('../scripts/publish-html.mjs', import.meta.url).pathname;
  const { stdout } = await exec(process.execPath, [cli, join(dir, 'page.html'), '--title', 'From git', '--json', '--no-clipboard'], {
    cwd: tmpdir(), env: { ...process.env, HTML_PUBLISHER_URL: app.base, HTML_PUBLISHER_TOKEN: app.owner }, timeout: 30000,
  });
  const out = JSON.parse(stdout);
  assert.equal(out.expiresAt, null);
  assert.equal((await entry(out.id)).project, 'acme/widgets');
});

test('a grantee does not see the project or last use of a page shared with them', async () => {
  const send = (path, { method = 'GET', body, who = cookie } = {}) => fetch(app.base + path, {
    method, headers: { 'Content-Type': 'application/json', Origin: app.base, Cookie: who }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const invited = await (await send('/api/invitations', { method: 'POST', body: { email: 'reader@example.com' } })).json();
  const verified = await send('/api/auth/verify', { method: 'POST', body: { token: new URL(invited.loginUrl).hash.slice(7) }, who: '' });
  const reader = { cookie: verified.headers.get('Set-Cookie').split(';')[0], id: (await verified.json()).user.id };
  const a = await (await call('/api/artifacts', { method: 'POST', body: { title: 'Shared signals', project: 'acme/secret', files: { 'index.html': html('S') } } })).json();
  assert.equal((await send(`/api/artifacts/${a.id}/sharing`, { method: 'PUT', body: { userId: reader.id, permission: 'read' } })).status, 200);
  const seen = (await (await send('/api/library?limit=100', { who: reader.cookie })).json()).artifacts.find(x => x.id === a.id);
  assert.ok(seen, 'shared with the reader');
  assert.equal(seen.project, undefined);
  assert.equal(seen.lastUsedAt, undefined);
  assert.equal((await entry(a.id)).project, 'acme/secret', 'the owner still sees it');
});
