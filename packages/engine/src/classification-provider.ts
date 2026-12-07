import type { Classification } from "@saldo/core/changes";

export type ClassificationFeatures = {
  id: string;
  description: string;
  amount: number;
  currency: string;
  date: string;
  accountId: string;
  accountType: string;
  transactionType: string;
  rail: string | null;
  category: string;
  classification: Classification;
  excludeFromSpending: boolean;
  hasOverride: boolean;
  status: string;
  isForecast: boolean;
  purchaseDate: string | null;
  totalInstallments: number | null;
  installmentNumber: number | null;
  planningMonth: string;
  projectId: string | null;
};

// Intentionally narrow: the review UI describes this exact scope before opt-in.
// A similar name, a different account, or a changed amount is not the same fact.
export type KnowledgeScope = {
  descriptionKey: string;
  accountId: string;
  accountType: string;
  direction: string;
  rail: string | null;
  currency: string;
  amount: number;
  purchaseDate?: string | null;
  totalInstallments?: number | null;
};

export type ReviewedDecision = {
  classification: Classification;
  category: string;
  excludeFromSpending: boolean;
  projectId: string | null;
  note?: string | null;
};

export type KnowledgeExample = { id: string; scope: KnowledgeScope; decision: ReviewedDecision };

export type ClassificationEvidence = {
  id: string; source: "validated_local" | "public_merchant"; providerVersion: string;
  retrievedAt: string; summary: string; terms: string[]; url?: string;
};
export type ClassificationFieldScore = {
  label: string | null; rawScore: number | null; calibratedLowerBound: number | null;
  threshold: number | null; state: "uncalibrated" | "calibrated";
};
export type ClassificationModelDiagnostics = {
  modelVersion: string; algorithm: string; dataKind: "synthetic" | "reviewed";
  classification: ClassificationFieldScore; category: ClassificationFieldScore;
};
export type ClassificationRoutingTrace = {
  stage: "validated_knowledge" | "local_model" | "enriched_model" | "review";
  passes: number; contextCalls: number; externalCalls: number; elapsedMs: number;
  budgetExhausted: boolean; evidence: ClassificationEvidence[]; reason: string;
};

export type ReviewedSourceReceipt = {
  reviewId: string; transactionId: string; afterFingerprint: string; reviewFingerprint: string;
};
export type JevCategorySuggestion = {
  model: "jev-1.13.0"; status: "suggested" | "unavailable";
  alternatives: Array<{ category: string; probability: number }>;
  needsReview: boolean; nativeConfidence: number | null; economicTypeDisagrees: boolean;
  examplesUsed: number; reviewEvidence: ReviewedSourceReceipt[];
};

export type ClassificationDecision = {
  classification: Classification | null;
  category: string | null;
  excludeFromSpending: boolean | null;
  projectId: string | null;
  reason: string;
  evidence: string[];
  warnings: string[];
  confidence: { kind: "heuristic" | "validated_pattern" | "abstain" | "model_uncalibrated" | "model_calibrated"; score: number | null };
  knowledgeIds: string[];
  requiresCorrection: boolean;
  model?: ClassificationModelDiagnostics;
  routing?: ClassificationRoutingTrace;
  jev?: JevCategorySuggestion;
};

export type ClassificationInput = {
  features: ClassificationFeatures;
  categories: string[];
  knowledge: KnowledgeExample[];
  // Compatible reviewed context is weaker than an exact reusable pattern. It
  // may support an explicitly review-required second pass, never a direct label.
  contextKnowledge?: KnowledgeExample[];
};

export interface ClassificationProvider {
  id: string;
  version: string;
  readiness?: { mode: "local_evidence" | "learned_local" | "jev_review"; modelVersion?: string; calibrationState: "uncalibrated" | "calibrated";
    dataKind?: "synthetic" | "reviewed"; externalEnrichment: boolean };
  /** Recheck only the reviewed examples actually used, never global review age. */
  isDecisionCurrent?(decision: ClassificationDecision): boolean;
  classify(input: ClassificationInput, signal: AbortSignal): Promise<ClassificationDecision>;
}

const key = (value: string) => value.normalize("NFC").trim().replace(/\s+/g, " ").toLocaleLowerCase("en-US");
const upper = (value: string) => value.trim().toLocaleUpperCase("en-US");
const cents = (amount: number) => Math.round(Math.abs(amount) * 100) / 100;
const hasInstallments = (features: ClassificationFeatures) =>
  Number.isInteger(features.totalInstallments) && Number(features.totalInstallments) > 1;

function descriptionKey(features: ClassificationFeatures) {
  const description = key(features.description);
  if (!hasInstallments(features) || !features.purchaseDate || !Number.isInteger(features.installmentNumber)) return description;
  const suffix = /\s+(\d{1,2})\/(\d{1,2})$/.exec(description);
  // Strip only a confirmed installment marker, retaining all other digits and
  // words. Purchase date and plan size remain mandatory parts of the scope.
  if (!suffix || Number(suffix[1]) !== features.installmentNumber || Number(suffix[2]) !== features.totalInstallments) return description;
  return description.slice(0, suffix.index).trim();
}

export function knowledgeScope(features: ClassificationFeatures): KnowledgeScope {
  return {
    descriptionKey: descriptionKey(features),
    accountId: features.accountId,
    accountType: upper(features.accountType),
    direction: upper(features.transactionType),
    rail: features.rail == null ? null : upper(features.rail),
    currency: upper(features.currency),
    amount: cents(features.amount),
    ...(hasInstallments(features) ? { purchaseDate: features.purchaseDate, totalInstallments: features.totalInstallments } : {}),
  };
}

export function matchesScope(scope: KnowledgeScope, features: ClassificationFeatures): boolean {
  if (!features.description.trim() || !features.accountId || !Number.isFinite(features.amount)) return false;
  const current = knowledgeScope(features);
  if (hasInstallments(features) && (!features.purchaseDate || !scope.purchaseDate)) return false;
  return scope.descriptionKey === current.descriptionKey && scope.accountId === current.accountId
    && scope.accountType === current.accountType && scope.direction === current.direction
    && scope.rail === current.rail && scope.currency === current.currency && scope.amount === current.amount
    && (scope.purchaseDate ?? null) === (current.purchaseDate ?? null)
    && (scope.totalInstallments ?? null) === (current.totalInstallments ?? null);
}

function abstain(reason: string, warnings: string[] = []): ClassificationDecision {
  return { classification: null, category: null, excludeFromSpending: null, projectId: null,
    reason, evidence: [], warnings, confidence: { kind: "abstain", score: null }, knowledgeIds: [], requiresCorrection: true };
}

function decisionKey(decision: ReviewedDecision) {
  // Factual notes are not labels. Different notes do not create a false conflict.
  return JSON.stringify([decision.classification, key(decision.category), decision.excludeFromSpending, decision.projectId]);
}

const genericCategories = new Set(["uncategorized", "transfers", "transfer - pix", "same person transfer", "other", "others"]);
const projectCategories = new Set(["housing", "houseware", "home renovation"]);
/** Words that mark a possible refund or reversal, matched on text without accents. Chat's web lookup refuses to search
 * a transaction that holds one (assistant's web-lookup.ts). */
export const refundWords = /\b(refund|refunds|reversal|reversed|chargeback|estorno|estornado|reembolso|devolucao|cancelamento)\b/i;
/** Words that may settle a credit-card bill. Chat's web lookup never searches a text with them. */
export const settlementWords = /\b(fatura|settlement)\b|\b(?:credit\s+card|card)\s+payment\b|pagamento\s+(?:de\s+)?cartao/i;
const projectWords = /\b(renovation|renovations|reforma|reformas|restauracao|restoration|construction|construcao|obra|obras)\b/i;

/** Offline evidence baseline. Scores are deliberately null until calibration on
 * adjudicated Saldo examples; every output is a human-review proposal only. */
export const localProvider: ClassificationProvider = {
  id: "local-evidence",
  version: "1",
  readiness: { mode: "local_evidence", calibrationState: "uncalibrated", externalEnrichment: false },
  async classify(input, signal) {
    signal.throwIfAborted();
    const { features, categories, knowledge } = input;
    // JavaScript word boundaries are ASCII-oriented. Strip combining accents
    // before semantic keyword matching so devolução/cartão remain whole words.
    const semanticDescription = features.description.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const canonical = new Map(categories.map((category) => [key(category), category]));
    if (features.hasOverride) {
      return { ...abstain("This transaction already has an explicit correction. Keep it unless you intentionally review a replacement."),
        classification: features.classification, category: features.category,
        excludeFromSpending: features.excludeFromSpending, projectId: features.projectId };
    }
    if (!Number.isFinite(features.amount) || features.amount === 0 || !features.description.trim()
      || !["CREDIT", "DEBIT"].includes(upper(features.transactionType))) {
      return abstain("The available amount, direction, or description is insufficient to suggest an economic purpose.");
    }
    if (features.isForecast || upper(features.status) === "PENDING") {
      return abstain("This transaction is pending. Review the posted transaction before learning a reusable pattern.");
    }
    const knownSettlement = features.classification === "debt_payment" && key(features.category) === "credit card payment";
    if (refundWords.test(semanticDescription) || (upper(features.accountType) === "CREDIT"
      && upper(features.transactionType) === "CREDIT" && !knownSettlement)) {
      return abstain("A possible refund, reversal, or card credit needs review. The current ledger does not represent refund netting.",
        ["Do not treat a refund as new income or force it into an absolute-value expense. Inspect the original purchase and choose the existing ledger treatment deliberately."]);
    }
    if (hasInstallments(features) && !features.purchaseDate) {
      return abstain("This installment has no reliable purchase date. Its purchase group cannot be established safely.");
    }
    const matches = knowledge.filter((example) => matchesScope(example.scope, features));
    if (matches.length) {
      const distinct = new Set(matches.map((example) => decisionKey(example.decision)));
      if (distinct.size > 1) return { ...abstain("Approved examples disagree within this exact scope. Correct the transaction and resolve the conflicting patterns."),
        knowledgeIds: matches.map((example) => example.id) };
      const chosen = matches[0].decision;
      const category = canonical.get(key(chosen.category));
      if (!category) return { ...abstain("The approved pattern refers to a category that is no longer available."), knowledgeIds: matches.map((example) => example.id) };
      return { classification: chosen.classification, category, excludeFromSpending: chosen.excludeFromSpending,
        projectId: chosen.projectId, reason: "Matches an explicitly approved pattern in the same account, direction, payment rail, currency, description, and amount.",
        evidence: [`${matches.length} approved pattern${matches.length === 1 ? "" : "s"} support this decision.`,
          ...(hasInstallments(features) ? ["The purchase date and installment total also match."] : [])],
        warnings: ["A scoped match is evidence, not a calibrated probability of correctness."],
        confidence: { kind: "validated_pattern", score: null }, knowledgeIds: matches.map((example) => example.id), requiresCorrection: false };
    }
    const transferLabel = ["transfers", "transfer - pix", "same person transfer"].includes(key(features.category));
    if (!knownSettlement && (features.classification === "internal_transfer" || transferLabel
      || (upper(features.rail ?? '') === 'PIX' && genericCategories.has(key(features.category))))) {
      return abstain("The imported label does not establish the payment's purpose. Inspect ownership, counterpart movements, and any intermediary-payment evidence.",
        ["A person name, generic transfer label, or matching amount alone cannot distinguish a purchase, self-transfer, loan, or reimbursement."]);
    }
    if (!knownSettlement && settlementWords.test(semanticDescription)) {
      return abstain("This may settle a credit-card bill. Confirm the payment relationship before counting it as a purchase.");
    }
    if (genericCategories.has(key(features.category))) {
      return abstain("No approved pattern identifies this transaction's purpose. Choose its economic type and category, or skip it until you have more context.");
    }
    const category = canonical.get(key(features.category));
    if (!category || features.classification === "other") {
      return abstain("There is no approved pattern or usable canonical category for this transaction. Choose its purpose and category.");
    }
    const uncertainProject = features.projectId == null && (projectCategories.has(key(category)) || projectWords.test(semanticDescription));
    return {
      classification: features.classification, category, excludeFromSpending: features.excludeFromSpending,
      projectId: features.projectId,
      reason: uncertainProject ? "This may be household upkeep or a separate renovation project. Confirm its purpose and project attribution."
        : knownSettlement ? "The imported canonical label identifies a credit-card settlement." : "The existing imported category supplies a review suggestion; no approved personal pattern matched.",
      evidence: [knownSettlement ? "Settlement classification is separate from purchase spending." : "The suggestion preserves the current economic interpretation and canonical category."],
      warnings: ["This suggestion has not been calibrated on reviewed Saldo examples.",
        uncertainProject ? "Choose household or a specific project explicitly; category evidence does not establish that purpose."
          : "Category evidence alone does not establish household versus project purpose."],
      confidence: { kind: "heuristic", score: null }, knowledgeIds: [], requiresCorrection: uncertainProject,
    };
  },
};
