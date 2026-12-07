/**
 * The one tool through which the model can touch the ledger: it drafts a change batch of category corrections, and
 * that is all. A draft changes no effective data (categories it declares are created, and rules it carries added, only
 * when it is applied), and applying, undoing or discarding one is done by the person in the app, through routes no
 * tool reaches. The model reads text from bank records, which anyone who can send the person money can write, so what
 * a draft may hold is kept to what categorizing needs: per transaction a category, a classification and whether it
 * counts as spending; rules that give future transactions with a description already in the ledger a category or a
 * classification; and the new categories those use, each declared once and none that nothing uses. No note, no
 * clearing an override, no batch ID, no deleting a rule, and no other key: the schema is strict and the handler passes
 * on only the fields it names.
 */
import { z } from "zod";
import { normalizeCategoryName, sameCategoryName } from "@saldo/core/categories";
import { CLASSIFICATIONS, createChangeBatch, type ChangeBatch } from "@saldo/core/changes";
import type { SqliteDatabase } from "@saldo/core/database";
import { validationError } from "@saldo/core/errors";
import { ACCOUNT_TYPES } from "@saldo/core/local-rules";

export const PROPOSAL_TOOL = "propose_corrections";
/** Transactions one proposal may change: enough to sort out a month, few enough for a person to read before applying. */
export const MAX_PROPOSAL_CHANGES = 100;
export const MAX_PROPOSAL_CATEGORIES = 10;
/** Rules one proposal may add: one per payee or merchant the person explained. */
export const MAX_PROPOSAL_RULES = 20;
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
const rule = z.object({
  description: z.string().trim().min(1).max(200).describe("a transaction's importedDescription exactly, as transaction_search gives it; at least one transaction must have it"),
  category: category.optional().describe("an existing category from category_list, or one declared in createCategories"),
  classification: z.enum(CLASSIFICATIONS).optional(),
  accountType: z.enum(ACCOUNT_TYPES).optional().describe("only transactions of this account type"),
  direction: z.enum(["debit", "credit"]).optional().describe("only money going out (debit) or coming in (credit)"),
  rail: z.string().trim().min(1).max(20).regex(/^[A-Za-z_]+$/, "A rail is a word such as PIX, TED or BOLETO.").optional().describe("only this payment rail, such as PIX"),
}).strict().refine((value) => value.category !== undefined || value.classification !== undefined, "Each rule sets a category, a classification, or both.");
const input = z.object({
  title: z.string().trim().min(1).max(120).describe("a short title the person sees, such as \"Categorize October's uncategorized spending\""),
  createCategories: z.array(category).max(MAX_PROPOSAL_CATEGORIES).optional().describe("new categories the changes and rules use; prefer existing ones"),
  changes: z.array(change).max(MAX_PROPOSAL_CHANGES).optional().describe("corrections to existing transactions"),
  rules: z.array(rule).max(MAX_PROPOSAL_RULES).optional().describe("rules for transactions that recur: each gives every transaction with this description, those already in the ledger and future ones, the category or classification, unless the transaction has its own"),
}).strict();

type Effective = { category?: unknown; classification?: unknown; excludeFromSpending?: unknown };
const decision = (value: unknown) => {
  const { category, classification, excludeFromSpending } = (value ?? {}) as Effective;
  return { category, classification, excludeFromSpending };
};

/** What the model gets back: the draft's ID; per item, the transaction and its effective before and after; and per
 * rule, how many transactions it matches now and how many of those applying would change through it. The bridge
 * sanitizes and caps it like any result. */
function summary(batch: ChangeBatch) {
  return {
    proposal: { id: batch.id, title: batch.title, status: batch.status, changes: batch.items.length, rules: batch.rules.length, createCategories: batch.pendingCategories },
    note: batch.rules.length
      ? "This is a draft. Nothing has changed: the person sees the proposal in Saldo and decides whether to apply it. If they apply it, its rules also apply to future transactions with the same description."
      : "This is a draft. Nothing has changed: the person sees the proposal in Saldo and decides whether to apply it.",
    items: batch.items.map((item) => ({ transactionId: item.transactionId, date: item.preview.date, description: item.preview.description, amount: item.preview.amount,
      currency: item.preview.currency, before: decision(item.preview.before), after: decision(item.preview.after) })),
    rules: batch.rules.map(({ description, category, classification, accountType, direction, rail, preview }) => ({
      description, category, classification, accountType, direction, rail,
      matchesNow: preview?.count ?? 0, wouldChange: preview?.changes ?? 0, keepTheirOwn: preview?.own ?? 0, setByThisProposal: preview?.proposal ?? 0 })),
  };
}

/** The drafting tool as the bridge offers it. It is not a registry capability, so no `saldo mcp` server lists it. */
export const proposalTool = {
  name: PROPOSAL_TOOL, title: "Propose corrections", input,
  description: "Propose category corrections for the person to review. It only drafts: nothing in the ledger changes until the person presses Apply on the proposal in Saldo, and no tool can apply, undo or discard it. "
    + `Each change names a transactionId and sets category, classification or excludeFromSpending. At most ${MAX_PROPOSAL_CHANGES} changes per proposal. `
    + `A rule names a description that transactions already have and sets a category, a classification or both for every transaction with it, now and in the future; at most ${MAX_PROPOSAL_RULES} rules. A proposal has at least one change or rule.`,
};

/** Drafts one proposal on a writable connection, recorded as the advisor's. Returns the new batch's ID, for the app,
 * apart from what goes back to the model. */
export function draftProposal(db: SqliteDatabase, args: z.infer<typeof input>): { batchId: string; result: ReturnType<typeof summary> } {
  // A new category is declared only for the changes that use it, once: applying creates every declared category, so
  // one no change uses would be created for nothing. Names are matched as the ledger matches a change to a declared one
  // (SQLite's NOCASE, which folds only A to Z, so "Água" and "água" are two).
  const proposed = args.changes ?? [], remembered = args.rules ?? [];
  if (!proposed.length && !remembered.length) throw validationError("A proposal needs at least one change or one rule.");
  const same = sameCategoryName(db), declared = (args.createCategories ?? []).map(normalizeCategoryName);
  const used = [...proposed, ...remembered].flatMap((item) => item.category === undefined ? [] : [normalizeCategoryName(item.category)]);
  if (declared.some((name, index) => declared.slice(0, index).some((other) => same(other, name)))) throw validationError("Declare each new category once.");
  const unused = (args.createCategories ?? []).filter((_name, index) => !used.some((name) => same(name, declared[index])));
  if (unused.length) throw validationError(`Declare only the new categories the changes and rules use. Nothing uses: ${unused.join(", ")}.`);
  // Rebuilt field by field: a key that is present counts as a change even with no value, so only the set fields pass.
  const changes = proposed.map((item) => ({ transactionId: item.transactionId,
    ...(item.category === undefined ? {} : { category: item.category }),
    ...(item.classification === undefined ? {} : { classification: item.classification }),
    ...(item.excludeFromSpending === undefined ? {} : { excludeFromSpending: item.excludeFromSpending }) }));
  const rules = remembered.map((item) => ({ description: item.description,
    ...(item.category === undefined ? {} : { category: item.category }),
    ...(item.classification === undefined ? {} : { classification: item.classification }),
    ...(item.accountType === undefined ? {} : { accountType: item.accountType }),
    ...(item.direction === undefined ? {} : { direction: item.direction }),
    ...(item.rail === undefined ? {} : { rail: item.rail }) }));
  // A rule must match a transaction the ledger already holds, so the model cannot plant one for text never seen.
  const batch = createChangeBatch(db, { title: args.title, source: "advisor", changes, ...(rules.length ? { rules, rulesMustMatch: true } : {}),
    ...(args.createCategories?.length ? { createCategories: args.createCategories } : {}) });
  return { batchId: batch.id, result: summary(batch) };
}
