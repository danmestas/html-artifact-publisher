// client.js — the artifact HTTP API, shared by the viewer (browser) and the
// CLI (Node). Files travel as base64; this module takes and returns bytes.
// Images and other binary or large files go to R2 first (blobs.js); the
// check-in holds a pointer file in their place.
//
//   const art = new Artifact(origin, id, token);
//   const { tip } = await art.info();
//   await art.publish(tip, { 'index.html': bytes }, 'Fix the totals');  // throws ConflictError if tip moved

import { isBlob, parsePointer, pointerFor, sha256hex } from './blobs.js';
import { validIcon } from './icons.js';

const enc = new TextEncoder();

export class ApiError extends Error {
  constructor(status, body, headers) {
    super(body?.error || `request failed (HTTP ${status})`);
    const delay = Number(headers?.get?.('retry-after') ?? body?.retryAfter);
    const retryAfter = Number.isFinite(delay) && delay >= 0 ? delay : 0;
    Object.assign(this, { name: 'ApiError', status, code: body?.code ?? '', retryAfter });
    if (this.code === 'discussion_too_large') {
      this.ticketUuid = typeof body?.ticketUuid === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(body.ticketUuid) ? body.ticketUuid : null;
      this.ref = Number.isSafeInteger(body?.ref) && body.ref > 0 ? body.ref : null;
      this.resumeCursor = typeof body?.resumeCursor === 'string' && body.resumeCursor.length > 0 && body.resumeCursor.length <= 2048 ? body.resumeCursor : null;
    }
  }
}

/** The artifact changed since the check-in an edit was based on. */
export class ConflictError extends ApiError {
  constructor(status, body, headers) {
    super(status, body, headers);
    this.name = 'ConflictError';
  }
}

export function toBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function fromBase64(s) {
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}

/** { path: bytes | string } -> { path: base64 } */
export function encodeFiles(files) {
  return Object.fromEntries(Object.entries(files).map(([k, v]) => [k, toBase64(v instanceof Uint8Array ? v : enc.encode(String(v)))]));
}

/** `bytes` as text, or null when they are not UTF-8. */
function utf8(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
}

const asBytes = v => (v instanceof Uint8Array ? v : enc.encode(String(v)));

/**
 * Upload each file that should be a blob to `uploadBase`/<sha256> (skipping
 * ones the server already has) and return the files with pointers in their place.
 * `onUpload(path)` is called before each upload.
 */
export async function withBlobs(files, uploadBase, auth, onUpload) {
  const out = {};
  for (const [path, value] of Object.entries(files)) {
    const bytes = asBytes(value);
    if (!isBlob(path, bytes) || parsePointer(bytes)) { out[path] = bytes; continue; }
    const pointer = await pointerFor(path, bytes);
    const url = `${uploadBase}/${pointer.blob.sha256}`;
    const headers = auth ? { Authorization: auth } : {};
    const known = await fetch(url, { method: 'HEAD', headers, cache: 'no-store', redirect: 'error' });
    if (known.status !== 200) {
      onUpload?.(path);
      const res = await fetch(url, { method: 'PUT', headers: { ...headers, 'Content-Type': pointer.blob.type }, body: bytes, redirect: 'error' });
      if (!res.ok) {
        const raw = await res.json().catch(() => null);
        const err = raw && typeof raw === 'object' ? raw : {};
        throw new ApiError(res.status, { ...err, error: `could not upload ${path}: ${err.error ?? `HTTP ${res.status}`}` }, res.headers);
      }
    }
    out[path] = pointer.bytes;
  }
  return out;
}

/**
 * The files chosen in a browser file input, as { path: bytes }. A folder keeps
 * its layout, without the folder's own name; hidden files (.DS_Store, .git/…) are left out.
 */
export async function readFileList(list) {
  const out = {};
  for (const file of list) {
    const path = file.webkitRelativePath ? file.webkitRelativePath.split('/').slice(1).join('/') : file.name;
    if (!path || /(^|\/)\./.test(path)) continue;
    out[path] = new Uint8Array(await file.arrayBuffer());
  }
  return out;
}

// API routes are not redirect flows: never replay authorization or write bodies.
async function call(url, { method = 'GET', auth = '', body, raw = false, expectedCommentIdentity } = {}) {
  const headers = {};
  if (auth) headers.Authorization = auth;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (expectedCommentIdentity !== undefined && expectedCommentIdentity !== null) headers['X-Comment-Identity'] = String(expectedCommentIdentity);
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store', redirect: 'error' });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new (res.status === 409 && err.code === 'conflict' ? ConflictError : ApiError)(res.status, err, res.headers);
  }
  if (res.status === 204) return null;
  return raw ? new Uint8Array(await res.arrayBuffer()) : res.json();
}

/** Parse a link fragment: #<token>[@<check-in>] */
export function parseFragment(hash) {
  const [token, at = ''] = hash.replace(/^#/, '').split('@');
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('the link has no access token: it must end in #<token>');
  return { token, at: decodeURIComponent(at) };
}

export function fragment({ token, at = '' }) {
  return '#' + token + (at ? '@' + encodeURIComponent(at) : '');
}

export class Artifact {
  constructor(origin, id, token) {
    Object.assign(this, { origin, id, auth: token ? `Token ${token}` : '', base: `${origin}/api/artifacts/${encodeURIComponent(id)}` });
  }

  /** { id, title, role, tip, timeline, expiresAt } */
  info() { return call(this.base, { auth: this.auth }); }
  async tip() { return (await call(`${this.base}?tip`, { auth: this.auth })).tip; }

  /**
   * Every file of a check-in ('' = tip): { checkin, files: { path: bytes }, missing, blobs }.
   * A blob's entry in `files` is its pointer; `blobs[path]` has { sha256, size, type, url },
   * where `url` (relative to the origin) is a signed link to the real bytes.
   */
  async bundle(at = '') {
    const b = await call(`${this.base}/bundle?at=${encodeURIComponent(at)}`, { auth: this.auth });
    return { ...b, files: Object.fromEntries(Object.entries(b.files).map(([k, v]) => [k, fromBase64(v)])) };
  }

  file(path, at = '') {
    return call(`${this.base}/files/${encodeURIComponent(path)}?at=${encodeURIComponent(at)}`, { auth: this.auth, raw: true });
  }

  /** The real bytes of a blob, from its entry in bundle().blobs. */
  async blob(entry) {
    const res = await fetch(new URL(entry.url, this.origin), { cache: 'no-store' });
    if (!res.ok) throw new ApiError(res.status, await res.json().catch(() => ({})));
    return new Uint8Array(await res.arrayBuffer());
  }

  /** A new check-in on top of `parent`, which must still be the tip. Returns { tip, parent }. */
  async publish(parent, files, message, { title, user, icon, project } = {}) {
    if (!validIcon(icon)) throw new TypeError('Invalid artifact icon');
    const stored = await withBlobs(files, `${this.base}/blobs`, this.auth);
    return call(this.base, { method: 'PUT', auth: this.auth, body: { parent, files: encodeFiles(stored), message, title, user, icon, ...(project ? { project } : {}) } });
  }

  remove({ forever = false } = {}) { return call(forever ? `${this.base}?forever=1` : this.base, { method: 'DELETE', auth: this.auth }); }

  /** Replace the comment link; the old one stops working. Returns { commentToken, commentUrl }. */
  newCommentLink() { return call(`${this.base}/comment-link`, { method: 'POST', auth: this.auth }); }

  /** Create or replace the optional chromeless read link; any old one stops working. Returns { cleanToken, cleanUrl }. */
  newCleanLink() { return call(`${this.base}/clean-link`, { method: 'POST', auth: this.auth }); }

  /** Disable the optional chromeless read link; existing clean links stop working at once. */
  revokeCleanLink() { return call(`${this.base}/clean-link`, { method: 'DELETE', auth: this.auth }); }

  /** Generate a new edit link and editor Fossil credentials; the previous edit link stops working. */
  newEditLink() { return call(`${this.base}/edit-link`, { method: 'POST', auth: this.auth }); }

  /** Bounded discussion query; returns {tickets,limit,truncated,nextCursor,viewer}. Cursor is query/identity-bound. */
  tickets(options = {}) {
    const query = new URLSearchParams();
    for (const key of ['limit', 'cursor', 'q', 'filter', 'sort', 'identity', 'thread']) if (options[key] !== undefined && options[key] !== '') query.set(key, String(options[key]));
    return call(`${this.base}/tickets${query.size ? '?' + query : ''}`, { auth: this.auth });
  }
  /** Open a thread ({ text, anchor? }) or change one ({ ticketUuid, text?, status? }). */
  comment(change, { expectedIdentity } = {}) { return call(`${this.base}/tickets`, { method: 'POST', auth: this.auth, body: change, expectedCommentIdentity: expectedIdentity }); }
  /** Correct only your own text; the original artifact and full history remain immutable. */
  editComment(ticketUuid, change, text, { identity, expectedIdentity } = {}) {
    return call(`${this.base}/tickets/${encodeURIComponent(ticketUuid)}/messages/${encodeURIComponent(change)}`, { method: 'PATCH', auth: this.auth, expectedCommentIdentity: expectedIdentity, body: { text, ...(identity ? { identity } : {}) } });
  }

  /** Save only the current viewer's read/follow state. With no marker/preference, mark through latest. */
  discussionView(uuid, change, following, { identity, expectedIdentity } = {}) {
    return call(`${this.base}/tickets/${encodeURIComponent(uuid)}/view`, { method: 'PUT', auth: this.auth, expectedCommentIdentity: expectedIdentity, body: { ...(change ? { readThrough: change } : {}), ...(following === undefined ? {} : { following }), ...(identity ? { identity } : {}) } });
  }

  /** The caller's private guest profile; a guest cookie never grants artifact access. */
  guest() { return call(`${this.base}/guest`, { auth: this.auth }); }
  identifyGuest({ name = '', email = '' } = {}) {
    return call(`${this.base}/guest`, { method: 'PUT', auth: this.auth, body: { name, email } });
  }
  claimGuest() { return call(`${this.base}/guest/claim`, { method: 'POST', auth: this.auth, body: {} }); }

  /** A thread's attachments: { attachments: [{ name, size, type, external, sha256?, user, time, url?, missing? }] }. */
  attachments(ticketUuid) { return call(`${this.base}/attachments?target=${encodeURIComponent(ticketUuid)}`, { auth: this.auth }); }

  /**
   * Attach `bytes` to a thread as `name`. Small text stays in Fossil; anything
   * else goes to R2 first, and the thread holds a stub naming it.
   */
  async attach(ticketUuid, name, bytes, type) {
    const text = isBlob(name, bytes) ? null : utf8(bytes);
    if (text !== null) {
      return call(`${this.base}/attachments`, { method: 'POST', auth: this.auth, body: { target: ticketUuid, name, content: text } });
    }
    const sha256 = await sha256hex(bytes);
    const res = await fetch(`${this.base}/attachments/${sha256}`, {
      method: 'PUT', headers: { ...(this.auth ? { Authorization: this.auth } : {}), 'Content-Type': type }, body: bytes,
    });
    if (!res.ok) throw new ApiError(res.status, await res.json().catch(() => ({})));
    return call(`${this.base}/attachments`, { method: 'POST', auth: this.auth, body: { target: ticketUuid, name, type, sha256, size: bytes.length } });
  }

  detach(ticketUuid, name) { return call(`${this.base}/attachments`, { method: 'DELETE', auth: this.auth, body: { target: ticketUuid, name } }); }

  dataList() { return call(`${this.base}/data`, { auth: this.auth }); }
  /** The value stored under `name`, or null. */
  dataGet(name) { return call(`${this.base}/data/${encodeURIComponent(name)}`, { auth: this.auth }); }
  async dataSet(name, value) {
    const res = await fetch(`${this.base}/data/${encodeURIComponent(name)}`, {
      method: 'PUT', headers: { ...(this.auth ? { Authorization: this.auth } : {}), 'Content-Type': 'application/json' }, body: JSON.stringify(value),
    });
    if (!res.ok) throw new ApiError(res.status, await res.json().catch(() => ({})));
  }
}

/** Owner calls, with the bearer token. */
export async function createArtifact(origin, bearer, { title, slug, ttlSeconds, message, user, files, icon, cleanLink, project }) {
  if (!validIcon(icon)) throw new TypeError('Invalid artifact icon');
  const stored = await withBlobs(files, `${origin}/api/blobs`, `Bearer ${bearer}`);
  return call(`${origin}/api/artifacts`, {
    method: 'POST', auth: `Bearer ${bearer}`,
    body: { title, slug, ttlSeconds, message, user, icon, ...(cleanLink ? { cleanLink: true } : {}), ...(project ? { project } : {}), files: encodeFiles(stored) },
  });
}

export function listArtifacts(origin, bearer) {
  return call(`${origin}/api/artifacts`, { auth: `Bearer ${bearer}` });
}
