// clean.js — opens /c/<id>#<cleanToken>: renders the latest version in a
// full-viewport sandboxed iframe with no application chrome, no history,
// no comments, and no window.artifact runtime.

import { Artifact } from './client.js';
import { renderDiagrams } from './diagrams.js';
import { embedFonts } from './fonts.js';
import { setArtifactFavicon, resolveIcon } from './icons.js';
import { COPY_MAX_BYTES, COPY_PRINT_CSS, pageRenderedCopy, prepareRenderedCopy } from './rendered-copy.js';

const $ = id => document.getElementById(id);
const NONCE = document.querySelector('meta[name="artifact-nonce"]')?.content ?? '';
const enc = new TextEncoder();
const dec = new TextDecoder();
const INLINED = /\.(css|m?js|html?|json|svg|txt|md)$/i;

const MIME = {
  html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript',
  json: 'application/json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', wasm: 'application/wasm',
};
const mimeOf = name => MIME[name.split('.').pop().toLowerCase()] ?? 'application/octet-stream';

function resolvePath(ref, from) {
  if (!ref || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)) return null;
  const url = new URL(ref, 'https://repo.invalid/' + from);
  return decodeURIComponent(url.pathname.slice(1));
}

const ANCHOR_NAV = `(function () {
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href]');
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var h = a.getAttribute('href') || '';
    if (h.charAt(0) !== '#' || h === '#') return;
    var id; try { id = decodeURIComponent(h.slice(1)); } catch (_) { id = h.slice(1); }
    var t = document.getElementById(id);
    if (!t) return;
    e.preventDefault();
    try { history.pushState(null, '', h); } catch (_) {}
    t.scrollIntoView({ block: 'start' });
  }, true);
})();`;

let frameUrl = '';
let frameReady = false;
let shown = null;
let currentToken = '';
let printBusy = false;
let printRequests = 0;
const pendingPrint = new Map();

function fail(message = 'This page is unavailable.') {
  $('ring').hidden = true;
  $('msg').textContent = message;
  $('msg').className = 'err';
  $('shell').hidden = false;
  $('frame').style.display = 'none';
}

function captureForPrint() {
  const frame = $('frame');
  if (!frameReady || !frame.contentWindow) return Promise.reject(new Error('Page not ready'));
  const id = ++printRequests;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pendingPrint.delete(id); reject(new Error('Print capture timed out')); }, 15000);
    pendingPrint.set(id, { resolve, reject, timer });
    frame.contentWindow.postMessage({ __renderedCopy: 1, id, run: 1, maxBytes: COPY_MAX_BYTES }, '*');
  });
}

addEventListener('message', event => {
  const data = event.data;
  if (event.source !== $('frame')?.contentWindow || !data || data.__renderedCopy !== 1) return;
  const req = pendingPrint.get(data.id);
  if (!req) return;
  pendingPrint.delete(data.id);
  clearTimeout(req.timer);
  data.error ? req.reject(new Error(data.error)) : req.resolve(data.result);
});

async function printDocument() {
  if (printBusy || !shown || !frameReady) return;
  const popup = window.open('about:blank', '_blank');
  if (!popup) return;
  popup.opener = null;
  printBusy = true;
  try {
    const source = await captureForPrint();
    const copy = await prepareRenderedCopy(source, { origin: location.origin, blobs: shown.blobs, nonce: NONCE, omit: [currentToken] });
    const url = URL.createObjectURL(new Blob([copy.html], { type: 'text/html;charset=utf-8' }));
    setTimeout(() => URL.revokeObjectURL(url), 120000);
    popup.location.replace(url);
    const deadline = Date.now() + 15000;
    const timer = setInterval(() => {
      if (popup.closed || Date.now() > deadline) { clearInterval(timer); return; }
      try {
        if (popup.location.protocol === 'blob:' && popup.document.readyState === 'complete') {
          clearInterval(timer); popup.focus(); popup.print();
        }
      } catch { clearInterval(timer); }
    }, 100);
  } catch {
    if (!popup.closed) popup.close();
  } finally {
    printBusy = false;
  }
}

addEventListener('keydown', event => {
  if (!event.isTrusted || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
  if (event.key.toLowerCase() !== 'p' || !shown || !frameReady) return;
  event.preventDefault();
  if (!event.repeat) printDocument();
}, true);

async function fetchTextBlobs(art, bundle) {
  const text = Object.entries(bundle.blobs ?? {}).filter(([path]) => INLINED.test(path));
  await Promise.all(text.map(async ([path, entry]) => {
    bundle.files[path] = await art.blob(entry);
    delete bundle.blobs[path];
  }));
}

async function render(info, bundle) {
  const names = Object.keys(bundle.files);
  const entry = names.includes('index.html') ? 'index.html' : names.find(n => /\.html?$/i.test(n));
  if (!entry) throw new Error('This page is unavailable.');

  const bytes = name => bundle.files[name];
  const text = name => dec.decode(bytes(name));
  const inRepo = (ref, from) => {
    const path = resolvePath(ref, from);
    return path != null && path !== entry && names.includes(path) ? path : null;
  };
  const dataUrls = new Map();
  const dataUrl = path => {
    const blob = bundle.blobs?.[path];
    if (blob) return new URL(blob.url, location.origin).href;
    if (!dataUrls.has(path)) {
      const data = path.endsWith('.css') ? enc.encode(css(path)) : bytes(path);
      let bin = '';
      for (let i = 0; i < data.length; i += 0x8000) bin += String.fromCharCode(...data.subarray(i, i + 0x8000));
      dataUrls.set(path, `data:${mimeOf(path)};base64,${btoa(bin)}`);
    }
    return dataUrls.get(path);
  };
  const urls = (cssText, from) => cssText.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g,
    (m, q, ref) => { const p = inRepo(ref, from); return p ? `url("${dataUrl(p)}")` : m; });
  const css = path => urls(text(path), path);

  const doc = new DOMParser().parseFromString(text(entry), 'text/html');
  for (const el of doc.querySelectorAll('script[src]')) {
    const path = inRepo(el.getAttribute('src'), entry);
    if (!path) continue;
    el.removeAttribute('src');
    el.textContent = text(path).replace(/<\/script/gi, '<\\/script');
  }
  for (const el of doc.querySelectorAll('link[rel~="stylesheet"][href]')) {
    const path = inRepo(el.getAttribute('href'), entry);
    if (!path) continue;
    const style = doc.createElement('style');
    style.setAttribute('nonce', NONCE);
    if (el.media) style.media = el.media;
    style.textContent = css(path).replace(/<\/style/gi, '<\\/style');
    el.replaceWith(style);
  }
  for (const el of doc.querySelectorAll('[src], link[href]')) {
    const attr = el.hasAttribute('src') ? 'src' : 'href';
    const path = inRepo(el.getAttribute(attr), entry);
    if (path) el.setAttribute(attr, dataUrl(path));
  }
  for (const el of doc.querySelectorAll('style')) el.textContent = urls(el.textContent, entry);
  for (const el of doc.querySelectorAll('[style]')) el.setAttribute('style', urls(el.getAttribute('style'), entry));
  await renderDiagrams(doc, NONCE);
  await embedFonts(doc, NONCE);

  for (const el of doc.querySelectorAll('script[src], link[rel~="stylesheet"]')) el.removeAttribute('nonce');
  for (const el of doc.querySelectorAll('script:not([src]), style')) el.setAttribute('nonce', NONCE);
  const printStyle = doc.createElement('style');
  printStyle.setAttribute('nonce', NONCE);
  printStyle.textContent = COPY_PRINT_CSS;
  doc.head.append(printStyle);
  const helper = doc.createElement('script');
  helper.setAttribute('nonce', NONCE);
  helper.textContent = `(${pageRenderedCopy})(1);\n${ANCHOR_NAV}`;
  doc.head.prepend(helper);

  if (frameUrl) URL.revokeObjectURL(frameUrl);
  frameUrl = URL.createObjectURL(new Blob(['<!DOCTYPE html>\n' + doc.documentElement.outerHTML], { type: 'text/html' }));
  const frame = $('frame');
  frameReady = false;
  frame.onload = () => {
    $('shell').hidden = true;
    frame.style.display = 'block';
    frameReady = true;
  };
  frame.src = frameUrl;
  document.title = doc.title || info.title || 'Artifact';
}

async function main() {
  const m = /^\/c\/([A-Za-z0-9_-]{1,64})$/.exec(location.pathname);
  const rawHash = location.hash.replace(/^#/, '');
  // Clean links carry only a 64-hex clean token, never an @<check-in> pin.
  if (!m || !NONCE || !/^[0-9a-f]{64}$/.test(rawHash)) return fail();
  currentToken = rawHash;
  const art = new Artifact(location.origin, m[1], currentToken);
  try {
    const info = await art.info();
    // Reject non-clean tokens on /c/: only the server-enforced clean capability renders here.
    if (info.role !== 'clean') return fail();
    setArtifactFavicon(resolveIcon(info.icon, info.title));
    const bundle = await art.bundle();
    await fetchTextBlobs(art, bundle);
    shown = bundle;
    await render(info, bundle);
  } catch {
    fail();
  }
}

addEventListener('hashchange', () => location.reload());
main();
