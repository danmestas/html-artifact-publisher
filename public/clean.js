// clean.js — opens /c/<id>#<cleanToken>: renders the latest version in a
// full-viewport sandboxed iframe with no application chrome, no history,
// no comments, and no window.artifact runtime.

import { Artifact } from './client.js';
import { renderDiagrams } from './diagrams.js';
import { embedFonts } from './fonts.js';
import { setArtifactFavicon, resolveIcon } from './icons.js';
import { COPY_MAX_BYTES, COPY_PRINT_CSS, pageRenderedCopy, prepareRenderedCopy, printRenderedCopy } from './rendered-copy.js';
import { artifactNavigationTarget, defaultArtifactPage, pageArtifactLinks, rewriteArtifactLinks, selectArtifactPage } from './artifact-links.js';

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
  try {
    const base = 'https://repo.invalid/' + from.split('/').map(encodeURIComponent).join('/');
    const url = new URL(ref, base);
    if (url.origin !== 'https://repo.invalid') return null;
    return decodeURIComponent(url.pathname.slice(1));
  } catch { return null; }
}

let frameUrl = '';
let frameReady = false;
let renders = 0;
let currentInfo = null;
let shown = null;
let currentPage = '';
let currentToken = '';
let printBusy = false;
const pendingPrint = new Map();

function cancelPendingPrints() {
  for (const [id, req] of pendingPrint) {
    clearTimeout(req.timer);
    pendingPrint.delete(id);
    req.reject(new Error('Page changed'));
  }
}

function pageParam() {
  return new URLSearchParams(location.search).get('page') ?? '';
}

function pageUrl(page) {
  const url = new URL(location.href);
  const def = shown ? defaultArtifactPage(shown.files) : '';
  if (page && page !== def) url.searchParams.set('page', page);
  else url.searchParams.delete('page');
  return url.pathname + url.search + url.hash;
}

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
  const request = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pendingPrint.delete(request); reject(new Error('Print capture timed out')); }, 15000);
    pendingPrint.set(request, { resolve, reject, timer });
    frame.contentWindow.postMessage({ __artifactRenderedCopy: 1, render: renders, request }, '*');
  });
}

addEventListener('message', event => {
  const d = event.data;
  if (event.source !== $('frame')?.contentWindow || !d) return;
  if (d.__artifactRenderedCopy === 1 && d.render === renders) {
    const req = pendingPrint.get(d.request);
    if (!req) return;
    pendingPrint.delete(d.request);
    clearTimeout(req.timer);
    if (typeof d.error === 'string') { req.reject(new Error(d.error)); return; }
    if (typeof d.html !== 'string' || enc.encode(d.html).byteLength > COPY_MAX_BYTES) {
      req.reject(new Error('Document too large to print'));
      return;
    }
    req.resolve(d.html);
  } else if (d.__artifactCopyShortcut === 1 && d.render === renders && d.action === 'print' && navigator.userActivation.isActive) {
    printDocument();
  } else if (d.__artifactNavigate === 1 && d.render === renders && navigator.userActivation.isActive) {
    const target = artifactNavigationTarget(d.href, location.origin);
    if (!target) return;
    if (window.self !== window.top && new URL(target).pathname.startsWith('/v/')) {
      window.open(target, '_blank', 'noopener,noreferrer');
      return;
    }
    location.assign(target);
  } else if (d.__artifactPageNavigate === 1 && d.render === renders && navigator.userActivation.isActive && shown && currentInfo) {
    const next = typeof d.path === 'string' && /\.html?$/i.test(d.path) && Object.hasOwn(shown.files, d.path) ? d.path : null;
    if (!next) return;
    const hash = typeof d.hash === 'string' && d.hash.length <= 2048 ? d.hash : '';
    if (next === currentPage) {
      $('frame').contentWindow?.postMessage({ __artifactScrollHash: 1, render: renders, hash }, '*');
      return;
    }
    history.pushState({ page: next, hash }, '', pageUrl(next));
    render(currentInfo, shown, hash).catch(() => fail());
  }
});

async function printDocument() {
  if (printBusy || !shown || !frameReady) return;
  printBusy = true;
  try {
    const source = await captureForPrint();
    const copy = await prepareRenderedCopy(source, { origin: location.origin, blobs: shown.blobs, nonce: NONCE, omit: [currentToken] });
    const url = URL.createObjectURL(new Blob([copy.html], { type: 'text/html;charset=utf-8' }));
    await printRenderedCopy(url);
  } catch {
    // Keep the clean view untouched if capture or print fails.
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

async function render(info, bundle, scrollHash = '') {
  const run = ++renders;
  cancelPendingPrints();
  const names = Object.keys(bundle.files);
  const entry = selectArtifactPage(bundle.files, pageParam());
  if (!entry) throw new Error('This page is unavailable.');
  currentPage = entry;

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
  rewriteArtifactLinks(doc, location.origin);
  await renderDiagrams(doc, NONCE);
  await embedFonts(doc, NONCE);
  if (run !== renders) return;

  for (const el of doc.querySelectorAll('script[src], link[rel~="stylesheet"]')) el.removeAttribute('nonce');
  for (const el of doc.querySelectorAll('script:not([src]), style')) el.setAttribute('nonce', NONCE);
  const printStyle = doc.createElement('style');
  printStyle.setAttribute('nonce', NONCE);
  printStyle.textContent = COPY_PRINT_CSS;
  doc.head.append(printStyle);
  const helper = doc.createElement('script');
  helper.setAttribute('nonce', NONCE);
  helper.textContent = `(${pageRenderedCopy})(${run}, false);\n(${pageArtifactLinks})(${JSON.stringify(location.origin)}, ${run}, ${JSON.stringify(entry)});`;
  doc.head.prepend(helper);

  if (frameUrl) URL.revokeObjectURL(frameUrl);
  frameUrl = URL.createObjectURL(new Blob(['<!DOCTYPE html>\n' + doc.documentElement.outerHTML], { type: 'text/html' }));
  const oldFrame = $('frame');
  let frame = oldFrame;
  if (oldFrame.getAttribute('src')) {
    frame = oldFrame.cloneNode(false);
    frame.removeAttribute('src');
    oldFrame.replaceWith(frame);
  }
  frameReady = false;
  frame.onload = () => {
    if (run !== renders) return;
    $('shell').hidden = true;
    frame.style.display = 'block';
    frameReady = true;
    if (scrollHash) {
      frame.contentWindow?.postMessage({ __artifactScrollHash: 1, render: run, hash: scrollHash }, '*');
    }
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
    currentInfo = info;
    shown = bundle;
    await render(info, bundle);
  } catch {
    fail();
  }
}

addEventListener('popstate', event => {
  if (!shown || !currentInfo) return;
  const next = selectArtifactPage(shown.files, pageParam());
  if (!next || next === currentPage) return;
  const hash = typeof event.state?.hash === 'string' && event.state.hash.length <= 2048 ? event.state.hash : '';
  render(currentInfo, shown, hash).catch(() => fail());
});

addEventListener('hashchange', () => location.reload());
main();
