import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startWorker } from './helpers/worker.mjs';
import { frameEval } from './helpers/frame-eval.mjs';

const exec = promisify(execFile);

test('clean read link renders full-viewport with zero chrome, rejects non-clean tokens, and redirects from /v/', { timeout: 120000 }, async t => {
  if (process.env.RENDERED_COPY_BROWSER_QA !== '1') return t.skip('RENDERED_COPY_BROWSER_QA=1 enables browser QA');
  const state = mkdtempSync(join(tmpdir(), 'clean-link-browser-'));
  const session = 'clean-link-browser-' + process.pid;
  const chrome = process.env.AGENT_BROWSER_EXECUTABLE_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome');
  const run = async (...args) => {
    try {
      return (await exec('agent-browser', ['--session', session, '--executable-path', chrome, ...args], {
        timeout: 30000, env: { ...process.env, AGENT_BROWSER_IDLE_TIMEOUT_MS: '120000' },
      })).stdout;
    } catch (err) {
      throw new Error(`Browser command failed (${args[0]}): ${err.stderr || err.message}`);
    }
  };
  const evaluate = async code => {
    const response = JSON.parse(await run('--json', 'eval', code));
    assert.equal(response.success, true, String(response.error ?? 'eval failed'));
    return response.data.result;
  };
  let app;
  let page;
  try {
    app = await startWorker(state);
    const html = '<!doctype html><html><head><title>Clean Presentation</title></head><body><h1>Live Chromeless Page</h1><pre class="pikchr">box "Clean"</pre></body></html>';
    const res = await fetch(`${app.base}/api/artifacts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${app.owner}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Clean Presentation', ttlSeconds: null, files: { 'index.html': Buffer.from(html).toString('base64') } }),
    });
    assert.equal(res.status, 201);
    const created = await res.json();
    const readToken = created.viewerUrl.split('#')[1];

    // 1. Open edit link in Share menu -> check clean link checkbox inside Read link -> read /c/ URL,
    //    verify unchecking returns Copy to /v/ without revoking, and re-checking reuses the same /c/ token.
    await run('open', created.editUrl);
    await run('wait', '#shareBtn:not([hidden])');
    await run('click', '#shareBtn');
    await run('wait', '#cleanModeCheckbox');
    assert.equal(await evaluate('document.getElementById("readLink").value'), created.viewerUrl);
    await run('click', '#cleanModeCheckbox');
    await run('wait', '#disableCleanLink');
    const cleanUrl = await evaluate('document.getElementById("readLink").value');
    assert.match(cleanUrl, new RegExp(`^${app.base}/c/${created.id}#[0-9a-f]{64}$`));
    const cleanToken = cleanUrl.split('#')[1];

    // Unchecking switches Read link back to /v/ without revoking the active clean link.
    await run('click', '#cleanModeCheckbox');
    await run('wait', '.clean-note');
    assert.equal(await evaluate('document.getElementById("readLink").value'), created.viewerUrl);
    await run('click', '#cleanModeCheckbox');
    await run('wait', '#disableCleanLink');
    assert.equal(await evaluate('document.getElementById("readLink").value'), cleanUrl);

    // 2. Open /c/<id>#<cleanToken>: full-viewport iframe, zero chrome, Pikchr rendered, no window.artifact.
    await run('open', cleanUrl);
    await run('wait', '#frame[style*="display: block"]');
    const cleanCheck = await evaluate(`(() => {
      const f = document.getElementById('frame');
      const r = f.getBoundingClientRect();
      return {
        path: location.pathname,
        hasBar: !!document.getElementById('bar'),
        hasInspector: !!document.getElementById('inspector'),
        hasSignin: !!document.getElementById('shellSignin'),
        shellHidden: document.getElementById('shell').hidden,
        width: Math.round(r.width),
        height: Math.round(r.height),
        vw: window.innerWidth,
        vh: window.innerHeight,
      };
    })()`);
    assert.equal(cleanCheck.path, `/c/${created.id}`);
    assert.equal(cleanCheck.hasBar, false);
    assert.equal(cleanCheck.hasInspector, false);
    assert.equal(cleanCheck.hasSignin, false);
    assert.equal(cleanCheck.shellHidden, true);
    assert.equal(cleanCheck.width, cleanCheck.vw);
    assert.equal(cleanCheck.height, cleanCheck.vh);

    page = await frameEval((await run('get', 'cdp-url')).trim());
    const inside = await page.eval(`({
      heading: document.querySelector('h1')?.textContent ?? '',
      svgCount: document.querySelectorAll('svg.pikchr').length,
      preCount: document.querySelectorAll('pre.pikchr').length,
      hasRuntime: typeof window.artifact !== 'undefined',
      hasPins: !!document.querySelector('[data-artifact-pins]'),
    })`);
    assert.equal(inside.heading, 'Live Chromeless Page');
    assert.equal(inside.preCount, 0, 'raw pre.pikchr block replaced');
    assert.equal(inside.svgCount, 2, 'Pikchr light and dark SVG variants rendered inside clean link');
    assert.equal(inside.hasRuntime, false, 'window.artifact is absent in clean link');
    assert.equal(inside.hasPins, false, 'comment pin runtime is absent in clean link');

    // 3. Pasting clean token onto /v/<id>#<cleanToken> redirects to /c/<id>#<cleanToken> with no chrome.
    await run('open', `${app.base}/v/${created.id}#${cleanToken}`);
    await run('wait', '#frame[style*="display: block"]');
    const redirectedPath = await evaluate('location.pathname');
    assert.equal(redirectedPath, `/c/${created.id}`);
    assert.equal(await evaluate('!!document.getElementById("bar")'), false);

    // 4. Using a readToken on /c/<id> is refused (neutral error, no iframe rendered).
    await run('open', `${app.base}/c/${created.id}#${readToken}`);
    await run('wait', '#msg.err');
    const badToken = await evaluate('({ msg: document.getElementById("msg").textContent, frameDisplay: getComputedStyle(document.getElementById("frame")).display })');
    assert.equal(badToken.msg, 'This page is unavailable.');
    assert.equal(badToken.frameDisplay, 'none');

    // 5. Using @<checkin> pin on /c/<id> is refused immediately.
    await run('open', `${app.base}/c/${created.id}#${cleanToken}@${created.tip}`);
    await run('wait', '#msg.err');
    assert.equal(await evaluate('document.getElementById("msg").textContent'), 'This page is unavailable.');

    // 6. Disable clean link from Share menu via confirmDialog -> clean link immediately stops working.
    await run('open', created.editUrl);
    await run('wait', '#shareBtn:not([hidden])');
    await run('click', '#shareBtn');
    await run('wait', '#cleanModeCheckbox');
    await run('click', '#cleanModeCheckbox');
    await run('wait', '#disableCleanLink');
    await run('click', '#disableCleanLink');
    await run('wait', '#confirmDialog[open]');
    await run('click', '#confirmSubmit');
    await run('wait', '--fn', '!document.getElementById("disableCleanLink") && !document.getElementById("cleanModeCheckbox").checked');

    await run('open', cleanUrl);
    await run('wait', '#msg.err');
    assert.equal(await evaluate('document.getElementById("msg").textContent'), 'This page is unavailable.');
  } finally {
    try { await run('close'); } catch { /* preserve original failure */ }
    app?.stop();
    rmSync(state, { recursive: true, force: true });
  }
});
