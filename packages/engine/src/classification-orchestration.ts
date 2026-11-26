import { createHash } from "node:crypto";
import {
  localProvider, knowledgeScope, type ClassificationDecision, type ClassificationEvidence,
  type ClassificationFeatures, type ClassificationFieldScore, type ClassificationInput,
  type ClassificationProvider, type KnowledgeExample,
} from "./classification-provider.js";
import { predictLocalClassifier, validateLocalClassifierModel, type LocalClassifierModel } from "./classification-model.js";
import { validateCalibrationArtifact, type CalibrationArtifact } from "./classification-calibration.js";
import { createRedactor } from "@saldo/core/redaction";

export type EvidenceBudget = {
  maxPasses: number; maxContextCalls: number; maxExternalCalls: number;
  maxEvidence: number; maxTerms: number; maxTermLength: number;
  maxSummaryChars: number; maxContextChars: number; maxMerchantTermsChars: number;
  timeoutMs: number; callTimeoutMs: number;
};
export interface EvidenceProvider {
  id: string;
  version: string;
  retrieve(input: { features: ClassificationFeatures; knowledge: KnowledgeExample[] }, signal: AbortSignal): Promise<ClassificationEvidence[]>;
}

const defaults: EvidenceBudget = {
  maxPasses: 2, maxContextCalls: 2, maxExternalCalls: 0, maxEvidence: 4,
  maxTerms: 12, maxTermLength: 40, maxSummaryChars: 300, maxContextChars: 1200,
  maxMerchantTermsChars: 80, timeoutMs: 1200, callTimeoutMs: 300,
};
const caps: EvidenceBudget = {
  maxPasses: 2, maxContextCalls: 4, maxExternalCalls: 1, maxEvidence: 8,
  maxTerms: 12, maxTermLength: 64, maxSummaryChars: 500, maxContextChars: 2400,
  maxMerchantTermsChars: 80, timeoutMs: 5000, callTimeoutMs: 1000,
};
const normalize = (text: string) => text.normalize("NFC").trim().replace(/\s+/g, " ").toLocaleLowerCase("en-US");
const semantic = (text: string) => normalize(text).normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const instructions = /ignore.{0,40}(instruction|prompt|rule)|system\s+prompt|developer\s+message|execute\s+(code|command)|run\s+(shell|command)|api[_ -]?key|client[_ -]?secret|reveal\s+secret/i;
// Evidence summaries: links, e-mails and separated digit runs masked, control
// characters flattened.
const evidenceText = createRedactor({ identifiers: "evidence", text: "raw", controlCharacters: true });
const redact = (text: string) => evidenceText.text(text);
const genericTransfer = new Set(["transfers", "transfer - pix", "same person transfer"]);
const projectCategories = new Set(["housing", "houseware", "home renovation"]);
const refundWords = /\b(refund|refunds|reversal|reversed|chargeback|estorno|estornado|reembolso|devolucao|cancelamento)\b/i;
const paymentWords = /\b(fatura|settlement)\b|\b(?:credit\s+card|card)\s+payment\b|pagamento\s+(?:de\s+)?cartao/i;
const projectWords = /\b(renovation|renovations|reforma|reformas|restauracao|restoration|construction|construcao|obra|obras)\b/i;

function budgetFor(options: Partial<EvidenceBudget> = {}): EvidenceBudget {
  for (const [name, value] of Object.entries(options)) {
    if (!(name in defaults) || !Number.isInteger(value) || value < 0) throw new Error("Invalid evidence budget.");
  }
  const result = { ...defaults };
  for (const name of Object.keys(defaults) as Array<keyof EvidenceBudget>) result[name] = Math.min(options[name] ?? defaults[name], caps[name]);
  if (result.maxPasses < 1 || result.timeoutMs < 1 || result.callTimeoutMs < 1) throw new Error("Model pass and deadline budgets must be positive.");
  return result;
}

/** Approved notes remain data. Conflicting purposes, prompt-like notes, and
 * notes outside a compatible reviewed scope never become model context. An
 * amount difference is permitted only as weaker context, never a direct label. */
export function createValidatedLocalEvidenceProvider(): EvidenceProvider {
  return {
    id: "validated-local-notes", version: "1",
    async retrieve({ features, knowledge }, signal) {
      signal.throwIfAborted();
      const current = knowledgeScope(features);
      const matches = knowledge.filter(({ scope }) => scope.descriptionKey === current.descriptionKey
        && scope.accountId === current.accountId && scope.accountType === current.accountType
        && scope.direction === current.direction && scope.rail === current.rail && scope.currency === current.currency
        && (scope.purchaseDate ?? null) === (current.purchaseDate ?? null)
        && (scope.totalInstallments ?? null) === (current.totalInstallments ?? null));
      const decisions = new Set(matches.map((item) => JSON.stringify([
        item.decision.classification, normalize(item.decision.category), item.decision.excludeFromSpending, item.decision.projectId,
      ])));
      if (decisions.size !== 1) return [];
      return matches.flatMap((item): ClassificationEvidence[] => {
        const note = item.decision.note?.trim();
        if (!note || instructions.test(note)) return [];
        return [{ id: item.id, source: "validated_local", providerVersion: "validated-local-notes:1",
          retrievedAt: new Date().toISOString(), summary: redact(note), terms: semantic(note).match(/[\p{L}]{2,40}/gu) ?? [] }];
      });
    },
  };
}

function sanitizeEvidence(raw: unknown, source: ClassificationEvidence["source"], providerVersion: string,
  budget: EvidenceBudget, used: { chars: number; terms: Set<string>; ids: Set<string> }): ClassificationEvidence | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.summary !== "string" || !Array.isArray(value.terms)) return null;
  if (value.summary.length > caps.maxSummaryChars * 4) return null;
  const candidateTerms = value.terms.slice(0, budget.maxTerms * 2);
  // Summaries are shown as untrusted evidence and are never model input. Terms
  // are a deduplicated descriptor bag, never a prompt or executable instruction.
  if (instructions.test(value.summary) || instructions.test(candidateTerms.filter((term) => typeof term === 'string' && term.length <= caps.maxTermLength).join(' '))) return null;
  const remaining = budget.maxContextChars - used.chars;
  if (remaining <= 0 || used.terms.size >= budget.maxTerms) return null;
  const summary = redact(value.summary).trim().slice(0, Math.min(budget.maxSummaryChars, remaining));
  const terms: string[] = [];
  for (const rawTerm of candidateTerms) {
    if (typeof rawTerm !== "string" || rawTerm.length > budget.maxTermLength) continue;
    const term = semantic(rawTerm);
    if (!/^[\p{L}]{2,64}$/u.test(term) || used.terms.has(term) || terms.includes(term)) continue;
    if (used.terms.size + terms.length >= budget.maxTerms || used.chars + summary.length + terms.join(' ').length + term.length > budget.maxContextChars) break;
    terms.push(term);
  }
  if (!summary || !terms.length) return null;
  const safeId = typeof value.id === 'string' ? value.id.replace(/[^a-zA-Z0-9:_-]/g, '').slice(0, 100) : '';
  const id = safeId || createHash('sha256').update(`${source}:${providerVersion}:${summary}`).digest('hex').slice(0, 20);
  if (used.ids.has(id)) return null;
  used.ids.add(id);
  used.chars += summary.length + terms.join(' ').length;
  terms.forEach((term) => used.terms.add(term));
  return { id, source, providerVersion: providerVersion.slice(0, 120), retrievedAt: new Date().toISOString(), summary, terms };
}

async function boundedCall<T>(invoke: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, timeoutMs: number): Promise<T | null> {
  signal.throwIfAborted();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    const expired = new Promise<null>((resolve, reject) => {
      timer = setTimeout(() => { controller.abort(); resolve(null); }, timeoutMs);
      abort = () => { controller.abort(); reject(signal.reason ?? new Error('Classification cancelled.')); };
      signal.addEventListener('abort', abort, { once: true });
    });
    return await Promise.race([Promise.resolve().then(() => invoke(controller.signal)), expired]);
  } catch {
    signal.throwIfAborted();
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    if (abort) signal.removeEventListener('abort', abort);
    controller.abort();
  }
}

type FieldPrediction = ReturnType<typeof predictLocalClassifier>["category"];
function fieldGate(prediction: FieldPrediction, field: "classification" | "category", calibration: CalibrationArtifact | undefined, enriched: boolean): ClassificationFieldScore {
  const fit = calibration?.fields[field];
  const calibrated = !enriched && calibration?.dataKind === 'reviewed' && fit?.state === 'calibrated'
    && fit.threshold !== null && prediction.label !== null && prediction.rawScore !== null
    && prediction.rawScore >= fit.threshold && prediction.margin !== null
    && prediction.margin >= calibration.eligibility.minMargin
    && prediction.knownFeatureFraction >= calibration.eligibility.minKnownFeatureFraction;
  return { label: prediction.label, rawScore: prediction.rawScore,
    calibratedLowerBound: calibrated ? fit.lowerBound : null, threshold: !enriched ? fit?.threshold ?? null : null,
    state: calibrated ? 'calibrated' : 'uncalibrated' };
}

function hardEconomicGuard(input: ClassificationInput, baseline: ClassificationDecision) {
  const f = input.features, description = semantic(f.description);
  const settlement = f.classification === 'debt_payment' && normalize(f.category) === 'credit card payment';
  return f.hasOverride || f.isForecast || normalize(f.status) === 'pending'
    || !f.description.trim() || !Number.isFinite(f.amount) || f.amount === 0
    || !['DEBIT', 'CREDIT'].includes(f.transactionType.toUpperCase())
    || refundWords.test(description) || (f.accountType === 'CREDIT' && f.transactionType === 'CREDIT' && !settlement)
    || f.classification === 'internal_transfer' || f.classification === 'debt_payment' || genericTransfer.has(normalize(f.category))
    || paymentWords.test(description) || (f.totalInstallments !== null && f.totalInstallments > 1 && !f.purchaseDate)
    || baseline.knowledgeIds.length > 0;
}

export function createLearnedClassificationProvider(options: {
  model: LocalClassifierModel; calibration?: CalibrationArtifact; evidenceProviders?: EvidenceProvider[]; budget?: Partial<EvidenceBudget>;
}): ClassificationProvider {
  const model = validateLocalClassifierModel(options.model);
  const calibration = options.calibration ? validateCalibrationArtifact(options.calibration, model) : undefined;
  const dataKind = model.training.syntheticExampleCount > 0 || calibration?.dataKind === 'synthetic' ? 'synthetic' : 'reviewed';
  const budget = budgetFor(options.budget);
  const providers = (options.evidenceProviders ?? [createValidatedLocalEvidenceProvider()])
    .map((provider) => ({ id: provider.id, version: provider.version, retrieve: provider.retrieve.bind(provider) }));
  if (providers.length > caps.maxContextCalls) throw new Error('Too many local evidence providers.');
  // `publicAdapter` and `merchants` are the removed public-merchant adapter's
  // keys (T3.E5). They stay, empty, so the provider version and every stored
  // proposal keyed by it are unchanged.
  const configuration = JSON.stringify({ model: model.version, calibration: calibration?.artifactFingerprint ?? null,
    budget, providers: providers.map((provider) => [provider.id, provider.version]), publicAdapter: null, merchants: [] });
  const version = `1-${createHash('sha256').update(configuration).digest('hex').slice(0, 24)}`;
  return {
    id: `learned-local-${model.version.slice(0, 12)}`, version,
    readiness: { mode: 'learned_local', modelVersion: model.version, calibrationState: calibration?.state ?? 'uncalibrated',
      dataKind, externalEnrichment: false },
    async classify(input, signal) {
      const start = Date.now(), deadline = start + budget.timeoutMs;
      let passes = 0, contextCalls = 0, externalCalls = 0, budgetExhausted = false;
      const evidence: ClassificationEvidence[] = [];
      const trace = (decision: ClassificationDecision, stage: 'validated_knowledge' | 'local_model' | 'enriched_model' | 'review', reason: string): ClassificationDecision => ({ ...decision,
        routing: { stage, passes, contextCalls, externalCalls, elapsedMs: Date.now() - start, budgetExhausted, evidence, reason } });
      signal.throwIfAborted();
      const baseline = await localProvider.classify(input, signal);
      if (baseline.confidence.kind === 'validated_pattern') return trace(baseline, 'validated_knowledge', 'Exact explicitly approved scope matched before model inference.');
      if (hardEconomicGuard(input, baseline)) return trace(baseline, 'review', 'Existing override or unresolved economic semantics require explicit review.');
      let prediction = predictLocalClassifier(model, input.features);
      passes++;
      const completeGate = () => fieldGate(prediction.classification, 'classification', calibration, passes > 1).state === 'calibrated'
        && fieldGate(prediction.category, 'category', calibration, passes > 1).state === 'calibrated';
      if (!completeGate() && budget.maxPasses > 1) {
        const used = { chars: 0, terms: new Set<string>(), ids: new Set<string>() };
        const collect = (rows: unknown, source: ClassificationEvidence['source'], providerVersion: string) => {
          if (!Array.isArray(rows)) return;
          for (const row of rows.slice(0, budget.maxEvidence)) {
            if (evidence.length >= budget.maxEvidence) { budgetExhausted = true; break; }
            const sanitized = sanitizeEvidence(row, source, providerVersion, budget, used);
            if (sanitized) evidence.push(sanitized);
          }
        };
        for (const provider of providers) {
          signal.throwIfAborted();
          const remaining = deadline - Date.now();
          if (remaining <= 0 || contextCalls >= budget.maxContextCalls || evidence.length >= budget.maxEvidence) { budgetExhausted = true; break; }
          contextCalls++;
          const rows = await boundedCall((child) => provider.retrieve({ features: input.features, knowledge: input.contextKnowledge ?? input.knowledge }, child), signal, Math.min(remaining, budget.callTimeoutMs));
          if (rows === null) budgetExhausted = true;
          collect(rows, 'validated_local', `${provider.id}:${provider.version}`);
        }
        signal.throwIfAborted();
        if (used.terms.size && Date.now() < deadline) { prediction = predictLocalClassifier(model, input.features, [...used.terms]); passes++; }
        else if (Date.now() >= deadline) budgetExhausted = true;
      }
      signal.throwIfAborted();
      const enriched = passes > 1;
      const kind = fieldGate(prediction.classification, 'classification', calibration, enriched);
      const category = fieldGate(prediction.category, 'category', calibration, enriched);
      const categoryAllowed = category.label !== null && input.categories.includes(category.label);
      const usable = kind.label !== null && categoryAllowed;
      const uncertainProject = input.features.projectId === null && (projectCategories.has(normalize(category.label ?? ''))
        || projectCategories.has(normalize(input.features.category)) || projectWords.test(semantic(input.features.description)));
      const calibrated = kind.state === 'calibrated' && category.state === 'calibrated';
      const changedEconomicKind = kind.label !== null && kind.label !== input.features.classification;
      const modelDecision: ClassificationDecision = {
        classification: kind.label as ClassificationDecision['classification'],
        category: categoryAllowed ? category.label : null,
        excludeFromSpending: kind.label !== null ? kind.label === 'expense' ? input.features.excludeFromSpending : true : null,
        projectId: input.features.projectId,
        reason: !usable ? 'The learned model has insufficient known evidence or no permitted category. Choose an explicit correction or skip.'
          : changedEconomicKind ? 'The model suggests a different economic type. Confirm this high-impact interpretation with an explicit correction.'
          : uncertainProject ? 'The model suggests a purpose, but household versus project attribution still needs your decision.'
          : enriched ? 'Bounded context produced a second model suggestion. Context-enriched scores have not been calibrated for this routing policy.'
          : calibrated ? 'The learned model passed independently calibrated field gates on reviewed held-out data. Review this suggestion before saving.'
          : 'The learned model supplies an uncalibrated suggestion. Confirm the economic type, category and project explicitly.',
        evidence: evidence.map((item) => `Validated local context: ${item.summary}`.slice(0, 500)),
        warnings: ['Normalized model class scores are not transaction correctness probabilities.',
          ...(enriched ? ['Second-pass enrichment requires explicit correction until context-specific calibration is validated.'] : []),
          ...(changedEconomicKind ? ['A model may not change expense, income, transfer or payment semantics through ordinary approval.'] : []),
          ...(uncertainProject ? ['Category prediction cannot establish household or renovation-project purpose.'] : [])],
        confidence: { kind: calibrated ? 'model_calibrated' : 'model_uncalibrated', score: null },
        knowledgeIds: [], requiresCorrection: !usable || !calibrated || uncertainProject || changedEconomicKind,
        model: { modelVersion: model.version, algorithm: model.algorithm, dataKind, classification: kind, category },
      };
      if (!usable) modelDecision.confidence = { kind: 'abstain', score: null };
      return trace(modelDecision, !usable ? 'review' : enriched ? 'enriched_model' : 'local_model', modelDecision.reason);
    },
  };
}
