/**
 * Dormant artifacts: a page nobody has used, in a project that has gone quiet,
 * keeps its links but not its Durable Object storage. Its repository is packed
 * into one archive in R2 and its newest version is kept beside it as a
 * read-only view. Reading never wakes it; a write or a comment does.
 */

import { b64decode, b64encode, sha256hex, timingSafeEqual } from './util';
import type { AccessRole, Caller } from './repo';

export const dormantArchiveKey = (id: string) => `dormant/${id}/repo.json.gz`;
export const dormantViewKey = (id: string) => `dormant/${id}/view.json`;

/** Bump when the archive layout changes; wake() must keep reading every older version. */
export const ARCHIVE_VERSION = 1;

type Cell = null | number | string | { b: string };
export interface DatabaseArchive {
  v: number;
  tables: { name: string; sql: string; columns: string[]; rows: Cell[][] }[];
  /** Indexes, views and triggers, recreated after the rows are back. */
  extras: string[];
  /** AUTOINCREMENT counters, so numbers handed out before the archive are never reused. */
  sequence?: [string, number][];
}

/** What a dormant page shows: its newest version, as the live repository answered for it. */
export interface DormantView {
  v: number; id: string; title: string; createdAt: number;
  info: Record<string, unknown>;
  bundle: { files: Record<string, string>; checkin?: string; missing?: string[] };
}

export interface DormantHashes { read: string; write: string; comment: string; clean: string }

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * Every table of this Durable Object's database, with its schema and rows.
 * Null when the schema has something a plain dump cannot carry (a virtual
 * table), so the page simply stays live.
 */
export function dumpDatabase(storage: DurableObjectStorage): DatabaseArchive | null {
  const sql = storage.sql;
  const objects = sql.exec<{ type: string; name: string; sql: string | null }>(
    `SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY rowid`).toArray();
  if (objects.some(o => o.type === 'table' && /^\s*CREATE\s+VIRTUAL/i.test(o.sql ?? ''))) return null;
  const tables: DatabaseArchive['tables'] = [];
  for (const o of objects.filter(o => o.type === 'table' && o.sql)) {
    const cursor = sql.exec(`SELECT * FROM ${quote(o.name)}`);
    const columns = cursor.columnNames;
    const rows: Cell[][] = [];
    for (const raw of cursor.raw()) rows.push(raw.map(v => v instanceof ArrayBuffer ? { b: b64encode(new Uint8Array(v)) } : v as Cell));
    tables.push({ name: o.name, sql: o.sql!, columns, rows });
  }
  const extras = objects.filter(o => o.type !== 'table' && o.sql).map(o => o.sql!);
  const hasSequence = sql.exec(`SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'`).toArray().length > 0;
  const sequence = hasSequence ? sql.exec<{ name: string; seq: number }>('SELECT name, seq FROM sqlite_sequence').toArray().map(r => [r.name, r.seq] as [string, number]) : [];
  return { v: ARCHIVE_VERSION, tables, extras, sequence };
}

/** Rebuild a database from dumpDatabase's archive, replacing whatever stray tables are there. */
export function restoreDatabase(storage: DurableObjectStorage, archive: DatabaseArchive): void {
  if (archive.v !== ARCHIVE_VERSION) throw new Error(`unknown dormant archive version ${archive.v}`);
  // Fossil runs with foreign keys off, and some of its tables reference ones
  // declared later. deleteAll() resets the connection's pragmas, so set it
  // again here, outside the transaction where SQLite would ignore it.
  storage.sql.exec('PRAGMA foreign_keys = OFF');
  storage.transactionSync(() => {
    const sql = storage.sql;
    // Only an empty, freshly evicted object reaches here; anything a stray
    // request created meanwhile is dropped so the archive's schema applies.
    for (const t of sql.exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`).toArray()) {
      sql.exec(`DROP TABLE IF EXISTS ${quote(t.name)}`);
    }
    for (const t of archive.tables) sql.exec(t.sql);
    for (const t of archive.tables) {
      if (!t.rows.length) continue;
      const insert = `INSERT INTO ${quote(t.name)} (${t.columns.map(quote).join(',')}) VALUES (${t.columns.map(() => '?').join(',')})`;
      for (const r of t.rows) sql.exec(insert, ...r.map(v => v !== null && typeof v === 'object' ? b64decode(v.b).slice().buffer : v));
    }
    for (const statement of archive.extras) sql.exec(statement);
    // Inserting the rows created sqlite_sequence for any AUTOINCREMENT table;
    // set each counter back to its value, which may be above the highest row.
    for (const [name, seq] of archive.sequence ?? []) {
      sql.exec('UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?', seq, name);
      if (!sql.exec('SELECT 1 FROM sqlite_sequence WHERE name = ?', name).toArray().length) sql.exec('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)', name, seq);
    }
  });
}

export async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
}
export async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
}

/**
 * The role a caller holds on a dormant page, from the hashes the Repo handed
 * over: the same answer Repo.role would give while it was live.
 */
export async function dormantRole(hashes: DormantHashes, caller: Caller): Promise<AccessRole | null> {
  if (caller.owner) return 'write';
  if (caller.permission) return caller.permission;
  if (!caller.token) return null;
  const h = await sha256hex(caller.token);
  if (timingSafeEqual(h, hashes.write)) return 'write';
  if (hashes.comment && timingSafeEqual(h, hashes.comment)) return 'comment';
  if (timingSafeEqual(h, hashes.read)) return 'read';
  if (hashes.clean && timingSafeEqual(h, hashes.clean)) return 'clean';
  return null;
}

/**
 * Wake a dormant page before a change reaches its Repo. False if it could not
 * be restored; that is recorded, since the page then refuses every change
 * until someone looks.
 */
export async function wakeDormant(env: Env, id: string): Promise<boolean> {
  try {
    if (await env.REPO.getByName(id).wake(id)) return true;
  } catch (e) { console.error(`wake ${id}: ${String(e)}`); }
  await env.REGISTRY.getByName('registry').audit('system', 'wake_failed', id, null, null, null).catch(() => undefined);
  return false;
}

export async function dormantView(env: Env, id: string): Promise<DormantView | null> {
  const object = await env.BLOBS.get(dormantViewKey(id));
  return object ? await object.json<DormantView>() : null;
}

/** off: nothing happens. report: the pass lists what it would do. on: it does it. */
export type DormancyMode = 'off' | 'report' | 'on';
export function dormancySettings(env: Env): { mode: DormancyMode; quietSeconds: number; batch: number; maxBytes: number } {
  const v = env as unknown as Record<string, string | undefined>;
  const mode = v.DORMANCY_MODE === 'on' || v.DORMANCY_MODE === 'off' ? v.DORMANCY_MODE : 'report';
  return {
    mode,
    quietSeconds: Number.parseInt(v.DORMANCY_QUIET_SECONDS || '', 10) || 60 * 86400,
    batch: Number.parseInt(v.DORMANCY_BATCH || '', 10) || 25,
    maxBytes: Number.parseInt(v.DORMANCY_MAX_BYTES || '', 10) || 8 * 1024 * 1024,
  };
}

/**
 * The nightly pass. In report mode it only records what it would make
 * dormant, so a person can read that list once before switching it on; in on
 * mode it puts a bounded batch to sleep and records what it did.
 */
export async function runDormancy(env: Env): Promise<{ mode: DormancyMode; candidates: number; slept: string[]; skipped: { id: string; reason: string }[] }> {
  const settings = dormancySettings(env);
  const registry = env.REGISTRY.getByName('registry');
  if (settings.mode === 'off') return { mode: 'off', candidates: 0, slept: [], skipped: [] };
  const candidates = await registry.dormancyCandidates(settings.quietSeconds, settings.mode === 'report' ? 500 : settings.batch);
  const slept: string[] = [], skipped: { id: string; reason: string }[] = [];
  if (settings.mode === 'on') {
    for (const c of candidates) {
      try {
        const r = await env.REPO.getByName(c.id).sleep(settings.maxBytes);
        if (r.ok) slept.push(c.id); else skipped.push({ id: c.id, reason: r.reason ?? 'refused' });
      } catch (e) { skipped.push({ id: c.id, reason: String(e).slice(0, 200) }); }
    }
  }
  if (candidates.length || skipped.length) await registry.audit('system', 'dormancy_report', null, null, null, {
    mode: settings.mode, quietDays: Math.round(settings.quietSeconds / 86400), candidates: candidates.length,
    slept: slept.length, skipped: skipped.length, ids: (settings.mode === 'report' ? candidates.map(c => c.id) : slept).slice(0, 100),
  });
  return { mode: settings.mode, candidates: candidates.length, slept, skipped };
}
