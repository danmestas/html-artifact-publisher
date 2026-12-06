import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startWorker, freePort } from './helpers/worker.mjs';

const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, options = {}) => nativeFetch(input, { ...options, signal: options.signal ?? AbortSignal.timeout(8000) });

const work = mkdtempSync(join(tmpdir(), 'pikchr-studio-support-'));
after(() => rmSync(work, { recursive: true, force: true }));

async function withWorker(body, vars = {}) {
  const port = await freePort();
  const stateRoot = mkdtempSync(join(work, 'state-'));
  const app = await startWorker(
    stateRoot,
    { OWNER_EMAIL: 'owner@example.com', APP_ORIGIN: `http://127.0.0.1:${port}`, TEST_MAIL_TRANSPORT: 'loopback', ...vars },
    { port },
  );
  const call = async (path, payload, cookie = '', method = payload === undefined ? 'GET' : 'POST') => {
    const res = await fetch(app.base + path, {
      method,
      headers: {
        Origin: app.base,
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { /* non-JSON */ }
    assert.ok(res.status < 500, `${res.status}: ${text}`);
    return { status: res.status, data, text, headers: res.headers };
  };
  const signIn = async (email) => {
    const requested = await call('/api/auth/request', { email });
    const verified = await call('/api/auth/verify', { token: new URL(requested.data.loginUrl).hash.slice(7) });
    assert.equal(verified.status, 200);
    return verified.headers.get('Set-Cookie').split(';')[0];
  };
  try {
    await body({ call, signIn, app });
  } finally {
    app.stop();
  }
}

test('.pikchr files are indexed into FTS5 search with labels, object names, and slide directives', async () => {
  await withWorker(async ({ call, signIn }) => {
    const cookie = await signIn('owner@example.com');
    const source1 = [
      '# @slide Checkout Overview',
      '# @note Explain idempotency ledger failover',
      'Gateway: box "Payments \\"V2\\" API" rad 8px',
      'arrow "gRPC"',
      'Ledger: cylinder "Postgres Primary"',
    ].join('\n');
    const created = await call('/api/artifacts', {
      title: 'Payments diagram',
      ttlSeconds: null,
      files: { 'diagram.pikchr': Buffer.from(source1).toString('base64') },
    }, cookie);
    assert.equal(created.status, 201);

    for (const term of ['idempotency', 'gateway', 'postgres', 'checkout']) {
      const hit = await call(`/api/library?q=${encodeURIComponent(term)}`, undefined, cookie);
      assert.equal(hit.status, 200);
      assert.equal(hit.data.total, 1, `expected hit for ${term}`);
      assert.equal(hit.data.artifacts[0].id, created.data.id);
      assert.equal(hit.data.artifacts[0].searchIndex.status, 'complete');
      assert.equal(hit.data.artifacts[0].search.snippet.path, 'diagram.pikchr');
    }

    const source2 = 'Edge: box "Cloudflare Worker"\narrow\nStore: cylinder "Durable Object"';
    const updated = await call(`/api/artifacts/${created.data.id}`, {
      parent: created.data.tip,
      files: { 'diagram.pikchr': Buffer.from(source2).toString('base64') },
    }, cookie, 'PUT');
    assert.equal(updated.status, 200);

    assert.equal((await call('/api/library?q=idempotency', undefined, cookie)).data.total, 0);
    const hit2 = await call('/api/library?q=cloudflare', undefined, cookie);
    assert.equal(hit2.data.total, 1);
    assert.equal(hit2.data.artifacts[0].id, created.data.id);
  });
});

test('collections organize artifacts, filter library results, and reject invalid values or mismatched cursors', async () => {
  await withWorker(async ({ call, signIn }) => {
    const cookie = await signIn('owner@example.com');
    const html = Buffer.from('<!doctype html><p>Diagram</p>').toString('base64');

    const badCreate = await call('/api/artifacts', {
      title: 'Bad collection',
      collection: 'a'.repeat(61),
      files: { 'index.html': html },
    }, cookie);
    assert.equal(badCreate.status, 400);

    const a1 = await call('/api/artifacts', { title: 'Gateway Topology', collection: 'Architecture', files: { 'index.html': html } }, cookie);
    const a2 = await call('/api/artifacts', { title: 'Checkout Flow', collection: 'Product', files: { 'index.html': html } }, cookie);
    const a3 = await call('/api/artifacts', { title: 'Data Pipeline', collection: 'Architecture', files: { 'index.html': html } }, cookie);
    assert.equal(a1.status, 201);
    assert.equal(a2.status, 201);
    assert.equal(a3.status, 201);

    const all = await call('/api/library', undefined, cookie);
    assert.equal(all.status, 200);
    assert.deepEqual(all.data.collections, [
      { name: 'Architecture', count: 2 },
      { name: 'Product', count: 1 },
    ]);

    const filtered = await call('/api/library?collection=Architecture&limit=1', undefined, cookie);
    assert.equal(filtered.status, 200);
    assert.equal(filtered.data.total, 2);
    assert.equal(filtered.data.artifacts.length, 1);
    assert.equal(filtered.data.artifacts[0].collection, 'Architecture');
    assert.deepEqual(filtered.data.collections, [
      { name: 'Architecture', count: 2 },
      { name: 'Product', count: 1 },
    ]);
    assert.ok(filtered.data.nextCursor);

    const page2 = await call(`/api/library?collection=Architecture&limit=1&cursor=${encodeURIComponent(filtered.data.nextCursor)}`, undefined, cookie);
    assert.equal(page2.status, 200);
    assert.equal(page2.data.artifacts.length, 1);
    assert.notEqual(page2.data.artifacts[0].id, filtered.data.artifacts[0].id);

    // Cursor bound to Architecture must be refused for Product.
    const crossCursor = await call(`/api/library?collection=Product&limit=1&cursor=${encodeURIComponent(filtered.data.nextCursor)}`, undefined, cookie);
    assert.equal(crossCursor.status, 400);

    // Move a3 to Product, then clear a2's collection.
    assert.equal((await call(`/api/artifacts/${a3.data.id}/manage`, { collection: 'Product' }, cookie, 'PATCH')).status, 200);
    assert.equal((await call(`/api/artifacts/${a2.data.id}/manage`, { collection: null }, cookie, 'PATCH')).status, 200);
    assert.equal((await call(`/api/artifacts/${a2.data.id}/manage`, { collection: 'bad\x07name' }, cookie, 'PATCH')).status, 400);

    const afterMove = await call('/api/library', undefined, cookie);
    assert.deepEqual(afterMove.data.collections, [
      { name: 'Architecture', count: 1 },
      { name: 'Product', count: 1 },
    ]);
    const infoA2 = await call(`/api/artifacts/${a2.data.id}`, undefined, cookie);
    assert.equal(infoA2.data.collection, null);

    // Admin inventory counts respect the collection filter.
    const adminArch = await call('/api/admin/artifacts?collection=Architecture', undefined, cookie);
    assert.equal(adminArch.status, 200);
    assert.deepEqual(adminArch.data.counts, { all: 1, active: 1, archived: 0 });
  });
});

test('embeddable opt-in permits framing on /c/:id only, keeping /v/:id and default /c/:id denied', async () => {
  await withWorker(async ({ call, signIn, app }) => {
    const cookie = await signIn('owner@example.com');
    const html = Buffer.from('<!doctype html><pre class="pikchr">box "API"</pre>').toString('base64');

    const created = await call('/api/artifacts', {
      title: 'Embeddable Diagram',
      cleanLink: true,
      files: { 'index.html': html },
    }, cookie);
    assert.equal(created.status, 201);
    const id = created.data.id;

    // Default: embeddable is false -> /c/:id stays DENY + frame-ancestors 'none'.
    const defaultClean = await fetch(`${app.base}/c/${id}`);
    assert.equal(defaultClean.status, 200);
    assert.equal(defaultClean.headers.get('X-Frame-Options'), 'DENY');
    assert.match(defaultClean.headers.get('Content-Security-Policy') ?? '', /frame-ancestors 'none'/);

    // Enable embeddable via manage endpoint.
    const enabled = await call(`/api/artifacts/${id}/manage`, { embeddable: true }, cookie, 'PATCH');
    assert.equal(enabled.status, 200);
    const info = await call(`/api/artifacts/${id}`, undefined, cookie);
    assert.equal(info.data.embeddable, true);

    // Now /c/:id allows framing with frame-ancestors * and omits X-Frame-Options.
    const embedClean = await fetch(`${app.base}/c/${id}`);
    assert.equal(embedClean.status, 200);
    assert.equal(embedClean.headers.get('X-Frame-Options'), null);
    assert.match(embedClean.headers.get('Content-Security-Policy') ?? '', /frame-ancestors \*/);

    // /v/:id MUST remain DENY even when embeddable is true.
    const viewer = await fetch(`${app.base}/v/${id}`);
    assert.equal(viewer.status, 200);
    assert.equal(viewer.headers.get('X-Frame-Options'), 'DENY');

    // Non-boolean rejected.
    const bad = await call(`/api/artifacts/${id}/manage`, { embeddable: 'yes' }, cookie, 'PATCH');
    assert.equal(bad.status, 400);

    // Disabling restores DENY + frame-ancestors 'none'.
    assert.equal((await call(`/api/artifacts/${id}/manage`, { embeddable: false }, cookie, 'PATCH')).status, 200);
    const deniedAgain = await fetch(`${app.base}/c/${id}`);
    assert.equal(deniedAgain.headers.get('X-Frame-Options'), 'DENY');
    assert.match(deniedAgain.headers.get('Content-Security-Policy') ?? '', /frame-ancestors 'none'/);

    // Unknown artifact on /c/ stays DENY.
    const missing = await fetch(`${app.base}/c/nonexistent123`);
    assert.equal(missing.headers.get('X-Frame-Options'), 'DENY');
    assert.match(missing.headers.get('Content-Security-Policy') ?? '', /frame-ancestors 'none'/);
  });
});

test('/studio returns 404 when STUDIO_ORIGIN is unset', async () => {
  await withWorker(async ({ app }) => {
    assert.equal((await fetch(`${app.base}/studio`, { redirect: 'manual' })).status, 404);
    assert.equal((await fetch(`${app.base}/studio/`, { redirect: 'manual' })).status, 404);
  });
});

test('/studio proxies static assets from STUDIO_ORIGIN without leaking credentials and enforces CSP', async () => {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, cookie: req.headers.cookie ?? null, auth: req.headers.authorization ?? null });
    if (req.url === '/' || req.url?.startsWith('/?')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Pikchr Studio</title><script src="app.js"></script>');
      return;
    }
    if (req.url === '/view.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Embed View</title>');
      return;
    }
    if (req.url === '/view') {
      res.writeHead(302, { Location: '/view.html' });
      res.end();
      return;
    }
    if (req.url === '/evil-redirect') {
      res.writeHead(302, { Location: 'https://evil.example/phish' });
      res.end();
      return;
    }
    if (req.url === '/app.js') {
      if (req.headers['if-none-match'] === '"v1"') {
        res.writeHead(304, { ETag: '"v1"', 'Cache-Control': 'no-cache' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', ETag: '"v1"', 'Cache-Control': 'no-cache' });
      res.end('console.log("studio");');
      return;
    }
    if (req.url === '/favicon.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const upstreamPort = server.address().port;
  try {
    await withWorker(async ({ app }) => {
      // Bare /studio redirects to /studio/ preserving query.
      const redir = await fetch(`${app.base}/studio?artifact=abc_1`, { redirect: 'manual' });
      assert.equal(redir.status, 308);
      assert.equal(redir.headers.get('Location'), '/studio/?artifact=abc_1');

      // /studio/ serves editor HTML with strict CSP and NEVER forwards Cookie or Authorization.
      const index = await fetch(`${app.base}/studio/?artifact=abc_1`, {
        headers: { Cookie: 'artifact_session=secret', Authorization: 'Bearer topsecret' },
      });
      assert.equal(index.status, 200);
      assert.match(await index.text(), /Pikchr Studio/);
      assert.equal(index.headers.get('X-Frame-Options'), 'DENY');
      assert.match(index.headers.get('Content-Security-Policy') ?? '', /frame-ancestors 'none'/);
      assert.match(index.headers.get('Content-Security-Policy') ?? '', /wasm-unsafe-eval/);
      assert.equal(index.headers.get('Cache-Control'), 'no-store');
      assert.equal(seen[0].cookie, null);
      assert.equal(seen[0].auth, null);

      // Non-HTML active assets and 304 revalidations preserve strict CSP + X-Frame-Options.
      const svg = await fetch(`${app.base}/studio/favicon.svg`);
      assert.equal(svg.status, 200);
      assert.equal(svg.headers.get('X-Frame-Options'), 'DENY');
      assert.match(svg.headers.get('Content-Security-Policy') ?? '', /frame-ancestors 'none'/);

      const revalidated = await fetch(`${app.base}/studio/app.js`, { headers: { 'If-None-Match': '"v1"' } });
      assert.equal(revalidated.status, 304);
      assert.equal(revalidated.headers.get('ETag'), '"v1"');
      assert.equal(revalidated.headers.get('X-Frame-Options'), 'DENY');
      assert.match(revalidated.headers.get('Content-Security-Policy') ?? '', /frame-ancestors 'none'/);

      // /studio/view.html allows framing.
      const view = await fetch(`${app.base}/studio/view.html`);
      assert.equal(view.status, 200);
      assert.equal(view.headers.get('X-Frame-Options'), null);
      assert.match(view.headers.get('Content-Security-Policy') ?? '', /frame-ancestors \*/);

      // Same-origin upstream redirect rewritten under /studio.
      const relRedir = await fetch(`${app.base}/studio/view`, { redirect: 'manual' });
      assert.equal(relRedir.status, 302);
      assert.equal(relRedir.headers.get('Location'), '/studio/view.html');

      // Cross-origin upstream redirect blocked with 502.
      const evilRedir = await fetch(`${app.base}/studio/evil-redirect`, { redirect: 'manual' });
      assert.equal(evilRedir.status, 502);

      // Path traversal / encoded separator rejected without touching upstream.
      const beforeTraversal = seen.length;
      const rawStatus = (rawPath) => new Promise((resolve, reject) => {
        const u = new URL(app.base);
        const r = httpRequest({ hostname: u.hostname, port: u.port, path: rawPath, method: 'GET' }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        r.on('error', reject);
        r.end();
      });
      assert.equal(await rawStatus('/studio/foo%2f..%2fsecret'), 400);
      assert.equal(await rawStatus('/studio/foo%5cbar'), 400);
      assert.equal(await rawStatus('/studio/a%00b'), 400);
      assert.equal(seen.length, beforeTraversal);

      // Non-GET/HEAD refused.
      assert.equal((await fetch(`${app.base}/studio/`, { method: 'POST' })).status, 405);
    }, { STUDIO_ORIGIN: `http://127.0.0.1:${upstreamPort}` });
  } finally {
    server.close();
  }
});
