import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startWorker, freePort } from './helpers/worker.mjs';

// The recycle bin: Delete and an expired deadline move a page there with its
// links closed; its owner can restore it as it was, or delete it forever; it
// is purged after BIN_SECONDS. A short bin keeps the purge observable.
const BIN_SECONDS = 6;
const exec = promisify(execFile);
const work = mkdtempSync(join(tmpdir(), 'recycle-bin-'));
let app;
before(async () => {
  const port = await freePort();
  app = await startWorker(work, { BIN_SECONDS: String(BIN_SECONDS), OWNER_EMAIL: 'owner@example.com', APP_ORIGIN: `http://127.0.0.1:${port}`, TEST_MAIL_TRANSPORT: 'loopback' }, { port });
  const post = (path, body) => fetch(app.base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: app.base }, body: JSON.stringify(body) });
  const { loginUrl } = await (await post('/api/auth/request', { email: 'owner@example.com' })).json();
  const verified = await post('/api/auth/verify', { token: new URL(loginUrl).hash.slice(7) });
  cookie = verified.headers.get('Set-Cookie').split(';')[0];
});
after(() => { app?.stop(); rmSync(work, { recursive: true, force: true }); });

const html = text => Buffer.from(`<!doctype html><html><body>${text}</body></html>`).toString('base64');
const call = (path, { auth = `Bearer ${app.owner}`, method = 'GET', body } = {}) => fetch(app.base + path, {
  method, headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
});
async function create(title, extra = {}) {
  const r = await call('/api/artifacts', { method: 'POST', body: { title, files: { 'index.html': html(title) }, ...extra } });
  assert.equal(r.status, 201);
  const a = await r.json();
  return { ...a, read: a.viewerUrl.split('#')[1], write: a.editUrl.split('#')[1] };
}
const readable = async a => (await call(`/api/artifacts/${a.id}`, { auth: `Token ${a.read}` })).status === 200;
const bin = async () => (await (await call('/api/bin?limit=100')).json()).artifacts;
let cookie = '';
const asOwner = path => fetch(app.base + path, { headers: { Cookie: cookie, Origin: app.base } }).then(r => r.json());
const library = async () => (await asOwner('/api/admin/artifacts?limit=100')).artifacts;
const activity = async () => (await asOwner('/api/admin/activity?kind=artifacts&limit=100')).events;
async function until(check, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return true; await new Promise(r => setTimeout(r, 250)); }
  return false;
}
async function cli(...args) {
  try {
    const r = await exec(process.execPath, ['scripts/publish-html.mjs', ...args, '--json'], {
      cwd: new URL('..', import.meta.url), timeout: 30000,
      env: { ...process.env, HTML_PUBLISHER_URL: app.base, HTML_PUBLISHER_TOKEN: app.owner },
    });
    return { code: 0, out: JSON.parse(r.stdout) };
  } catch (e) { return { code: e.code, stderr: e.stderr }; }
}

test('delete moves a page to the bin with links closed; restore brings back the same links and history', async () => {
  const a = await create('Binned then restored');
  assert.equal((await call(`/api/artifacts/${a.id}`, { method: 'DELETE', auth: `Token ${a.write}` })).status, 204);
  assert.equal(await readable(a), false, 'a binned page answers no link');
  assert.notEqual((await call(`/api/artifacts/${a.id}`, { method: 'DELETE', auth: `Token ${a.write}` })).status, 204, 'the edit link cannot reach a binned page');
  assert.ok(!(await library()).some(x => x.id === a.id), 'the library hides binned pages');
  const entry = (await bin()).find(x => x.id === a.id);
  assert.ok(entry, 'the bin lists it');
  assert.equal(entry.binReason, 'deleted');
  assert.equal(Date.parse(entry.purgeAt) - Date.parse(entry.binnedAt), BIN_SECONDS * 1000);

  const restored = await call(`/api/bin/${a.id}/restore`, { method: 'POST' });
  assert.equal(restored.status, 200);
  assert.equal(await readable(a), true, 'the original read link works again');
  assert.equal((await call(`/api/artifacts/${a.id}`, { auth: `Token ${a.write}` })).status, 200, 'and the edit link');
  assert.ok((await library()).some(x => x.id === a.id));
  assert.ok(!(await bin()).some(x => x.id === a.id));
  assert.equal((await call(`/api/bin/${a.id}/restore`, { method: 'POST' })).status, 404, 'restoring twice finds nothing in the bin');
  assert.ok((await activity()).some(e => e.action === 'bin_restore' && e.artifactId === a.id));
});

test('a binned page is purged after BIN_SECONDS and audited once', async () => {
  const a = await create('Binned then purged');
  assert.equal((await call(`/api/artifacts/${a.id}`, { method: 'DELETE' })).status, 204);
  assert.ok(await until(async () => !(await bin()).some(x => x.id === a.id)), 'the purge empties the bin');
  assert.equal((await call(`/api/bin/${a.id}/restore`, { method: 'POST' })).status, 404, 'a purged page cannot be restored');
  assert.equal((await activity()).filter(e => e.action === 'purged' && e.artifactId === a.id).length, 1);
});

test('an expired deadline bins the page, and restore clears the deadline', async () => {
  const a = await create('Short link', { ttlSeconds: 2 });
  assert.ok(await until(async () => (await bin()).some(x => x.id === a.id && x.binReason === 'expired')), 'expiry moves the page to the bin');
  assert.equal(await readable(a), false);
  assert.equal((await activity()).filter(e => e.action === 'expired' && e.artifactId === a.id).length, 1, 'expiry is audited once');
  assert.equal((await call(`/api/bin/${a.id}/restore`, { method: 'POST' })).status, 200);
  assert.equal(await readable(a), true);
  const info = await (await call(`/api/artifacts/${a.id}`, { auth: `Token ${a.read}` })).json();
  assert.equal(info.expiresAt, null, 'a restored page has no deadline left to hit');
});

test('delete forever skips the bin, from a live page or from the bin', async () => {
  const live = await create('Gone at once');
  assert.equal((await call(`/api/artifacts/${live.id}?forever=1`, { method: 'DELETE', auth: `Token ${live.write}` })).status, 204);
  assert.equal(await readable(live), false);
  assert.ok(!(await bin()).some(x => x.id === live.id));

  const binned = await create('Gone from the bin');
  await call(`/api/artifacts/${binned.id}`, { method: 'DELETE' });
  assert.equal((await call(`/api/bin/${binned.id}`, { method: 'DELETE' })).status, 204);
  assert.ok(!(await bin()).some(x => x.id === binned.id));
  assert.equal((await call(`/api/bin/${binned.id}/restore`, { method: 'POST' })).status, 404);
  assert.ok((await activity()).some(e => e.action === 'delete_forever' && e.artifactId === binned.id));
});

test('only the owner can see or restore a binned page', async () => {
  const a = await create('Not yours');
  await call(`/api/artifacts/${a.id}`, { method: 'DELETE' });
  for (const auth of ['Bearer wrong', `Token ${a.write}`]) {
    assert.notEqual((await call(`/api/bin/${a.id}/restore`, { method: 'POST', auth })).status, 200);
    assert.notEqual((await call(`/api/bin/${a.id}`, { method: 'DELETE', auth })).status, 204);
  }
  assert.ok((await bin()).some(x => x.id === a.id), 'still in the bin');
});

test('a slug held by a binned page can be reused, and the binned page restores by id', async () => {
  const slug = `bin-slug-${Date.now()}`;
  const first = await create('First holder', { slug });
  await call(`/api/artifacts/${first.id}`, { method: 'DELETE' });
  const second = await create('Second holder', { slug });
  assert.notEqual(second.id, first.id);
  assert.equal((await call(`/api/bin/${first.id}/restore`, { method: 'POST' })).status, 200);
  assert.equal(await readable(first), true);
  assert.equal((await (await call(`/api/artifacts/${slug}`, { auth: `Token ${second.read}` })).json()).title, 'Second holder');
});

test('the CLI deletes to the bin, restores, and deletes forever', async () => {
  const a = await create('CLI bin');
  const deleted = await cli('delete', a.editUrl);
  assert.equal(deleted.code, 0, deleted.stderr);
  assert.deepEqual(deleted.out, { id: a.id, deleted: true, forever: false });
  assert.equal(await readable(a), false);
  const restored = await cli('restore', `${app.base}/v/${a.id}`);
  assert.equal(restored.code, 0, restored.stderr);
  assert.equal(restored.out.id, a.id);
  assert.equal(await readable(a), true);
  const gone = await cli('delete', a.editUrl, '--forever');
  assert.equal(gone.code, 0, gone.stderr);
  assert.ok(!(await bin()).some(x => x.id === a.id));
  assert.notEqual((await cli('restore', a.id)).code, 0);
});

test('another member, even one granted edit access, cannot list, restore or purge a binned page', async () => {
  const send = (path, { method = 'GET', body, who = cookie } = {}) => fetch(app.base + path, {
    method, headers: { 'Content-Type': 'application/json', Origin: app.base, Cookie: who }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const invited = await (await send('/api/invitations', { method: 'POST', body: { email: 'member@example.com' } })).json();
  const verified = await send('/api/auth/verify', { method: 'POST', body: { token: new URL(invited.loginUrl).hash.slice(7) }, who: '' });
  const member = { cookie: verified.headers.get('Set-Cookie').split(';')[0], id: (await verified.json()).user.id };
  const a = await create('Shared then binned');
  assert.equal((await send(`/api/artifacts/${a.id}/sharing`, { method: 'PUT', body: { userId: member.id, permission: 'write' } })).status, 200);
  await call(`/api/artifacts/${a.id}`, { method: 'DELETE' });
  assert.ok(!(await (await send('/api/bin?limit=100', { who: member.cookie })).json()).artifacts.some(x => x.id === a.id), 'not listed to the grantee');
  assert.equal((await send(`/api/bin/${a.id}/restore`, { method: 'POST', who: member.cookie })).status, 404);
  assert.equal((await send(`/api/bin/${a.id}`, { method: 'DELETE', who: member.cookie })).status, 404);
  assert.ok((await bin()).some(x => x.id === a.id), 'still in the bin for its owner');
});
