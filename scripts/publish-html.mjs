#!/usr/bin/env node
// publish-html.mjs — publish and update HTML artifacts.
// Node 22+ required (Wrangler 4.x tooling requires Node 22+; CI uses Node 24)
//
// Every artifact is a Fossil repository on the server; every publish or
// update is a check-in, so the artifact keeps its full history and can be
// cloned with fossil.

import { readFileSync, readdirSync, statSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { userInfo } from 'node:os';
import { Artifact, ConflictError, createArtifact, listArtifacts, parseFragment } from '../public/client.js';
import { ICON_NAMES, validIcon } from '../public/icons.js';
import { loadPikchr, pikchrBlocks } from './pikchr.mjs';
import { externalReferenceWarnings, htmlDocumentProblems } from './input-validation.mjs';
import { redact, runWatch } from './watch.mjs';
import { remoteSearch } from './search.mjs';

const HELP = `
Usage:
  node scripts/publish-html.mjs [publish] [options] <file.html | dir>
  node scripts/publish-html.mjs update <edit-or-plain-url> <file.html | dir> [--message <text>] [--title <text>] [--notes <file>]
  node scripts/publish-html.mjs read <url> [--out <dir>]
  node scripts/publish-html.mjs history <url>
  node scripts/publish-html.mjs list
  node scripts/publish-html.mjs search <query> [--artifact <url>] [--limit 25] [--cursor <cursor>] [--json]
  node scripts/publish-html.mjs delete <edit-or-plain-url> [--forever]
  node scripts/publish-html.mjs restore <url-or-id>   (takes an artifact out of the recycle bin)
  node scripts/publish-html.mjs expire <artifact-url> <ttl|never>
  node scripts/publish-html.mjs new-comment-link <edit-url>   (the old comment link, and any watch using it, stops working)
  node scripts/publish-html.mjs clean-link <edit-or-plain-url> [--revoke]
  node scripts/publish-html.mjs watch <edit-or-comment-url> [--since <hash>] [--interval 30s] [--once] [--cache <dir>]

Publish options:
  --title <text>     Title for the artifact (default: filename)
  --icon <name>      Generic icon (publish and update; omitted updates preserve it).
                     ${ICON_NAMES.join(', ')}
  --ttl <duration>   Lifespan: 1h, 6h, 24h, 7d, 30d, never.
                     Pass --ttl on every publish; omitted, the artifact is kept (never)
  --project <name>   Repository the page belongs to (default: this folder's git origin, as owner/name)
  --slug <slug>      Optional vanity slug
  --message <text>   Check-in comment (default: "Publish <name>" / "Update <name>")
  --notes <file>     Store <file> as NOTES.md next to index.html (publish and update);
                     update without --notes keeps the existing NOTES.md
  --clean-link       Also mint an optional chromeless read link (/c/<id>#<cleanToken>)
  --delete-local     Delete the local HTML file after a successful upload
  --json             Print only machine-readable JSON (no friendly output)
  --copy             Copy the viewer URL to clipboard even with --json
  --no-clipboard     Never attempt to copy the viewer URL to clipboard
  --help             Show this help

A single file is stored as index.html; a directory is stored as-is (it needs an
index.html or another .html file). Every .html file must be a whole document
(starting with <!doctype html or <html); the viewer never wraps a fragment.
Updating with a directory adds and changes files; files missing from the
directory are kept from the previous version. update, read, history, expire and
delete accept a plain /v/<id> link (and read accepts #@<check-in>) on
HTML_PUBLISHER_URL's bare HTTP(S) origin using HTML_PUBLISHER_TOKEN.
The account must have the required access. Explicit capability links never fall
back to that credential. A named editor without a reusable read token gets a
sign-in-required plain link with linkVerified:false.
Credentialed API and upload requests refuse redirects. External subresources (scripts,
stylesheets, images, CSS url/@import) are warned about: the viewer blocks
external resource loads, so those will not load. Ordinary links and URL text are not
warned about. A URL may end in @<check-in> to read that version.

watch prints one JSON line per new comment, reply or resolve:
  {"artifact","ticket","change","kind","author","text","time"}
The first run starts now and prints nothing; --since <hash> replays every
change after that artifact. Where it got to is kept in <cache>/<id>/watch.json
(cache: --cache, HTML_PUBLISHER_CACHE or ~/.cache/html-artifact-publisher), so
a restart prints only what is new.
It polls every --interval (5s to 1h) until Ctrl-C; --once makes one pass.

Environment variables:
  HTML_PUBLISHER_URL    Base URL of the publisher Worker (publish, list, expire, search)
  HTML_PUBLISHER_TOKEN  Personal API credential or instance bearer (including search)

search reads the current document's title, headings and readable HTML text.
Quote a multi-word query; put literal double quotes inside it for an exact phrase.
Partial matches are labelled, and index coverage may be incomplete. --json emits
one bounded result page and nextCursor; pass that cursor with the same query.
Personal credentials search that account's library. Instance automation searches
the instance inventory. --artifact <capability-url> searches only that artifact,
using only the supplied capability; no environment credential is needed or sent.
Search never creates access links, follows redirects, posts comments or copies
anything to the clipboard. Advanced scope/filter options are at GET /api/search.

expire changes the existing artifact's deadline without republishing. Durations
run from now; never clears the deadline. Requires owner automation credentials,
not merely an edit link. The artifact must be on HTML_PUBLISHER_URL's origin.

Links:
  https://<your-domain>/v/<id>#<readToken>    read link: share this
  https://<your-domain>/c/<id>#<cleanToken>   clean read link (optional): latest version only, no chrome, history or comments
  https://<your-domain>/v/<id>#<commentToken> comment link: can read and comment, not edit
  https://<your-domain>/v/<id>#<writeToken>   edit link: keep this; it can update and delete
  https://editor:<writeToken>@<your-domain>/r/<id>   fossil clone URL
  Tokens travel in the URL fragment, which browsers do not send to servers or put in Referer.
`;

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const booleanFlags = new Set(['--clean-link', '--revoke', '--forever', '--delete-local', '--json', '--copy', '--no-clipboard', '--once', '--help', '-h']);
const flagsWithValues = new Set(['--icon', '--title', '--ttl', '--project', '--slug', '--message', '--notes', '--out', '--since', '--interval', '--cache', '--limit', '--cursor', '--artifact']);
const parsedFlags = new Map();
const positional = [];
for (let i = 0; i < args.length; i++) {
  const token = args[i];
  if (token === '--') {
    positional.push(...args.slice(i + 1));
    break;
  }
  const eq = token.startsWith('--') ? token.indexOf('=') : -1;
  const flag = eq > 0 ? token.slice(0, eq) : token;
  if (booleanFlags.has(flag)) {
    if (eq > 0) die(`${flag} does not take a value`, 2);
    parsedFlags.set(flag, true);
    continue;
  }
  if (flagsWithValues.has(flag)) {
    if (eq > 0) {
      const val = token.slice(eq + 1);
      if (!val) die(`${flag} needs a value`, 2);
      parsedFlags.set(flag, val);
    } else {
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) die(`${flag} needs a value`, 2);
      parsedFlags.set(flag, next);
      i++;
    }
    continue;
  }
  if (token.startsWith('--') || /^-[a-zA-Z]/.test(token)) {
    die(`unknown option: ${flag}. Run with --help for usage.`, 2);
  }
  positional.push(token);
}
const hasFlag = flag => parsedFlags.has(flag);
const flagValue = flag => (typeof parsedFlags.get(flag) === 'string' ? parsedFlags.get(flag) : undefined);

if (hasFlag('--help') || hasFlag('-h')) {
  console.log(HELP);
  process.exit(0);
}

const COMMANDS = new Set(['publish', 'update', 'read', 'history', 'list', 'search', 'delete', 'restore', 'expire', 'new-comment-link', 'clean-link', 'watch']);
const command = COMMANDS.has(positional[0]) ? positional.shift() : 'publish';

const icon = flagValue('--icon');
if (hasFlag('--icon') && (!icon || !validIcon(icon))) die(`--icon must be one of: ${ICON_NAMES.join(', ')}`);
const jsonOnly = hasFlag('--json');
const shouldCopy = !hasFlag('--no-clipboard') && (!jsonOnly || hasFlag('--copy'));
const user = process.env.USER || safeUser();

function die(message, code = 1) {
  console.error(`Error: ${message}`);
  process.exit(code);
}

function safeUser() {
  try { return userInfo().username || 'cli'; } catch { return 'cli'; }
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

function env(name) {
  const v = process.env[name];
  if (!v) die(`${name} environment variable is required`);
  return v.replace(/\/$/, '');
}

/**
 * The repository a page belongs to: --project, else this folder's git origin
 * reduced to owner/name. None outside a repository, or with no origin.
 */
function projectField(inputPath) {
  const valid = p => /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(p) && !p.includes('..');
  const given = flagValue('--project');
  if (given !== undefined) {
    if (!valid(given)) die('invalid --project: use owner/name', 2);
    return { project: given };
  }
  // The repository the page lives in, not the one the command happens to run from.
  const cwd = statSync(inputPath).isDirectory() ? inputPath : dirname(inputPath);
  const r = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const remote = r.status === 0 ? r.stdout.trim() : '';
  const m = /[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(remote);
  const project = m ? `${m[1]}/${m[2]}` : '';
  return valid(project) ? { project } : {};
}

function parseTtl(raw) {
  if (raw === 'never') return 0;
  const m = raw.match(/^(\d+)(h|d)$/);
  if (!m) die(`invalid --ttl "${raw}". Expected e.g. 1h, 6h, 24h, 7d, 30d, never`);
  const seconds = Number(m[1]) * (m[2] === 'h' ? 3_600 : 86_400);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) die('TTL must be a positive duration or never');
  return seconds;
}

/** Parse an artifact link into its origin, id, token and check-in. */
function parseLink(raw) {
  let url;
  try { url = new URL(raw); } catch { die(`not a URL: ${redact(raw)}`); }
  const m = /^\/[vc]\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);
  if (!m) die(`not an artifact link (expected /v/<id>#<token> or /c/<id>#<token>): ${redact(raw)}`);
  let parts;
  try { parts = parseFragment(url.hash); } catch (e) { die(e.message); }
  return { base: url.origin, id: m[1], ...parts, art: new Artifact(url.origin, m[1], parts.token) };
}

/** Read a file or directory into { path: bytes }, warning for external subresources. */
function readInput(path) {
  let st;
  try { st = statSync(path); } catch (err) { die(`cannot read ${path}: ${err.message}`); }
  const files = {};
  if (st.isDirectory()) {
    const walk = dir => {
      for (const name of readdirSync(dir)) {
        if (name.startsWith('.')) continue;
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else files[relative(path, full).split(sep).join('/')] = readFileSync(full);
      }
    };
    walk(path);
    if (!Object.keys(files).some(n => /\.html?$/i.test(n))) die(`${path} has no .html file`);
    // A single file and a directory share one rule: every HTML file the viewer
    // might serve must be a whole document. Nothing is ever wrapped, so a
    // stray partial is an error rather than a silently broken version.
    const problems = htmlDocumentProblems(files);
    if (problems.length) die(problems.join('\n\n'));
  } else {
    const data = readFileSync(path);
    const problems = htmlDocumentProblems({ [basename(path)]: data }, true);
    if (problems.length) die(problems.join('\n\n'));
    files['index.html'] = data;
  }

  const warnings = externalReferenceWarnings(files);
  if (warnings.length > 0 && !jsonOnly) {
    console.warn(`\nWarning: ${warnings.length} external reference(s) detected.`);
    for (const w of warnings.slice(0, 10)) console.warn(`  Warning: ${w}`);
    if (warnings.length > 10) console.warn(`  … and ${warnings.length - 10} more`);
    console.warn('  The viewer blocks external resource loads, so these will not load.\n');
  }
  const notes = flagValue('--notes');
  if (notes !== undefined) {
    let data;
    try { data = readFileSync(notes); } catch (err) { die(`cannot read --notes ${notes}: ${err.message}`); }
    files['NOTES.md'] = data;
  }
  return { files, warnings };
}

/** Refuse to publish a page whose <pre class="pikchr"> diagrams don't render. */
async function checkDiagrams(files) {
  const blocks = Object.entries(files).filter(([n]) => /\.html?$/i.test(n))
    .flatMap(([name, data]) => pikchrBlocks(data.toString('utf8')).map(b => ({ name, ...b })));
  if (!blocks.length) return;
  const pikchr = await loadPikchr();
  const errors = blocks.map(b => ({ b, r: pikchr(b.source) })).filter(x => x.r.error);
  if (errors.length) {
    die(errors.map(({ b, r }) => `Pikchr error in ${b.name}, diagram at line ${b.line}:\n${r.error}`).join('\n\n') +
      '\n\nNothing was published. Fix the diagram (check it with skills/pikchr/render.mjs) and try again.');
  }
}

/** Opens the read link the way a viewer would, so we never hand out a dead link. */
async function verifyLink(base, id, viewerUrl) {
  try {
    const { token } = parseFragment(new URL(viewerUrl).hash);
    await new Artifact(base, id, token).info();
    const page = await fetch(`${base}/v/${id}`);
    if (!page.ok) throw new Error(`the viewer page answered HTTP ${page.status}`);
    return true;
  } catch (e) {
    if (!jsonOnly) console.warn(`Warning: the read link did not open (${e.message}).`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function publish() {
  const filePath = positional[0];
  if (!filePath) die('HTML file path is required.\nRun with --help for usage.');
  const base = env('HTML_PUBLISHER_URL');
  const token = env('HTML_PUBLISHER_TOKEN');
  const { files, warnings } = readInput(filePath);
  await checkDiagrams(files);
  const sourceName = basename(filePath);
  const title = flagValue('--title') ?? sourceName;

  const rawTtl = flagValue('--ttl');
  if (rawTtl === undefined && !jsonOnly) {
    console.warn('Note: --ttl omitted; the artifact is kept. Pass --ttl 24h for a short-lived link, or --ttl never to say so.');
  }
  const result = await createArtifact(base, token, {
    title,
    icon,
    files,
    user,
    message: flagValue('--message') ?? `Publish ${sourceName}`,
    ttlSeconds: parseTtl(rawTtl ?? 'never'),
    slug: flagValue('--slug'),
    ...projectField(filePath),
    cleanLink: hasFlag('--clean-link'),
  });
  output({
    id: result.id,
    viewerUrl: result.viewerUrl,
    ...(result.cleanUrl ? { cleanUrl: result.cleanUrl } : {}),
    editUrl: result.editUrl,
    commentUrl: result.commentUrl,
    cloneUrl: result.cloneUrl,
    checkin: result.tip,
    expiresAt: result.expiresAt ?? null,
    linkVerified: await verifyLink(base, result.id, result.viewerUrl),
    warnings: warnings.length,
    warningMessages: warnings,
  }, result.viewerUrl);

  if (hasFlag('--delete-local') && !statSync(filePath).isDirectory()) {
    try {
      unlinkSync(filePath);
      if (!jsonOnly) console.log(`   Deleted:   ${filePath}`);
    } catch (err) {
      if (!jsonOnly) console.warn(`   Warning: could not delete ${filePath} — ${err.message}`);
    }
  }
}

/** Explicit capability authority wins; tokenless links use one pinned origin. */
function resolveLink(raw, { allowVersion = false } = {}) {
  let url;
  try { url = new URL(raw); } catch { die(`not a URL: ${redact(raw)}`); }
  let at = '';
  if (url.hash) {
    if (allowVersion && url.hash.startsWith('#@')) {
      try { at = decodeURIComponent(url.hash.slice(2)); } catch { at = url.hash.slice(2); }
    } else {
      return parseLink(raw);
    }
  }
  const match = /^\/v\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);
  if (!match) die(`not an artifact link (expected /v/<id>): ${redact(raw)}`);
  let configured;
  try { configured = new URL(env('HTML_PUBLISHER_URL')); }
  catch { die('HTML_PUBLISHER_URL must be a bare HTTP(S) origin'); }
  if (!['http:', 'https:'].includes(configured.protocol) || configured.username || configured.password
    || configured.pathname !== '/' || configured.search || configured.hash || url.username || url.password
    || url.origin !== configured.origin) {
    die('artifact origin must match HTML_PUBLISHER_URL as a bare HTTP(S) origin');
  }
  const art = new Artifact(url.origin, match[1], '');
  art.auth = `Bearer ${env('HTML_PUBLISHER_TOKEN')}`;
  return { base: url.origin, id: match[1], token: '', at, art };
}

async function update() {
  const [rawUrl, filePath] = positional;
  if (!rawUrl || !filePath) die('usage: update <edit-or-plain-url> <file.html | dir>');
  const link = resolveLink(rawUrl);
  const { files, warnings } = readInput(filePath);
  await checkDiagrams(files);
  let current;
  try { current = await link.art.info(); }
  catch (error) {
    if (!link.token && error.code === 'read_only_credential') die('this personal credential is read-only; create a full-access credential to update artifacts');
    if (!link.token && error.status === 404) die('artifact not found or this account has no access to it; use its edit link');
    if (!link.token && error.status === 403) die('this account cannot edit this artifact; use its edit link');
    throw error;
  }
  const { tip, role, readToken, commentToken, cleanToken, credentialAccess } = current;
  if (role !== 'write') die(link.token ? `this is a ${role} link; updating needs the edit link`
    : 'this account can read this artifact, not edit it; ask the owner for a write grant or use its edit link');
  if (!link.token && credentialAccess === 'read') {
    die('this personal credential is read-only; create a full-access credential to update artifacts');
  }
  let result;
  try {
    result = await link.art.publish(tip, files, flagValue('--message') ?? `Update ${basename(filePath)}`, {
      title: flagValue('--title'), user, icon, ...projectField(filePath),
    });
  } catch (e) {
    if (e instanceof ConflictError) die(`${e.message}. Nothing was saved.`, 3);
    if (!link.token && e.code === 'read_only_credential') die('this personal credential is read-only; create a full-access credential to update artifacts');
    if (!link.token && e.code === 'owner_required') die(e.message);
    if (!link.token && e.status === 404) die('artifact not found or this account no longer has access to it; use its edit link');
    if (!link.token && e.status === 403) die('this account cannot edit this artifact; use its edit link');
    die(e.message);
  }
  // The read link: it opens the newest version, which is the one just saved.
  const viewerUrl = readToken ? `${link.base}/v/${link.id}#${readToken}` : `${link.base}/v/${link.id}`;
  const linkVerified = readToken ? await verifyLink(link.base, link.id, viewerUrl) : false;
  const commentUrl = commentToken ? `${link.base}/v/${link.id}#${commentToken}` : undefined;
  const cleanUrl = cleanToken ? `${link.base}/c/${link.id}#${cleanToken}` : undefined;
  output({ id: link.id, viewerUrl, ...(cleanUrl ? { cleanUrl } : {}), commentUrl, checkin: result.tip, linkVerified, warnings: warnings.length, warningMessages: warnings }, viewerUrl);
}

async function read() {
  const [rawUrl] = positional;
  if (!rawUrl) die('usage: read <url> [--out <dir>]');
  const link = resolveLink(rawUrl, { allowVersion: true });
  const { files, missing, blobs = {} } = await link.art.bundle(link.at);
  const names = Object.keys(files);
  // Images and other large files are stored as blobs: fetch their real bytes.
  for (const [name, entry] of Object.entries(blobs)) files[name] = await link.art.blob(entry);
  const out = flagValue('--out');
  if (!out) {
    const entry = names.includes('index.html') ? 'index.html' : names.find(n => /\.html?$/i.test(n));
    process.stdout.write(files[entry]);
    return;
  }
  for (const name of names) {
    const dest = join(out, ...name.split('/'));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, files[name]);
  }
  if (!jsonOnly) console.log(`Wrote ${names.length} file(s) to ${out}`);
  if (missing?.length) console.warn(`Warning: missing from this version: ${missing.join(', ')}`);
}

async function history() {
  const [rawUrl] = positional;
  if (!rawUrl) die('usage: history <url>');
  const { timeline } = await resolveLink(rawUrl).art.info();
  if (!Array.isArray(timeline)) die('history is not available on a clean read link');
  if (jsonOnly) return console.log(JSON.stringify(timeline));
  for (const c of timeline) console.log(`${c.uuid.slice(0, 12)}  ${c.time}  ${c.user.padEnd(10)}  ${c.comment}`);
}

async function list() {
  const { artifacts } = await listArtifacts(env('HTML_PUBLISHER_URL'), env('HTML_PUBLISHER_TOKEN'));
  if (jsonOnly) return console.log(JSON.stringify(artifacts));
  for (const a of artifacts) console.log(`${a.id}  ${a.updatedAt}  ${a.title}`);
}

async function search() {
  if (positional.length !== 1) die('usage: search <query> [--limit 25] [--cursor <cursor>] [--json]');
  for (const flag of ['--artifact', '--limit', '--cursor']) {
    if (hasFlag(flag) && (!flagValue(flag) || flagValue(flag).startsWith('--'))) die(`${flag} needs a value`);
  }
  const rawLimit = flagValue('--limit');
  if (rawLimit !== undefined && !/^\d+$/.test(rawLimit)) die('--limit must be 1–100');
  const result = await remoteSearch({
    base: process.env.HTML_PUBLISHER_URL, credential: process.env.HTML_PUBLISHER_TOKEN,
    artifactUrl: flagValue('--artifact'), query: positional[0],
    limit: rawLimit === undefined ? 25 : Number(rawLimit), cursor: flagValue('--cursor'),
  });
  if (jsonOnly) { console.log(JSON.stringify(result)); return; }
  console.log(`${result.total} matching artifact${result.total === 1 ? '' : 's'}`);
  const clean = text => String(text ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
  for (const item of result.artifacts) {
    console.log(`${clean(item.title || 'Untitled artifact')}  (${clean(item.id)})`);
    if (item.search?.snippet?.text) console.log('  ' + clean(item.search.snippet.text));
    if (item.search?.partial) console.log(`  Partial match: ${item.search.matchedTerms?.length || 0} of ${item.search.totalTerms} terms`);
    if (item.viewerUrl) console.log('  ' + clean(item.viewerUrl));
  }
  if (result.nextCursor) console.log('More matches available. Use --json and pass nextCursor with --cursor.');
}

async function expire() {
  const [rawUrl, ttl] = positional;
  if (!rawUrl || !ttl || positional.length !== 2) die('usage: expire <artifact-url> <ttl|never>');
  const seconds = parseTtl(ttl);
  const link = resolveLink(rawUrl);
  // Never send the configured owner credential to an origin taken from a link.
  const configured = new URL(env('HTML_PUBLISHER_URL'));
  if (!['http:', 'https:'].includes(configured.protocol) || configured.username || configured.password
    || configured.pathname !== '/' || configured.search || configured.hash || configured.origin !== link.base) {
    die('artifact origin must match HTML_PUBLISHER_URL');
  }
  const token = env('HTML_PUBLISHER_TOKEN');
  const path = `${configured.origin}/api/artifacts/${encodeURIComponent(link.id)}`;
  const call = async (url, options = {}) => {
    const response = await fetch(url, {
      ...options, redirect: 'error', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
    const data = await response.json();
    if (!response.ok) die(redact(data.error || `expiration request failed: HTTP ${response.status}`));
    return data;
  };
  let readToken = null;
  if (link.token) {
    // Account credentials intentionally do not expose capability tokens. Obtain
    // the shareable read link using the supplied link's own authority instead.
    const linked = await link.art.info();
    readToken = linked.readToken || (linked.role === 'read' ? link.token : null);
    if (!readToken) die('expire needs a read or edit link, plus owner automation credentials');
  }
  const expiresAt = seconds ? new Date(Date.now() + seconds * 1000).toISOString() : null;
  const result = await call(`${path}/manage`, { method: 'PATCH', body: JSON.stringify({ expiresAt }) });
  const info = await call(path);
  if (!readToken && info.readToken) readToken = info.readToken;
  const viewerUrl = readToken ? `${configured.origin}/v/${link.id}#${readToken}` : `${configured.origin}/v/${link.id}`;
  output({ id: link.id, viewerUrl, expiresAt: info.expiresAt, expirationPending: !!result.expirationPending,
    linkVerified: readToken ? await verifyLink(configured.origin, link.id, viewerUrl) : false }, viewerUrl);
  if (result.expirationPending && !jsonOnly) console.warn('Expiration accepted; the library projection is still pending.');
}

async function remove() {
  const [rawUrl] = positional;
  if (!rawUrl) die('usage: delete <edit-or-plain-url> [--forever]');
  const link = resolveLink(rawUrl);
  const forever = hasFlag('--forever');
  await link.art.remove({ forever });
  if (jsonOnly) console.log(JSON.stringify({ id: link.id, deleted: true, forever }));
  else console.log(forever ? `Deleted ${link.id} forever` : `Moved ${link.id} to the recycle bin. Restore it with: restore ${link.id}`);
}

async function restore() {
  const [raw] = positional;
  if (!raw || positional.length !== 1) die('usage: restore <url-or-id>');
  // A binned artifact answers no link, so restore goes through the configured
  // owner credential and the artifact id alone; a link's token is never sent.
  const configured = new URL(env('HTML_PUBLISHER_URL'));
  if (!['http:', 'https:'].includes(configured.protocol) || configured.username || configured.password
    || configured.pathname !== '/' || configured.search || configured.hash) die('HTML_PUBLISHER_URL must be a bare origin');
  let id = raw;
  if (/^https?:/.test(raw)) {
    const given = new URL(raw);
    if (given.origin !== configured.origin) die('artifact origin must match HTML_PUBLISHER_URL');
    id = /^\/[vc]\/([A-Za-z0-9_-]{1,64})$/.exec(given.pathname)?.[1] ?? '';
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) die('usage: restore <url-or-id>');
  const response = await fetch(`${configured.origin}/api/bin/${encodeURIComponent(id)}/restore`, {
    method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${env('HTML_PUBLISHER_TOKEN')}` },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) die(redact(data.error || `restore failed: HTTP ${response.status}`));
  if (jsonOnly) console.log(JSON.stringify({ id: data.id, restored: true, viewerUrl: data.viewerUrl }));
  else console.log(`Restored ${data.id}: ${data.viewerUrl}\n   Its earlier links work again.`);
}

async function newCommentLink() {
  const [rawUrl] = positional;
  if (!rawUrl) die('usage: new-comment-link <edit-url>');
  const { commentUrl } = await parseLink(rawUrl).art.newCommentLink();
  if (jsonOnly) console.log(JSON.stringify({ commentUrl }));
  else console.log(`New comment link: ${commentUrl}\n   The old comment link no longer works.`);
}

async function cleanLink() {
  const [rawUrl] = positional;
  if (!rawUrl) die('usage: clean-link <edit-or-plain-url> [--revoke]');
  const link = resolveLink(rawUrl);
  if (hasFlag('--revoke')) {
    await link.art.revokeCleanLink();
    if (jsonOnly) console.log(JSON.stringify({ ok: true }));
    else console.log('Clean read link disabled. Existing clean read links no longer work.');
    return;
  }
  const { cleanUrl } = await link.art.newCleanLink();
  if (jsonOnly) {
    console.log(JSON.stringify({ cleanUrl }));
  } else {
    console.log(`Clean read link: ${cleanUrl}\n   View-only latest version: no chrome, version history, or comments. Any previous clean link no longer works.`);
  }
  if (shouldCopy) {
    const copied = copyToClipboard(cleanUrl);
    if (jsonOnly) process.stderr.write(copied ? '# clipboard: copied\n' : '# clipboard: unavailable\n');
    else console.log(copied ? '   Copied to clipboard' : '   Clipboard unavailable');
  }
}

async function watch() {
  const [rawUrl] = positional;
  if (!rawUrl) die('usage: watch <edit-or-comment-url> [--since <hash>] [--interval 30s] [--once] [--cache <dir>]');
  await runWatch({
    rawUrl, since: flagValue('--since'), interval: flagValue('--interval') ?? '30s', once: hasFlag('--once'), cache: flagValue('--cache'),
  });
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

function copyToClipboard(text) {
  const { platform } = process;
  if (platform === 'darwin') {
    const r = spawnSync('pbcopy', { input: text });
    return !r.error && r.status === 0;
  }
  if (platform === 'win32') {
    // clip.exe reads from stdin; shell:true handles cmd.exe path resolution
    const r = spawnSync('clip', { input: text, shell: true });
    return !r.error && r.status === 0;
  }
  // Linux — try each tool in order; skip when not installed (ENOENT)
  for (const [cmd, extra] of [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']],
  ]) {
    const r = spawnSync(cmd, extra, { input: text });
    if (!r.error && r.status === 0) return true;
  }
  return false;
}

function output(result, viewerUrl) {
  if (jsonOnly) {
    console.log(JSON.stringify(result));
  } else {
    console.log(`${command === 'expire' ? 'Expiration updated' : 'Published'}: ${viewerUrl}`);
    console.log('   Post this link to the user: it opens the newest version.');
    if (result.cleanUrl) console.log(`   Clean read link: ${result.cleanUrl}`);
    if (result.commentUrl) console.log(`   Comment link: ${result.commentUrl}`);
    if (result.editUrl) console.log(`   Edit link (keep private): ${result.editUrl}`);
    if (result.cloneUrl) console.log(`   Clone (keep private):     fossil clone ${result.cloneUrl}`);
    if (Object.hasOwn(result, 'expiresAt')) console.log(`   Expires:   ${result.expiresAt ? new Date(result.expiresAt).toLocaleString() : 'Never'}`);
  }
  // Clipboard — best-effort; the upload already succeeded
  if (shouldCopy) {
    const copied = copyToClipboard(viewerUrl);
    if (jsonOnly) process.stderr.write(copied ? '# clipboard: copied\n' : '# clipboard: unavailable\n');
    else console.log(copied ? '   Copied to clipboard' : '   Clipboard unavailable');
  }
}

const run = { publish, update, read, history, list, search, delete: remove, restore, expire, 'new-comment-link': newCommentLink, 'clean-link': cleanLink, watch }[command];
try {
  await run();
} catch (e) {
  die(e.message);
}
process.exit(0);
