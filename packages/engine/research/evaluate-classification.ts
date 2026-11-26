import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { CLASSIFICATIONS } from "@saldo/core/changes";
import {
  localProvider,
  type ClassificationFeatures,
  type ClassificationProvider,
  type KnowledgeExample,
} from "../src/classification-provider.js";

const decisionSchema = z.object({
  classification: z.enum(CLASSIFICATIONS), category: z.string().min(1).max(80),
  excludeFromSpending: z.boolean(), projectId: z.string().nullable(),
  note: z.string().max(500).nullable().optional(),
}).strict();

const featureSchema = z.object({
  id: z.string().min(1).max(200), description: z.string().max(500),
  amount: z.number().finite().nonnegative(), currency: z.string().regex(/^[A-Z]{3}$/),
  date: z.string().min(10).max(40), accountId: z.string().min(1).max(200),
  accountType: z.string().min(1).max(40), transactionType: z.string().min(1).max(40),
  rail: z.string().max(40).nullable(), category: z.string().min(1).max(80),
  classification: z.enum(CLASSIFICATIONS), excludeFromSpending: z.boolean(),
  hasOverride: z.boolean(), status: z.string().max(40), isForecast: z.boolean(),
  purchaseDate: z.string().max(40).nullable(), totalInstallments: z.number().int().positive().nullable(),
  installmentNumber: z.number().int().positive().nullable(),
  planningMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), projectId: z.string().nullable(),
}).strict();

const knowledgeSchema = z.object({
  id: z.string().min(1).max(200),
  scope: z.object({
    descriptionKey: z.string().max(500), accountId: z.string(), accountType: z.string(),
    direction: z.string(), rail: z.string().nullable(), currency: z.string(),
    amount: z.number().finite().nonnegative(), purchaseDate: z.string().nullable().optional(),
    totalInstallments: z.number().int().positive().nullable().optional(),
  }).strict(),
  decision: decisionSchema,
}).strict();

const evaluationCaseSchema = z.object({
  id: z.string().min(1).max(120),
  features: featureSchema,
  categories: z.array(z.string().min(1).max(80)).min(1).max(500),
  knowledge: z.array(knowledgeSchema).max(500).default([]),
  gold: z.object({
    classification: z.enum(CLASSIFICATIONS).optional(), category: z.string().min(1).max(80).optional(),
    // This means more context/correction is required, not permission to auto-apply.
    requiresReview: z.boolean(),
  }).strict(),
}).strict();

const benchmarkSchema = z.object({
  version: z.literal(1),
  description: z.string().max(1000),
  cases: z.array(evaluationCaseSchema).min(1).max(1000),
}).strict();

export type EvaluationCase = {
  id: string; features: ClassificationFeatures; categories: string[]; knowledge: KnowledgeExample[];
  gold: { classification?: typeof CLASSIFICATIONS[number]; category?: string; requiresReview: boolean };
};

export function defaultEvaluationPath() {
  const candidates = [
    new URL("../test/data/classification-evaluation.json", import.meta.url),
    new URL("../../test/data/classification-evaluation.json", import.meta.url),
  ];
  const candidate = candidates.find((url) => fs.existsSync(url));
  if (!candidate) throw new Error("Synthetic evaluation fixture is missing. Run from the Saldo source checkout.");
  return fileURLToPath(candidate);
}

export function readEvaluationCases(file = defaultEvaluationPath()): EvaluationCase[] {
  if (fs.statSync(file).size > 5 * 1024 * 1024) throw new Error("Benchmark exceeds the 5 MB limit.");
  let input: unknown;
  try { input = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { throw new Error("Benchmark must be valid JSON. Its contents have not been logged."); }
  const parsed = benchmarkSchema.safeParse(input);
  if (!parsed.success) {
    const locations = parsed.error.issues.slice(0, 5).map((issue) => issue.path.join(".")).join(", ");
    throw new Error(`Invalid benchmark fields: ${locations}. Values have not been logged.`);
  }
  if (new Set(parsed.data.cases.map((item) => item.id)).size !== parsed.data.cases.length) {
    throw new Error("Benchmark case IDs must be unique.");
  }
  return parsed.data.cases as EvaluationCase[];
}

const ratio = (numerator: number, denominator: number) => denominator ? Number((numerator / denominator).toFixed(4)) : null;

export async function evaluateClassification(
  cases: EvaluationCase[], provider: ClassificationProvider = localProvider, timeoutMs = 5000,
) {
  if (!cases.length || cases.length > 1000) throw new Error("Evaluate between 1 and 1000 cases.");
  let suggestions = 0, abstentions = 0, providerFailures = 0;
  let kindLabels = 0, kindPredictions = 0, kindCorrect = 0;
  let categoryLabels = 0, categoryPredictions = 0, categoryCorrect = 0;
  let requiredReviews = 0, flaggedRequiredReviews = 0, unnecessaryReviews = 0;
  for (const item of cases) {
    if (item.gold.classification !== undefined) kindLabels++;
    if (item.gold.category !== undefined) categoryLabels++;
    if (item.gold.requiresReview) requiredReviews++;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const output = await Promise.race([
        provider.classify({ features: item.features, categories: item.categories, knowledge: item.knowledge }, controller.signal),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new Error("Evaluation timeout")); }, timeoutMs);
        }),
      ]);
      const completeSuggestion = !output.requiresCorrection && output.classification !== null
        && output.category !== null && output.excludeFromSpending !== null;
      if (completeSuggestion) suggestions++; else abstentions++;
      // Score each proposed field even if another field still requires review.
      // Missing predictions stay in end-to-end denominators and never count as correct.
      if (item.gold.classification !== undefined && output.classification !== null) {
        kindPredictions++;
        if (output.classification === item.gold.classification) kindCorrect++;
      }
      if (item.gold.category !== undefined && output.category !== null) {
        categoryPredictions++;
        if (output.category === item.gold.category) categoryCorrect++;
      }
      if (item.gold.requiresReview && !completeSuggestion) flaggedRequiredReviews++;
      if (!item.gold.requiresReview && !completeSuggestion) unnecessaryReviews++;
    } catch {
      // No raw provider errors or transaction text leave this aggregate report.
      providerFailures++; abstentions++;
      if (item.gold.requiresReview) flaggedRequiredReviews++;
      else unnecessaryReviews++;
    } finally {
      if (timer) clearTimeout(timer);
      controller.abort();
    }
  }
  return {
    version: 1, provider: { id: provider.id, version: provider.version }, cases: cases.length,
    suggestions, abstentions, providerFailures,
    suggestionCoverage: ratio(suggestions, cases.length), abstentionRate: ratio(abstentions, cases.length),
    economicKind: { labeled: kindLabels, predicted: kindPredictions, correct: kindCorrect,
      accuracyOnPredicted: ratio(kindCorrect, kindPredictions), endToEndAccuracy: ratio(kindCorrect, kindLabels) },
    category: { labeled: categoryLabels, predicted: categoryPredictions, correct: categoryCorrect,
      accuracyOnPredicted: ratio(categoryCorrect, categoryPredictions), endToEndAccuracy: ratio(categoryCorrect, categoryLabels) },
    review: { required: requiredReviews, flagged: flaggedRequiredReviews, unnecessary: unnecessaryReviews,
      recall: ratio(flaggedRequiredReviews, requiredReviews) },
    interpretation: "All suggestions require human approval. Scores are not calibrated probabilities. Synthetic results do not establish production accuracy.",
  };
}

async function main(args: string[]) {
  if (args.includes("--help")) {
    process.stdout.write("Usage: tsx research/evaluate-classification.ts [--file benchmark.json]\nRuns the local provider only, against synthetic defaults or an explicit local benchmark. No database is opened and no data is sent externally. Output contains aggregate metrics only.\n");
    return;
  }
  let file: string | undefined;
  if (args.length) {
    if (args.length !== 2 || args[0] !== "--file" || !args[1]) throw new Error("Expected --file benchmark.json or --help.");
    file = path.resolve(args[1]);
  }
  const report = await evaluateClassification(readEvaluationCases(file));
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.providerFailures) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : "Evaluation failed"}\n`);
    process.exitCode = 1;
  });
}
