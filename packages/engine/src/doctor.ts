// The engine's local doctor checks, registered on the shared CLI so `saldo
// doctor` from the engine and web binaries runs them with core's own.
import type { SqliteDatabase } from "@saldo/core/database";
import type { DoctorCheck, LocalDoctorCheck } from "@saldo/core/doctor";
import { planningDateSql } from "./plan.js";

const result = (id: string, status: DoctorCheck["status"], summary: string, details?: Record<string, unknown>, remediation?: string): DoctorCheck =>
  ({ id, status, summary, ...(details ? { details } : {}), ...(remediation ? { remediation } : {}) });

/** Plan assignments must fall in their transaction's planning month and their
 * line's month. The planning month is the one the plan itself uses, so a
 * transaction moved to another month, or a card purchase planned by purchase
 * date, is not reported. A ledger the engine has never migrated has no plan
 * tables. */
export const planIntegrityCheck: LocalDoctorCheck = {
  id: "plans.integrity",
  after: "categories.integrity",
  run(db: SqliteDatabase) {
    const hasPlanTables = (db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name IN ('plan_transaction_assignments','plan_month_lines')").get() as { count: number }).count === 2;
    if (!hasPlanTables) return result("plans.integrity", "skipped", "This database has no plan tables");
    const invalidPlanLinks = Number((db.prepare(`
      SELECT COUNT(*) AS count FROM plan_transaction_assignments a
      JOIN (SELECT id, substr(${planningDateSql()},1,7) AS month FROM classified_transactions) t ON t.id=a.transaction_id
      JOIN plan_month_lines l ON l.id=a.line_id
      WHERE a.month<>t.month OR a.month<>l.month
    `).get() as { count: number }).count);
    return invalidPlanLinks === 0
      ? result("plans.integrity", "pass", "Plan assignments agree with their transaction and plan months")
      : result("plans.integrity", "fail", `${invalidPlanLinks} plan assignment${invalidPlanLinks === 1 ? " has" : "s have"} inconsistent months`, { inconsistent: invalidPlanLinks }, "Review the affected plan assignments before relying on plan totals.");
  },
};

/** Every local check the engine adds to `saldo doctor`, in order. */
export const engineDoctorChecks: LocalDoctorCheck[] = [planIntegrityCheck];
