import { z } from "zod";
import { defineCapability, type Capability } from "@saldo/core/mcp/registry";
import type { SqliteDatabase } from "@saldo/core/database";
import { localDay } from "@saldo/core/dates";
import { SaldoError } from "@saldo/core/errors";
import { getPlan } from "./plan.js";

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM.").optional().describe("month (YYYY-MM); the current month by default");
const currentMonth = () => localDay().slice(0, 7);

/** `saldo plan summary`'s projection of the plan. */
export const planSummary = (result: ReturnType<typeof getPlan>) => ({ month: result.month, asOf: result.asOf, status: result.status,
  currency: result.currency, foreign: result.foreign, foreignHistory: result.foreignHistory, warnings: result.warnings, ...result.summary });

/** A read tool never writes. Showing a month for the first time creates its
 * plan lines, so that first view stays with the owner's CLI or dashboard. */
function existingPlan(db: SqliteDatabase, month: string) {
  if (!db.prepare("SELECT 1 FROM plan_months WHERE month=?").get(month)) {
    throw new SaldoError("NOT_FOUND", `No plan exists for ${month} yet. Open it once with saldo plan show --month ${month}.`);
  }
  return getPlan(db, month);
}

/** The engine's MCP tools: read-only planning views. */
export const engineCapabilities: Capability[] = [
  defineCapability({ name: "plan_summary", title: "Plan summary", access: "read", input: z.object({ month }),
    description: "A month's plan status and headline totals (saldo plan summary).",
    handler: (args, context) => planSummary(existingPlan(context.db(), args.month ?? currentMonth())) }),
  defineCapability({ name: "plan_show", title: "Plan detail", access: "read", input: z.object({ month }),
    description: "A month's complete plan: lines, matches, flexible groups, projects and conflicts (saldo plan show).",
    handler: (args, context) => existingPlan(context.db(), args.month ?? currentMonth()) }),
];
