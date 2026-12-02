import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startWorker, freePort } from './helpers/worker.mjs';

const exec = promisify(execFile);
const work = mkdtempSync(join(tmpdir(), 'artifact-edit-link-'));
after(() => rmSync(work, { recursive: true, force: true }));

const tokenOf = url => url.split('#')[1] ?? '';

async function withWorker(body) {
  const dir = mkdtempSync(join(work, 'state-'));
  const port = await freePort();
  const app = await startWorker(dir, {
    OWNER_EMAIL: 'owner@example.com',
    APP_ORIGIN: `http://127.0.0.1:${port}`,
    TEST_MAIL_TRANSPORT: 'loopback',
  }, { port });
  const send = async (path, { method = 'GET', body: b, token, bearer, cookie = '', origin = app.base } = {}) => {
    const res = await fetch(app.base + path, {
      method,
      headers: {
        ...(origin === null ? {} : { Origin: origin }),
        ...(b === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(token ? { Authorization: `Token ${token}` } : {}),
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
      body: b === undefined ? undefined : JSON.stringify(b),
    });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { /* non-JSON body */ }
    return { status: res.status, json, text, headers: res.headers };
  };
  const signIn = async email => {
    const requested = await send('/api/auth/request', { method: 'POST', body: { email } });
    assert.ok(requested.json?.loginUrl, requested.text);
    const verified = await send('/api/auth/verify', { method: 'POST', body: { token: new URL(requested.json.loginUrl).hash.slice(7) } });
    assert.equal(verified.status, 200, verified.text);
    return { cookie: verified.headers.get('Set-Cookie').split(';')[0], user: verified.json.user };
  };
  const inviteAndSignIn = async (ownerCookie, email) => {
    const inv = await send('/api/invitations', { method: 'POST', cookie: ownerCookie, body: { email } });
    assert.equal(inv.status, 200, inv.text);
    const verified = await send('/api/auth/verify', { method: 'POST', body: { token: new URL(inv.json.loginUrl).hash.slice(7) } });
    assert.equal(verified.status, 200, verified.text);
    return { cookie: verified.headers.get('Set-Cookie').split(';')[0], user: verified.json.user };
  };
  try {
    await body({ base: app.base, owner: app.owner, send, signIn, inviteAndSignIn });
  } finally {
    app.stop();
  }
}

test('POST /api/artifacts/:id/edit-link rotates write token and Fossil editor password for owners and edit-link holders only', async () => {
  await withWorker(async ({ base, owner, send, signIn, inviteAndSignIn }) => {
    const signedOwner = await signIn('owner@example.com');
    const namedEditor = await inviteAndSignIn(signedOwner.cookie, 'editor@example.com');
    const namedReader = await inviteAndSignIn(signedOwner.cookie, 'reader@example.com');
    const outsider = await inviteAndSignIn(signedOwner.cookie, 'outsider@example.com');

    const created = await send('/api/artifacts', {
      method: 'POST', bearer: owner,
      body: {
        title: 'Edit link rotation',
        ttlSeconds: null,
        cleanLink: true,
        files: { 'index.html': Buffer.from('<h1>v1</h1>').toString('base64') },
      },
    });
    assert.equal(created.status, 201, created.text);
    const id = created.json.id;
    const readToken = tokenOf(created.json.viewerUrl);
    const commentToken = tokenOf(created.json.commentUrl);
    const cleanToken = tokenOf(created.json.cleanUrl);
    const oldEditToken = tokenOf(created.json.editUrl);

    // Grant named editor & named reader access.
    assert.equal((await send(`/api/artifacts/${id}/sharing`, { method: 'PUT', cookie: signedOwner.cookie, body: { userId: namedEditor.user.id, permission: 'write' } })).status, 200);
    assert.equal((await send(`/api/artifacts/${id}/sharing`, { method: 'PUT', cookie: signedOwner.cookie, body: { userId: namedReader.user.id, permission: 'read' } })).status, 200);

    // GET /api/artifacts/:id never stores or discloses writeToken / editToken.
    const ownerInfo = await send(`/api/artifacts/${id}`, { cookie: signedOwner.cookie });
    assert.equal(ownerInfo.status, 200);
    assert.equal(ownerInfo.json.canManage, true);
    assert.equal(ownerInfo.json.editToken, undefined);
    assert.equal(ownerInfo.json.writeToken, undefined);

    // Unauthorized and non-owner callers are refused.
    assert.equal((await send(`/api/artifacts/${id}/edit-link`, { method: 'POST' })).status, 404, 'anonymous caller gets 404');
    assert.equal((await send(`/api/artifacts/${id}/edit-link`, { method: 'POST', cookie: outsider.cookie })).status, 404, 'outsider gets 404');
    assert.equal((await send(`/api/artifacts/${id}/edit-link`, { method: 'POST', cookie: namedEditor.cookie })).status, 403, 'named editor cannot mint edit links');
    assert.equal((await send(`/api/artifacts/${id}/edit-link`, { method: 'POST', cookie: namedReader.cookie })).status, 403, 'named reader cannot mint edit links');
    assert.equal((await send(`/api/artifacts/${id}/edit-link`, { method: 'POST', token: readToken })).status, 403, 'read-link holder cannot mint edit links');
    assert.equal((await send(`/api/artifacts/${id}/edit-link`, { method: 'POST', token: commentToken })).status, 403, 'comment-link holder cannot mint edit links');
    assert.equal((await send(`/api/artifacts/${id}/edit-link`, { method: 'POST', token: cleanToken })).status, 403, 'clean-link holder cannot mint edit links');

    // Cross-origin POST is rejected by CSRF protection.
    assert.equal((await send(`/api/artifacts/${id}/edit-link`, { method: 'POST', cookie: signedOwner.cookie, origin: 'https://evil.example' })).status, 403);

    // Signed-in owner generates a new edit link.
    const rotated = await send(`/api/artifacts/${id}/edit-link`, { method: 'POST', cookie: signedOwner.cookie });
    assert.equal(rotated.status, 200, rotated.text);
    const editToken2 = rotated.json.editToken;
    assert.match(editToken2, /^[0-9a-f]{64}$/);
    assert.notEqual(editToken2, oldEditToken);
    assert.equal(rotated.json.editUrl, `${base}/v/${id}#${editToken2}`);
    assert.equal(rotated.json.cloneUrl, `${base.replace('://', `://editor:${editToken2}@`)}/r/${id}`);

    // Old edit token stops working immediately; new edit token has full write access.
    assert.equal((await send(`/api/artifacts/${id}`, { token: oldEditToken })).status, 404);
    const newInfo = await send(`/api/artifacts/${id}`, { token: editToken2 });
    assert.equal(newInfo.status, 200);
    assert.equal(newInfo.json.role, 'write');
    const published = await send(`/api/artifacts/${id}`, {
      method: 'PUT', token: editToken2,
      body: { parent: created.json.tip, message: 'v2 via rotated edit link', files: { 'index.html': Buffer.from('<h1>v2</h1>').toString('base64') } },
    });
    assert.equal(published.status, 200, published.text);

    // Read, comment, and clean links are unaffected.
    assert.equal((await send(`/api/artifacts/${id}`, { token: readToken })).json.role, 'read');
    assert.equal((await send(`/api/artifacts/${id}`, { token: commentToken })).json.role, 'comment');
    assert.equal((await send(`/api/artifacts/${id}`, { token: cleanToken })).json.role, 'clean');

    // Current edit-link holder can also rotate their own edit link.
    const rotatedAgain = await send(`/api/artifacts/${id}/edit-link`, { method: 'POST', token: editToken2 });
    assert.equal(rotatedAgain.status, 200, rotatedAgain.text);
    const editToken3 = rotatedAgain.json.editToken;
    assert.notEqual(editToken3, editToken2);
    assert.equal((await send(`/api/artifacts/${id}`, { token: editToken2 })).status, 404);
    assert.equal((await send(`/api/artifacts/${id}`, { token: editToken3 })).json.role, 'write');

    // If fossil CLI is installed, verify the new editor cloneUrl works and the old one is rejected.
    let hasFossil = false;
    try { await exec('fossil', ['version']); hasFossil = true; } catch { /* skip fossil clone check */ }
    if (hasFossil) {
      const cloneDir = mkdtempSync(join(work, 'clone-'));
      await assert.rejects(
        exec('fossil', ['clone', '--no-open', `${base.replace('://', `://editor:${oldEditToken}@`)}/r/${id}`, join(cloneDir, 'old.fossil')], { timeout: 15000 }),
        'old Fossil editor credentials must fail after rotation',
      );
      await exec('fossil', ['clone', '--no-open', rotatedAgain.json.cloneUrl, join(cloneDir, 'new.fossil')], { timeout: 15000 });
    }
  });
});
