import type Database from "better-sqlite3";

// A fixed synthetic ledger that touches every input of the planning-aware
// transaction fingerprint: the classified row, its override, the category
// list, project lines, plan months with model versions, and each planning
// overlay table. Every timestamp is literal so the hash is reproducible.
// The hashes asserted in fingerprint.test.ts were produced by the original
// function in @saldo/core/decisions (before it moved) over this exact fixture.
export function seedFingerprintFixture(db: Database.Database) {
  db.prepare("INSERT INTO items(id,raw_json,synced_at) VALUES ('item','{}','2026-09-20T00:00:00Z')").run();
  db.prepare(`INSERT INTO accounts(id,item_id,type,name,raw_json,synced_at) VALUES
    ('bank','item','BANK','Fixture checking','{}','2026-09-20T00:00:00Z'),
    ('card','item','CREDIT','Fixture card','{}','2026-09-20T00:00:00Z')`).run();
  const insert = db.prepare(`INSERT INTO transactions(id,account_id,transaction_date,description,amount,currency_code,category_name,transaction_type,status,raw_json,synced_at)
    VALUES (?,?,?,?,?,'BRL',?,'DEBIT','POSTED',?,'2026-09-20T00:00:00Z')`);
  // Bank row whose planning month is moved by hand to July.
  insert.run("fixture-bank", "bank", "2026-08-12", "Fixture hardware store", -120.5, "Shopping", "{}");
  // Card row posted in September but purchased in August.
  insert.run("fixture-card", "card", "2026-09-05", "Fixture builder supply", -80, "Shopping",
    JSON.stringify({ creditCardMetadata: { purchaseDate: "2026-08-22T12:00:00Z" } }));

  db.prepare("INSERT OR IGNORE INTO categories(name,source,created_at) VALUES ('Fixture renovation','user','2026-09-01T00:00:00Z')").run();
  db.prepare(`INSERT INTO transaction_overrides(transaction_id,classification,category_name,exclude_from_spending,note,updated_at)
    VALUES ('fixture-bank','expense','Fixture renovation',0,'Fixture note','2026-09-21T00:00:00Z')`).run();

  db.prepare(`INSERT INTO plan_months(month,model_version,created_at) VALUES
    ('2026-07',1,'2026-07-01T00:00:00Z'),('2026-08',2,'2026-08-01T00:00:00Z'),('2026-09',2,'2026-09-01T00:00:00Z')`).run();
  const line = db.prepare(`INSERT INTO plan_month_lines(id,month,name,direction,scope,mode,baseline_amount,current_amount,match_rules_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'2026-07-01T00:00:00Z','2026-07-01T00:00:00Z')`);
  line.run("line-july-project", "2026-07", "Fixture kitchen project", "expense", "project", "reserve", 500, 500, JSON.stringify([{ description: "hardware" }]));
  line.run("line-august-project", "2026-08", "Fixture bathroom project", "expense", "project", "reserve", 900, 900, "[]");
  line.run("line-august-household", "2026-08", "Fixture groceries", "expense", "household", "variable", 300, 300, "[]");
  line.run("line-september-project", "2026-09", "Fixture garden project", "expense", "project", "variable", 200, 200, "[]");

  db.prepare("INSERT INTO plan_transaction_months(transaction_id,month,note,updated_at) VALUES ('fixture-bank','2026-07','Fixture planning note','2026-09-22T00:00:00Z')").run();
  db.prepare("INSERT INTO plan_project_assignments(transaction_id,month,line_id,created_at) VALUES ('fixture-bank','2026-07','line-july-project','2026-09-22T00:00:00Z')").run();
  db.prepare("INSERT INTO plan_transaction_assignments(transaction_id,month,line_id,created_at) VALUES ('fixture-card','2026-08','line-august-household','2026-09-22T00:00:00Z')").run();
  db.prepare("INSERT INTO plan_ignored_transactions(transaction_id,month,created_at) VALUES ('fixture-bank','2026-07','2026-09-22T00:00:00Z')").run();
  db.prepare("INSERT INTO plan_project_exclusions(transaction_id,created_at) VALUES ('fixture-card','2026-09-22T00:00:00Z')").run();
}

export const FIXTURE_IDS = ["fixture-bank", "fixture-card"] as const;
