import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startWorker, freePort } from './helpers/worker.mjs';

const exec = promisify(execFile);
const root = new URL('..', import.meta.url);
const work = mkdtempSync(join(tmpdir(), 'artifact-clean-link-'));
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
  try {
    await body({ base: app.base, owner: app.owner, send, signIn });
  } finally {
    app.stop();
  }
}

test('clean read link is opt-in, server-enforced view-only on latest tip, and blocks history, comments, data and search', async () => {
  await withWorker(async ({ owner, send, signIn }) => {
    const signedIn = await signIn('owner@example.com');

    // Default publish has no clean link.
    const plain = await send('/api/artifacts', {
      method: 'POST', bearer: owner,
      body: { title: 'Default artifact', ttlSeconds: null, files: { 'index.html': Buffer.from('<!doctype html><html><body><h1>Plain</h1></body></html>').toString('base64') } },
    });
    assert.equal(plain.status, 201, plain.text);
    assert.equal(plain.json.cleanUrl, undefined);
    const plainInfo = await send(`/api/artifacts/${plain.json.id}`, { token: tokenOf(plain.json.editUrl) });
    assert.equal(plainInfo.status, 200);
    assert.equal(plainInfo.json.cleanToken, undefined);

    // Opt-in publish with cleanLink: true creates /c/<id>#<cleanToken>.
    const created = await send('/api/artifacts', {
      method: 'POST', bearer: owner,
      body: {
        title: 'Clean report',
        ttlSeconds: null,
        cleanLink: true,
        files: { 'index.html': Buffer.from('<!doctype html><html><body><h1>Version One Secret Draft</h1></body></html>').toString('base64') },
      },
    });
    assert.equal(created.status, 201, created.text);
    assert.match(created.json.cleanUrl, new RegExp(`/c/${created.json.id}#[0-9a-f]{64}$`));
    const id = created.json.id;
    const v1 = created.json.tip;
    const cleanToken = tokenOf(created.json.cleanUrl);
    const readToken = tokenOf(created.json.viewerUrl);
    const commentToken = tokenOf(created.json.commentUrl);
    const editToken = tokenOf(created.json.editUrl);

    // /c/:id shell has strict CSP, frame-ancestors 'none', opaque sandbox, and zero app chrome.
    const shell = await send(`/c/${id}`);
    assert.equal(shell.status, 200);
    assert.equal(shell.headers.get('X-Frame-Options'), 'DENY');
    const csp = shell.headers.get('Content-Security-Policy');
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /script-src 'self' 'nonce-/);
    assert.match(shell.text, /sandbox="allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox"/);
    assert.ok(!/allow-same-origin/.test(shell.text));
    assert.ok(!/allow-top-navigation/.test(shell.text));
    for (const forbidden of ['id="bar"', 'id="inspector"', 'id="shareBtn"', 'id="shellSignin"', 'id="versionBtn"', 'id="commentsBtn"']) {
      assert.ok(!shell.text.includes(forbidden), `/c/ shell must not include ${forbidden}`);
    }

    // Add a comment thread, an attachment, page data, and publish v2.
    const thread = await send(`/api/artifacts/${id}/tickets`, {
      method: 'POST', token: commentToken,
      body: { text: 'Internal review note: do not show client' },
    });
    assert.equal(thread.status, 201, thread.text);
    const ticketUuid = thread.json.ticketUuid;
    const msgArtifact = thread.json.artifact;

    const attached = await send(`/api/artifacts/${id}/attachments`, {
      method: 'POST', token: commentToken,
      body: { target: ticketUuid, name: 'internal.txt', content: 'private note' },
    });
    assert.equal(attached.status, 201, attached.text);

    const dataPut = await send(`/api/artifacts/${id}/data/state`, {
      method: 'PUT', token: editToken,
      body: { internal: true },
    });
    assert.equal(dataPut.status, 200, dataPut.text);

    const updated = await send(`/api/artifacts/${id}`, {
      method: 'PUT', token: editToken,
      body: {
        parent: v1,
        message: 'Publish v2',
        files: { 'index.html': Buffer.from('<!doctype html><html><body><h1>Version Two Final</h1></body></html>').toString('base64') },
      },
    });
    assert.equal(updated.status, 200, updated.text);
    const v2 = updated.json.tip;

    // Clean token is exposed only to write-capable callers, never read or comment links.
    assert.equal((await send(`/api/artifacts/${id}`, { token: editToken })).json.cleanToken, cleanToken);
    assert.equal((await send(`/api/artifacts/${id}`, { cookie: signedIn.cookie })).json.cleanToken, cleanToken);
    assert.equal((await send(`/api/artifacts/${id}`, { token: readToken })).json.cleanToken, undefined);
    assert.equal((await send(`/api/artifacts/${id}`, { token: commentToken })).json.cleanToken, undefined);

    // Clean token info returns minimal latest-tip payload with no timeline, no comments, no tokens.
    const cleanInfo = await send(`/api/artifacts/${id}`, { token: cleanToken });
    assert.equal(cleanInfo.status, 200, cleanInfo.text);
    assert.deepEqual(Object.keys(cleanInfo.json).sort(), ['canComment', 'canModerate', 'guestDiscussion', 'icon', 'id', 'role', 'tip', 'title']);
    assert.equal(cleanInfo.json.role, 'clean');
    assert.equal(cleanInfo.json.tip, v2);
    assert.equal(cleanInfo.json.canComment, false);
    assert.equal(cleanInfo.json.canModerate, false);
    assert.equal(cleanInfo.json.guestDiscussion, false);

    // Explicit clean token NEVER upgrades when sent alongside the owner's session cookie.
    const withCookie = await send(`/api/artifacts/${id}`, { token: cleanToken, cookie: signedIn.cookie });
    assert.equal(withCookie.status, 200);
    assert.equal(withCookie.json.role, 'clean');
    assert.equal(withCookie.json.timeline, undefined);
    assert.equal(withCookie.json.cleanToken, undefined);

    // Clean token can fetch tip and tip bundle only — never ?at=<hash>.
    const tipRes = await send(`/api/artifacts/${id}?tip`, { token: cleanToken });
    assert.equal(tipRes.status, 200);
    assert.equal(tipRes.json.tip, v2);

    const tipBundle = await send(`/api/artifacts/${id}/bundle`, { token: cleanToken });
    assert.equal(tipBundle.status, 200, tipBundle.text);
    assert.equal(tipBundle.json.checkin, v2);
    assert.match(Buffer.from(tipBundle.json.files['index.html'], 'base64').toString('utf8'), /Version Two Final/);

    assert.equal((await send(`/api/artifacts/${id}/bundle?at=${v1}`, { token: cleanToken })).status, 403);
    assert.equal((await send(`/api/artifacts/${id}/bundle?at=${v2}`, { token: cleanToken })).status, 403);
    assert.equal((await send(`/api/artifacts/${id}/files/index.html`, { token: cleanToken })).status, 403);

    // Clean token is refused on every discussion, guest, attachment, timeline, data, search and write route.
    assert.equal((await send(`/api/artifacts/${id}/tickets`, { token: cleanToken })).status, 403);
    assert.equal((await send(`/api/artifacts/${id}/tickets`, { method: 'POST', token: cleanToken, body: { text: 'should fail' } })).status, 403);
    assert.equal((await send(`/api/artifacts/${id}/tickets/${ticketUuid}/view`, { method: 'PUT', token: cleanToken, body: { following: true } })).status, 403);
    assert.equal((await send(`/api/artifacts/${id}/tickets/${ticketUuid}/messages/${msgArtifact}`, { method: 'PATCH', token: cleanToken, body: { text: 'edit' } })).status, 403);
    assert.equal((await send(`/api/artifacts/${id}/guest`, { token: cleanToken })).status, 403);
    assert.equal((await send(`/api/artifacts/${id}/guest`, { method: 'PUT', token: cleanToken, body: { name: 'Eve' } })).status, 403);
    assert.equal((await send(`/api/artifacts/${id}/guest/claim`, { method: 'POST', token: cleanToken, body: {} })).status, 403);
    assert.equal((await send(`/api/artifacts/${id}/attachments?target=${ticketUuid}`, { token: cleanToken })).status, 403);
    assert.equal((await send(`/api/artifacts/${id}/timeline?since=${v1}`, { token: cleanToken })).status, 403);
    assert.equal((await send(`/api/artifacts/${id}/data`, { token: cleanToken })).status, 403);
    assert.equal((await send(`/api/artifacts/${id}/data/state`, { token: cleanToken })).status, 403);
    assert.equal((await send(`/api/artifacts/${id}/data/state`, { method: 'PUT', token: cleanToken, body: { hacked: true } })).status, 403);
    assert.equal((await send(`/api/search?q=Final&artifactId=${id}`, { token: cleanToken })).status, 403);
    assert.equal((await send(`/api/artifacts/${id}`, { method: 'PUT', token: cleanToken, body: { parent: v2, files: { 'index.html': Buffer.from('<!doctype html><html><body>x</body></html>').toString('base64') } } })).status, 403);
    assert.equal((await send(`/api/artifacts/${id}`, { method: 'DELETE', token: cleanToken })).status, 401);

    // Rotation & revocation require write access; non-writers are refused.
    for (const nonWriter of [cleanToken, readToken, commentToken]) {
      assert.equal((await send(`/api/artifacts/${id}/clean-link`, { method: 'POST', token: nonWriter })).status, 403);
      assert.equal((await send(`/api/artifacts/${id}/clean-link`, { method: 'DELETE', token: nonWriter })).status, 403);
    }

    // Rotate clean link: old clean token immediately stops working; new one works; read/edit links stay intact.
    const rotated = await send(`/api/artifacts/${id}/clean-link`, { method: 'POST', cookie: signedIn.cookie });
    assert.equal(rotated.status, 200, rotated.text);
    const nextCleanToken = rotated.json.cleanToken;
    assert.notEqual(nextCleanToken, cleanToken);
    assert.match(rotated.json.cleanUrl, new RegExp(`/c/${id}#${nextCleanToken}$`));
    assert.equal((await send(`/api/artifacts/${id}`, { token: cleanToken })).status, 404);
    assert.equal((await send(`/api/artifacts/${id}`, { token: nextCleanToken })).status, 200);
    assert.equal((await send(`/api/artifacts/${id}`, { token: readToken })).status, 200);

    // Revoke clean link: clean token stops working and disappears from metadata.
    const revoked = await send(`/api/artifacts/${id}/clean-link`, { method: 'DELETE', cookie: signedIn.cookie });
    assert.equal(revoked.status, 200, revoked.text);
    assert.equal((await send(`/api/artifacts/${id}`, { token: nextCleanToken })).status, 404);
    assert.equal((await send(`/api/artifacts/${id}`, { cookie: signedIn.cookie })).json.cleanToken, undefined);

    // Audit log records both clean-link actions under artifacts.
    const audit = await send('/api/admin/activity?kind=artifacts', { cookie: signedIn.cookie });
    assert.equal(audit.status, 200, audit.text);
    const actions = new Set(audit.json.events.map(e => e.action));
    assert.ok(actions.has('rotate-clean-link'));
    assert.ok(actions.has('revoke-clean-link'));
  });
});

test('CLI supports --clean-link on publish, preserves cleanUrl on update, reads clean links, blocks history, and rotates/revokes', async () => {
  await withWorker(async ({ base, owner }) => {
    const dir = mkdtempSync(join(work, 'cli-'));
    const v1File = join(dir, 'v1.html');
    const v2File = join(dir, 'v2.html');
    writeFileSync(v1File, '<!doctype html><html><body><h1>CLI V1</h1></body></html>');
    writeFileSync(v2File, '<!doctype html><html><body><h1>CLI V2</h1></body></html>');

    const runCli = async (...cliArgs) => {
      try {
        return {
          code: 0,
          ...(await exec(process.execPath, ['scripts/publish-html.mjs', ...cliArgs], {
            cwd: root, timeout: 20000,
            env: { ...process.env, HTML_PUBLISHER_URL: base, HTML_PUBLISHER_TOKEN: owner },
          })),
        };
      } catch (e) {
        return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
      }
    };

    const pub = await runCli('publish', '--clean-link', '--ttl', '24h', '--json', '--no-clipboard', v1File);
    assert.equal(pub.code, 0, pub.stderr);
    const pubJson = JSON.parse(pub.stdout);
    assert.match(pubJson.cleanUrl, new RegExp(`^${base}/c/${pubJson.id}#[0-9a-f]{64}$`));

    const readV1 = await runCli('read', pubJson.cleanUrl);
    assert.equal(readV1.code, 0, readV1.stderr);
    assert.match(readV1.stdout, /CLI V1/);

    const hist = await runCli('history', pubJson.cleanUrl);
    assert.notEqual(hist.code, 0);
    assert.match(hist.stderr, /history is not available on a clean read link/);

    const upd = await runCli('update', '--json', '--no-clipboard', pubJson.editUrl, v2File);
    assert.equal(upd.code, 0, upd.stderr);
    const updJson = JSON.parse(upd.stdout);
    assert.equal(updJson.cleanUrl, pubJson.cleanUrl);

    const readV2 = await runCli('read', pubJson.cleanUrl);
    assert.equal(readV2.code, 0, readV2.stderr);
    assert.match(readV2.stdout, /CLI V2/);

    const rotated = await runCli('clean-link', '--json', '--no-clipboard', `${base}/v/${pubJson.id}`);
    assert.equal(rotated.code, 0, rotated.stderr);
    const rotJson = JSON.parse(rotated.stdout);
    assert.notEqual(rotJson.cleanUrl, pubJson.cleanUrl);
    assert.notEqual((await runCli('read', pubJson.cleanUrl)).code, 0);
    assert.equal((await runCli('read', rotJson.cleanUrl)).code, 0);

    const revoked = await runCli('clean-link', '--revoke', '--json', '--no-clipboard', `${base}/v/${pubJson.id}`);
    assert.equal(revoked.code, 0, revoked.stderr);
    assert.notEqual((await runCli('read', rotJson.cleanUrl)).code, 0);
  });
});

test('clean shell and viewer scripts enforce chromeless isolation contracts', () => {
  const cleanJs = readFileSync(new URL('../public/clean.js', import.meta.url), 'utf8');
  const viewerJs = readFileSync(new URL('../public/viewer.js', import.meta.url), 'utf8');

  assert.match(cleanJs, /info\.role !== 'clean'/, 'clean.js refuses non-clean tokens');
  assert.match(cleanJs, /\^\[0-9a-f\]\{64\}\$/, 'clean.js rejects @<checkin> pins');
  assert.ok(!/window\.artifact\s*=/.test(cleanJs), 'clean.js omits window.artifact');
  assert.ok(!cleanJs.includes('pagePins'), 'clean.js omits comment pin runtime');

  assert.match(viewerJs, /if \(info\.role === 'clean' && link\?\.token\)/, 'viewer.js redirects clean tokens to /c/');
  assert.match(viewerJs, /cleanModeCheckbox/, 'viewer.js exposes opt-in clean link checkbox inside Read link');
  assert.match(viewerJs, /disableCleanLink/, 'viewer.js exposes clean link disable control');
  assert.match(viewerJs, /info\?\.cleanToken/, 'viewer.js strips cleanToken from rendered copies');
});
