// artifact-links.js — safe navigation for links inside the sandboxed artifact frame.
//
// Artifacts render inside a sandboxed blob: iframe without allow-same-origin or
// allow-top-navigation. Direct clicks on links to other artifacts on this
// instance (e.g. /v/<id>#<token>, /v/<id>, /c/<id>#<token>) would otherwise try
// to load inside the iframe and fail on X-Frame-Options: DENY, and target=_blank
// links would inherit the opaque sandbox without allow-popups-to-escape-sandbox.

const ARTIFACT_PATH = /^\/[vc]\/[A-Za-z0-9_-]{1,64}$/;
const ROOT_ARTIFACT_HREF = /^\/[vc]\/[A-Za-z0-9_-]{1,64}(?:[?#]|$)/;
const HTML_FILE = /\.html?$/i;

export function isArtifactPath(pathname) {
  return typeof pathname === 'string' && ARTIFACT_PATH.test(pathname);
}

/** Pick the default entry HTML file of a check-in. */
export function defaultArtifactPage(files) {
  if (!files || typeof files !== 'object') return null;
  if (Object.hasOwn(files, 'index.html')) return 'index.html';
  return Object.keys(files).find(n => HTML_FILE.test(n)) ?? null;
}

/** Select `requested` when it names an HTML file in `files`, else the default entry. */
export function selectArtifactPage(files, requested) {
  if (typeof requested === 'string' && HTML_FILE.test(requested) && files && Object.hasOwn(files, requested)) {
    return requested;
  }
  return defaultArtifactPage(files);
}

/**
 * Resolve a relative HTML link (`features/b.html#top`, `../index.html`) against
 * `from` inside the same artifact. Returns `{ path, hash }` or null when the
 * href is external, root-relative, a bare #fragment, or not an .html/.htm path.
 */
export function resolveRepoHtmlLink(ref, from) {
  if (typeof ref !== 'string' || typeof from !== 'string' || !from) return null;
  const raw = ref.trim();
  if (!raw || raw.startsWith('#') || raw.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
  let url;
  try {
    const base = 'https://repo.invalid/' + from.split('/').map(encodeURIComponent).join('/');
    url = new URL(raw, base);
  } catch { return null; }
  if (url.origin !== 'https://repo.invalid') return null;
  let path;
  try { path = decodeURIComponent(url.pathname.slice(1)); } catch { return null; }
  if (!path || !HTML_FILE.test(path)) return null;
  return { path, hash: url.hash || '' };
}

/** Validate a navigation target posted from the sandboxed artifact iframe. */
export function artifactNavigationTarget(href, origin) {
  if (typeof href !== 'string' || !href || href.length > 2048) return null;
  let base;
  try { base = new URL(origin); } catch { return null; }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') return null;
  let url;
  try { url = new URL(href, base.origin); } catch { return null; }
  if (url.origin !== base.origin) return null;
  if (!ARTIFACT_PATH.test(url.pathname)) return null;
  return url.href;
}

function addRelTokens(el, tokens) {
  const existing = (el.getAttribute('rel') || '').split(/\s+/).filter(Boolean);
  const lower = new Set(existing.map(t => t.toLowerCase()));
  for (const token of tokens) {
    if (!lower.has(token)) { existing.push(token); lower.add(token); }
  }
  el.setAttribute('rel', existing.join(' '));
}

/**
 * Prepare links inside a parsed artifact Document before serializing it into a
 * sandboxed blob: iframe:
 *  - Root-relative /v/<key>... and /c/<key>... become absolute origin URLs so
 *    hover previews, context menus, Cmd/Ctrl-click, and Save HTML work.
 *  - Off-origin or non-artifact http(s) links without an explicit target open
 *    in a new unsandboxed tab rather than hitting X-Frame-Options inside #frame.
 *  - Any target="_blank" link gets rel="noopener noreferrer".
 */
export function rewriteArtifactLinks(doc, origin) {
  let baseOrigin;
  try { baseOrigin = new URL(origin).origin; } catch { return; }
  for (const el of doc.querySelectorAll('a[href], area[href]')) {
    const raw = (el.getAttribute('href') || '').trim();
    if (!raw || raw.startsWith('#')) continue;
    if (ROOT_ARTIFACT_HREF.test(raw)) {
      el.setAttribute('href', baseOrigin + raw);
      if ((el.getAttribute('target') || '').trim().toLowerCase() === '_blank') {
        addRelTokens(el, ['noopener', 'noreferrer']);
      }
      continue;
    }
    if (!/^https?:\/\//i.test(raw)) continue;
    let url;
    try { url = new URL(raw); } catch { continue; }
    const sameArtifact = url.origin === baseOrigin && ARTIFACT_PATH.test(url.pathname);
    const target = (el.getAttribute('target') || '').trim().toLowerCase();
    if (!sameArtifact && (!target || target === '_self' || target === '_parent' || target === '_top')) {
      el.setAttribute('target', '_blank');
      addRelTokens(el, ['noopener', 'noreferrer']);
    } else if (target === '_blank') {
      addRelTokens(el, ['noopener', 'noreferrer']);
    }
  }
}

/**
 * Self-contained click handler injected into the sandboxed blob: iframe.
 * Handles in-page #anchor scrolling, same-origin artifact navigation via the
 * parent shell, and dynamically created root-relative or off-origin links.
 */
export function pageArtifactLinks(origin, render, currentPage) {
  var ARTIFACT_PATH = /^\/[vc]\/[A-Za-z0-9_-]{1,64}$/;
  var ROOT_ARTIFACT = /^\/[vc]\/[A-Za-z0-9_-]{1,64}(?:[?#]|$)/;
  var HTML_FILE = /\.html?$/i;
  addEventListener('message', function (e) {
    var d = e.data;
    if (e.source !== parent || !d || d.__artifactScrollHash !== 1 || d.render !== render || typeof d.hash !== 'string') return;
    var rawHash = d.hash.charAt(0) === '#' ? d.hash.slice(1) : d.hash;
    if (!rawHash) { window.scrollTo(0, 0); return; }
    var id; try { id = decodeURIComponent(rawHash); } catch (_) { id = rawHash; }
    var targetEl = document.getElementById(id);
    if (targetEl) targetEl.scrollIntoView({ block: 'start' });
  });
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest && e.target.closest('a[href], area[href]');
    if (!a || e.defaultPrevented || !e.isTrusted) return;
    if (a.hasAttribute('download')) return;
    var raw = (a.getAttribute('href') || '').trim();
    if (!raw) return;
    var unmodified = e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
    if (raw.charAt(0) === '#') {
      if (!unmodified || raw === '#') return;
      var id; try { id = decodeURIComponent(raw.slice(1)); } catch (_) { id = raw.slice(1); }
      var targetEl = document.getElementById(id);
      if (!targetEl) return;
      e.preventDefault();
      try { history.pushState(null, '', raw); } catch (_) {}
      targetEl.scrollIntoView({ block: 'start' });
      return;
    }
    var target = (a.getAttribute('target') || '').trim().toLowerCase();
    var sameFrame = !target || target === '_self' || target === '_parent' || target === '_top';
    if (currentPage && raw.charAt(0) !== '/' && !/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
      if (!unmodified || !sameFrame) return;
      var relUrl;
      try {
        relUrl = new URL(raw, 'https://repo.invalid/' + currentPage.split('/').map(encodeURIComponent).join('/'));
      } catch (_) { return; }
      if (relUrl.origin !== 'https://repo.invalid') return;
      var pagePath;
      try { pagePath = decodeURIComponent(relUrl.pathname.slice(1)); } catch (_) { return; }
      if (!pagePath || !HTML_FILE.test(pagePath)) return;
      e.preventDefault();
      parent.postMessage({ __artifactPageNavigate: 1, render: render, path: pagePath, hash: relUrl.hash || '' }, '*');
      return;
    }
    var isRootArtifact = ROOT_ARTIFACT.test(raw);
    if (!isRootArtifact && !/^https?:\/\//i.test(raw)) return;
    var url;
    try { url = new URL(isRootArtifact ? origin + raw : raw); } catch (_) { return; }
    var sameArtifact = url.origin === origin && ARTIFACT_PATH.test(url.pathname);
    if (sameArtifact) {
      if (unmodified && sameFrame) {
        e.preventDefault();
        parent.postMessage({ __artifactNavigate: 1, render: render, href: url.href }, '*');
      } else if (isRootArtifact) {
        e.preventDefault();
        window.open(url.href, '_blank', 'noopener,noreferrer');
      }
      return;
    }
    if (unmodified && sameFrame) {
      e.preventDefault();
      window.open(url.href, '_blank', 'noopener,noreferrer');
    }
  }, false);
}
