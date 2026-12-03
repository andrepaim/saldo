/**
 * The one tool through which the model can touch the ledger: it drafts a change batch of category corrections, and
 * that is all. A draft changes no effective data (categories it declares are created only when it is applied), and
 * applying, undoing or discarding one is done by the person in the app, through routes no tool reaches. The model
 * reads text from bank records, which anyone who can send the person money can write, so what a draft may hold is
 * kept to what categorizing needs: per transaction a category, a classification and whether it counts as spending,
 * plus the new categories those use, each declared once and none that no change uses. No note, no clearing an
 * override, no batch ID, and no other key: the schema is strict and the handler passes on only the fields it names.
 */
import { z } from "zod";
import { normalizeCategoryName } from "@saldo/core/categories";
import { CLASSIFICATIONS, createChangeBatch, type ChangeBatch } from "@saldo/core/changes";
import type { SqliteDatabase } from "@saldo/core/database";
import { validationError } from "@saldo/core/errors";

export const PROPOSAL_TOOL = "propose_corrections";
/** Transactions one proposal may change: enough to sort out a month, few enough for a person to read before applying. */
export const MAX_PROPOSAL_CHANGES = 100;
export const MAX_PROPOSAL_CATEGORIES = 10;
/** Proposals one question may draft; the instructions ask for one. */
export const MAX_PROPOSALS_PER_TURN = 3;

// A placeholder such as [PERSON] is never a category. Chat sends no placeholders, but bank text or the model may still
// produce one, and a category named after it would mean nothing to the person.
const PLACEHOLDER = /\[[A-Z_]+\]/;
const category = z.string().trim().min(1).max(80).refine((value) => !PLACEHOLDER.test(value), "A category cannot contain a placeholder in square brackets.");
const change = z.object({
  transactionId: z.string().trim().min(1).max(200).describe("the transaction's id, as a search result gives it"),
  category: category.optional().describe("an existing category from category_list, or one declared in createCategories"),
  classification: z.enum(CLASSIFICATIONS).optional(),
  excludeFromSpending: z.boolean().optional().describe("true to leave the transaction out of spending totals"),
}).strict().refine((value) => value.category !== undefined || value.classification !== undefined || value.excludeFromSpending !== undefined,
  "Each change sets at least one of category, classification and excludeFromSpending.");
const input = z.object({
  title: z.string().trim().min(1).max(120).describe("a short title the person sees, such as \"Categorize October's uncategorized spending\""),
  createCategories: z.array(category).max(MAX_PROPOSAL_CATEGORIES).optional().describe("new categories the changes use; prefer existing ones"),
  changes: z.array(change).min(1).max(MAX_PROPOSAL_CHANGES),
}).strict();

type Effective = { category?: unknown; classification?: unknown; excludeFromSpending?: unknown };
const decision = (value: unknown) => {
  const { category, classification, excludeFromSpending } = (value ?? {}) as Effective;
  return { category, classification, excludeFromSpending };
};

/** What the model gets back: the draft's ID and, per item, the transaction and its effective before and after. The
 * bridge sanitizes and caps it like any result. */
function summary(batch: ChangeBatch) {
  return {
    proposal: { id: batch.id, title: batch.title, status: batch.status, changes: batch.items.length, createCategories: batch.pendingCategories },
    note: "This is a draft. Nothing has changed: the person sees the proposal in Saldo and decides whether to apply it.",
    items: batch.items.map((item) => ({ transactionId: item.transactionId, date: item.preview.date, description: item.preview.description, amount: item.preview.amount,
      currency: item.preview.currency, before: decision(item.preview.before), after: decision(item.preview.after) })),
  };
}

/** The drafting tool as the bridge offers it. It is not a registry capability, so no `saldo mcp` server lists it. */
export const proposalTool = {
  name: PROPOSAL_TOOL, title: "Propose corrections", input,
  description: "Propose category corrections for the person to review. It only drafts: nothing in the ledger changes until the person presses Apply on the proposal in Saldo, and no tool can apply, undo or discard it. "
    + `Each change names a transactionId and sets category, classification or excludeFromSpending. At most ${MAX_PROPOSAL_CHANGES} changes per proposal.`,
};

/** Drafts one proposal on a writable connection, recorded as the advisor's. Returns the new batch's ID, for the app,
 * apart from what goes back to the model. */
export function draftProposal(db: SqliteDatabase, args: z.infer<typeof input>): { batchId: string; result: ReturnType<typeof summary> } {
  // A new category is declared only for the changes that use it, once: applying creates every declared category, so
  // one no change uses would be created for nothing. Names are matched as the ledger matches a change to a declared one.
  const key = (name: string) => normalizeCategoryName(name).toLocaleLowerCase();
  const declared = (args.createCategories ?? []).map(key), used = new Set(args.changes.flatMap((item) => item.category === undefined ? [] : [key(item.category)]));
  if (new Set(declared).size !== declared.length) throw validationError("Declare each new category once.");
  const unused = (args.createCategories ?? []).filter((name) => !used.has(key(name)));
  if (unused.length) throw validationError(`Declare only the new categories the changes use. No change uses: ${unused.join(", ")}.`);
  // Rebuilt field by field: a key that is present counts as a change even with no value, so only the set fields pass.
  const changes = args.changes.map((item) => ({ transactionId: item.transactionId,
    ...(item.category === undefined ? {} : { category: item.category }),
    ...(item.classification === undefined ? {} : { classification: item.classification }),
    ...(item.excludeFromSpending === undefined ? {} : { excludeFromSpending: item.excludeFromSpending }) }));
  const batch = createChangeBatch(db, { title: args.title, source: "advisor", changes, ...(args.createCategories?.length ? { createCategories: args.createCategories } : {}) });
  return { batchId: batch.id, result: summary(batch) };
}
