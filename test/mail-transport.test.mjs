import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { hasMailTransport, sendMail } from '../src/mail-transport.ts';
import { freePort, startWorker } from './helpers/worker.mjs';

const sampleMessage = {
  from: 'artifacts@example.com',
  to: 'reader@example.com',
  subject: 'Sign in to your artifact library',
  text: 'Use this one-time link: https://artifacts.example.com/login#token=' + 'a'.repeat(64),
};

async function startHttpServer(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(rawBody); } catch { /* non-JSON */ }
      const entry = { method: req.method, url: req.url, headers: req.headers, rawBody, json };
      requests.push(entry);
      handler(entry, res);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    url: `${baseUrl}/send`,
    baseUrl,
    requests,
    close: () => new Promise(resolve => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

test('resend transport sends expected payload and bearer token on 200 ok', async () => {
  const server = await startHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'email_123' }));
  });
  try {
    let bindingCalled = false;
    const env = {
      RESEND_API_KEY: 're_test_key_123',
      RESEND_API_URL: server.url,
      EMAIL_WEBHOOK_URL: 'https://unused.example.com/send',
      EMAIL: { async send() { bindingCalled = true; } },
    };
    assert.equal(hasMailTransport(env), true);
    await sendMail(env, sampleMessage);
    assert.equal(bindingCalled, false);
    assert.equal(server.requests.length, 1);
    const req = server.requests[0];
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/send');
    assert.equal(req.headers.authorization, 'Bearer re_test_key_123');
    assert.match(String(req.headers['content-type']), /^application\/json/);
    assert.deepEqual(req.json, {
      from: sampleMessage.from,
      to: [sampleMessage.to],
      subject: sampleMessage.subject,
      text: sampleMessage.text,
    });
  } finally {
    await server.close();
  }
});

test('resend transport throws sanitized error on 500 without leaking key or upstream body', async () => {
  const apiKey = 're_secret_never_leak_999';
  const upstreamBody = 'upstream provider internal trace: secret-db-host';
  const server = await startHttpServer((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end(upstreamBody);
  });
  try {
    const env = { RESEND_API_KEY: apiKey, RESEND_API_URL: server.url };
    await assert.rejects(
      () => sendMail(env, sampleMessage),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /status 500/);
        assert.ok(!err.message.includes(apiKey));
        assert.ok(!err.message.includes(upstreamBody));
        return true;
      },
    );
  } finally {
    await server.close();
  }
});

test('resend rejects non-loopback RESEND_API_URL override', async () => {
  const env = {
    RESEND_API_KEY: 're_secret_override_check',
    RESEND_API_URL: 'https://evil.example.com/emails',
    EMAIL: { async send() { throw new Error('should not fall back'); } },
  };
  assert.equal(hasMailTransport(env), false);
  await assert.rejects(
    () => sendMail(env, sampleMessage),
    err => err instanceof Error && /Invalid Resend API URL/.test(err.message) && !err.message.includes('re_secret'),
  );
});

test('generic webhook transport sends with and without Bearer token', async () => {
  const server = await startHttpServer((_req, res) => {
    res.writeHead(202, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ queued: true }));
  });
  try {
    let bindingCalled = false;
    const withToken = {
      EMAIL_WEBHOOK_URL: server.url,
      EMAIL_WEBHOOK_TOKEN: 'wh_token_abc',
      EMAIL: { async send() { bindingCalled = true; } },
    };
    assert.equal(hasMailTransport(withToken), true);
    await sendMail(withToken, sampleMessage);
    assert.equal(bindingCalled, false);
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].headers.authorization, 'Bearer wh_token_abc');
    assert.deepEqual(server.requests[0].json, sampleMessage);

    const withoutToken = { EMAIL_WEBHOOK_URL: server.url };
    assert.equal(hasMailTransport(withoutToken), true);
    await sendMail(withoutToken, sampleMessage);
    assert.equal(server.requests.length, 2);
    assert.equal(server.requests[1].headers.authorization, undefined);
    assert.deepEqual(server.requests[1].json, sampleMessage);
  } finally {
    await server.close();
  }
});

test('generic webhook rejects non-HTTPS remote URLs and embedded credentials', async () => {
  assert.equal(hasMailTransport({ EMAIL_WEBHOOK_URL: 'https://relay.example.com/mail' }), true);
  assert.equal(hasMailTransport({ EMAIL_WEBHOOK_URL: 'http://127.0.0.1:8080/mail' }), true);
  assert.equal(hasMailTransport({ EMAIL_WEBHOOK_URL: 'http://localhost:8080/mail' }), true);
  assert.equal(hasMailTransport({ EMAIL_WEBHOOK_URL: 'http://[::1]:8080/mail' }), true);

  for (const badUrl of [
    'http://relay.example.com/mail',
    'ftp://relay.example.com/mail',
    'https://user:pass@relay.example.com/mail',
    'not-a-valid-url',
  ]) {
    let bindingCalled = false;
    const env = {
      EMAIL_WEBHOOK_URL: badUrl,
      EMAIL: { async send() { bindingCalled = true; } },
    };
    assert.equal(hasMailTransport(env), false, badUrl);
    await assert.rejects(
      () => sendMail(env, sampleMessage),
      err => err instanceof Error && /Invalid email webhook URL/.test(err.message),
      badUrl,
    );
    assert.equal(bindingCalled, false, badUrl);
  }
});

test('generic webhook rejects redirects without following them', async () => {
  const server = await startHttpServer((req, res) => {
    if (req.url === '/send') {
      res.writeHead(302, { Location: `${server.baseUrl}/redirected` });
      res.end('redirecting');
      return;
    }
    res.writeHead(200);
    res.end('followed');
  });
  try {
    const token = 'wh_redirect_secret';
    await assert.rejects(
      () => sendMail({ EMAIL_WEBHOOK_URL: server.url, EMAIL_WEBHOOK_TOKEN: token }, sampleMessage),
      err => err instanceof Error && /redirect rejected/i.test(err.message) && !err.message.includes(token),
    );
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].url, '/send');
  } finally {
    await server.close();
  }
});

test('cloudflare EMAIL binding fallback delivers when Resend and webhook are unset', async () => {
  const delivered = [];
  const env = {
    EMAIL: {
      async send(msg) { delivered.push(msg); },
    },
  };
  assert.equal(hasMailTransport(env), true);
  await sendMail(env, sampleMessage);
  assert.deepEqual(delivered, [sampleMessage]);

  const failingEnv = {
    EMAIL: {
      async send() { throw new Error('internal cloudflare smtp credential detail'); },
    },
  };
  await assert.rejects(
    () => sendMail(failingEnv, sampleMessage),
    err => err instanceof Error && err.message === 'Cloudflare email delivery failed',
  );
});

test('unconfigured mail transport fails closed', async () => {
  for (const env of [{}, { RESEND_API_KEY: '', EMAIL_WEBHOOK_URL: '' }]) {
    assert.equal(hasMailTransport(env), false);
    await assert.rejects(
      () => sendMail(env, sampleMessage),
      err => err instanceof Error && /No mail transport configured/.test(err.message),
    );
  }
});

test('sendLogin rolls back issued login via discardLogin when webhook delivery fails', async () => {
  let responseStatus = 500;
  let responseBody = 'provider-internal-failure-body';
  const webhookToken = 'wh-e2e-rollback-secret';
  const server = await startHttpServer((_req, res) => {
    res.writeHead(responseStatus, { 'Content-Type': 'text/plain' });
    res.end(responseBody);
  });

  const work = mkdtempSync(join(tmpdir(), 'artifact-mail-transport-'));
  let worker;
  try {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    worker = await startWorker(work, {
      OWNER_EMAIL: 'owner@example.com',
      EMAIL_FROM: 'artifacts@example.com',
      APP_ORIGIN: base,
      TEST_MAIL_TRANSPORT: '',
      EMAIL_WEBHOOK_URL: server.url,
      EMAIL_WEBHOOK_TOKEN: webhookToken,
    }, { port });

    // Delivery returns 500: worker must return 503 and discard the issued token.
    const failedRes = await fetch(`${base}/api/auth/request`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'owner@example.com' }),
    });
    assert.equal(failedRes.status, 503);
    const failedBody = await failedRes.json();
    assert.deepEqual(failedBody, { error: 'Email delivery is unavailable' });
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].headers.authorization, `Bearer ${webhookToken}`);
    assert.equal(server.requests[0].json.from, 'artifacts@example.com');
    assert.equal(server.requests[0].json.to, 'owner@example.com');

    const failedTokenMatch = /#token=([a-f0-9]{64})/.exec(server.requests[0].json.text);
    assert.ok(failedTokenMatch, 'webhook received login token before failing');

    const verifyDiscarded = await fetch(`${base}/api/auth/verify`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: failedTokenMatch[1] }),
    });
    assert.equal(verifyDiscarded.status, 401);

    // Delivery returns 200: worker returns 200 and the delivered token signs in cleanly.
    responseStatus = 200;
    responseBody = 'ok';
    const okRes = await fetch(`${base}/api/auth/request`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'owner@example.com' }),
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { ok: true });
    assert.equal(server.requests.length, 2);

    const okTokenMatch = /#token=([a-f0-9]{64})/.exec(server.requests[1].json.text);
    assert.ok(okTokenMatch, 'webhook received login token on success');

    const verifyOk = await fetch(`${base}/api/auth/verify`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: okTokenMatch[1] }),
    });
    assert.equal(verifyOk.status, 200);
    const verified = await verifyOk.json();
    assert.equal(verified.user.email, 'owner@example.com');
  } finally {
    worker?.stop();
    await server.close();
    rmSync(work, { recursive: true, force: true });
  }
});
