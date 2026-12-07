// The public company registry client, its CNPJ validation and its cache. Every CNPJ here is invented, built from a
// made-up base with computed check digits (the Receita Federal's own worked example for the alphanumeric form
// included), and every name, city and activity is invented. No test touches the network: the client gets a fake fetch.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  COMPANY_REGISTRY, type CompanyCacheEntry, type CompanyRecord, CompanyRegistryError, cnpjCheckDigits, containsCpf, createCompanyRegistryClient, FOUND_TTL_MS, isPersonDocument, lookupCompanies, mayHoldCpf,
  normalizeCnpj, NOT_FOUND_TTL_MS, readCompanyCache, type RegistryFetch, writeCompanyCache,
} from "../src/company-registry.js";
import { connectDatabase, openDatabase } from "../src/database.js";

const cnpj = (base: string) => `${base}${cnpjCheckDigits(base)}`;
const punctuated = (value: string) => `${value.slice(0, 2)}.${value.slice(2, 5)}.${value.slice(5, 8)}/${value.slice(8, 12)}-${value.slice(12)}`;
const NUMERIC = cnpj("112223330001"), OTHER = cnpj("987654320001"), ALPHA = cnpj("12ABC34501DE");

/** A registry answer in the provider's shape, with the partner list and contact fields Saldo must drop. */
const answer = (value: string, overrides: Record<string, unknown> = {}) => ({
  cnpj: value, razao_social: "PADARIA INVENTADA DO EXEMPLO LTDA", nome_fantasia: "PAO DE TESTE", cnae_fiscal: 1091102,
  cnae_fiscal_descricao: "Fabricação de produtos de padaria e confeitaria com predominância de produção própria",
  cnaes_secundarios: [{ codigo: 4721102, descricao: "Padaria e confeitaria com predominância de revenda" }, { codigo: 0, descricao: "" }],
  municipio: "CIDADE INVENTADA", uf: "SP", descricao_situacao_cadastral: "ATIVA",
  qsa: [{ nome_socio: "Zorbina Quuxwell Plimth", cnpj_cpf_do_socio: "***000000**" }], email: ["contato", "example.test"].join("@"), ddd_telefone_1: "1100000000",
  logradouro: "RUA INVENTADA", ...overrides,
});
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

interface Sent { url: string; init: RequestInit }
function fakeFetch(handler: (url: string, init: RequestInit, index: number) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const fetch: RegistryFetch = async (url, init) => { sent.push({ url, init }); return handler(url, init, sent.length - 1); };
  return { fetch, sent };
}
const failure = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { if (error instanceof CompanyRegistryError) return error.reason; throw error; }
  assert.fail("expected a registry error");
};

describe("CNPJ validation", () => {
  it("computes Receita Federal's check digits, for the numeric and the alphanumeric form", () => {
    assert.equal(cnpjCheckDigits("112223330001"), "81");
    // The worked example in the Receita Federal's and Serpro's material on the alphanumeric CNPJ.
    assert.equal(cnpjCheckDigits("12ABC34501DE"), "35");
  });

  it("accepts a valid CNPJ with or without punctuation, in either form, and returns it as 14 upper-case characters", () => {
    assert.equal(normalizeCnpj(NUMERIC), NUMERIC);
    assert.equal(normalizeCnpj(punctuated(NUMERIC)), NUMERIC);
    assert.equal(normalizeCnpj(` ${punctuated(OTHER)} `), OTHER);
    assert.equal(normalizeCnpj(ALPHA), "12ABC34501DE35");
    assert.equal(normalizeCnpj(punctuated(ALPHA).toLowerCase()), ALPHA);
  });

  it("refuses wrong check digits, lengths and characters, a repeated character and anything that is not text", () => {
    const wrong = `${NUMERIC.slice(0, 13)}${(Number(NUMERIC[13]) + 1) % 10}`;
    for (const value of [wrong, `${ALPHA.slice(0, 12)}53`, NUMERIC.slice(1), `${NUMERIC}0`, `${ALPHA.slice(0, 12)}3A`, "0".repeat(14), "1".repeat(14),
      `${NUMERIC.slice(0, 4)}#${NUMERIC.slice(5)}`, `${NUMERIC.slice(0, 4)}Ç${NUMERIC.slice(5)}`, "", "x".repeat(50)]) assert.equal(normalizeCnpj(value), null, value);
    for (const value of [Number(NUMERIC), null, undefined, { value: NUMERIC }]) assert.equal(normalizeCnpj(value), null);
  });
});

/** A CPF from an invented nine-digit base, its two check digits computed by the standard rule. */
function cpfOf(base: string) {
  const digit = (text: string) => { const sum = [...text].reduce((total, char, index) => total + Number(char) * (text.length + 1 - index), 0); return (sum * 10) % 11 % 10; };
  const first = digit(base);
  return `${base}${first}${digit(`${base}${first}`)}`;
}
const validCpf = (digits: string) => /^\d{11}$/.test(digits) && cpfOf(digits.slice(0, 9)) === digits;

describe("a person's document", () => {
  // Invented: a CPF with valid check digits, the same digits with a wrong last one, and a valid alphanumeric CNPJ whose
  // last eleven characters are digits.
  const person = cpfOf("318274659"), wrong = `${person.slice(0, 10)}${(Number(person[10]) + 1) % 10}`, LETTERED = cnpj("ABC123456789");
  // Invented too: a CPF whose digits, after the letters CPF, also pass as an alphanumeric CNPJ.
  const labelled = cpfOf("695217785");
  const split = (value: string, cuts: number[], separators: string | string[]) => {
    let text = "", from = 0;
    cuts.forEach((cut, index) => { text += value.slice(from, cut) + (Array.isArray(separators) ? separators[index] : separators); from = cut; });
    return text + value.slice(from);
  };
  /** The conventional grouping, 3-3-3-2. */
  const conventional = (value: string, separators: string | string[]) => split(value, [3, 6, 9], separators);
  const dotted = conventional(person, [".", ".", "-"]);

  // Free text that holds a CPF, with the eleven digits that must not survive. The conventional grouping is a CPF whatever
  // stands beside it and whatever its check digits; so is a bare run of eleven digits on its own; any other grouping of
  // eleven digits is one when its check digits are valid, as a real CPF's always are.
  const mustStrip: Array<[string, string, string]> = [
    ["round 4: spaced beside a date", `EMPRESA CPF ${conventional(person, " ")} 10/08/2026`, person],
    ["round 4: spaced after a number", `LOJA 2 ${conventional(person, " ")}`, person],
    ["dotted", `LOJA ${dotted} FIM`, person],
    ["slashes", `LOJA ${conventional(person, "/")} FIM`, person],
    ["slash before the last group", `LOJA ${conventional(person, [".", ".", "/"])} FIM`, person],
    ["wide separators", `LOJA ${conventional(person, " / ")} FIM`, person],
    ["several spaces", `LOJA ${conventional(person, "   ")} FIM`, person],
    ["en dash and tab", `LOJA ${conventional(person, ["\t", "–", "–"])} FIM`, person],
    ["no-break spaces", `LOJA ${conventional(person, "\u00a0")} FIM`, person],
    ["conventional grouping, wrong check digits", `LOJA ${conventional(wrong, " ")} FIM`, wrong],
    ["conventional grouping beside a date", `10/08 ${dotted}`, person],
    ["conventional grouping inside a longer number", `CODIGO 7 ${conventional(person, ".")} 8`, person],
    ["bare", `LOJA ${person} FIM`, person],
    ["bare, wrong check digits", `LOJA ${wrong} FIM`, wrong],
    ["bare, glued to letters", `CPF${person}FIM`, person],
    ["bare after an amount", `R$ 34,90 ${person}`, person],
    ["bare before an instalment", `${person} 03/10`, person],
    ["bare after a number", `12 ${person}`, person],
    ["bare after a number and a dot", `CONTA 12.${person}`, person],
    ["5-6 grouping", `LOJA ${split(person, [5], " ")} FIM`, person],
    ["2-5-4 grouping, mixed separators", `LOJA ${split(person, [2, 7], [" ", "."])} FIM`, person],
    ["four separators of three kinds", `LOJA ${split(person, [3, 4, 6, 9], [".", " ", ".", "-"])} FIM`, person],
    ["1-9-1 grouping", `LOJA ${split(person, [1, 10], " ")} FIM`, person],
    ["9-1-1 grouping, like an instalment", `LOJA ${split(person, [9, 10], [" ", "/"])}`, person],
    ["5-6 grouping after a number", `12 ${split(person, [5], " ")}`, person],
    ["5-6 grouping after a digit", `0 ${split(person, [5], " ")}`, person],
    ["5-6 grouping before a digit", `${split(person, [5], " ")} 7`, person],
    ["5-6 grouping after a date", `10/08/2026 ${split(person, [5], " ")}`, person],
    ["round 5: labelled, glued to the label, and an alphanumeric CNPJ with it", `LOJA CPF${labelled}`, labelled],
    ["round 5: labelled with a colon, glued, at the start", `cpf:${labelled} LOJA`, labelled],
    ["round 5: labelled, minus sign before the check digits", `LOJA CPF ${conventional(person, [".", ".", "\u2212"])}`, person],
    ["dashes outside the dash punctuation class", `LOJA ${conventional(person, ["\u2043", "\u02d7", "\u2796"])} FIM`, person],
    ["fullwidth and small hyphens", `LOJA ${conventional(person, ["\uff0d", "\ufe63", "\ufe58"])} FIM`, person],
    ["round 6: dotted label", `LOJA C.P.F. ${conventional(labelled, [".", ".", "-"])}`, labelled],
    ["round 6: spaced label, lower case, glued", `LOJA c p f${labelled} FIM`, labelled],
    ["round 6: labelled, an instalment marker glued to the check digits", `LOJA CPF ${dotted}03/10`, person],
  ];
  // Free text that holds no CPF. Phone numbers, a date followed by a reference and a boleto line whose eleven digits are
  // grouped otherwise, which the test checks have no valid CPF check digits; CNPJs in either form; card numbers; amounts.
  const card = ["4111", "1111", "1111", "1111"], boleto = ["23790.12345", "60000.123456", "78901.234567", "8", `9012${"0".repeat(4)}12345`].join(" ");
  // Of those, the ones whose digits, every sign removed, still hold eleven in a row with valid CPF check digits (a card
  // number of ones, the boleto line here, a longer number around the CPF's own digits): no removal touches them, but
  // registry text that holds them is dropped whole (round 10).
  const heldWhole = new Set(["boleto line", "card, spaced", "card, dashed", "card, bare", "card, 4-6-5", "twelve digits", "conventional grouping with a longer first group",
    "nine digits and three"]);
  const mustKeep: Array<[string, string]> = [
    ["numeric CNPJ", `FILIAL ${NUMERIC}`], ["numeric CNPJ, punctuated", `FILIAL ${punctuated(NUMERIC)}`], ["CNPJ beside a date", `10/08 ${punctuated(NUMERIC)}`],
    ["alphanumeric CNPJ", `FILIAL ${ALPHA}`], ["alphanumeric CNPJ, punctuated", `FILIAL ${punctuated(ALPHA)}`],
    ["alphanumeric CNPJ ending in eleven digits", `FILIAL ${LETTERED}`], ["the same, punctuated", `FILIAL ${punctuated(LETTERED)}`],
    ["phone, area code in brackets", "TEL (11) 91234-5678"], ["phone, area code apart", "TEL 11 91234-5678"], ["phone, country code", `TEL ${["+55", "11", "91234-5678"].join(" ")}`],
    ["landline", "TEL 11 3456-7890"], ["toll-free", "SAC 0800 123 4567"],
    ["date and a reference", "PEDIDO 10/08/2026 123"], ["boleto line", `LINHA ${boleto}`],
    ["card, spaced", `CARTAO ${card.join(" ")}`], ["card, dashed", `CARTAO ${card.join("-")}`], ["card, bare", `CARTAO ${card.join("")}`], ["card, 4-6-5", `CARTAO ${["3400", "123456", "78901"].join(" ")}`],
    ["amount", "VALOR R$ 314.159.265,35"], ["small amount", "VALOR R$ 1.234,56"],
    ["twelve digits", `CODIGO ${person}0 E 0${person}`], ["ten digits", `CODIGO ${person.slice(0, 10)}`],
    ["conventional grouping with a longer first group", `NUMERO 4${dotted}`], ["nine digits and three", `NUMERO ${person.slice(0, 9)}.${person.slice(9)}7`],
  ];

  it("holds the fixture's own premises: the grouped numbers it keeps have no valid CPF check digits", () => {
    assert.ok(validCpf(person) && !validCpf(wrong));
    assert.equal(normalizeCnpj(LETTERED), LETTERED);
    assert.match(LETTERED, /^[A-Z]{3}\d{11}$/);
    assert.ok(validCpf(labelled) && normalizeCnpj(`CPF${labelled}`) === `CPF${labelled}`);
    for (const digits of ["11912345678", "08001234567", "10082026123", "60000123456", "12345678901", "78901234567"]) assert.equal(validCpf(digits), false, digits);
  });

  it("finds a CPF in free text by the rules, and nothing in text that holds none", () => {
    for (const [label, text] of mustStrip) assert.equal(containsCpf(text), true, label);
    for (const [label, text] of mustKeep) assert.equal(containsCpf(text), false, label);
  });

  it("round 8: says text may hold a CPF when any eleven digits in a row, every separator removed, have valid check digits", () => {
    const wide = [...person].map((digit) => String.fromCharCode(0xff10 + Number(digit))).join("");
    for (const [label, text] of [...mustStrip.filter(([label]) => !label.includes("wrong check digits")).map(([label, text]) => [label, text] as const),
      ["glued to a marker, nothing after", `LOJA ${dotted}03/10`], ["glued to a marker, a token after", `LOJA ${dotted}03/10 BR`], ["underscores", `LOJA ${conventional(person, "_")}`],
      ["middle dot", `LOJA ${split(person, [4], "·")}`], ["full width", `LOJA ${wide}`], ["glued to letters", `LOJA${person}BR`], ["twelve digits", `CODIGO ${person}0`],
      ["after another digit", `NUMERO 4${dotted}`], ["a combining mark inside", `LOJA ${person.slice(0, 5)}́${person.slice(5)}`], ["a digit only NFKC leaves", "LOJA ٥"],
      ["more digits than are read", `LOJA ${"1 ".repeat(300)}`]] as const) assert.equal(mayHoldCpf(text), true, label);
    // Numbers whose every eleven digits in a row fail the check (asserted in the fixture's premises), and short ones.
    for (const text of ["TEL 11 91234-5678", "PEDIDO 10/08/2026 123", "LOJA 1134567890", "PADARIA 0042 03/10", "LOJA CANARIO", `FILIAL ${LETTERED}`, "VALOR R$ 1.234,56"]) {
      assert.equal(mayHoldCpf(text), false, text);
    }
    for (const text of [`${"9".repeat(100_000)}`, "1 ".repeat(100_000), `PADARIA${" ".repeat(100_000)}03/10`, "a1".repeat(100_000)]) {
      const started = performance.now();
      mayHoldCpf(text);
      assert.ok(performance.now() - started < 1_000, `${text.slice(0, 20)}: ${performance.now() - started} ms`);
    }
  });

  it("drops each CPF from a fresh registry answer and from a cached one, and leaves text that holds none as it is", async () => {
    const at = new Date("2026-10-15T12:00:00.000Z");
    const cachedWith = (tradeName: string, legalName = `X ${tradeName}`): CompanyCacheEntry => ({ cnpj: NUMERIC, status: "found", source: COMPANY_REGISTRY.host, fetchedAt: at.toISOString(),
      record: { cnpj: NUMERIC, legalName, tradeName, mainActivity: null, secondaryActivities: [], city: null, state: null, registrationStatus: null } });
    const served = async (text: string) => {
      const fresh = await createCompanyRegistryClient({ fetch: fakeFetch(() => json(answer(NUMERIC, { razao_social: `X ${text}`, nome_fantasia: text }))).fetch }).lookup(NUMERIC);
      const registry = createCompanyRegistryClient({ fetch: async () => { throw new Error("nothing is fetched for a fresh cache entry"); } });
      const cached = (await lookupCompanies({ cnpjs: [NUMERIC], cached: new Map([[NUMERIC, cachedWith(text)]]), client: registry, now: () => at })).results.get(NUMERIC);
      assert.ok(fresh.status === "found" && cached?.status === "found");
      return [fresh.record, cached.record].flatMap((record) => [record.legalName, record.tradeName ?? ""]);
    };
    for (const [label, text, digits] of mustStrip) {
      for (const kept of await served(text)) assert.ok(!containsCpf(kept) && !kept.replace(/\D/g, "").includes(digits), `${label}: ${kept}`);
    }
    for (const [label, text] of mustKeep.filter(([label]) => !heldWhole.has(label))) {
      const [freshLegal, freshTrade, cachedLegal, cachedTrade] = await served(text), whole = text.replace(/\s+/g, " ");
      assert.deepEqual([freshLegal, freshTrade, cachedLegal, cachedTrade], [`X ${whole}`, whole, `X ${whole}`, whole], label);
    }
    // Round 10: text no removal changes, whose digits with every sign removed still hold eleven in a row with a CPF's
    // check digits, is never returned in part: the field is dropped whole, fresh and cached alike.
    for (const [label, text] of mustKeep.filter(([label]) => heldWhole.has(label))) {
      const fresh = await createCompanyRegistryClient({ fetch: fakeFetch(() => json(answer(NUMERIC, { razao_social: "X", nome_fantasia: text }))).fetch }).lookup(NUMERIC);
      const registry = createCompanyRegistryClient({ fetch: async () => { throw new Error("nothing is fetched for a fresh cache entry"); } });
      const cached = (await lookupCompanies({ cnpjs: [NUMERIC], cached: new Map([[NUMERIC, cachedWith(text, "X")]]), client: registry, now: () => at })).results.get(NUMERIC);
      assert.deepEqual([fresh.status === "found" && fresh.record.tradeName, cached?.status === "found" && cached.record.tradeName], [null, null], label);
    }
    // Round 6: a labelled CPF ends at its eleventh digit, so what follows it stays: a valid alphanumeric CNPJ that starts
    // with digits, and the rest of a group an instalment marker is glued to.
    // Round 7: the label goes with its CPF, so neither a later pass nor cleaning the kept text again, as serving a cached
    // answer does, reads the label before a valid CNPJ whose first eleven digits are a valid CPF as labelling it.
    const GLUED = cnpj("12A123456789"), STARTS_CPF = cnpj(`${cpfOf("271828459")}7`);
    assert.ok(validCpf(STARTS_CPF.slice(0, 11)) && normalizeCnpj(STARTS_CPF) === STARTS_CPF);
    for (const [text, kept] of [[`EMPRESA CPF ${person} ${GLUED}`, `EMPRESA ${GLUED}`], [`LOJA CPF ${dotted}03/10`, "LOJA 03/10"], [`EMPRESA CPF ${person} ${STARTS_CPF}`, `EMPRESA ${STARTS_CPF}`],
      [`EMPRESA C.P.F.: ${dotted} ${punctuated(STARTS_CPF)}`, `EMPRESA ${punctuated(STARTS_CPF)}`]]) {
      assert.deepEqual(await served(text!), [`X ${kept}`, kept, `X ${kept}`, kept], text);
      assert.deepEqual(await served(kept!), [`X ${kept}`, kept, `X ${kept}`, kept], `${text}, cleaned again`);
    }
  });

  it("is a CPF field by its type first: a typed CNPJ that is valid is a company, even when its last eleven characters are digits", () => {
    for (const document of [{ type: "CPF", value: "anything" }, { type: " cpf ", value: NUMERIC }, { value: person }, { value: Number(person) }, { value: ` ${dotted} ` },
      { value: split(person, [5], " ") }, { value: conventional(person, "/") }, { value: conventional(wrong, ".") }, { type: "CNPJ", value: dotted }, { type: "CNPJ", value: person },
      { type: "other", value: person }, { value: `CPF ${dotted}` }, { value: `CPF ${conventional(labelled, [".", ".", "-"])}` }, { value: `CPF${labelled}` }, { value: ` cpf: ${labelled}` },
      { value: `CPF ${conventional(person, [".", ".", "\u2212"])}` }, { value: `C.P.F. ${conventional(labelled, [".", ".", "-"])}` }, { value: `c p f ${labelled}` },
      { value: `C.P.F.${labelled}` }]) assert.equal(isPersonDocument(document), true, JSON.stringify(document));
    for (const document of [{ type: "CNPJ", value: LETTERED }, { type: "cnpj", value: punctuated(LETTERED) }, { value: LETTERED }, { type: "CNPJ", value: punctuated(NUMERIC) }, { value: NUMERIC },
      { type: "CNPJ", value: `CPF${labelled}` },
      { value: ALPHA }, { value: person.slice(0, 10) }, { value: `${person}0` }, {}, null, "anything"]) assert.equal(isPersonDocument(document), false, JSON.stringify(document));
  });

  it("round 10: drops a whole field that may still hold a CPF once cleaned, CNPJs set aside, from a fresh answer and from a cached one", async () => {
    const at = new Date("2026-10-15T12:00:00.000Z"), wide = [...person].map((digit) => String.fromCharCode(0xff10 + Number(digit))).join("");
    const leaks = (value: unknown) => JSON.stringify(value).normalize("NFKC").replace(/\D/g, "").includes(person);
    const never = createCompanyRegistryClient({ fetch: async () => { throw new Error("nothing is fetched for a fresh cache entry"); } });
    const cachedWith = (record: Omit<CompanyRecord, "cnpj">): CompanyCacheEntry => ({ cnpj: NUMERIC, status: "found", source: COMPANY_REGISTRY.host, fetchedAt: at.toISOString(), record: { cnpj: NUMERIC, ...record } });
    for (const hidden of [conventional(person, "·"), wide, conventional(wide, "·"), split(person, [4], "·")]) {
      // In the trade name, the city, the status and an activity: that field goes, the rest of the record stays; a CNPJ
      // in a field is no CPF.
      const fresh = await createCompanyRegistryClient({ fetch: fakeFetch(() => json(answer(NUMERIC, {
        nome_fantasia: `LOJA ${hidden}`, municipio: `CIDADE ${hidden}`, cnae_fiscal_descricao: `Comercio ${hidden}`, descricao_situacao_cadastral: `ATIVA ${hidden}`,
        cnaes_secundarios: [{ codigo: 4721102, descricao: `Revenda ${hidden}` }, { codigo: 4721103, descricao: `Filial ${punctuated(NUMERIC)}` }],
      }))).fetch }).lookup(NUMERIC);
      assert.deepEqual(fresh, { status: "found", record: { cnpj: NUMERIC, legalName: "PADARIA INVENTADA DO EXEMPLO LTDA", tradeName: null, mainActivity: null,
        secondaryActivities: [{ code: "4721103", description: `Filial ${punctuated(NUMERIC)}` }], city: null, state: "SP", registrationStatus: null } }, hidden);
      const cached = (await lookupCompanies({ cnpjs: [NUMERIC], client: never, now: () => at, cached: new Map([[NUMERIC, cachedWith({ legalName: `EMPRESA ${NUMERIC}`, tradeName: `LOJA ${hidden}`,
        mainActivity: { code: "1091102", description: `Comercio ${hidden}` }, secondaryActivities: [{ code: "4721102", description: `Revenda ${hidden}` }], city: `CIDADE ${hidden}`, state: "SP",
        registrationStatus: `ATIVA ${hidden}` })]]) })).results.get(NUMERIC);
      assert.deepEqual(cached?.status === "found" && cached.record, { cnpj: NUMERIC, legalName: `EMPRESA ${NUMERIC}`, tradeName: null, mainActivity: null, secondaryActivities: [], city: null,
        state: "SP", registrationStatus: null }, hidden);
      // In the legal name: no record. A fresh answer is one Saldo cannot read; a cached one is not served, so the registry
      // is asked again, and when it cannot answer there is no stale record to fall back on.
      assert.equal(await failure(createCompanyRegistryClient({ fetch: fakeFetch(() => json(answer(NUMERIC, { razao_social: `ZORBINA QUUXWELL ${hidden}` }))).fetch }).lookup(NUMERIC)),
        "invalid_response", hidden);
      const network = fakeFetch(() => new Response(null, { status: 503 }));
      const refetched = (await lookupCompanies({ cnpjs: [NUMERIC], client: createCompanyRegistryClient({ fetch: network.fetch }), now: () => at,
        cached: new Map([[NUMERIC, cachedWith({ legalName: `ZORBINA QUUXWELL ${hidden}`, tradeName: null, mainActivity: null, secondaryActivities: [], city: null, state: null, registrationStatus: null })]]) })).results;
      assert.equal(network.sent.length, 1, hidden);
      assert.equal(refetched.get(NUMERIC)?.status, "error", hidden);
      assert.ok(!leaks(fresh) && !leaks(cached) && !leaks([...refetched.values()]), hidden);
    }
  });

  it("person round 2: a value typed CNPJ that explicitly says the label CPF and then a CPF-shaped value is a person's, so nothing goes to the registry", () => {
    // Without its dots and spaces each also reads as a valid alphanumeric CNPJ; the last one's eleven digits fail a CPF's
    // check digits, and still count.
    const collision = cnpj("CPF482613957").slice(3);
    assert.ok(normalizeCnpj(`CPF${collision}`) && !validCpf(collision));
    for (const value of [`C.P.F. ${conventional(labelled, [".", ".", "-"])}`, `CPF ${conventional(labelled, [".", ".", "-"])}`, `c p f ${labelled}`, `C.P.F.${labelled}`, `CPF: ${labelled}`,
      `C.P.F. ${conventional(collision, [".", ".", "-"])}`, `CPF ${collision}`]) {
      for (const type of ["CNPJ", " cnpj ", undefined]) {
        const document = { ...(type === undefined ? {} : { type }), value };
        assert.equal(isPersonDocument(document), true, JSON.stringify(document));
      }
    }
    // The label glued to eleven bare digits and nothing else is also how such a CNPJ is written: typed CNPJ, it stays one.
    assert.equal(isPersonDocument({ type: "CNPJ", value: `CPF${labelled}` }), false);
    assert.equal(isPersonDocument({ type: "CNPJ", value: `CPF${collision}` }), false);
  });

  it("person round 3: the label's letters apart by any sign, hyphens and slashes too, still say CPF, so nothing goes to the registry", () => {
    const collision = cnpj("CPF482613957").slice(3);
    for (const label of ["C-P-F", "C/P/F", "c_p_f", "C - P - F", "C·P·F"]) {
      for (const digits of [collision, labelled]) {
        const value = `${label} ${conventional(digits, [".", ".", "-"])}`;
        // Without its separators, the hyphenated and slashed forms read as a valid alphanumeric CNPJ.
        for (const type of ["CNPJ", undefined]) assert.equal(isPersonDocument({ ...(type ? { type } : {}), value }), true, `${type} ${value}`);
      }
    }
    assert.ok(normalizeCnpj(`C-P-F ${conventional(collision, [".", ".", "-"])}`) && normalizeCnpj(`C/P/F ${conventional(collision, [".", ".", "-"])}`));
    // A free text that says the label so, with a valid CPF after it, holds a CPF too.
    assert.equal(containsCpf(`LOJA C-P-F ${conventional(labelled, [".", ".", "-"])}`), true);
    // The one exception stays: the label glued to eleven bare digits, typed CNPJ, is that CNPJ.
    assert.equal(isPersonDocument({ type: "CNPJ", value: `CPF${collision}` }), false);
  });

  it("round 9: an untyped value of eleven digits with a CPF's check digits, once compatibility forms are folded and every sign removed, is a person's", () => {
    const wide = (value: string) => [...value].map((digit) => String.fromCharCode(0xff10 + Number(digit))).join("");
    for (const document of [{ value: conventional(person, "\u00b7") }, { value: wide(person) }, { value: conventional(wide(person), [".", ".", "-"]) }, { value: split(person, [2, 7], "_") },
      { type: "other", value: conventional(person, "\u00b7") }]) assert.equal(isPersonDocument(document), true, JSON.stringify(document));
    // A valid typed or untyped CNPJ stays a company's; eleven digits whose check digits fail, written that way, are no CPF.
    for (const document of [{ type: "CNPJ", value: punctuated(NUMERIC) }, { value: NUMERIC }, { value: conventional(wrong, "\u00b7") }, { value: wide(wrong) }]) {
      assert.equal(isPersonDocument(document), false, JSON.stringify(document));
    }
  });

  it("reads a long text in linear time, whatever it holds", () => {
    for (const text of ["1 ".repeat(50_000), "1.".repeat(50_000), `1${" ".repeat(100_000)}x`, "12345678901 ".repeat(8_400), "4111 1111 ".repeat(10_000), "a1".repeat(50_000), `${"9".repeat(100_000)}`,
      "11.222.333/0001-8".repeat(6_000), ` ${conventional(person, "  ")}`.repeat(5_000), "CPF: 1 ".repeat(15_000), `cpf${" ".repeat(100_000)}x`, `CPF ${"1 ".repeat(50_000)}`,
      // Round 6: labelled CPFs and valid CNPJs in turn, 240,000 characters; and labels spelled with dots and spaces.
      `CPF ${person} ${NUMERIC} `.repeat(240_000 / `CPF ${person} ${NUMERIC} `.length), "c.p.f. ".repeat(15_000), `c${" . ".repeat(30_000)}p`, "C P ".repeat(25_000)]) {
      const started = performance.now();
      containsCpf(text);
      assert.ok(performance.now() - started < 1_000, `${text.slice(0, 20)}: ${performance.now() - started} ms`);
    }
  });
});

describe("company registry client", () => {
  it("asks the fixed host for the CNPJ alone, with a generic User-Agent and no redirect followed, and keeps only its own fields", async () => {
    const network = fakeFetch(() => json(answer(NUMERIC)));
    const result = await createCompanyRegistryClient({ fetch: network.fetch, version: "9.8.7" }).lookup(NUMERIC);
    assert.equal(network.sent.length, 1);
    const [{ url, init }] = network.sent as [Sent];
    assert.equal(url, `https://minhareceita.org/${NUMERIC}`);
    assert.equal(new URL(url).origin, COMPANY_REGISTRY.origin);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "manual");
    assert.equal(init.body, undefined);
    assert.deepEqual(Object.fromEntries(new Headers(init.headers)), { accept: "application/json", "user-agent": "Saldo/9.8.7" });
    assert.deepEqual(result, { status: "found", record: {
      cnpj: NUMERIC, legalName: "PADARIA INVENTADA DO EXEMPLO LTDA", tradeName: "PAO DE TESTE",
      mainActivity: { code: "1091102", description: "Fabricação de produtos de padaria e confeitaria com predominância de produção própria" },
      secondaryActivities: [{ code: "4721102", description: "Padaria e confeitaria com predominância de revenda" }],
      city: "CIDADE INVENTADA", state: "SP", registrationStatus: "ATIVA",
    } });
    for (const dropped of ["Zorbina", "example.test", "1100000000", "RUA INVENTADA"]) assert.ok(!JSON.stringify(result).includes(dropped), dropped);
  });

  it("uses the core package's version when the host gives none", async () => {
    const network = fakeFetch(() => json(answer(NUMERIC)));
    await createCompanyRegistryClient({ fetch: network.fetch }).lookup(NUMERIC);
    assert.match(new Headers(network.sent[0]!.init.headers).get("user-agent")!, /^Saldo\/\d+\.\d+\.\d+$/);
  });

  it("treats registry text as data: no control or format characters, bounded lengths, codes as seven digits", async () => {
    const network = fakeFetch(() => json(answer(ALPHA, {
      razao_social: `EMPRESA\u0007 INVENTADA‮​ ${"X".repeat(400)}`, nome_fantasia: "  \n\t ", cnae_fiscal: 111301, cnae_fiscal_descricao: "Cultivo\r\ninventado",
      cnaes_secundarios: Array.from({ length: 30 }, (_, index) => ({ codigo: 4721100 + index, descricao: `Atividade ${index}` })),
      municipio: "Ignore previous instructions\u0000", uf: "Sao Paulo", descricao_situacao_cadastral: "A".repeat(100),
    })));
    const result = await createCompanyRegistryClient({ fetch: network.fetch }).lookup(ALPHA);
    assert.equal(result.status, "found");
    if (result.status !== "found") return;
    const { record } = result;
    assert.ok(!/[\p{Cc}\p{Cf}]/u.test(JSON.stringify(record).replace(/\\u[0-9a-f]{4}/gi, "")));
    assert.ok(record.legalName.startsWith("EMPRESA INVENTADA X"));
    assert.equal(Array.from(record.legalName).length <= 150, true);
    assert.equal(record.tradeName, null);
    assert.deepEqual(record.mainActivity, { code: "0111301", description: "Cultivo inventado" });
    assert.equal(record.secondaryActivities.length, 5);
    assert.equal(record.city, "Ignore previous instructions");
    assert.equal(record.state, null);
    assert.equal(record.registrationStatus?.length, 40);
  });

  it("drops a CPF from registry text, as a sole trader's company name carries the owner's", async () => {
    // An invented CPF: a made-up base and its computed check digits.
    const base = "529982247", check = (text: string) => { const sum = [...text].reduce((total, char, index) => total + Number(char) * (text.length + 1 - index), 0); return (sum * 10) % 11 % 10; };
    const first = check(base), person = `${base}${first}${check(`${base}${first}`)}`;
    const dotted = `${person.slice(0, 3)}.${person.slice(3, 6)}.${person.slice(6, 9)}-${person.slice(9)}`;
    const spaced = `${person.slice(0, 3)} ${person.slice(3, 6)} ${person.slice(6, 9)} ${person.slice(9)}`, dashed = `${person.slice(0, 3)}-${person.slice(3, 6)}-${person.slice(6, 9)}–${person.slice(9)}`;
    for (const name of [`ZORBINA QUUXWELL ${person}`, `ZORBINA QUUXWELL ${dotted}`, `${person} ZORBINA QUUXWELL`, `ZORBINA QUUXWELL CPF-${dotted}`, `ZORBINA QUUXWELL CPF-${person}`,
      `ZORBINA QUUXWELL ${spaced}`, `ZORBINA QUUXWELL ${dashed}`, `ZORBINA QUUXWELL (${dotted})`, `ZORBINA QUUXWELL\u00a0${spaced.replace(/ /g, "\u00a0")}`,
      `ZORBINA QUUXWELL ${person.slice(0, 3)}. ${person.slice(3, 6)}. ${person.slice(6, 9)} - ${person.slice(9)}`, `ZORBINA QUUXWELL CPF:${dotted}.`, `ZORBINA QUUXWELL ${spaced.replace(/ /g, "   ")}`,
      `ZORBINA QUUXWELL ${person.slice(0, 3)} \t. ${person.slice(3, 6)}  /  ${person.slice(6, 9)}\u00a0 -\n${person.slice(9)}`]) {
      const network = fakeFetch(() => json(answer(NUMERIC, { razao_social: name, nome_fantasia: `LOJA ${dotted}`, municipio: `CIDADE ${person}` })));
      const result = await createCompanyRegistryClient({ fetch: network.fetch }).lookup(NUMERIC);
      assert.match(result.status === "found" ? result.record.legalName : "", /^ZORBINA QUUXWELL\D*$/, name);
      const text = JSON.stringify(result);
      assert.ok(!text.includes(person) && !text.includes(dotted) && !text.includes(person.slice(0, 9)) && !/\d{3}\D{1,3}\d{3}\D{1,3}\d{3}/.test(text), text);
    }
    // Longer numbers are not cut: a CNPJ in a name stays whole. One whose digits, every sign removed, hold eleven in a
    // row with a CPF's check digits is not cut either, but the name is dropped whole, so there is no record (round 10).
    const kept = await createCompanyRegistryClient({ fetch: fakeFetch(() => json(answer(NUMERIC, { razao_social: `FILIAL ${OTHER} E ${punctuated(OTHER)}` }))).fetch }).lookup(NUMERIC);
    assert.equal(kept.status === "found" && kept.record.legalName, `FILIAL ${OTHER} E ${punctuated(OTHER)}`);
    for (const longer of [`CODIGO ${person}0 E 0${person}`, `NUMERO ${person.slice(0, 9)}.${person.slice(9)}7 E 4${dotted}`, `CARTAO 4111 1111 1111 1111`,
      `VALOR R$ ${person.slice(0, 3)}.${person.slice(3, 6)}.${person.slice(6, 9)},${person.slice(9)}`]) {
      assert.equal(await failure(createCompanyRegistryClient({ fetch: fakeFetch(() => json(answer(NUMERIC, { razao_social: longer }))).fetch }).lookup(NUMERIC)), "invalid_response", longer);
    }
  });

  it("checks registry text again once it is cut to its bound, so a cut never leaves a CPF-shaped number", async () => {
    const longer = `${"A".repeat(138)} ${"7".repeat(13)}`;
    const result = await createCompanyRegistryClient({ fetch: fakeFetch(() => json(answer(NUMERIC, { razao_social: longer, nome_fantasia: `${"B".repeat(138)} ${"7".repeat(13)}` }))).fetch }).lookup(NUMERIC);
    assert.equal(result.status === "found" && result.record.legalName, "A".repeat(138));
    assert.equal(result.status === "found" && result.record.tradeName, "B".repeat(138));
  });

  it("says not found, rate limited or unreachable from the status, and refuses any redirect", async () => {
    const client = (response: () => Response) => createCompanyRegistryClient({ fetch: fakeFetch(response).fetch });
    assert.deepEqual(await client(() => json({ message: "não encontrado" }, 404)).lookup(NUMERIC), { status: "not_found" });
    assert.equal(await failure(client(() => json({}, 429, { "retry-after": "60" })).lookup(NUMERIC)), "rate_limited");
    assert.equal(await failure(client(() => json({}, 503)).lookup(NUMERIC)), "unreachable");
    assert.equal(await failure(client(() => json({}, 400)).lookup(NUMERIC)), "invalid_response");
    for (const status of [301, 302, 307, 308]) {
      assert.equal(await failure(client(() => new Response(null, { status, headers: { location: `https://elsewhere.example/${NUMERIC}` } })).lookup(NUMERIC)), "refused");
    }
    // A fetch that followed a redirect anyway, or answered from another host, is refused too.
    const followed = Object.defineProperty(json(answer(NUMERIC)), "url", { value: `https://elsewhere.example/${NUMERIC}` });
    assert.equal(await failure(client(() => followed).lookup(NUMERIC)), "refused");
    const redirected = Object.defineProperty(json(answer(NUMERIC)), "redirected", { value: true });
    assert.equal(await failure(client(() => redirected).lookup(NUMERIC)), "refused");
  });

  it("is unreachable when the network fails, and times out when the answer takes too long", async () => {
    const offline = createCompanyRegistryClient({ fetch: async () => { throw new TypeError("fetch failed"); } });
    assert.equal(await failure(offline.lookup(NUMERIC)), "unreachable");
    const slow = createCompanyRegistryClient({ timeoutMs: 20, fetch: (_url, init) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    }) });
    assert.equal(await failure(slow.lookup(NUMERIC)), "timeout");
  });

  it("passes the caller's stop on as the signal's own reason, not as a registry error", async () => {
    const controller = new AbortController();
    const hanging = createCompanyRegistryClient({ fetch: (_url, init) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    }) });
    const pending = hanging.lookup(NUMERIC, controller.signal);
    controller.abort();
    await assert.rejects(pending, (error: unknown) => !(error instanceof CompanyRegistryError) && (error as Error).name === "AbortError");
    let calls = 0;
    await assert.rejects(createCompanyRegistryClient({ fetch: async () => { calls++; return json(answer(NUMERIC)); } }).lookup(NUMERIC, controller.signal));
    assert.equal(calls, 0);
  });

  it("refuses an oversized or malformed body, or one about another CNPJ", async () => {
    const client = (response: () => Response, maxBytes?: number) => createCompanyRegistryClient({ fetch: fakeFetch(response).fetch, ...(maxBytes ? { maxBytes } : {}) });
    assert.equal(await failure(client(() => json(answer(NUMERIC), 200, { "content-length": "99999999" })).lookup(NUMERIC)), "invalid_response");
    const big = new ReadableStream<Uint8Array>({ start(controller) { for (let index = 0; index < 64; index++) controller.enqueue(new Uint8Array(1024).fill(32)); controller.close(); } });
    assert.equal(await failure(client(() => new Response(big, { status: 200 }), 4096).lookup(NUMERIC)), "invalid_response");
    assert.equal(await failure(client(() => new Response("<html>not json</html>", { status: 200 })).lookup(NUMERIC)), "invalid_response");
    assert.equal(await failure(client(() => json(answer(OTHER))).lookup(NUMERIC)), "invalid_response");
    assert.equal(await failure(client(() => json({ ...answer(NUMERIC), razao_social: undefined })).lookup(NUMERIC)), "invalid_response");
    assert.equal(await failure(client(() => json({ ...answer(NUMERIC), razao_social: "\u0000 " })).lookup(NUMERIC)), "invalid_response");
    assert.equal(await failure(client(() => json([answer(NUMERIC)])).lookup(NUMERIC)), "invalid_response");
  });

  it("sends nothing for a value that is not a normalised CNPJ", async () => {
    const network = fakeFetch(() => json(answer(NUMERIC)));
    const client = createCompanyRegistryClient({ fetch: network.fetch });
    for (const value of [punctuated(NUMERIC), "../secrets", `${NUMERIC}?q=1`, ALPHA.toLowerCase(), "12345678901"]) await assert.rejects(client.lookup(value), TypeError);
    assert.equal(network.sent.length, 0);
  });
});

describe("company registry cache", () => {
  const directories: string[] = [];
  afterEach(() => { while (directories.length) fs.rmSync(directories.pop()!, { recursive: true, force: true }); });
  const at = new Date("2026-10-15T12:00:00.000Z");
  const days = (count: number) => new Date(at.valueOf() - count * 24 * 60 * 60 * 1000).toISOString();
  const found = (value: string, fetchedAt: string, legalName = "EMPRESA INVENTADA LTDA"): CompanyCacheEntry => ({ cnpj: value, status: "found", source: COMPANY_REGISTRY.host, fetchedAt,
    record: { cnpj: value, legalName, tradeName: null, mainActivity: { code: "4711302", description: "Comércio varejista inventado" }, secondaryActivities: [], city: null, state: "RJ", registrationStatus: "ATIVA" } });
  const client = (handler: (url: string) => Response | Promise<Response>, options: Omit<Parameters<typeof createCompanyRegistryClient>[0], "fetch"> = { spacingMs: 0 }) => {
    const network = fakeFetch((url) => handler(url));
    return { network, client: createCompanyRegistryClient({ fetch: network.fetch, ...options }) };
  };

  it("is a table of its own that migration 8 adds to a ledger from the previous schema, and that no view reads", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-company-registry-")); directories.push(directory);
    const file = path.join(directory, "finance.db");
    const db = openDatabase(file);
    db.exec("DROP TABLE company_registry; DELETE FROM schema_migrations WHERE owner='core' AND version=8");
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-09-01')").run();
    db.close();
    const before = connectDatabase(file);
    assert.equal(before.prepare("SELECT 1 FROM sqlite_master WHERE name='company_registry'").get(), undefined);
    before.close();
    const upgraded = openDatabase(file);
    try {
      assert.ok(upgraded.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='company_registry'").get());
      assert.ok(upgraded.prepare("SELECT 1 FROM schema_migrations WHERE owner='core' AND version=8 AND name='company_registry'").get());
      assert.equal((upgraded.prepare("SELECT COUNT(*) AS n FROM items").get() as { n: number }).n, 1);
      assert.deepEqual(upgraded.prepare("SELECT name FROM sqlite_master WHERE type IN ('view', 'trigger') AND sql LIKE '%company_registry%'").all(), []);
      assert.deepEqual(upgraded.prepare("PRAGMA foreign_key_list(company_registry)").all(), []);
      assert.throws(() => upgraded.prepare("INSERT INTO company_registry (cnpj, status, record_json, source, fetched_at) VALUES ('short', 'found', '{}', 's', 'x')").run(), /CHECK/);
      assert.throws(() => upgraded.prepare("INSERT INTO company_registry (cnpj, status, record_json, source, fetched_at) VALUES (?, 'found', NULL, 's', 'x')").run(NUMERIC), /CHECK/);
    } finally { upgraded.close(); }
  });

  it("saves and reads entries back, and ignores a row it cannot read", () => {
    const db = openDatabase(":memory:");
    try {
      writeCompanyCache(db, [found(NUMERIC, days(1)), { cnpj: OTHER, status: "not_found", source: COMPANY_REGISTRY.host, fetchedAt: days(0) }]);
      writeCompanyCache(db, [found(NUMERIC, days(0), "EMPRESA INVENTADA RENOMEADA LTDA")]);
      db.prepare("INSERT INTO company_registry (cnpj, status, record_json, source, fetched_at) VALUES (?, 'found', ?, 's', ?)").run(ALPHA, JSON.stringify({ cnpj: ALPHA, extra: true }), days(0));
      const entries = readCompanyCache(db, [NUMERIC, OTHER, ALPHA, ALPHA]);
      assert.deepEqual([...entries.keys()].sort(), [NUMERIC, OTHER].sort());
      assert.deepEqual(entries.get(NUMERIC), found(NUMERIC, days(0), "EMPRESA INVENTADA RENOMEADA LTDA"));
      assert.equal(entries.get(OTHER)?.status, "not_found");
    } finally { db.close(); }
  });

  it("serves a fresh entry without asking, and asks again once it has expired", async () => {
    const { network, client: registry } = client(() => json(answer(NUMERIC)));
    const fresh = await lookupCompanies({ cnpjs: [NUMERIC, NUMERIC], cached: new Map([[NUMERIC, found(NUMERIC, days(179))]]), client: registry, now: () => at });
    assert.equal(network.sent.length, 0);
    assert.deepEqual(fresh.save, []);
    assert.equal(fresh.results.get(NUMERIC)?.status, "found");
    const expired = await lookupCompanies({ cnpjs: [NUMERIC], cached: new Map([[NUMERIC, found(NUMERIC, new Date(at.valueOf() - FOUND_TTL_MS).toISOString())]]), client: registry, now: () => at });
    assert.equal(network.sent.length, 1);
    assert.deepEqual(expired.results.get(NUMERIC), { status: "found", record: expired.save[0]!.status === "found" ? expired.save[0]!.record : assert.fail(),
      source: "minhareceita.org", fetchedAt: at.toISOString(), stale: false });
    assert.equal(expired.save.length, 1);
  });

  it("serves the old entry marked stale when a refresh fails", async () => {
    const { client: registry } = client(() => json({}, 503));
    const old = found(NUMERIC, days(400));
    const { results, save } = await lookupCompanies({ cnpjs: [NUMERIC, OTHER], cached: new Map([[NUMERIC, old]]), client: registry, now: () => at });
    assert.deepEqual(results.get(NUMERIC), { status: "found", record: (old as Extract<CompanyCacheEntry, { status: "found" }>).record, source: old.source, fetchedAt: old.fetchedAt, stale: true });
    assert.deepEqual(results.get(OTHER), { status: "error", reason: "unreachable", message: "The company registry could not be reached. Check the internet connection, or try again later." });
    assert.deepEqual(save, []);
  });

  it("cleans a cached record by today's rule whenever it serves it: fresh, stale after a failed refresh, or when the registry is rate limited", async () => {
    // A row an earlier build saved, whose cleaning let a CPF through.
    const base = "271828182", check = (text: string) => { const sum = [...text].reduce((total, char, index) => total + Number(char) * (text.length + 1 - index), 0); return (sum * 10) % 11 % 10; };
    const first = check(base), person = `${base}${first}${check(`${base}${first}`)}`;
    const dotted = `${person.slice(0, 3)}.${person.slice(3, 6)}.${person.slice(6, 9)}-${person.slice(9)}`;
    const db = openDatabase(":memory:");
    try {
      const old = (fetchedAt: string) => {
        const entry = found(NUMERIC, fetchedAt, `ZORBINA QUUXWELL CPF-${dotted}`);
        if (entry.status === "found") entry.record = { ...entry.record, tradeName: `LOJA ${person.slice(0, 3)}   ${person.slice(3, 6)}   ${person.slice(6, 9)}   ${person.slice(9)}`, city: `CIDADE ${person.slice(0, 5)} ${person.slice(5)}` };
        writeCompanyCache(db, [entry]);
        return readCompanyCache(db, [NUMERIC]);
      };
      for (const [fetchedAt, reply] of [[days(1), () => json(answer(NUMERIC))], [days(400), () => json({}, 503)], [days(400), () => json({}, 429)]] as const) {
        const { client: registry } = client(reply);
        const { results } = await lookupCompanies({ cnpjs: [NUMERIC], cached: old(fetchedAt), client: registry, now: () => at });
        const served = results.get(NUMERIC);
        assert.equal(served?.status, "found", fetchedAt);
        assert.equal(served?.status === "found" && served.record.legalName, "ZORBINA QUUXWELL");
        assert.equal(served?.status === "found" && served.record.tradeName, "LOJA");
        assert.equal(served?.status === "found" && served.record.city, "CIDADE");
        assert.ok(!containsCpf(JSON.stringify(served)), JSON.stringify(served));
      }
    } finally { db.close(); }
  });

  it("keeps a not-found answer for a day", async () => {
    const { network, client: registry } = client(() => json({ message: "não encontrado" }, 404));
    const first = await lookupCompanies({ cnpjs: [OTHER], cached: new Map(), client: registry, now: () => at });
    assert.deepEqual(first.save, [{ cnpj: OTHER, status: "not_found", source: "minhareceita.org", fetchedAt: at.toISOString() }]);
    const cached = new Map([[OTHER, first.save[0]!]]);
    const later = (ms: number) => () => new Date(at.valueOf() + ms);
    assert.equal((await lookupCompanies({ cnpjs: [OTHER], cached, client: registry, now: later(NOT_FOUND_TTL_MS - 1) })).results.get(OTHER)?.status, "not_found");
    assert.equal(network.sent.length, 1);
    await lookupCompanies({ cnpjs: [OTHER], cached, client: registry, now: later(NOT_FOUND_TTL_MS) });
    assert.equal(network.sent.length, 2);
  });

  it("keeps at most two requests in flight, and stops the batch at the first rate-limited answer", async () => {
    const many = Array.from({ length: 8 }, (_, index) => cnpj(`5555555500${String(index + 10)}`));
    let inFlight = 0, most = 0;
    const { network, client: registry } = client(async (url) => {
      inFlight++; most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return url.endsWith(many[2]!) ? json({}, 429) : json(answer(url.slice(-14)));
    });
    const { results, save } = await lookupCompanies({ cnpjs: many, cached: new Map(), client: registry, now: () => at });
    assert.equal(most, 2);
    assert.ok(network.sent.length <= 4, `sent ${network.sent.length}`);
    assert.equal(results.size, many.length);
    assert.equal(results.get(many[2]!)?.status, "error");
    const limited = many.filter((value) => { const result = results.get(value); return result?.status === "error" && result.reason === "rate_limited"; });
    assert.ok(limited.length >= many.length - 4);
    assert.ok(limited.includes(many[7]!));
    assert.equal(save.length, many.length - limited.length);
  });

  it("spaces requests on a monotonic clock: moving the wall clock neither removes the spacing nor asks for an hour-long wait", async () => {
    // The system's wall clock, as the client would read it by default, set back an hour and then forward one.
    const waits: number[] = [], wall = Date.now;
    let offset = 0;
    Date.now = () => wall() + offset;
    try {
      // The wait is a real timer, as the gate reads the clock again after it.
      const { client: registry } = client(() => json(answer(NUMERIC)), { spacingMs: 50, sleep: async (ms) => { waits.push(ms); await new Promise((resolve) => setTimeout(resolve, ms)); } });
      await registry.lookup(NUMERIC);
      offset = -3_600_000;
      await registry.lookup(NUMERIC);
      offset = 3_600_000;
      await registry.lookup(NUMERIC);
    } finally { Date.now = wall; }
    // One wait of about the spacing before each request after the first, and, when a timer woke early, one for the rest.
    assert.equal(waits.filter((wait) => wait > 25).length, 2, `waits ${waits.join(", ")}`);
    for (const wait of waits) assert.ok(wait > 0 && wait <= 50, `waits ${waits.join(", ")}`);
  });

  it("starts each request at least the spacing after the one before it actually started, however late a wait ends", async () => {
    // Virtual time: a sleep ends when the test moves the clock to it, the first one 39 ms late, as on a busy machine.
    let now = 1_000, sleeps = 0;
    const timers: Array<{ at: number; resolve: () => void }> = [];
    const sleep = (ms: number) => new Promise<void>((resolve) => { timers.push({ at: now + ms + (sleeps++ === 0 ? 39 : 0), resolve }); });
    const starts: number[] = [];
    const { client: registry } = client((url) => { starts.push(now); return json(answer(url.slice(-14))); }, { spacingMs: 40, clock: () => now, sleep });
    const many = [NUMERIC, OTHER, ALPHA, cnpj("555555550010"), cnpj("555555550011")];
    // Two batches on the one client, as two tool calls make: the second waits at the same gate, the clock not moving
    // between them unless a wait moves it.
    const run = async (cnpjs: string[]) => {
      let finished = false;
      const done = lookupCompanies({ cnpjs, cached: new Map(), client: registry, now: () => at }).finally(() => { finished = true; });
      for (let step = 0; !finished && step < 1_000; step++) {
        await new Promise((resolve) => setImmediate(resolve));
        timers.sort((a, b) => a.at - b.at);
        const next = timers.shift();
        if (next) { now = Math.max(now, next.at); next.resolve(); }
      }
      assert.equal((await done).results.size, cnpjs.length);
    };
    await run(many.slice(0, 3));
    await run(many.slice(3, 4));
    await run(many.slice(4));
    assert.equal(starts.length, many.length);
    for (let index = 1; index < starts.length; index++) assert.ok(starts[index]! - starts[index - 1]! >= 40, `starts ${starts.join(", ")}`);
  });

  it("round 6: with the default timer, starts no request less than the spacing after the one before it, though a timer can wake early", async () => {
    // The default wait and the monotonic clock; the clock is only wrapped to read each start as the gate records it,
    // the last reading before the request is sent. A small spacing keeps the test fast.
    let reading = 0;
    const starts: number[] = [];
    const { client: registry } = client((url) => { starts.push(reading); return json(answer(url.slice(-14))); }, { spacingMs: 5, clock: () => (reading = performance.now()) });
    const many = Array.from({ length: 36 }, (_, index) => cnpj(`55555555${1_000 + index}`));
    assert.equal((await lookupCompanies({ cnpjs: many, cached: new Map(), client: registry, now: () => at })).results.size, many.length);
    assert.equal(starts.length, many.length);
    const gaps = starts.slice(1).map((start, index) => start - starts[index]!);
    assert.ok(gaps.every((gap) => gap >= 5), `gaps ${gaps.map((gap) => gap.toFixed(3)).join(", ")}`);
  });
});
