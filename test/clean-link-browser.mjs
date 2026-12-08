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

    // 2b. Cmd+P on /c/ (even when focused inside the iframe) prints via hidden #printFrame with no token leak.
    await evaluate(`(()=>{
      window.__cleanPrint = { printed: false, text: '', hasToken: true, hasSvg: false, sandbox: '' };
      new MutationObserver(muts => {
        for (const m of muts) for (const node of m.addedNodes) {
          if (node.id === 'printFrame') {
            window.__cleanPrint.sandbox = node.getAttribute('sandbox') || '';
            node.addEventListener('load', () => {
              const doc = node.contentDocument;
              const html = doc?.documentElement?.outerHTML || '';
              window.__cleanPrint.text = doc?.body?.innerText || '';
              window.__cleanPrint.hasToken = html.includes(${JSON.stringify(cleanToken)});
              window.__cleanPrint.hasSvg = !!doc?.querySelector('svg.pikchr');
              node.contentWindow.print = () => { window.__cleanPrint.printed = true; };
            }, { capture: true, once: true });
          }
        }
      }).observe(document.body, { childList: true });
      return true;
    })()`);
    await run('click', '#frame');
    await run('press', 'Meta+p');
    await run('wait', '--fn', 'window.__cleanPrint.printed');
    const cleanPrint = await evaluate('window.__cleanPrint');
    assert.equal(cleanPrint.printed, true, 'Cmd+P prints from /c/ when focused inside the iframe');
    assert.equal(cleanPrint.sandbox, 'allow-modals allow-same-origin');
    assert.equal(cleanPrint.hasToken, false, 'clean token never enters printed copy');
    assert.equal(cleanPrint.hasSvg, true, 'Pikchr SVG is included in printed copy');
    assert.match(cleanPrint.text, /Live Chromeless Page/);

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

test('signed-in owner can generate every link type in both logged-in and view-only modes with clean checkbox layout', { timeout: 120000 }, async t => {
  if (process.env.RENDERED_COPY_BROWSER_QA !== '1') return t.skip('RENDERED_COPY_BROWSER_QA=1 enables browser QA');
  const state = mkdtempSync(join(tmpdir(), 'owner-links-browser-'));
  const session = 'owner-links-browser-' + process.pid;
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
  try {
    const { freePort } = await import('./helpers/worker.mjs');
    const port = await freePort();
    app = await startWorker(state, {
      OWNER_EMAIL: 'owner@example.com',
      APP_ORIGIN: `http://127.0.0.1:${port}`,
      TEST_MAIL_TRANSPORT: 'loopback',
    }, { port });
    const createdRes = await fetch(`${app.base}/api/artifacts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${app.owner}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Owner Links Fixture',
        ttlSeconds: null,
        files: { 'index.html': Buffer.from('<!doctype html><html><body><h1>Owner Links</h1></body></html>').toString('base64') },
      }),
    });
    assert.equal(createdRes.status, 201);
    const created = await createdRes.json();

    const signIn = async email => {
      const req = await fetch(`${app.base}/api/auth/request`, { method: 'POST', headers: { Origin: app.base, 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) });
      const login = await req.json();
      const ver = await fetch(`${app.base}/api/auth/verify`, { method: 'POST', headers: { Origin: app.base, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: new URL(login.loginUrl).hash.slice(7) }) });
      assert.equal(ver.status, 200);
      return ver.headers.getSetCookie()[0].split(';')[0];
    };
    const setCookie = async cookie => {
      const idx = cookie.indexOf('=');
      await run('cookies', 'set', cookie.slice(0, idx), cookie.slice(idx + 1), '--url', app.base, '--httpOnly', '--sameSite', 'Lax');
    };

    const ownerCookie = await signIn('owner@example.com');
    const inv = await fetch(`${app.base}/api/invitations`, {
      method: 'POST',
      headers: { Origin: app.base, Cookie: ownerCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'outsider@example.com' }),
    });
    assert.equal(inv.status, 200);
    const invJson = await inv.json();
    const outVer = await fetch(`${app.base}/api/auth/verify`, { method: 'POST', headers: { Origin: app.base, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: new URL(invJson.loginUrl).hash.slice(7) }) });
    const outsiderCookie = outVer.headers.getSetCookie()[0].split(';')[0];

    // 1. Signed-in owner in full logged-in mode (/v/<id>).
    await setCookie(ownerCookie);
    await run('open', `${app.base}/v/${created.id}`);
    await run('wait', '#shareBtn:not([hidden])');
    await run('click', '#shareBtn');
    await run('wait', '#cleanModeCheckbox');
    const layout = await evaluate(`(() => {
      const label = document.querySelector('.clean-check');
      const box = document.getElementById('cleanModeCheckbox');
      const lr = label.getBoundingClientRect();
      const br = box.getBoundingClientRect();
      return {
        dir: getComputedStyle(label).flexDirection,
        boxW: Math.round(br.width),
        boxH: Math.round(br.height),
        labelH: Math.round(lr.height),
        tabsVisible: !document.getElementById('shareTabs').hidden,
        hasEditInputBefore: !!document.getElementById('editLink'),
        hasCloneInputBefore: !!document.getElementById('cloneCmd'),
      };
    })()`);
    assert.equal(layout.dir, 'row', 'clean checkbox label lays out horizontally');
    assert.ok(layout.boxW <= 20 && layout.boxH <= 20, `clean checkbox stays compact (${layout.boxW}x${layout.boxH})`);
    assert.ok(layout.labelH <= 40, `clean checkbox label stays single-line (${layout.labelH}px)`);
    assert.equal(layout.tabsVisible, true);
    assert.equal(layout.hasEditInputBefore, false, 'edit link is not passively disclosed before generation');
    assert.equal(layout.hasCloneInputBefore, false, 'clone command is not passively disclosed before generation');

    await run('click', 'details.more-links summary');
    await run('wait', '#generateEditLink');
    await run('click', '#generateEditLink');
    await run('wait', '#confirmDialog[open]');
    await run('click', '#confirmSubmit');
    await run('wait', '#editLink');
    const editUrl1 = await evaluate('document.getElementById("editLink").value');
    const clone1 = await evaluate('document.getElementById("cloneCmd").value');
    assert.match(editUrl1, new RegExp(`^${app.base}/v/${created.id}#[0-9a-f]{64}$`));
    assert.ok(clone1.includes('editor:'), 'editor Fossil clone command is shown after edit link generation');

    // 2. Signed-in owner opening their own doc via view-only read link (/v/<id>#<readToken>).
    await run('open', created.viewerUrl);
    await run('wait', '#shareBtn:not([hidden])');
    await run('click', '#shareBtn');
    await run('wait', '#shareTabs:not([hidden])');
    await run('wait', '#cleanModeCheckbox');
    await run('click', '#cleanModeCheckbox');
    await run('wait', '#disableCleanLink');
    const viewOnlyCleanUrl = await evaluate('document.getElementById("readLink").value');
    assert.match(viewOnlyCleanUrl, new RegExp(`^${app.base}/c/${created.id}#[0-9a-f]{64}$`), 'owner on read link can enable clean read link');
    await run('click', 'details.more-links summary');
    await run('wait', '#commentLink');
    await run('wait', '#generateEditLink');
    await run('click', '#generateEditLink');
    await run('wait', '#confirmDialog[open]');
    await run('click', '#confirmSubmit');
    await run('wait', '#editLink');
    const editUrl2 = await evaluate('document.getElementById("editLink").value');
    assert.match(editUrl2, new RegExp(`^${app.base}/v/${created.id}#[0-9a-f]{64}$`), 'owner on read link can generate edit link');
    assert.notEqual(editUrl2, editUrl1, 'generating a new edit link replaces the previous one');

    // 3. Signed-in non-owner outsider on the read link sees no tabs, clean toggle, comment link, or edit link.
    await setCookie(outsiderCookie);
    await run('open', 'about:blank');
    await run('open', created.viewerUrl);
    await run('wait', '#shareBtn:not([hidden])');
    await run('click', '#shareBtn');
    await run('wait', '#shareRows .share-row');
    await new Promise(r => setTimeout(r, 400));
    const outsiderState = await evaluate(`({
      tabsHidden: document.getElementById('shareTabs').hidden,
      hasClean: !!document.getElementById('cleanModeCheckbox'),
      hasComment: !!document.getElementById('commentLink'),
      hasGenEdit: !!document.getElementById('generateEditLink'),
      hasEdit: !!document.getElementById('editLink'),
    })`);
    assert.deepEqual(outsiderState, { tabsHidden: true, hasClean: false, hasComment: false, hasGenEdit: false, hasEdit: false });
  } finally {
    try { await run('close'); } catch { /* preserve original failure */ }
    app?.stop();
    rmSync(state, { recursive: true, force: true });
  }
});

test('links from one artifact to another work in same tab, new unsandboxed tab, clean view, and signed-in mode', { timeout: 120000 }, async t => {
  if (process.env.RENDERED_COPY_BROWSER_QA !== '1') return t.skip('RENDERED_COPY_BROWSER_QA=1 enables browser QA');
  const state = mkdtempSync(join(tmpdir(), 'cross-artifact-links-'));
  const session = 'cross-artifact-links-' + process.pid;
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
  const clickInFrame = async selector => {
    const frameRect = await evaluate('(() => { const r = document.getElementById("frame").getBoundingClientRect(); return { x: r.x, y: r.y }; })()');
    const cdp = await frameEval((await run('get', 'cdp-url')).trim());
    try {
      const box = await cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      await cdp.click(frameRect.x + box.x, frameRect.y + box.y);
    } finally {
      cdp.close();
    }
  };
  const frameHeading = async () => {
    const src = await evaluate('document.getElementById("frame").src');
    const cdp = await frameEval((await run('get', 'cdp-url')).trim());
    try { return await cdp.eval('document.querySelector("h1")?.textContent ?? ""', f => f.url === src); }
    finally { cdp.close(); }
  };

  let app;
  try {
    const { freePort } = await import('./helpers/worker.mjs');
    const port = await freePort();
    app = await startWorker(state, {
      OWNER_EMAIL: 'owner@example.com',
      APP_ORIGIN: `http://127.0.0.1:${port}`,
      TEST_MAIL_TRANSPORT: 'loopback',
    }, { port });

    const createArt = async (title, html, { cleanLink = false } = {}) => {
      const res = await fetch(`${app.base}/api/artifacts`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${app.owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, ttlSeconds: null, cleanLink, files: { 'index.html': Buffer.from(html).toString('base64') } }),
      });
      assert.equal(res.status, 201);
      return res.json();
    };

    // Destination artifact B (supports /v/ read, /v/ signed-in, and /c/ clean).
    const artB = await createArt('Target Artifact B', '<!doctype html><html><body><h1>DESTINATION-ARTIFACT-B</h1></body></html>', { cleanLink: true });
    const readTokenB = artB.viewerUrl.split('#')[1];
    const cleanTokenB = artB.cleanUrl.split('#')[1];

    // Source artifact A with absolute, root-relative, target=_blank, signed-in, clean, and forged-nav test links.
    const htmlA = `<!doctype html><html><body style="font:16px/2 sans-serif;padding:16px">
      <h1>SOURCE-ARTIFACT-A</h1>
      <p><a id="absLink" href="${artB.viewerUrl}">Open B absolute</a></p>
      <p><a id="relLink" href="/v/${artB.id}#${readTokenB}">Open B root-relative</a></p>
      <p><a id="blankLink" href="${artB.viewerUrl}" target="_blank">Open B new tab</a></p>
      <p><a id="signedInLink" href="/v/${artB.id}">Open B signed-in</a></p>
      <p><a id="cleanLink" href="/c/${artB.id}#${cleanTokenB}">Open B clean</a></p>
      <p><button id="forgedBtn" type="button">Forged nav</button></p>
      <script>
        document.getElementById('forgedBtn').addEventListener('click', () => {
          parent.postMessage({ __artifactNavigate: 1, render: 1, href: ${JSON.stringify(app.base + '/login')} }, '*');
          parent.postMessage({ __artifactNavigate: 1, render: 1, href: 'https://evil.example/v/phish' }, '*');
        });
      </script>
    </body></html>`;
    const artA = await createArt('Source Artifact A', htmlA, { cleanLink: true });

    // 1. Absolute link inside /v/<A>#<readA> navigates top-level viewer to /v/<B>#<readB>.
    await run('open', artA.viewerUrl);
    await run('wait', '#frame[src^="blob:"]');
    assert.equal(await frameHeading(), 'SOURCE-ARTIFACT-A');
    // Forged navigation to /login or off-origin is ignored.
    await clickInFrame('#forgedBtn');
    await new Promise(r => setTimeout(r, 300));
    assert.equal(await evaluate('location.pathname'), `/v/${artA.id}`, 'forged non-artifact navigation is ignored');
    await clickInFrame('#absLink');
    await run('wait', '--fn', `location.pathname === ${JSON.stringify('/v/' + artB.id)}`);
    await run('wait', '#frame[src^="blob:"]');
    assert.equal(await evaluate('document.getElementById("title").textContent'), 'Target Artifact B');
    assert.equal(await frameHeading(), 'DESTINATION-ARTIFACT-B');

    // 2. Root-relative /v/<B>#<readB> link inside /v/<A> works too.
    await run('open', artA.viewerUrl);
    await run('wait', '#frame[src^="blob:"]');
    await clickInFrame('#relLink');
    await run('wait', '--fn', `location.pathname === ${JSON.stringify('/v/' + artB.id)}`);
    await run('wait', '#frame[src^="blob:"]');
    assert.equal(await frameHeading(), 'DESTINATION-ARTIFACT-B');

    // 3. target="_blank" link escapes the opaque sandbox and loads Target Artifact B cleanly in a new tab.
    await run('open', artA.viewerUrl);
    await run('wait', '#frame[src^="blob:"]');
    const beforeTabs = JSON.parse(await run('--json', 'tab', 'list')).data.tabs.length;
    await clickInFrame('#blankLink');
    let newTab;
    for (let i = 0; i < 40 && !newTab; i++) {
      const tabs = JSON.parse(await run('--json', 'tab', 'list')).data.tabs;
      if (tabs.length > beforeTabs) newTab = tabs.find(tb => tb.url.includes(`/v/${artB.id}`));
      if (!newTab) await new Promise(r => setTimeout(r, 150));
    }
    assert.ok(newTab, 'target="_blank" opens a new tab for the linked artifact');
    const allTabs = JSON.parse(await run('--json', 'tab', 'list')).data.tabs;
    for (const tb of allTabs) {
      if (tb.tabId !== newTab.tabId) await run('tab', 'close', String(tb.index ?? tb.tabId));
    }
    await run('wait', '#frame[src^="blob:"]');
    assert.equal(await evaluate('location.origin'), app.base, 'new tab escaped the opaque sandbox');
    assert.equal(await evaluate('document.getElementById("title").textContent'), 'Target Artifact B');
    assert.equal(await frameHeading(), 'DESTINATION-ARTIFACT-B');

    // 4. Clean link /c/<A>#<cleanA> -> /c/<B>#<cleanB> navigates cleanly without chrome.
    await run('open', artA.cleanUrl);
    await run('wait', '#frame[style*="display: block"]');
    assert.equal(await frameHeading(), 'SOURCE-ARTIFACT-A');
    await clickInFrame('#cleanLink');
    await run('wait', '--fn', `location.pathname === ${JSON.stringify('/c/' + artB.id)}`);
    await run('wait', '#frame[style*="display: block"]');
    assert.equal(await frameHeading(), 'DESTINATION-ARTIFACT-B');

    // 5. Signed-in owner clicking a tokenless /v/<B> link inside /v/<A> opens B using their session cookie.
    const req = await fetch(`${app.base}/api/auth/request`, { method: 'POST', headers: { Origin: app.base, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.com' }) });
    const login = await req.json();
    const ver = await fetch(`${app.base}/api/auth/verify`, { method: 'POST', headers: { Origin: app.base, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: new URL(login.loginUrl).hash.slice(7) }) });
    const cookie = ver.headers.getSetCookie()[0].split(';')[0];
    const idx = cookie.indexOf('=');
    await run('cookies', 'set', cookie.slice(0, idx), cookie.slice(idx + 1), '--url', app.base, '--httpOnly', '--sameSite', 'Lax');
    await run('open', `${app.base}/v/${artA.id}`);
    await run('wait', '#frame[src^="blob:"]');
    await clickInFrame('#signedInLink');
    await run('wait', '--fn', `location.pathname === ${JSON.stringify('/v/' + artB.id)}`);
    await run('wait', '#frame[src^="blob:"]');
    assert.equal(await evaluate('document.getElementById("title").textContent'), 'Target Artifact B');
    assert.equal(await frameHeading(), 'DESTINATION-ARTIFACT-B');
  } finally {
    try { await run('close'); } catch { /* preserve original failure */ }
    app?.stop();
    rmSync(state, { recursive: true, force: true });
  }
});

test('multi-file artifacts follow relative HTML links with shared CSS, back/forward, fragments, and ?page= deep links', { timeout: 120000 }, async t => {
  if (process.env.RENDERED_COPY_BROWSER_QA !== '1') return t.skip('RENDERED_COPY_BROWSER_QA=1 enables browser QA');
  const state = mkdtempSync(join(tmpdir(), 'multifile-links-browser-'));
  const session = 'multifile-links-' + process.pid;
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
  const evalInFrame = async expr => {
    const src = await evaluate('document.getElementById("frame").src');
    const cdp = await frameEval((await run('get', 'cdp-url')).trim());
    try { return await cdp.eval(expr, f => f.url === src); }
    finally { cdp.close(); }
  };
  const clickInFrame = async selector => {
    const src = await evaluate('document.getElementById("frame").src');
    const frameBox = await evaluate('(() => { const r = document.getElementById("frame").getBoundingClientRect(); return { x: r.left, y: r.top }; })()');
    const cdp = await frameEval((await run('get', 'cdp-url')).trim());
    try {
      const box = await cdp.eval(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`, f => f.url === src);
      const x = Math.round(frameBox.x + box.x), y = Math.round(frameBox.y + box.y);
      await run('mouse', 'move', String(x), String(y));
      await run('mouse', 'down', 'left');
      await run('mouse', 'up', 'left');
    } finally {
      cdp.close();
    }
  };
  const waitFrameHeading = async expected => {
    for (let i = 0; i < 40; i++) {
      try {
        const h = await evalInFrame('document.querySelector("h1")?.textContent ?? ""');
        if (h === expected) return;
      } catch { /* frame reloading */ }
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(await evalInFrame('document.querySelector("h1")?.textContent ?? ""'), expected);
  };

  let app;
  try {
    app = await startWorker(state);
    const b64 = s => Buffer.from(s).toString('base64');
    const files = {
      'kit/a.css': b64('body { color: rgb(18, 52, 86); font: 16px/2 sans-serif; padding: 16px; }'),
      'index.html': b64(`<!doctype html><html><head><title>Book Home</title><link rel="stylesheet" href="kit/a.css"></head><body>
        <h1>INDEX-PAGE</h1>
        <p><a id="toB" href="features/b.html">Feature B</a></p>
        <p><a id="toBHash" href="features/b.html#section-two">Feature B section two</a></p>
        <p><a id="toMissing" href="features/missing.html">Missing page</a></p>
      </body></html>`),
      'features/b.html': b64(`<!doctype html><html><head><title>Feature B</title><link rel="stylesheet" href="../kit/a.css"></head><body>
        <h1>FEATURE-B-PAGE</h1>
        <p><a id="toC" href="c.html">Sibling C</a></p>
        <p><a id="toHome" href="../index.html">Back home</a></p>
        <div style="height:2200px"></div>
        <h2 id="section-two">Section Two</h2>
        <div style="height:1200px"></div>
      </body></html>`),
      'features/c.html': b64(`<!doctype html><html><head><title>Feature C</title><link rel="stylesheet" href="../kit/a.css"></head><body>
        <h1>FEATURE-C-PAGE</h1>
        <p><a id="toHome" href="../index.html">Back home</a></p>
      </body></html>`),
    };
    const res = await fetch(`${app.base}/api/artifacts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${app.owner}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Multi-page Book', ttlSeconds: null, cleanLink: true, files }),
    });
    assert.equal(res.status, 201);
    const created = await res.json();
    const readToken = created.viewerUrl.split('#')[1];
    const cleanToken = created.cleanUrl.split('#')[1];

    // 1. Open viewer root -> index.html renders with kit/a.css.
    await run('open', created.viewerUrl);
    await run('wait', '#frame[src^="blob:"]');
    await waitFrameHeading('INDEX-PAGE');
    assert.equal(await evalInFrame('getComputedStyle(document.body).color'), 'rgb(18, 52, 86)');

    // 2. Missing relative HTML link stays put (never goes blank).
    await clickInFrame('#toMissing');
    await new Promise(r => setTimeout(r, 250));
    assert.equal(await evalInFrame('document.querySelector("h1")?.textContent ?? ""'), 'INDEX-PAGE');
    assert.equal(await evaluate('location.search'), '');

    // 3. Follow features/b.html -> renders with ../kit/a.css and pushes ?page= while keeping #token.
    await clickInFrame('#toB');
    await waitFrameHeading('FEATURE-B-PAGE');
    assert.equal(await evalInFrame('getComputedStyle(document.body).color'), 'rgb(18, 52, 86)');
    assert.equal(await evaluate('new URLSearchParams(location.search).get("page")'), 'features/b.html');
    assert.equal(await evaluate('location.hash'), `#${readToken}`);

    // 4. Follow sibling c.html from features/b.html -> resolves to features/c.html.
    await clickInFrame('#toC');
    await waitFrameHeading('FEATURE-C-PAGE');
    assert.equal(await evalInFrame('getComputedStyle(document.body).color'), 'rgb(18, 52, 86)');
    assert.equal(await evaluate('new URLSearchParams(location.search).get("page")'), 'features/c.html');

    // 5. Browser Back -> returns to features/b.html, then Back -> returns to index.html.
    await evaluate('history.back()');
    await waitFrameHeading('FEATURE-B-PAGE');
    assert.equal(await evaluate('new URLSearchParams(location.search).get("page")'), 'features/b.html');
    await evaluate('history.back()');
    await waitFrameHeading('INDEX-PAGE');
    assert.equal(await evaluate('location.search'), '');

    // 6. Follow features/b.html#section-two -> renders features/b.html and scrolls #section-two into view.
    await clickInFrame('#toBHash');
    await waitFrameHeading('FEATURE-B-PAGE');
    for (let i = 0; i < 20; i++) {
      const top = await evalInFrame('document.getElementById("section-two").getBoundingClientRect().top');
      if (top >= 0 && top < 300) break;
      await new Promise(r => setTimeout(r, 100));
    }
    const sectionTop = await evalInFrame('document.getElementById("section-two").getBoundingClientRect().top');
    assert.ok(sectionTop >= -5 && sectionTop < 300, `expected #section-two scrolled into view, got top=${sectionTop}`);
    assert.equal(await evaluate('location.hash'), `#${readToken}`, 'capability token stays in URL hash');

    // 7. Direct ?page= deep link opens features/b.html directly; invalid ?page= falls back to index.html.
    await run('open', `${app.base}/v/${created.id}?page=features/b.html#${readToken}`);
    await run('wait', '#frame[src^="blob:"]');
    await waitFrameHeading('FEATURE-B-PAGE');
    assert.equal(await evalInFrame('getComputedStyle(document.body).color'), 'rgb(18, 52, 86)');

    await run('open', `${app.base}/v/${created.id}?page=does-not-exist.html#${readToken}`);
    await run('wait', '#frame[src^="blob:"]');
    await waitFrameHeading('INDEX-PAGE');

    // 8. Clean link /c/<id>#<cleanToken> also follows relative HTML links and supports ?page=.
    await run('open', `${app.base}/c/${created.id}#${cleanToken}`);
    await run('wait', '#frame[style*="display: block"]');
    await waitFrameHeading('INDEX-PAGE');
    await clickInFrame('#toB');
    await waitFrameHeading('FEATURE-B-PAGE');
    assert.equal(await evalInFrame('getComputedStyle(document.body).color'), 'rgb(18, 52, 86)');
    assert.equal(await evaluate('new URLSearchParams(location.search).get("page")'), 'features/b.html');
    await clickInFrame('#toHome');
    await waitFrameHeading('INDEX-PAGE');
  } finally {
    try { await run('close'); } catch { /* preserve original failure */ }
    app?.stop();
    rmSync(state, { recursive: true, force: true });
  }
});
