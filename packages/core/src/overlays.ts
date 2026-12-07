import type { SqliteDatabase } from "./database.js";
import { parsePythonJson, PyFloat, pythonJsonText, type PyJson } from "./pluggy.js";

/** User decisions attached to a transaction ("overlays"), as sync archives
 * them in detached_overlays when it removes the transaction. Overlay tables
 * are discovered from the schema, never named, so they cover whatever owners
 * (core, the engine, ...) have migrated the ledger. */

type SqlValue = string | number | bigint | null;
export type OverlayRow = { [column: string]: PyJson };

export const quoteIdentifier = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Tables holding user decisions that cascade away with a transaction: every
 * table whose transaction_id column is a foreign key to transactions(id)
 * declared ON DELETE CASCADE. Read from the schema, so a ledger only core has
 * migrated has core's overlays and a full one also has the other owners'. */
export function overlayTables(db: SqliteDatabase): string[] {
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
  return names.filter((name) => (db.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(name)})`).all() as Array<{ table: string; from: string; to: string | null; on_delete: string }>)
    .some((key) => key.from === "transaction_id" && key.table === "transactions" && (key.to === null || key.to === "id") && key.on_delete.toUpperCase() === "CASCADE"));
}

/** A JSON scalar as the Python importer bound it. */
function scalar(value: unknown): SqlValue {
  if (typeof value === "string") return value;
  if (typeof value === "number") return BigInt(value);
  if (typeof value === "bigint") return value;
  if (value instanceof PyFloat) return value.value;
  return null;
}

/** A decoded archive value back into a SQLite binding. */
export function overlayValue(value: unknown): SqlValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value ? 1n : 0n;
  if (typeof value === "object" && !(value instanceof PyFloat)) throw new TypeError("A stored overlay value is not a scalar");
  return scalar(value);
}

/** An overlay row as the archive stores it. With safe integers on, INTEGER
 * values arrive as bigint and every number is a REAL, which Python wrote as a
 * float ("-30.0"). */
export function encodeOverlayRow(row: Record<string, unknown>): string {
  return pythonJsonText(Object.fromEntries(Object.entries(row).map(([column, value]) => [column, typeof value === "number" ? new PyFloat(value) : value])) as PyJson);
}

export const decodeOverlayRow = (payload: string) => parsePythonJson(payload) as OverlayRow;

/** Archive the overlay rows of every transaction matched by whereSql. */
export function detachOverlays(db: SqliteDatabase, whereSql: string, params: SqlValue[], detachedAt: string): number {
  const insert = db.prepare("INSERT INTO detached_overlays (transaction_id, kind, payload_json, detached_at) VALUES (?, ?, ?, ?)");
  let detached = 0;
  for (const table of overlayTables(db)) {
    const rows = db.prepare(`SELECT * FROM ${quoteIdentifier(table)} WHERE transaction_id IN (SELECT id FROM transactions WHERE ${whereSql})`).safeIntegers(true).all(...params) as Array<Record<string, unknown>>;
    for (const row of rows) {
      insert.run(row.transaction_id, table, encodeOverlayRow(row), detachedAt);
      detached += 1;
    }
  }
  return detached;
}

/** Whether an archived row's references other than its transaction still
 * hold. Most (a plan line, say) are left to foreign-key enforcement: the
 * insert runs with foreign keys on, and one whose parent is gone fails. An
 * enrichment needs a confirmed match that no other transaction has claimed in
 * the meantime. */
export function overlayReferencesResolve(db: SqliteDatabase, kind: string, row: OverlayRow, transactionId: string): boolean {
  if (kind !== "transaction_enrichments") return true;
  return db.prepare("SELECT 1 FROM enrichment_rows WHERE id=? AND status='matched' AND (transaction_id IS NULL OR transaction_id=?)")
    .get(overlayValue(row.enrichment_row_id), transactionId) !== undefined;
}

export const isConstraintError = (error: unknown) => typeof (error as { code?: unknown })?.code === "string" && (error as { code: string }).code.startsWith("SQLITE_CONSTRAINT");

/** Insert an archived row for transactionId, with the columns the table
 * still has. Throws SQLite's constraint error when a reference does not hold. */
export function insertOverlayRow(db: SqliteDatabase, kind: string, archived: OverlayRow, transactionId: string): void {
  const row: OverlayRow = { ...archived, transaction_id: transactionId };
  const columns = overlayColumns(db, kind).filter((name) => name in row);
  db.prepare(`INSERT INTO ${quoteIdentifier(kind)} (${columns.map(quoteIdentifier).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...columns.map((column) => overlayValue(row[column])));
  if (kind === "transaction_enrichments") {
    // Deleting the transaction set the enrichment row's link to NULL.
    db.prepare("UPDATE enrichment_rows SET transaction_id=? WHERE id=? AND transaction_id IS NULL").run(transactionId, overlayValue(row.enrichment_row_id));
  }
}

/** Columns that say when a row was last written, not what it decides: every write of an override sets its
 * `updated_at`, the undo of a later change batch too, which leaves its decision as it was. */
const WRITE_TIMES: Record<string, string[]> = { transaction_overrides: ["updated_at"] };

/** Remove the row insertOverlayRow wrote, if it still decides what was
 * written (every column but its write time). Returns false (and changes
 * nothing) when it is gone or was edited. */
export function removeOverlayRow(db: SqliteDatabase, kind: string, archived: OverlayRow, transactionId: string): boolean {
  const row: OverlayRow = { ...archived, transaction_id: transactionId };
  const columns = overlayColumns(db, kind).filter((name) => name in row && !WRITE_TIMES[kind]?.includes(name));
  const candidates = db.prepare(`SELECT rowid AS "__rowid", * FROM ${quoteIdentifier(kind)} WHERE transaction_id=?`).safeIntegers(true).all(transactionId) as Array<Record<string, unknown>>;
  const same = (stored: unknown, wanted: unknown) => {
    const value = overlayValue(wanted);
    return stored === null || value === null ? stored === value : String(stored) === String(value);
  };
  const found = candidates.find((candidate) => columns.every((column) => same(candidate[column], row[column])));
  if (!found) return false;
  db.prepare(`DELETE FROM ${quoteIdentifier(kind)} WHERE rowid=?`).run(found.__rowid as bigint);
  if (kind === "transaction_enrichments") {
    db.prepare("UPDATE enrichment_rows SET transaction_id=NULL WHERE id=? AND transaction_id=?").run(overlayValue(row.enrichment_row_id), transactionId);
  }
  return true;
}

export const overlayColumns = (db: SqliteDatabase, kind: string) =>
  (db.prepare(`PRAGMA table_info(${quoteIdentifier(kind)})`).all() as Array<{ name: string }>).map((info) => info.name);

/** Restore archived overlays of a transaction that Pluggy returned again. */
export function restoreOverlays(db: SqliteDatabase, transactionId: string, restoredAt: string): number {
  const pending = db.prepare("SELECT id, kind, payload_json AS payload FROM detached_overlays WHERE transaction_id=? AND restored_at IS NULL ORDER BY id DESC")
    .all(transactionId) as Array<{ id: number; kind: string; payload: string }>;
  if (!pending.length) return 0;
  const present = new Set(overlayTables(db));
  let restored = 0;
  for (const archive of pending) {
    if (!present.has(archive.kind)) continue;
    if (db.prepare(`SELECT 1 FROM ${quoteIdentifier(archive.kind)} WHERE transaction_id=?`).get(transactionId)) continue;
    const row = decodeOverlayRow(archive.payload);
    if (!overlayReferencesResolve(db, archive.kind, row, transactionId)) continue;
    try {
      insertOverlayRow(db, archive.kind, row, transactionId);
    } catch (error) {
      if (isConstraintError(error)) continue;
      throw error;
    }
    db.prepare("UPDATE detached_overlays SET restored_at=? WHERE id=?").run(restoredAt, archive.id);
    restored += 1;
  }
  return restored;
}
