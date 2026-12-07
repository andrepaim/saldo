import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { countsAsSpendingSql, getOverview } from "../src/analytics.js";
import { createCategory, deleteCategory, findCategory } from "../src/categories.js";
import { applyChangeBatch, applySingleChange, type ChangeBatchInput, createChangeBatch, createReattachmentBatch, discardChangeBatch, getChangeBatch, listChangeBatches, undoChangeBatch } from "../src/changes.js";
import { openDatabase } from "../src/database.js";
import { runLocalDoctor } from "../src/doctor.js";
import { SaldoError } from "../src/errors.js";
import { addLocalRule, deleteLocalRule, listLocalRules } from "../src/local-rules.js";
import { detachOverlays } from "../src/overlays.js";
import { listReattachmentCandidates, recordReattachmentCandidates, type RemovedTransaction } from "../src/reattachment.js";

// Invented descriptions only. The rows reuse the date and amounts of changes.test.ts's fixture.
const CLEANER = "PIX ENVIADO INVENTED CLEANER";
const insert = (db: Database.Database, id: string, description: string, fields: { account?: string; category?: string; amount?: number; rail?: string | null } = {}) =>
  db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, operation_type, status, raw_json, synced_at)
    VALUES (?, ?, '2026-08-01', ?, ?, ?, 'DEBIT', ?, 'POSTED', '{}', '2026-08-01T00:00:00Z')`)
    .run(id, fields.account ?? "bank", description, fields.amount ?? -25, fields.category ?? "Food", fields.rail === undefined ? "PIX" : fields.rail);

function fixture(db: Database.Database) {
  db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-01T00:00:00Z')").run();
  db.prepare("INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('bank', 'item', 'BANK', 'Checking', '{}', '2026-08-01T00:00:00Z'), ('card', 'item', 'CREDIT', 'Card', '{}', '2026-08-01T00:00:00Z')").run();
  insert(db, "c1", CLEANER);
  insert(db, "c2", "  pix enviado invented cleaner ");
  insert(db, "c3", CLEANER);
  insert(db, "c4", CLEANER, { amount: -40 });
  insert(db, "taxi", "Taxi", { category: "Transport", amount: -40, rail: null });
  for (const name of ["Food", "Transport", "Health"]) createCategory(db, name, "imported");
}

const shown = (db: Database.Database, id: string) => db.prepare("SELECT effective_category AS category, classification FROM classified_transactions WHERE id = ?").get(id) as { category: string; classification: string };
// The same, with whether it is left out of spending, by analytics' own predicate.
const shownAll = (db: Database.Database, id: string) => {
  const row = db.prepare(`SELECT effective_category AS category, classification, ${countsAsSpendingSql()} AS counts FROM classified_transactions WHERE id = ?`).get(id) as { category: string; classification: string; counts: number };
  return { category: row.category, classification: row.classification, excludedFromSpending: !row.counts };
};
const spendingOn = (db: Database.Database, day: string) => getOverview(db, { from: day, to: day }).totals.spending;
const conflict = (pattern: RegExp) => (error: unknown) => error instanceof SaldoError && error.code === "CONFLICT" && pattern.test(error.message);

describe("rules in a change batch", () => {
  let db: Database.Database;
  beforeEach(() => { db = openDatabase(":memory:"); fixture(db); });
  afterEach(() => db.close());

  it("drafts rules without adding any, and previews each one's matches by the view's own predicate", () => {
    const draft = createChangeBatch(db, { title: "Remember the cleaner", source: "advisor", changes: [], rules: [{ description: ` ${CLEANER} `, category: "health" }] });
    assert.deepEqual(listLocalRules(db), []);
    assert.equal(shown(db, "c1").category, "Food");
    assert.equal(draft.items.length, 0);
    assert.equal(draft.rules.length, 1);
    const [rule] = draft.rules;
    assert.deepEqual({ ...rule, preview: undefined }, { description: CLEANER, descriptionKey: CLEANER.toLowerCase(), accountType: null, direction: null, rail: null,
      category: "Health", classification: null, preview: undefined });
    // The trimmed, lower-cased spelling matches too, as it does in the view; the taxi does not.
    assert.deepEqual(rule.preview, { count: 4, changes: 4, own: 0, proposal: 0, conflict: null, sample: ["c1", "c2", "c3", "c4"].map((id) => ({
      id, date: "2026-08-01", description: id === "c2" ? "  pix enviado invented cleaner " : CLEANER, amount: id === "c4" ? 40 : 25, currency: "BRL",
      category: "Food", classification: "expense", excludedFromSpending: false, after: { category: "Health", classification: "expense", excludedFromSpending: false }, outcome: "change", fields: { category: "change" } })) });
    assert.deepEqual(listChangeBatches(db).map((row) => [(row as { changeCount: number }).changeCount, (row as { ruleCount: number }).ruleCount]), [[0, 1]]);
  });

  it("applies the rules with the changes, so a transaction that arrives later takes the category too, and undo removes exactly them", () => {
    const draft = createChangeBatch(db, { title: "Cleaner", source: "advisor", createCategories: ["Home help"],
      changes: [{ transactionId: "c1", category: "Home help" }], rules: [{ description: CLEANER, category: "Home help" }] });
    const before = addLocalRule(db, { description: "Taxi", category: "Transport" });
    const applied = applyChangeBatch(db, draft.id, { revision: draft.revision! });
    assert.equal(applied.rules.length, 1);
    const ruleId = applied.rules[0].ruleId!;
    assert.ok(ruleId > before.id);
    assert.equal(applied.rules[0].createdAt, applied.appliedAt);
    assert.equal(applied.rules[0].preview, undefined);
    assert.deepEqual(listLocalRules(db).map((rule) => [rule.id, rule.descriptionKey, rule.category]), [[before.id, "taxi", "Transport"], [ruleId, CLEANER.toLowerCase(), "Home help"]]);
    for (const id of ["c1", "c2", "c3", "c4"]) assert.equal(shown(db, id).category, "Home help", id);
    insert(db, "c5", CLEANER);
    assert.equal(shown(db, "c5").category, "Home help");

    const undone = undoChangeBatch(db, draft.id);
    assert.equal(undone.rules[0].undo, "removed");
    assert.deepEqual(listLocalRules(db).map((rule) => rule.id), [before.id]);
    for (const id of ["c1", "c2", "c5"]) assert.equal(shown(db, id).category, "Food", id);
    assert.equal(findCategory(db, "Home help"), undefined);
  });

  it("leaves a rule undo finds changed or deleted, says so, and keeps a category such a rule still uses", () => {
    const draft = createChangeBatch(db, { title: "Two rules", source: "advisor", createCategories: ["Home help"], changes: [],
      rules: [{ description: CLEANER, category: "Home help" }, { description: "Taxi", classification: "other" }] });
    const [cleaner, taxi] = applyChangeBatch(db, draft.id, { revision: draft.revision! }).rules;
    db.prepare("UPDATE local_rules SET classification = 'expense' WHERE id = ?").run(cleaner.ruleId);
    deleteLocalRule(db, taxi.ruleId!);
    const undone = undoChangeBatch(db, draft.id);
    assert.equal(undone.status, "undone");
    assert.deepEqual(undone.rules.map((rule) => rule.undo), ["changed", "deleted"]);
    assert.deepEqual(listLocalRules(db).map((rule) => [rule.id, rule.category, rule.classification]), [[cleaner.ruleId, "Home help", "expense"]]);
    assert.equal(findCategory(db, "Home help")?.name, "Home help");
    assert.deepEqual([undone.keptCategories, undone.keptByName], [["Home help"], false]);
  });

  it("discarding a draft leaves the rules out", () => {
    const draft = createChangeBatch(db, { title: "Cleaner", source: "advisor", changes: [], rules: [{ description: CLEANER, category: "Health" }] });
    assert.equal(discardChangeBatch(db, draft.id).rules.length, 1);
    assert.deepEqual(listLocalRules(db), []);
    assert.equal(shown(db, "c1").category, "Food");
    assert.throws(() => applyChangeBatch(db, draft.id), /Only draft batches/);
  });

  it("counts what will change truthfully: a transaction's own choice, and the draft's own change to it, win over the rule", () => {
    applySingleChange(db, "c2", { category: "Transport" }, "dashboard");
    // c3 only changes whether it counts as spending, so the rule still decides its category.
    const draft = createChangeBatch(db, { title: "Cleaner", source: "advisor",
      changes: [{ transactionId: "c1", category: "Health" }, { transactionId: "c3", excludeFromSpending: true }], rules: [{ description: CLEANER, category: "Health" }] });
    const outcomes = Object.fromEntries(draft.rules[0].preview!.sample.map((match) => [match.id, [match.category, match.outcome]]));
    assert.deepEqual(outcomes, { c1: ["Food", "proposal"], c2: ["Transport", "own"], c3: ["Food", "change"], c4: ["Food", "change"] });
    assert.deepEqual({ ...draft.rules[0].preview, sample: undefined }, { count: 4, changes: 2, own: 1, proposal: 1, conflict: null, sample: undefined });
    applyChangeBatch(db, draft.id, { revision: draft.revision! });
    assert.deepEqual(["c1", "c2", "c3", "c4"].map((id) => shown(db, id).category), ["Health", "Transport", "Health", "Health"]);
  });

  it("previews whether each match counts as spending, as analytics counts it, and refuses a revision read before that changed", () => {
    // The person says c1 counts as spending: it still does only while it is an expense, as every spending figure has it.
    applySingleChange(db, "c1", { excludeFromSpending: false }, "dashboard");
    const draft = createChangeBatch(db, { title: "Other", source: "advisor", changes: [], rules: [{ description: CLEANER, classification: "other" }] });
    const first = draft.rules[0].preview!.sample.find((match) => match.id === "c1")!;
    assert.deepEqual([first.excludedFromSpending, first.after.excludedFromSpending, first.fields], [false, true, { classification: "change", excludedFromSpending: "change" }]);
    // The person gives it its own type: the rule no longer moves it.
    applySingleChange(db, "c1", { classification: "expense" }, "dashboard");
    const fresh = getChangeBatch(db, draft.id)!, again = fresh.rules[0].preview!.sample.find((match) => match.id === "c1")!;
    assert.deepEqual([again.after.excludedFromSpending, again.fields], [false, { classification: "own" }]);
    assert.notEqual(fresh.revision, draft.revision);
    assert.throws(() => applyChangeBatch(db, draft.id, { revision: draft.revision! }), conflict(/changed since/));
    const before = spendingOn(db, "2026-08-01");
    applyChangeBatch(db, draft.id, { revision: fresh.revision! });
    assert.deepEqual(shownAll(db, "c1"), again.after);
    // c2 to c4 leave spending, c1 stays in it.
    assert.equal(spendingOn(db, "2026-08-01"), before - 25 - 25 - 40);
  });

  it("credits a rule only with what the rest of the draft would not do without it", () => {
    // The reviewer's case: an outgoing PIX the person calls an internal transfer, imported as a transfer, which the view
    // shows as Uncategorized. One rule sets the type it already has; another sets the category it already shows.
    insert(db, "pix", "Invented payee", { category: "Transfers" });
    applySingleChange(db, "pix", { classification: "internal_transfer" }, "dashboard");
    createCategory(db, "Uncategorized");
    const before = shownAll(db, "pix");
    const draft = createChangeBatch(db, { title: "Both", source: "advisor", changes: [],
      rules: [{ description: "Invented payee", classification: "internal_transfer" }, { description: "Invented payee", category: "Uncategorized" }] });
    const [type, category] = draft.rules.map((rule) => rule.preview!);
    assert.deepEqual([type.changes, type.sample[0].fields, type.sample[0].outcome], [0, { classification: "own" }, "own"]);
    assert.deepEqual([category.changes, category.sample[0].fields, category.sample[0].outcome], [0, {}, "same"]);
    applyChangeBatch(db, draft.id, { revision: draft.revision! });
    assert.deepEqual(shownAll(db, "pix"), before);
    assert.deepEqual(type.sample[0].after, before);

    // The type alone brings the bank's category back, so the rule that also sets that category changes nothing: removing
    // it from the draft leaves every field as it is.
    insert(db, "pix-2", "Invented other payee", { category: "Transfers" });
    createCategory(db, "Transfers");
    const both = createChangeBatch(db, { title: "Both again", source: "advisor", changes: [],
      rules: [{ description: "Invented other payee", classification: "internal_transfer" }, { description: "Invented other payee", category: "Transfers" }] });
    assert.deepEqual(both.rules.map((rule) => [rule.preview!.changes, rule.preview!.sample[0].fields, rule.preview!.sample[0].outcome]),
      [[1, { classification: "change", excludedFromSpending: "change" }, "change"], [0, {}, "same"]]);
    const alone = createChangeBatch(db, { title: "Type only", source: "advisor", changes: [], rules: [{ description: "Invented other payee", classification: "internal_transfer" }] });
    assert.deepEqual(alone.rules[0].preview!.sample[0].after, both.rules[1].preview!.sample[0].after);
  });

  it("says, field by field, whether a transaction keeps its own value or the proposal's change to it", () => {
    applySingleChange(db, "c2", { category: "Transport" }, "dashboard");
    // The proposal changes only whether c2 counts as spending; its category is its own, not the proposal's.
    const draft = createChangeBatch(db, { title: "Cleaner", source: "advisor", changes: [{ transactionId: "c2", excludeFromSpending: true }, { transactionId: "c1", category: "Food" }],
      rules: [{ description: CLEANER, category: "Health" }] });
    const fields = Object.fromEntries(draft.rules[0].preview!.sample.map((match) => [match.id, [match.outcome, match.fields]]));
    assert.deepEqual(fields.c2, ["own", { category: "own", excludedFromSpending: "proposal" }]);
    assert.deepEqual(fields.c1, ["proposal", { category: "proposal" }]);
    assert.deepEqual(fields.c3, ["change", { category: "change" }]);
  });

  it("previews a classification as the view decides it: the bank's credit card payment category stays a debt payment", () => {
    insert(db, "bill", "Invented card bill", { category: "Credit card payment", rail: null });
    insert(db, "bill-2", "Invented card bill", { rail: null });
    const draft = createChangeBatch(db, { title: "Bill", source: "advisor", changes: [], rules: [{ description: "Invented card bill", classification: "other" }] });
    const outcomes = Object.fromEntries(draft.rules[0].preview!.sample.map((match) => [match.id, match.outcome]));
    assert.deepEqual(outcomes, { bill: "same", "bill-2": "change" });
    applyChangeBatch(db, draft.id, { revision: draft.revision! });
    assert.deepEqual([shown(db, "bill").classification, shown(db, "bill-2").classification], ["debt_payment", "other"]);
  });

  it("counts only the transactions a scoped rule matches", () => {
    insert(db, "card-cleaner", CLEANER, { account: "card", rail: null });
    const scoped = createChangeBatch(db, { title: "Scoped", source: "advisor", changes: [], rules: [{ description: CLEANER, category: "Health", accountType: "bank", direction: "out", rail: "pix" }] });
    assert.deepEqual([scoped.rules[0].accountType, scoped.rules[0].direction, scoped.rules[0].rail], ["BANK", "DEBIT", "PIX"]);
    assert.equal(scoped.rules[0].preview!.count, 4);
    const card = createChangeBatch(db, { title: "Card", source: "advisor", changes: [], rules: [{ description: CLEANER, category: "Health", accountType: "CREDIT" }] });
    assert.deepEqual(card.rules[0].preview!.sample.map((match) => match.id), ["card-cleaner"]);
  });

  it("refuses a rule that repeats or contradicts a stored one, when drafted and again at Apply", () => {
    const stored = addLocalRule(db, { description: CLEANER, category: "Health" });
    assert.throws(() => createChangeBatch(db, { title: "Again", source: "advisor", changes: [], rules: [{ description: CLEANER.toLowerCase(), category: "Health" }] }),
      conflict(new RegExp(`already has this rule \\(rule ${stored.id}: “${CLEANER.toLowerCase()}” → Health\\)\\. Leave this rule out`)));
    assert.throws(() => createChangeBatch(db, { title: "Other", source: "advisor", changes: [], rules: [{ description: CLEANER, category: "Food", accountType: "BANK" }] }),
      conflict(new RegExp(`would contradict \\(rule ${stored.id}: `)));
    // A rule for the other field, or for transactions the stored one cannot match, is no contradiction.
    assert.equal(createChangeBatch(db, { title: "Type", source: "advisor", changes: [], rules: [{ description: CLEANER, classification: "other" }] }).status, "draft");
    deleteLocalRule(db, stored.id);
    addLocalRule(db, { description: CLEANER, accountType: "CREDIT", category: "Food" });
    const draft = createChangeBatch(db, { title: "Bank only", source: "advisor", changes: [{ transactionId: "taxi", category: "Health" }],
      rules: [{ description: CLEANER, accountType: "BANK", category: "Health" }] });

    // Added meanwhile from the command line: the draft now says Apply will be refused, and Apply changes nothing.
    const later = addLocalRule(db, { description: CLEANER, category: "Transport" });
    assert.match(getChangeBatch(db, draft.id)!.rules[0].preview!.conflict ?? "", new RegExp(`rule ${later.id}: .*Nothing was changed`));
    assert.throws(() => applyChangeBatch(db, draft.id, { revision: getChangeBatch(db, draft.id)!.revision! }), conflict(/would contradict/));
    assert.equal(getChangeBatch(db, draft.id)!.status, "draft");
    assert.equal(shown(db, "taxi").category, "Transport");
    assert.equal(listLocalRules(db).length, 2);
  });

  it("refuses two rules in one batch that set the same thing for the same transactions", () => {
    assert.throws(() => createChangeBatch(db, { title: "Twice", source: "advisor", changes: [],
      rules: [{ description: CLEANER, category: "Health" }, { description: CLEANER.toLowerCase(), category: "Food", direction: "debit" }] }), /Two rules in this batch/);
    const split = createChangeBatch(db, { title: "Split", source: "advisor", changes: [],
      rules: [{ description: CLEANER, category: "Health" }, { description: CLEANER, classification: "other" }, { description: "Taxi", category: "Health" }] });
    // Each is credited only with what it moves itself, though both reach the same transactions.
    assert.deepEqual(split.rules.map((rule) => rule.preview!.sample.map((match) => match.fields)[0]),
      [{ category: "change" }, { classification: "change", excludedFromSpending: "change" }, { category: "change" }]);
  });

  it("validates each rule as saldo rule add does, and only a declared or stored category", () => {
    const draft = (rule: Record<string, unknown>, extra: Record<string, unknown> = {}) => () => createChangeBatch(db, { title: "Bad", source: "advisor", changes: [], rules: [rule as never], ...extra });
    assert.throws(draft({ description: "  ", category: "Health" }), /description cannot be empty/);
    assert.throws(draft({ description: CLEANER }), /needs a category, a classification, or both/);
    assert.throws(draft({ description: CLEANER, category: "Invented missing" }), /Unknown category: Invented missing/);
    assert.throws(draft({ description: CLEANER, classification: "gift" }), /Invalid classification/);
    assert.throws(draft({ description: CLEANER, category: "Health", accountType: "WALLET" }), /Account type must be one of/);
    assert.throws(draft({ description: CLEANER, category: "Health", direction: "sideways" }), /Direction must be/);
    assert.throws(draft({ description: CLEANER, category: 5 }), /category must be a string/);
    assert.throws(draft({ description: "Invented never seen", category: "Health" }, { rulesMustMatch: true }), /No transaction has the description “Invented never seen”/);
    assert.throws(() => createChangeBatch(db, { title: "Empty", source: "advisor", changes: [], rules: [] }), /at least one change or rule/);
    assert.throws(() => createChangeBatch(db, { title: "Many", source: "advisor", changes: [], rules: Array.from({ length: 51 }, () => ({ description: CLEANER, category: "Health" })) }), /more than 50 rules/);
    assert.equal(draft({ description: "Invented never seen", category: "Invented new" }, { createCategories: ["Invented new"] })().rules[0].preview!.count, 0);
    assert.deepEqual(listLocalRules(db), []);
  });

  it("previews a change the rule makes through the inferred classification, though the transaction has its own classification", () => {
    // An outgoing PIX to someone other than the owner, imported as a transfer: the view infers an expense, so its
    // category falls back to Uncategorized. Its own classification does not touch that inference; a rule's does.
    insert(db, "pix", "Invented payee", { category: "Transfers" });
    applySingleChange(db, "pix", { classification: "internal_transfer" }, "dashboard");
    assert.deepEqual(shown(db, "pix"), { category: "Uncategorized", classification: "internal_transfer" });
    const draft = createChangeBatch(db, { title: "Own", source: "advisor", changes: [], rules: [{ description: "Invented payee", classification: "internal_transfer" }] });
    const [match] = draft.rules[0].preview!.sample;
    assert.deepEqual([match.outcome, match.category, match.classification, match.after, match.fields], ["change", "Uncategorized", "internal_transfer",
      { category: "Transfers", classification: "internal_transfer", excludedFromSpending: true }, { category: "change", classification: "own" }]);
    assert.equal(draft.rules[0].preview!.changes, 1);
    applyChangeBatch(db, draft.id, { revision: draft.revision! });
    assert.deepEqual(shownAll(db, "pix"), match.after);
  });

  it("previews exactly what Apply then shows, over the view's precedence cases", () => {
    // Every combination of what the bank imported, the transaction's own override, the draft's own change to it, and
    // its account, each under a description of its own (at most ten, so a rule's sample holds every match), for each
    // pair of a stored rule and a drafted one. A transaction "changes" through a rule when Apply shows it otherwise than
    // the draft's own changes alone would.
    const imported = ["Food", "Transfers", "Credit card payment"];
    const own: Array<Record<string, string | number>> = [{}, { category_name: "Transport" }, { classification: "internal_transfer" }, { category_name: "Transport", classification: "other" }, { note: "Invented note" },
      { exclude_from_spending: 0 }, { classification: "other", exclude_from_spending: 0 }];
    const proposed: Array<Record<string, unknown> | null> = [null, { category: "Food" }, { classification: "expense" }, { excludeFromSpending: true }];
    const pairs: Array<[Record<string, string> | null, Record<string, string>]> = [
      [null, { classification: "expense" }],
      [null, { category: "Health" }], [null, { classification: "internal_transfer" }], [null, { classification: "other" }],
      [null, { category: "Health", classification: "income" }], [null, { category: "Health", accountType: "BANK" }],
      [null, { classification: "internal_transfer", direction: "debit", rail: "pix" }],
      [{ classification: "investment" }, { category: "Health" }], [{ category: "Transport" }, { classification: "internal_transfer" }],
      [{ category: "Transport", accountType: "CREDIT" }, { category: "Health", classification: "other", accountType: "BANK" }],
      [{ classification: "income", accountType: "CREDIT" }, { classification: "other", accountType: "BANK" }],
    ];
    let checked = 0, changed = 0, spending = 0;
    for (const [stored, drafted] of pairs) {
      const ledger = openDatabase(":memory:");
      try {
        fixture(ledger);
        const changes: ChangeBatchInput["changes"] = [];
        let n = 0;
        for (const category of imported) for (const override of own) for (const change of proposed) for (const account of ["bank", "card"]) {
          const id = `t${n}`, description = `Invented payee ${Math.floor(n++ / 10)}`;
          insert(ledger, id, description, { account, category, rail: account === "bank" ? "PIX" : null });
          if (Object.keys(override).length) ledger.prepare(`INSERT INTO transaction_overrides (transaction_id, classification, category_name, exclude_from_spending, note, updated_at)
            VALUES (@id, @classification, @category_name, @exclude_from_spending, @note, 'now')`).run({ id, classification: null, category_name: null, exclude_from_spending: null, note: null, ...override });
          if (change) changes.push({ transactionId: id, ...change } as ChangeBatchInput["changes"][number]);
        }
        const descriptions = [...new Set((ledger.prepare("SELECT description FROM transactions WHERE id LIKE 't%'").all() as Array<{ description: string }>).map((row) => row.description))];
        if (stored) for (const description of descriptions) addLocalRule(ledger, { description, ...stored });
        const before = new Map((ledger.prepare("SELECT id FROM transactions").pluck().all() as string[]).map((id) => [id, shownAll(ledger, id)]));
        const draft = createChangeBatch(ledger, { title: "Property", source: "advisor", changes, rules: descriptions.map((description) => ({ description, ...drafted })) as ChangeBatchInput["rules"] });
        const previews = draft.rules.map((rule) => rule.preview!);
        for (const preview of previews) assert.equal(preview.sample.length, preview.count);
        const applied = applyChangeBatch(ledger, draft.id, { revision: draft.revision! });
        const after = new Map([...before.keys()].map((id) => [id, shownAll(ledger, id)]));
        // Analytics' spending total is what the previews say counts as spending, and every other transaction's.
        const said = new Map(previews.flatMap((preview) => preview.sample.map((match) => [match.id, match.after.excludedFromSpending] as const)));
        const amounts = new Map((ledger.prepare("SELECT id, ABS(amount) AS amount FROM transactions").all() as Array<{ id: string; amount: number }>).map((row) => [row.id, row.amount]));
        assert.equal(spendingOn(ledger, "2026-08-01"), [...after].reduce((sum, [id, shown]) => sum + ((said.get(id) ?? shown.excludedFromSpending) ? 0 : amounts.get(id)!), 0));
        // What the draft's own changes alone show: Apply's result without the rules it added.
        for (const rule of applied.rules) deleteLocalRule(ledger, rule.ruleId!);
        for (const preview of previews) for (const match of preview.sample) {
          const label = JSON.stringify({ stored, drafted, match: match.id });
          assert.deepEqual({ category: match.category, classification: match.classification, excludedFromSpending: match.excludedFromSpending }, before.get(match.id), label);
          assert.deepEqual(match.after, after.get(match.id), label);
          // Each field the rule moves, and only those, is said to change.
          const alone = shownAll(ledger, match.id), fields = (["category", "classification", "excludedFromSpending"] as const).filter((field) => alone[field] !== match.after[field]);
          assert.deepEqual(fields, (["category", "classification", "excludedFromSpending"] as const).filter((field) => match.fields[field] === "change"), label);
          const moved = fields.length > 0;
          assert.equal(match.outcome === "change", moved, label);
          checked++; changed += Number(moved); spending += Number(fields.includes("excludedFromSpending"));
        }
        assert.equal(previews.reduce((sum, preview) => sum + preview.changes, 0), previews.flatMap((preview) => preview.sample).filter((match) => match.outcome === "change").length);
      } finally { ledger.close(); }
    }
    assert.ok(checked > 1500 && changed > 500 && spending > 100, `${checked} matches checked, ${changed} changed, ${spending} in whether they count as spending`);
  });

  it("undo leaves a rule recreated with the same ID and time as the one it added", () => {
    const draft = createChangeBatch(db, { title: "Cleaner", source: "advisor", changes: [], rules: [{ description: CLEANER, category: "Health" }] });
    const [added] = applyChangeBatch(db, draft.id, { revision: draft.revision! }).rules;
    deleteLocalRule(db, added.ruleId!);
    // Recreated in the same millisecond: SQLite hands the deleted highest ID out again.
    const again = addLocalRule(db, { description: CLEANER, category: "Health" });
    db.prepare("UPDATE local_rules SET created_at = ? WHERE id = ?").run(added.createdAt, again.id);
    assert.equal(again.id, added.ruleId);
    // Another rule, not the one the batch added: that one had been deleted.
    assert.deepEqual(undoChangeBatch(db, draft.id).rules.map((rule) => rule.undo), ["deleted"]);
    assert.deepEqual(listLocalRules(db).map((rule) => rule.id), [again.id]);
  });

  it("undo says a rule deleted before it was deleted, not changed, when an unrelated rule took its ID", () => {
    // The reviewer's sequence: delete the proposal's rule, add an unrelated one, which SQLite gives the same ID, and undo.
    const draft = createChangeBatch(db, { title: "Cleaner", source: "advisor", changes: [], rules: [{ description: CLEANER, category: "Health" }] });
    const [added] = applyChangeBatch(db, draft.id, { revision: draft.revision! }).rules;
    deleteLocalRule(db, added.ruleId!);
    const unrelated = addLocalRule(db, { description: "Taxi", category: "Transport" });
    assert.equal(unrelated.id, added.ruleId);
    assert.deepEqual(undoChangeBatch(db, draft.id).rules.map((rule) => rule.undo), ["deleted"]);
    assert.deepEqual(listLocalRules(db).map((rule) => [rule.id, rule.descriptionKey, rule.category]), [[unrelated.id, "taxi", "Transport"]]);
  });

  it("undo still says changed for an edit to the rule it added, and for a batch applied before rules had a uid", () => {
    const draft = createChangeBatch(db, { title: "Cleaner", source: "advisor", changes: [], rules: [{ description: CLEANER, category: "Health" }] });
    const [added] = applyChangeBatch(db, draft.id, { revision: draft.revision! }).rules;
    db.prepare("UPDATE local_rules SET category = 'Food' WHERE id = ?").run(added.ruleId);
    assert.deepEqual(undoChangeBatch(db, draft.id).rules.map((rule) => rule.undo), ["changed"]);
    deleteLocalRule(db, added.ruleId!);

    // As recorded before migration 9: no uid, so another rule with the ID is only "changed", as before.
    const legacy = createChangeBatch(db, { title: "Cleaner again", source: "advisor", changes: [], rules: [{ description: CLEANER, category: "Health" }] });
    const [old] = applyChangeBatch(db, legacy.id, { revision: legacy.revision! }).rules;
    const stored = db.prepare("SELECT rules_json FROM change_batches WHERE id = ?").pluck().get(legacy.id) as string;
    db.prepare("UPDATE change_batches SET rules_json = ? WHERE id = ?").run(JSON.stringify((JSON.parse(stored) as Array<Record<string, unknown>>).map(({ ruleUid: _uid, ...rule }) => rule)), legacy.id);
    deleteLocalRule(db, old.ruleId!);
    const unrelated = addLocalRule(db, { description: "Taxi", category: "Transport" });
    assert.equal(unrelated.id, old.ruleId);
    assert.deepEqual(undoChangeBatch(db, legacy.id).rules.map((rule) => rule.undo), ["changed"]);
    assert.deepEqual(listLocalRules(db).map((rule) => rule.id), [unrelated.id]);
  });

  it("lets only one of two undos that start together undo a batch, so the record of what it removed stays", () => {
    const draft = createChangeBatch(db, { title: "Cleaner", source: "advisor", changes: [], rules: [{ description: CLEANER, category: "Health" }] });
    applyChangeBatch(db, draft.id, { revision: draft.revision! });
    // The other undo runs to the end after this one has started and before it opens its transaction, as one on
    // another connection can.
    const transaction = db.transaction.bind(db);
    let raced = false;
    const race = () => { if (!raced) { raced = true; assert.equal(undoChangeBatch(db, draft.id).rules[0].undo, "removed"); } };
    db.transaction = ((fn: (...args: never[]) => unknown) => {
      const run = transaction(fn);
      return Object.assign((...args: never[]) => { race(); return run(...args); }, { ...run, immediate: (...args: never[]) => { race(); return run.immediate(...args); } });
    }) as unknown as typeof db.transaction;
    try {
      assert.throws(() => undoChangeBatch(db, draft.id), conflict(/Only applied batches can be undone; this batch is undone/));
    } finally { db.transaction = transaction; }
    assert.equal(raced, true);
    assert.deepEqual(getChangeBatch(db, draft.id)!.rules.map((rule) => rule.undo), ["removed"]);
  });

  it("keeps a category a stored rule uses from deletion, so undo never deletes one the person put back", () => {
    const draft = createChangeBatch(db, { title: "Desk", source: "advisor", createCategories: ["Invented Desk"], changes: [], rules: [{ description: CLEANER, category: "Invented Desk" }] });
    applyChangeBatch(db, draft.id, { revision: draft.revision! });
    assert.throws(() => deleteCategory(db, "Invented Desk"), /still in use/);
    assert.equal(undoChangeBatch(db, draft.id).rules[0].undo, "removed");
    assert.equal(findCategory(db, "Invented Desk"), undefined);
  });

  it("undo leaves a category the person deleted and created again, once the rule using it was removed", () => {
    const draft = createChangeBatch(db, { title: "Desk", source: "advisor", createCategories: ["Invented Desk"], changes: [], rules: [{ description: CLEANER, category: "Invented Desk" }] });
    const applied = applyChangeBatch(db, draft.id, { revision: draft.revision! });
    const created = findCategory(db, "Invented Desk")!;
    deleteLocalRule(db, applied.rules[0].ruleId!);
    deleteCategory(db, "Invented Desk");
    // Put back under the same name, at the same instant: only its identity tells it from the one the batch created.
    createCategory(db, "Invented Desk");
    db.prepare("UPDATE categories SET created_at = ? WHERE name = 'Invented Desk'").run(created.createdAt);
    assert.equal(undoChangeBatch(db, draft.id).rules[0].undo, "deleted");
    assert.equal(findCategory(db, "Invented Desk")?.name, "Invented Desk");
  });

  it("puts back a category undo deleted when a later undo restores a transaction's own category naming it", () => {
    const integrity = () => runLocalDoctor(db).find((check) => check.id === "categories.integrity")!.status;
    const draft = createChangeBatch(db, { title: "Desk", source: "advisor", createCategories: ["Invented Desk"], changes: [], rules: [{ description: CLEANER, category: "Invented Desk" }] });
    applyChangeBatch(db, draft.id, { revision: draft.revision! });
    const created = db.prepare("SELECT uid FROM categories WHERE name = 'Invented Desk'").pluck().get();
    applySingleChange(db, "taxi", { category: "Invented Desk" }, "dashboard");
    const food = applySingleChange(db, "taxi", { category: "Food" }, "dashboard");
    // Nothing uses the category once the rule is gone, so undo deletes it.
    undoChangeBatch(db, draft.id);
    assert.equal(findCategory(db, "Invented Desk"), undefined);
    // Undoing the later edit gives the taxi its own category back, so the category is created again, with an
    // identity of its own, in the same transaction.
    undoChangeBatch(db, food.id);
    assert.equal(shown(db, "taxi").category, "Invented Desk");
    assert.equal(findCategory(db, "Invented Desk")?.name, "Invented Desk");
    const recreated = db.prepare("SELECT uid FROM categories WHERE name = 'Invented Desk'").pluck().get();
    assert.ok(typeof recreated === "string" && recreated !== created);
    assert.equal(integrity(), "pass");
  });

  it("refuses to undo a batch while a later change to one of its transactions is still applied, even one back to the same value", () => {
    const integrity = () => runLocalDoctor(db).find((check) => check.id === "categories.integrity")!.status;
    // The reviewer's sequence: a proposal sets the taxi to Desk; the dashboard sets Food, then Desk again.
    const first = createChangeBatch(db, { title: "Desk", source: "advisor", createCategories: ["Invented Desk"], changes: [{ transactionId: "taxi", category: "Invented Desk" }] });
    const applied = applyChangeBatch(db, first.id);
    const food = applySingleChange(db, "taxi", { category: "Food" }, "dashboard");
    const desk = applySingleChange(db, "taxi", { category: "Invented Desk" }, "dashboard");
    // Apply times say the order, even within one millisecond.
    assert.ok(applied.appliedAt! < food.appliedAt! && food.appliedAt! < desk.appliedAt!);
    const later = (batch: { id: string }) => (error: unknown) => conflict(/^A later change to this transaction is still applied: “Edit transaction taxi” \(batch [0-9a-f-]+\)\. Undo that one first\. Nothing was changed\.$/)(error)
      && (error as SaldoError).details !== undefined && (error as { details: { batchId: string } }).details.batchId === batch.id;
    assert.throws(() => undoChangeBatch(db, first.id), later(desk));
    assert.deepEqual([getChangeBatch(db, first.id)!.status, shown(db, "taxi").category, findCategory(db, "Invented Desk")?.name], ["applied", "Invented Desk", "Invented Desk"]);
    assert.throws(() => undoChangeBatch(db, food.id), later(desk));
    assert.equal(integrity(), "pass");
    // Undone latest first, each one goes.
    undoChangeBatch(db, desk.id);
    assert.equal(shown(db, "taxi").category, "Food");
    undoChangeBatch(db, food.id);
    undoChangeBatch(db, first.id);
    assert.deepEqual([shown(db, "taxi").category, findCategory(db, "Invented Desk")], ["Transport", undefined]);
    assert.equal(integrity(), "pass");
  });

  it("lets a later change that was itself undone no longer block undo", () => {
    const first = applySingleChange(db, "taxi", { category: "Health" }, "dashboard");
    const food = applySingleChange(db, "taxi", { category: "Food" }, "dashboard");
    undoChangeBatch(db, food.id);
    assert.equal(undoChangeBatch(db, first.id).status, "undone");
    assert.equal(shown(db, "taxi").category, "Transport");
  });

  it("creates, when re-attaching a re-issued transaction's own category, the category undo deleted meanwhile, and undo removes it again", () => {
    const integrity = () => runLocalDoctor(db).find((check) => check.id === "categories.integrity")!.status;
    const draft = createChangeBatch(db, { title: "Desk", source: "advisor", createCategories: ["Invented Desk"], changes: [], rules: [{ description: CLEANER, category: "Invented Desk" }] });
    applyChangeBatch(db, draft.id, { revision: draft.revision! });
    // Another purchase, still pending, is given the category; the bank then posts it under a new ID, as sync archives it.
    insert(db, "pending", "Invented desk shop", { rail: null });
    applySingleChange(db, "pending", { category: "Invented Desk" }, "dashboard");
    insert(db, "posted", "Invented desk shop", { rail: null });
    const removed = db.prepare("SELECT id, transaction_date AS date, description, amount, transaction_type AS type, status FROM transactions WHERE id = 'pending'").get() as RemovedTransaction;
    detachOverlays(db, "id = ?", ["pending"], "2026-08-02T00:00:00Z");
    db.prepare("DELETE FROM transactions WHERE id = 'pending'").run();
    assert.equal(recordReattachmentCandidates(db, { accountId: "bank", removed: [removed], added: ["posted"], detectedAt: "2026-08-02T00:00:00Z" }), 1);
    // Nothing uses the category once the rule is gone, so undo deletes it.
    undoChangeBatch(db, draft.id);
    assert.equal(findCategory(db, "Invented Desk"), undefined);
    assert.equal(integrity(), "pass");

    const [candidate] = listReattachmentCandidates(db);
    const reattach = createReattachmentBatch(db, { candidateIds: [candidate.id] });
    assert.deepEqual(reattach.pendingCategories, ["Invented Desk"]);
    const applied = applyChangeBatch(db, reattach.id);
    assert.deepEqual(applied.createdCategories, ["Invented Desk"]);
    assert.equal(shown(db, "posted").category, "Invented Desk");
    assert.equal(integrity(), "pass");
    const undone = undoChangeBatch(db, reattach.id);
    assert.deepEqual([findCategory(db, "Invented Desk"), undone.keptCategories], [undefined, []]);
    assert.equal(integrity(), "pass");
  });

  it("refuses at Apply a re-attachment drafted by an older version without the category it restores, and a fresh draft works", () => {
    const integrity = () => runLocalDoctor(db).find((check) => check.id === "categories.integrity")!.status;
    // The reviewer's sequence: a pending purchase's own category is archived when the bank posts it under a new ID, and
    // the category, unused since, is deleted before the re-attachment is drafted.
    createCategory(db, "Invented Desk");
    insert(db, "pending", "Invented desk shop", { rail: null });
    applySingleChange(db, "pending", { category: "Invented Desk" }, "dashboard");
    insert(db, "posted", "Invented desk shop", { rail: null });
    const removed = db.prepare("SELECT id, transaction_date AS date, description, amount, transaction_type AS type, status FROM transactions WHERE id = 'pending'").get() as RemovedTransaction;
    detachOverlays(db, "id = ?", ["pending"], "2026-08-02T00:00:00Z");
    db.prepare("DELETE FROM transactions WHERE id = 'pending'").run();
    assert.equal(recordReattachmentCandidates(db, { accountId: "bank", removed: [removed], added: ["posted"], detectedAt: "2026-08-02T00:00:00Z" }), 1);
    deleteCategory(db, "Invented Desk");
    assert.equal(integrity(), "pass");

    // Written as the older version wrote it: no declared category.
    const [candidate] = listReattachmentCandidates(db);
    const old = createReattachmentBatch(db, { candidateIds: [candidate.id] });
    db.prepare("UPDATE change_batches SET created_categories_json = '[]' WHERE id = ?").run(old.id);
    assert.deepEqual(getChangeBatch(db, old.id)!.pendingCategories, []);
    assert.throws(() => applyChangeBatch(db, old.id), conflict(/The category Invented Desk no longer exists, and this draft does not create it\. Nothing was changed\. Discard this draft and make it again\./));
    assert.deepEqual([getChangeBatch(db, old.id)!.status, shown(db, "posted").category, findCategory(db, "Invented Desk")], ["draft", "Food", undefined]);
    assert.equal(listReattachmentCandidates(db)[0].state, "ready");
    assert.equal(integrity(), "pass");

    discardChangeBatch(db, old.id);
    const fresh = createReattachmentBatch(db, { candidateIds: [candidate.id] });
    assert.deepEqual(fresh.pendingCategories, ["Invented Desk"]);
    applyChangeBatch(db, fresh.id);
    assert.equal(shown(db, "posted").category, "Invented Desk");
    assert.equal(integrity(), "pass");
  });

  it("undoes a re-attachment once a later edit of its override is undone, which leaves the override's decision as re-attached", () => {
    const integrity = () => runLocalDoctor(db).find((check) => check.id === "categories.integrity")!.status;
    createCategory(db, "Invented Desk");
    insert(db, "pending", "Invented desk shop", { rail: null });
    applySingleChange(db, "pending", { category: "Invented Desk" }, "dashboard");
    // Decided well before the edits below, so the times they write differ from the archived one.
    db.prepare("UPDATE transaction_overrides SET updated_at = '2026-08-01 09:00:00' WHERE transaction_id = 'pending'").run();
    insert(db, "posted", "Invented desk shop", { rail: null });
    const removed = db.prepare("SELECT id, transaction_date AS date, description, amount, transaction_type AS type, status FROM transactions WHERE id = 'pending'").get() as RemovedTransaction;
    detachOverlays(db, "id = ?", ["pending"], "2026-08-02T00:00:00Z");
    db.prepare("DELETE FROM transactions WHERE id = 'pending'").run();
    assert.equal(recordReattachmentCandidates(db, { accountId: "bank", removed: [removed], added: ["posted"], detectedAt: "2026-08-02T00:00:00Z" }), 1);
    const [candidate] = listReattachmentCandidates(db);
    const reattach = applyChangeBatch(db, createReattachmentBatch(db, { candidateIds: [candidate.id] }).id);
    assert.equal(shown(db, "posted").category, "Invented Desk");

    // The reviewer's sequence: change it on the dashboard, undo that change, then undo the re-attachment.
    const edit = applySingleChange(db, "posted", { category: "Food" }, "dashboard");
    assert.throws(() => undoChangeBatch(db, reattach.id), conflict(/A later change to this transaction is still applied/));
    undoChangeBatch(db, edit.id);
    assert.equal(shown(db, "posted").category, "Invented Desk");
    assert.equal(integrity(), "pass");
    undoChangeBatch(db, reattach.id);
    assert.equal(getChangeBatch(db, reattach.id)!.status, "undone");
    assert.equal(db.prepare("SELECT 1 FROM transaction_overrides WHERE transaction_id = 'posted'").get(), undefined);
    assert.equal(db.prepare("SELECT COUNT(*) FROM detached_overlays WHERE transaction_id = 'pending' AND restored_at IS NULL").pluck().get(), 1);
    assert.equal(listReattachmentCandidates(db)[0].state, "ready");
    assert.equal(integrity(), "pass");

    // Its decision changed outside any batch: still refused, and nothing changes.
    const again = applyChangeBatch(db, createReattachmentBatch(db, { candidateIds: [candidate.id] }).id);
    db.prepare("UPDATE transaction_overrides SET note = 'Invented note' WHERE transaction_id = 'posted'").run();
    assert.throws(() => undoChangeBatch(db, again.id), conflict(/Transaction changed after this batch was applied: posted/));
    assert.equal(getChangeBatch(db, again.id)!.status, "applied");
  });

  it("refuses to apply a change to a category deleted after it was drafted", () => {
    const integrity = () => runLocalDoctor(db).find((check) => check.id === "categories.integrity")!.status;
    createCategory(db, "Invented short-lived");
    const draft = createChangeBatch(db, { title: "Gone", source: "cli", changes: [{ transactionId: "taxi", category: "Invented short-lived" }] });
    deleteCategory(db, "Invented short-lived");
    // Each item's fingerprint covers the category list.
    assert.throws(() => applyChangeBatch(db, draft.id), /Transaction evidence changed after preview: taxi/);
    assert.deepEqual([getChangeBatch(db, draft.id)!.status, shown(db, "taxi").category], ["draft", "Transport"]);
    assert.equal(integrity(), "pass");
  });

  it("takes each requested category as the database compares names, so two that differ only in a non-ASCII letter's case stay two", () => {
    // SQLite's NOCASE folds only A to Z: both are canonical categories.
    createCategory(db, "Água");
    createCategory(db, "água");
    const draft = createChangeBatch(db, { title: "Water", source: "advisor", changes: [{ transactionId: "taxi", category: "Água" }, { transactionId: "c1", category: "água" }],
      rules: [{ description: CLEANER, category: "ÁGUA" }, { description: "Taxi", category: "água" }] });
    assert.deepEqual(draft.items.map((item) => item.after.category), ["Água", "água"]);
    assert.deepEqual(draft.rules.map((rule) => [rule.category, rule.preview!.sample[0].after.category]), [["Água", "água"], ["água", "Água"]]);
    applyChangeBatch(db, draft.id, { revision: draft.revision! });
    assert.deepEqual(listLocalRules(db).map((rule) => rule.category), ["Água", "água"]);
    assert.deepEqual(["taxi", "c1", "c2"].map((id) => shown(db, id).category), ["Água", "água", "Água"]);
  });

  it("refuses to preview, and so to apply, a draft's rules over a classification view other than the one Saldo ships", () => {
    const draft = createChangeBatch(db, { title: "Cleaner", source: "advisor", changes: [], rules: [{ description: CLEANER, category: "Health" }] });
    // The same meaning to SQLite, another spelling: a text substitution of table names would miss it.
    const view = db.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name='classified_transactions'").pluck().get() as string;
    const edited = view.replace("SELECT r.category FROM local_rules r", "SELECT r.category FROM LOCAL_RULES r");
    assert.notEqual(edited, view);
    db.exec(`DROP VIEW classified_transactions; ${edited}`);
    const refused = (error: unknown) => error instanceof SaldoError && /not the one this version of Saldo ships, so a proposal's rules cannot be shown or applied\. Nothing was changed/.test(error.message);
    assert.throws(() => getChangeBatch(db, draft.id), refused);
    assert.throws(() => applyChangeBatch(db, draft.id, { revision: draft.revision! }), refused);
    assert.throws(() => createChangeBatch(db, { title: "Again", source: "advisor", changes: [], rules: [{ description: "Taxi", category: "Health" }] }), refused);
    assert.deepEqual([listLocalRules(db), listChangeBatches(db).length, shown(db, "c1").category], [[], 1, "Food"]);
    // It can still be discarded, and a batch without rules still drafts.
    assert.equal(discardChangeBatch(db, draft.id).status, "discarded");
    assert.equal(createChangeBatch(db, { title: "One", source: "cli", changes: [{ transactionId: "taxi", category: "Health" }] }).status, "draft");
  });

  it("refuses at Apply a rule whose stored category was deleted meanwhile", () => {
    createCategory(db, "Invented short-lived");
    const draft = createChangeBatch(db, { title: "Gone", source: "advisor", changes: [], rules: [{ description: CLEANER, category: "Invented short-lived" }] });
    db.prepare("DELETE FROM categories WHERE name = 'Invented short-lived'").run();
    assert.throws(() => applyChangeBatch(db, draft.id, { revision: draft.revision! }), conflict(/changed since/));
    // Read again, the draft says Apply will be refused, and it is.
    const fresh = getChangeBatch(db, draft.id)!;
    assert.match(fresh.rules[0].preview!.conflict ?? "", /The category Invented short-lived no longer exists/);
    assert.throws(() => applyChangeBatch(db, draft.id, { revision: fresh.revision! }), conflict(/no longer exists/));
    assert.deepEqual(listLocalRules(db), []);
  });

  it("applies rules only with the revision of the preview the person saw, and refuses one that matches more since", () => {
    const draft = createChangeBatch(db, { title: "Cleaner", source: "advisor", changes: [], rules: [{ description: CLEANER, category: "Health" }] });
    assert.match(draft.revision ?? "", /^[0-9a-f]{64}$/);
    assert.equal(getChangeBatch(db, draft.id)!.revision, draft.revision);
    // Synced after the card was shown: the rule would now give these the category too.
    for (const id of ["c5", "c6", "c7"]) insert(db, id, CLEANER);
    const fresh = getChangeBatch(db, draft.id)!;
    assert.equal(fresh.rules[0].preview!.count, 7);
    assert.notEqual(fresh.revision, draft.revision);
    assert.throws(() => applyChangeBatch(db, draft.id, { revision: draft.revision! }), (error: unknown) => error instanceof SaldoError && error.code === "CONFLICT"
      && /changed since/.test(error.message) && (error.details as { revision: string }).revision === fresh.revision);
    assert.throws(() => applyChangeBatch(db, draft.id), (error: unknown) => error instanceof SaldoError && /revision/.test(error.message));
    assert.deepEqual([getChangeBatch(db, draft.id)!.status, listLocalRules(db), shown(db, "c5").category], ["draft", [], "Food"]);
    applyChangeBatch(db, draft.id, { revision: fresh.revision! });
    assert.deepEqual(["c1", "c5", "c7"].map((id) => shown(db, id).category), ["Health", "Health", "Health"]);
    // A batch without rules needs none, as before.
    assert.equal(createChangeBatch(db, { title: "One", source: "cli", changes: [{ transactionId: "taxi", category: "Health" }] }).revision, null);
  });

  it("refuses a revision read while a declared category existed, once applying would create it", () => {
    createCategory(db, "Invented Desk");
    const draft = createChangeBatch(db, { title: "Desk", source: "advisor", createCategories: ["Invented Desk"], changes: [], rules: [{ description: CLEANER, category: "Invented Desk" }] });
    assert.deepEqual(draft.pendingCategories, []);
    db.prepare("DELETE FROM categories WHERE name = 'Invented Desk'").run();
    const fresh = getChangeBatch(db, draft.id)!;
    assert.deepEqual(fresh.pendingCategories, ["Invented Desk"]);
    assert.notEqual(fresh.revision, draft.revision);
    assert.throws(() => applyChangeBatch(db, draft.id, { revision: draft.revision! }), conflict(/changed since/));
    assert.deepEqual([findCategory(db, "Invented Desk"), listLocalRules(db)], [undefined, []]);
    assert.deepEqual(applyChangeBatch(db, draft.id, { revision: fresh.revision! }).createdCategories, ["Invented Desk"]);
    assert.equal(shown(db, "c1").category, "Invented Desk");
  });

  it("previews and applies the category's spelling as stored when it is created otherwise after drafting, and refuses the older revision", () => {
    const draft = createChangeBatch(db, { title: "Desk", source: "advisor", createCategories: ["Invented Desk"], changes: [], rules: [{ description: CLEANER, category: "Invented Desk" }] });
    assert.deepEqual([draft.pendingCategories, draft.rules[0].preview!.sample[0].after.category], [["Invented Desk"], "Invented Desk"]);
    createCategory(db, "INVENTED DESK");
    const fresh = getChangeBatch(db, draft.id)!;
    assert.deepEqual([fresh.pendingCategories, fresh.rules[0].category, fresh.rules[0].preview!.sample[0].after.category], [[], "INVENTED DESK", "INVENTED DESK"]);
    assert.notEqual(fresh.revision, draft.revision);
    assert.throws(() => applyChangeBatch(db, draft.id, { revision: draft.revision! }), conflict(/changed since/));
    const applied = applyChangeBatch(db, draft.id, { revision: fresh.revision! });
    assert.deepEqual([applied.createdCategories, applied.rules[0].category, listLocalRules(db)[0].category], [[], "INVENTED DESK", "INVENTED DESK"]);
    assert.equal(shown(db, "c1").category, fresh.rules[0].preview!.sample[0].after.category);
  });
});
