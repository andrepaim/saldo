import { createHash, randomUUID } from "node:crypto";
import ExcelJS from "exceljs";
import type { SqliteDatabase } from "./database.js";
import { SaldoError, validationError } from "./errors.js";
import { ownerNameKeys, SAME_OWNER_TRANSFER_PHRASES } from "./local-rules.js";

type Direction = "debit" | "credit";
type MatchStatus = "matched" | "review" | "unmatched" | "dismissed";

type MagieRow = {
  sheetName: string;
  rowNumber: number;
  occurredAt: string;
  amount: number;
  direction: Direction;
  description: string;
  counterparty: string | null;
  counterpartyKey: string | null;
  institution: string | null;
  sourceAccount: string | null;
};

export type EnrichmentCandidate = {
  id: string;
  date: string;
  description: string;
  account: string;
  amount: number;
  score: number;
  timeDifferenceMinutes: number | null;
};

export type EnrichmentPreviewRow = MagieRow & {
  id?: string;
  status: MatchStatus;
  transactionId: string | null;
  confidence: number;
  matchReason: string;
  suggestedCategory: string | null;
  candidates: EnrichmentCandidate[];
};

export type EnrichmentPreview = {
  source: "magie";
  fileName: string;
  rowCount: number;
  matchedCount: number;
  reviewCount: number;
  unmatchedCount: number;
  rows: EnrichmentPreviewRow[];
};

type CandidateRow = {
  id: string;
  date: string;
  description: string;
  amount: number;
  account: string;
  operationType: string | null;
};

const MAX_WORKBOOK_BYTES = 10 * 1024 * 1024;
const genericTransferPhrases = [...SAME_OWNER_TRANSFER_PHRASES, "transferencia", "transferência"];

function normalized(value: string) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

// The bank-side funding leg of a Magie payment usually reads as a generic
// transfer, often to the account owner. The owner's names come from the ledger
// (identities and owner_aliases, see ownerNameKeys), never from code.
function genericDescriptionFragments(db: SqliteDatabase) {
  const fragments = [...genericTransferPhrases, ...ownerNameKeys(db)].map(normalized).filter(Boolean);
  return [...new Set(fragments)];
}

function headerKey(value: string) {
  return normalized(value).replaceAll(" ", "");
}

function cellText(cell: ExcelJS.Cell) {
  if (cell.value instanceof Date) return cell.value.toISOString();
  return cell.text.trim();
}

function parseMoney(value: string) {
  const cleaned = value.replace(/R\$/gi, "").replace(/\s/g, "");
  // Brazilian grouping: "1.234" is one thousand two hundred thirty-four, never 1.234.
  const groupedThousands = /^[+-]?\d{1,3}(\.\d{3})+$/.test(cleaned);
  const normalizedValue = cleaned.includes(",") ? cleaned.replace(/\./g, "").replace(",", ".") : groupedThousands ? cleaned.replace(/\./g, "") : cleaned;
  const amount = Number(normalizedValue);
  return Number.isFinite(amount) ? Number(amount.toFixed(2)) : null;
}

function parseDate(value: string) {
  const text = value.trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) {
    const parsed = new Date(text);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  const brazilian = text.match(/^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!brazilian) return null;
  const [, day, month, year, hour = "00", minute = "00", second = "00"] = brazilian;
  return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second))).toISOString();
}

function sanitizeCounterparty(value: string) {
  return value
    .replace(/\*{2,3}\.\d{3}\.\d{3}[\/-]\*{2,4}/g, "")
    .replace(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, "")
    .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, "")
    .replace(/^(?:\d[\d.\-/\s]{5,})\s+(?=[A-Za-zÀ-ÿ])/u, "")
    .replace(/\s+/g, " ")
    .trim();
}

function counterpartyFromDescription(description: string) {
  const match = description.match(/^(?:Pix enviado para|Pix recebido de|Pagamento de boleto para)\s+(.+)$/i);
  return match ? sanitizeCounterparty(match[1]) || null : null;
}

function institutionFromDetails(value: string) {
  const lines = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.find((line) => !/^(ag[eê]ncia|conta)\s*:/i.test(line) && !/[\d*]{3}.*[\d*]{2}/.test(line)) ?? null;
}

function findHeader(sheet: ExcelJS.Worksheet, required: string[]) {
  for (let rowNumber = 1; rowNumber <= Math.min(sheet.rowCount, 40); rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    const columns = new Map<string, number>();
    row.eachCell((cell, column) => columns.set(headerKey(cellText(cell)), column));
    if (required.every((name) => columns.has(name))) return { rowNumber, columns };
  }
  return null;
}

function parseMagieDetails(workbook: ExcelJS.Workbook) {
  const entries: Array<{ occurredAt: string; amount: number; counterpartyKey: string; institution: string | null }> = [];
  for (const sheet of workbook.worksheets) {
    const header = findHeader(sheet, ["datadatransacao", "valorr", "tipodetransacao", "pagadorrecebedor", "informacoesadicionais"]);
    if (!header) continue;
    for (let rowNumber = header.rowNumber + 1; rowNumber <= sheet.rowCount; rowNumber += 1) {
      const row = sheet.getRow(rowNumber);
      const type = cellText(row.getCell(header.columns.get("tipodetransacao")!));
      const amount = parseMoney(cellText(row.getCell(header.columns.get("valorr")!)));
      const occurredAt = parseDate(cellText(row.getCell(header.columns.get("datadatransacao")!)));
      const counterparty = sanitizeCounterparty(cellText(row.getCell(header.columns.get("pagadorrecebedor")!)));
      if (!occurredAt || amount == null || amount >= 0 || !/pix|boleto/i.test(type) || !counterparty) continue;
      entries.push({ occurredAt, amount, counterpartyKey: normalized(counterparty), institution: institutionFromDetails(cellText(row.getCell(header.columns.get("informacoesadicionais")!))) });
    }
  }
  return entries;
}

function parseConsolidated(workbook: ExcelJS.Workbook) {
  const details = parseMagieDetails(workbook);
  const rows: MagieRow[] = [];
  for (const sheet of workbook.worksheets) {
    const header = findHeader(sheet, ["datadatransacao", "valorr", "descricao", "banco", "pagopelamagie"]);
    if (!header) continue;
    for (let rowNumber = header.rowNumber + 1; rowNumber <= sheet.rowCount; rowNumber += 1) {
      const row = sheet.getRow(rowNumber);
      const paid = cellText(row.getCell(header.columns.get("pagopelamagie")!));
      const sourceAccount = cellText(row.getCell(header.columns.get("banco")!));
      if (!/✓|sim|yes|true/i.test(paid) || /conta\s+magie/i.test(sourceAccount)) continue;
      const amount = parseMoney(cellText(row.getCell(header.columns.get("valorr")!)));
      const occurredAt = parseDate(cellText(row.getCell(header.columns.get("datadatransacao")!)));
      const description = cellText(row.getCell(header.columns.get("descricao")!)).replace(/\s+/g, " ").trim();
      if (!occurredAt || amount == null || amount === 0 || !description) continue;
      const counterparty = counterpartyFromDescription(description);
      const counterpartyKey = counterparty ? normalized(counterparty) : null;
      const detail = counterpartyKey ? details.find((candidate) =>
        Math.abs(candidate.amount - amount) < .005
        && candidate.counterpartyKey === counterpartyKey
        && Math.abs(Date.parse(candidate.occurredAt) - Date.parse(occurredAt)) <= 120_000) : undefined;
      rows.push({
        sheetName: sheet.name, rowNumber, occurredAt, amount,
        direction: amount < 0 ? "debit" : "credit", description,
        counterparty, counterpartyKey, institution: detail?.institution ?? null,
        sourceAccount: sourceAccount || null,
      });
    }
  }
  return rows;
}

async function parseWorkbook(data: Buffer) {
  if (!data.length) throw validationError("The Magie workbook is empty.");
  if (data.length > MAX_WORKBOOK_BYTES) throw validationError("The Magie workbook cannot exceed 10 MB.");
  const workbook = new ExcelJS.Workbook();
  try { await workbook.xlsx.load(Uint8Array.from(data).buffer); }
  catch { throw validationError("The file is not a readable .xlsx workbook."); }
  const rows = parseConsolidated(workbook);
  if (!rows.length) throw validationError("No Magie-funded rows were found in the consolidated statement sheet.");
  return rows;
}

function accountKey(value: string | null) {
  return normalized(value ?? "").replace(/\b(conta|banco)\b/g, "").replace(/\s+/g, " ").trim();
}

function sameCalendarDay(left: string, right: string) {
  return left.slice(0, 10) === right.slice(0, 10);
}

const SAO_PAULO_OFFSET_MS = 3 * 60 * 60_000;

/** Whether a Magie row and a Pluggy transaction fall on one calendar day.
 * Magie writes local wall-clock time with a Z suffix; Pluggy stores the UTC
 * instant, so after 21:00 local the Pluggy value is already on the next UTC
 * day. Compare the raw days, or the Pluggy value shifted back to local time. */
function sameMagieDay(magie: string, pluggy: string) {
  if (sameCalendarDay(magie, pluggy)) return true;
  const instant = Date.parse(pluggy);
  return Number.isFinite(instant) && sameCalendarDay(magie, new Date(instant - SAO_PAULO_OFFSET_MS).toISOString());
}

function candidateRows(db: SqliteDatabase, row: MagieRow, genericFragments: readonly string[]) {
  const amount = Math.abs(row.amount);
  const candidates = db.prepare(`
    SELECT ct.id, ct.transaction_date AS date,
      COALESCE(ct.description, ct.description_raw, 'Transaction') AS description,
      ABS(ct.amount) AS amount, ct.account_name AS account, ct.operation_type AS operationType
    FROM classified_transactions ct
    WHERE ct.account_type = 'BANK'
      AND ABS(ABS(ct.amount) - @amount) < 0.005
      AND date(ct.transaction_date) BETWEEN date(@date, '-1 day') AND date(@date, '+1 day')
      AND ((@direction = 'debit' AND (ct.transaction_type = 'DEBIT' OR ct.amount < 0))
        OR (@direction = 'credit' AND (ct.transaction_type = 'CREDIT' OR ct.amount > 0)))
  `).all({ amount, date: row.occurredAt.slice(0, 10), direction: row.direction }) as CandidateRow[];
  const sourceKey = accountKey(row.sourceAccount);
  return candidates.flatMap((candidate): EnrichmentCandidate[] => {
    const candidateAccount = accountKey(candidate.account);
    if (sourceKey && candidateAccount && !candidateAccount.includes(sourceKey) && !sourceKey.includes(candidateAccount)) return [];
    const parsedTimes = [Date.parse(row.occurredAt), Date.parse(candidate.date)];
    const rawTimeDifference = parsedTimes.every(Number.isFinite) ? Math.abs(parsedTimes[0] - parsedTimes[1]) / 60_000 : null;
    // Magie's consolidated export writes local São Paulo wall-clock values with a
    // UTC suffix, while Pluggy stores the corresponding instant in UTC.
    const timeDifferenceMinutes = rawTimeDifference == null ? null : Math.min(rawTimeDifference, Math.abs(rawTimeDifference - 180));
    let score = sameMagieDay(row.occurredAt, candidate.date) ? 45 : 10;
    if (timeDifferenceMinutes != null && timeDifferenceMinutes <= 5) score += 35;
    else if (timeDifferenceMinutes != null && timeDifferenceMinutes <= 180) score += 20;
    if (sourceKey && candidateAccount) score += 10;
    const descriptionKey = normalized(candidate.description);
    if (genericFragments.some((fragment) => descriptionKey.includes(fragment))) score += 8;
    if (row.counterpartyKey && descriptionKey.includes(row.counterpartyKey)) score += 12;
    if (/pix/i.test(row.description) && /pix/i.test(candidate.operationType ?? candidate.description)) score += 5;
    return [{ id: candidate.id, date: candidate.date, description: candidate.description, account: candidate.account,
      amount: Number(candidate.amount.toFixed(2)), score, timeDifferenceMinutes: timeDifferenceMinutes == null ? null : Number(timeDifferenceMinutes.toFixed(1)) }];
  }).sort((left, right) => right.score - left.score || (left.timeDifferenceMinutes ?? Infinity) - (right.timeDifferenceMinutes ?? Infinity));
}

function suggestedCategory(db: SqliteDatabase, counterpartyKey: string | null, transactionId: string | null) {
  if (!counterpartyKey) return null;
  const row = db.prepare(`
    SELECT overrides.category_name AS category, COUNT(*) AS uses, MAX(overrides.updated_at) AS latest
    FROM transaction_enrichments current
    JOIN enrichment_rows source ON source.id = current.enrichment_row_id
    JOIN transaction_overrides overrides ON overrides.transaction_id = current.transaction_id
    WHERE source.counterparty_key = @key AND current.transaction_id <> COALESCE(@transactionId, '')
      AND overrides.category_name IS NOT NULL
    GROUP BY overrides.category_name ORDER BY uses DESC, latest DESC LIMIT 1
  `).get({ key: counterpartyKey, transactionId }) as { category: string } | undefined;
  return row?.category ?? null;
}

function matchRow(db: SqliteDatabase, row: MagieRow, claimed: Set<string>, genericFragments: readonly string[]): EnrichmentPreviewRow {
  const candidates = candidateRows(db, row, genericFragments).filter((candidate) => !claimed.has(candidate.id));
  const top = candidates[0];
  if (!top) return { ...row, status: "unmatched", transactionId: null, confidence: 0, matchReason: "No transaction with the same amount, direction, date window, and source account", suggestedCategory: null, candidates: [] };
  const second = candidates[1];
  const sameDay = sameMagieDay(row.occurredAt, top.date);
  const exactTime = top.timeDifferenceMinutes != null && top.timeDifferenceMinutes <= 5;
  const clearlyClosest = exactTime && (!second || second.timeDifferenceMinutes == null || second.timeDifferenceMinutes - top.timeDifferenceMinutes! >= 5);
  const uniqueSameDay = sameDay && candidates.filter((candidate) => sameMagieDay(row.occurredAt, candidate.date)).length === 1;
  if (clearlyClosest || uniqueSameDay) {
    claimed.add(top.id);
    const confidence = clearlyClosest ? .99 : .92;
    return { ...row, status: "matched", transactionId: top.id, confidence,
      matchReason: clearlyClosest ? "Exact amount, direction, account, and timestamp" : "Unique same-day amount, direction, and account match",
      suggestedCategory: suggestedCategory(db, row.counterpartyKey, top.id), candidates: [top] };
  }
  return { ...row, status: "review", transactionId: null, confidence: Math.min(.89, top.score / 100),
    matchReason: "Multiple plausible transactions require review", suggestedCategory: null, candidates: candidates.slice(0, 5) };
}

export async function previewMagieWorkbook(db: SqliteDatabase, data: Buffer, fileName: string): Promise<EnrichmentPreview> {
  if (!/\.xlsx$/i.test(fileName)) throw validationError("Magie enrichment requires an .xlsx file.");
  const parsed = await parseWorkbook(data);
  const claimed = new Set<string>();
  const genericFragments = genericDescriptionFragments(db);
  const rows = parsed.map((row) => matchRow(db, row, claimed, genericFragments));
  return {
    source: "magie", fileName, rowCount: rows.length,
    matchedCount: rows.filter((row) => row.status === "matched").length,
    reviewCount: rows.filter((row) => row.status === "review").length,
    unmatchedCount: rows.filter((row) => row.status === "unmatched").length,
    rows,
  };
}

function upsertCurrent(db: SqliteDatabase, rowId: string) {
  db.prepare(`
    INSERT INTO transaction_enrichments
      (transaction_id, enrichment_row_id, source, enriched_description, counterparty, institution, confidence, suggested_category, updated_at)
    SELECT transaction_id, id, 'magie', enriched_description, counterparty, institution, confidence, suggested_category, datetime('now')
    FROM enrichment_rows WHERE id=? AND status='matched' AND transaction_id IS NOT NULL
    ON CONFLICT(transaction_id) DO UPDATE SET
      enrichment_row_id=excluded.enrichment_row_id, source=excluded.source,
      enriched_description=excluded.enriched_description, counterparty=excluded.counterparty,
      institution=excluded.institution, confidence=excluded.confidence,
      suggested_category=COALESCE(excluded.suggested_category, transaction_enrichments.suggested_category), updated_at=excluded.updated_at
    WHERE excluded.confidence >= transaction_enrichments.confidence
  `).run(rowId);
}

function importSummary(db: SqliteDatabase, id: string) {
  return db.prepare(`
    SELECT i.id, i.source, i.file_name AS fileName, i.row_count AS rowCount,
      COUNT(CASE WHEN r.status='matched' THEN 1 END) AS matchedCount,
      COUNT(CASE WHEN r.status='review' THEN 1 END) AS reviewCount,
      COUNT(CASE WHEN r.status='unmatched' THEN 1 END) AS unmatchedCount,
      COUNT(CASE WHEN r.status='dismissed' THEN 1 END) AS dismissedCount,
      i.imported_at AS importedAt
    FROM enrichment_imports i LEFT JOIN enrichment_rows r ON r.import_id=i.id
    WHERE i.id=? GROUP BY i.id
  `).get(id) as Record<string, unknown> | undefined;
}

export async function importMagieWorkbook(db: SqliteDatabase, data: Buffer, fileName: string) {
  const preview = await previewMagieWorkbook(db, data, fileName);
  const fileHash = createHash("sha256").update(data).digest("hex");
  const existing = db.prepare("SELECT id FROM enrichment_imports WHERE source='magie' AND file_hash=?").get(fileHash) as { id: string } | undefined;
  if (existing) return { ...importSummary(db, existing.id), duplicate: true };
  const importId = randomUUID();
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(`INSERT INTO enrichment_imports
      (id,source,file_name,file_hash,row_count,matched_count,review_count,unmatched_count,imported_at)
      VALUES (?, 'magie', ?, ?, ?, ?, ?, ?, ?)`)
      .run(importId, fileName, fileHash, preview.rowCount, preview.matchedCount, preview.reviewCount, preview.unmatchedCount, now);
    const insert = db.prepare(`INSERT INTO enrichment_rows
      (id,import_id,sheet_name,row_number,occurred_at,amount,direction,enriched_description,counterparty,counterparty_key,
       institution,source_account,status,transaction_id,confidence,match_reason,candidate_ids_json,suggested_category,sanitized_row_json,created_at,updated_at)
      VALUES (@id,@importId,@sheetName,@rowNumber,@occurredAt,@amount,@direction,@description,@counterparty,@counterpartyKey,
       @institution,@sourceAccount,@status,@transactionId,@confidence,@matchReason,@candidateIds,@suggestedCategory,@sanitized,@now,@now)`);
    for (const row of preview.rows) {
      const id = randomUUID();
      insert.run({ ...row, id, importId, candidateIds: JSON.stringify(row.candidates.map((candidate) => candidate.id)),
        sanitized: JSON.stringify({ date: row.occurredAt, amount: row.amount, description: row.description, sourceAccount: row.sourceAccount, institution: row.institution }), now });
      if (row.status === "matched") upsertCurrent(db, id);
    }
  })();
  return { ...importSummary(db, importId), duplicate: false };
}

export function listEnrichmentImports(db: SqliteDatabase) {
  return db.prepare(`SELECT i.id, i.source, i.file_name AS fileName, i.row_count AS rowCount,
    COUNT(CASE WHEN r.status='matched' THEN 1 END) AS matchedCount,
    COUNT(CASE WHEN r.status='review' THEN 1 END) AS reviewCount,
    COUNT(CASE WHEN r.status='unmatched' THEN 1 END) AS unmatchedCount,
    COUNT(CASE WHEN r.status='dismissed' THEN 1 END) AS dismissedCount,
    i.imported_at AS importedAt
    FROM enrichment_imports i LEFT JOIN enrichment_rows r ON r.import_id=i.id
    GROUP BY i.id ORDER BY i.imported_at DESC`).all();
}

export function listEnrichmentRows(db: SqliteDatabase, filters: { importId?: string; status?: MatchStatus; limit?: number } = {}) {
  const limit = Math.min(500, Math.max(1, filters.limit ?? 100));
  const rows = db.prepare(`
    SELECT r.id, r.import_id AS importId, i.file_name AS fileName, r.sheet_name AS sheetName, r.row_number AS rowNumber,
      r.occurred_at AS occurredAt, r.amount, r.direction, r.enriched_description AS description,
      r.counterparty, r.institution, r.source_account AS sourceAccount, r.status, r.transaction_id AS transactionId,
      r.confidence, r.match_reason AS matchReason, r.candidate_ids_json AS candidateIdsJson,
      r.suggested_category AS suggestedCategory
    FROM enrichment_rows r JOIN enrichment_imports i ON i.id=r.import_id
    WHERE (@importId IS NULL OR r.import_id=@importId) AND (@status IS NULL OR r.status=@status)
    ORDER BY r.occurred_at DESC, r.row_number DESC LIMIT @limit
  `).all({ importId: filters.importId ?? null, status: filters.status ?? null, limit }) as Array<Record<string, unknown>>;
  const transaction = db.prepare(`SELECT id, transaction_date AS date, COALESCE(description,description_raw,'Transaction') AS description,
    ABS(amount) AS amount, account_name AS account FROM classified_transactions WHERE id=?`);
  return rows.map(({ candidateIdsJson, ...row }) => ({ ...row,
    candidates: (JSON.parse(String(candidateIdsJson)) as string[]).flatMap((id) => {
      const found = transaction.get(id) as Record<string, unknown> | undefined;
      return found ? [found] : [];
    }) }));
}

function requireEnrichmentRow(db: SqliteDatabase, id: string) {
  const row = db.prepare("SELECT * FROM enrichment_rows WHERE id=?").get(id) as Record<string, unknown> | undefined;
  if (!row) throw new SaldoError("NOT_FOUND", `Enrichment row not found: ${id}`);
  return row;
}

export function resolveEnrichmentRow(db: SqliteDatabase, id: string, transactionId: string) {
  const row = requireEnrichmentRow(db, id);
  if (row.status === "dismissed") throw validationError("A dismissed enrichment row cannot be resolved.");
  const transaction = db.prepare(`SELECT id, transaction_date AS date, amount, transaction_type AS type, account_type AS accountType
    FROM classified_transactions WHERE id=?`).get(transactionId) as { id: string; date: string; amount: number; type: string | null; accountType: string } | undefined;
  if (!transaction) throw new SaldoError("NOT_FOUND", `Transaction not found: ${transactionId}`);
  if (transaction.accountType !== "BANK" || Math.abs(Math.abs(transaction.amount) - Math.abs(Number(row.amount))) >= .005
    || Math.abs(Date.parse(transaction.date) - Date.parse(String(row.occurred_at))) > 3 * 86_400_000) {
    throw validationError("The selected transaction is incompatible with the enrichment amount, account type, or date window.");
  }
  const isDebit = transaction.type === "DEBIT" || transaction.amount < 0, isCredit = transaction.type === "CREDIT" || transaction.amount > 0;
  if (row.direction === "debit" ? !isDebit : !isCredit) {
    throw validationError("The selected transaction goes in the opposite direction to the enrichment row.");
  }
  const claimedBy = db.prepare("SELECT id FROM enrichment_rows WHERE transaction_id=? AND status='matched' AND id<>?").get(transactionId, id);
  if (claimedBy) throw new SaldoError("CONFLICT", "The selected transaction is already matched to another enrichment row.");
  db.transaction(() => {
    const previous = db.prepare("SELECT transaction_id AS id FROM transaction_enrichments WHERE enrichment_row_id=? AND transaction_id<>?").all(id, transactionId) as Array<{ id: string }>;
    db.prepare("DELETE FROM transaction_enrichments WHERE enrichment_row_id=? AND transaction_id<>?").run(id, transactionId);
    db.prepare(`UPDATE enrichment_rows SET status='matched', transaction_id=?, confidence=1,
      match_reason='Manually confirmed', suggested_category=?, updated_at=datetime('now') WHERE id=?`)
      .run(transactionId, suggestedCategory(db, String(row.counterparty_key ?? "") || null, transactionId), id);
    upsertCurrent(db, id);
    for (const old of previous) {
      const replacement = db.prepare(`SELECT id FROM enrichment_rows WHERE transaction_id=? AND status='matched'
        ORDER BY confidence DESC, updated_at DESC LIMIT 1`).get(old.id) as { id: string } | undefined;
      if (replacement) upsertCurrent(db, replacement.id);
    }
  })();
  return listEnrichmentRows(db, { importId: String(row.import_id), limit: 500 }).find((item) => (item as Record<string, unknown>).id === id)!;
}

export function dismissEnrichmentRow(db: SqliteDatabase, id: string) {
  const row = requireEnrichmentRow(db, id);
  db.transaction(() => {
    db.prepare("DELETE FROM transaction_enrichments WHERE enrichment_row_id=?").run(id);
    db.prepare("UPDATE enrichment_rows SET status='dismissed', transaction_id=NULL, confidence=0, match_reason='Dismissed by user', updated_at=datetime('now') WHERE id=?").run(id);
  })();
  return { ok: true, id, importId: row.import_id };
}

export function removeEnrichmentImport(db: SqliteDatabase, id: string) {
  if (!importSummary(db, id)) throw new SaldoError("NOT_FOUND", `Enrichment import not found: ${id}`);
  const affected = db.prepare(`SELECT current.transaction_id AS id FROM transaction_enrichments current
    JOIN enrichment_rows row ON row.id=current.enrichment_row_id WHERE row.import_id=?`).all(id) as Array<{ id: string }>;
  db.transaction(() => {
    db.prepare("DELETE FROM enrichment_imports WHERE id=?").run(id);
    for (const transaction of affected) {
      const replacement = db.prepare(`SELECT id FROM enrichment_rows WHERE transaction_id=? AND status='matched'
        ORDER BY confidence DESC, updated_at DESC LIMIT 1`).get(transaction.id) as { id: string } | undefined;
      if (replacement) upsertCurrent(db, replacement.id);
    }
  })();
  return { deleted: true, id, restoredTransactions: affected.length };
}
