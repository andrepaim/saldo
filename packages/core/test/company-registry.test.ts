// The public company registry client, its CNPJ validation and its cache. Every CNPJ here is invented, built from a
// made-up base with computed check digits (the Receita Federal's own worked example for the alphanumeric form
// included), and every name, city and activity is invented. No test touches the network: the client gets a fake fetch.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  COMPANY_REGISTRY, type CompanyCacheEntry, CompanyRegistryError, cnpjCheckDigits, containsCpf, createCompanyRegistryClient, FOUND_TTL_MS, isPersonDocument, lookupCompanies,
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

describe("a person's document", () => {
  it("is a typed CPF, or any value that text would call a CPF, with the same separators", () => {
    const person = "31415926535", group = (separator: string) => [person.slice(0, 3), person.slice(3, 6), person.slice(6, 9), person.slice(9)].join(separator);
    for (const value of [person, group("."), group("/"), group(" "), group("   "), group(" / "), group("–"), `${group(".").slice(0, 11)}/${person.slice(9)}`, ` ${person} `]) {
      assert.equal(containsCpf(`NAME ${value}`), true, value);
      assert.equal(isPersonDocument({ value }), true, value);
    }
    assert.equal(isPersonDocument({ type: " cpf ", value: "anything" }), true);
    for (const value of [NUMERIC, punctuated(NUMERIC), person.slice(0, 10), `${person}0`]) assert.equal(isPersonDocument({ value }), false, value);
  });

  it("is one recognizer for a document, for text and for stripping: separators in any mix and anywhere, a longer number left whole", async () => {
    const person = "31415926535", at = (...cuts: Array<[number, string]>) => { let text = "", from = 0; for (const [cut, separator] of cuts) { text += person.slice(from, cut) + separator; from = cut; } return text + person.slice(from); };
    // A whitespace inside a digit group ("52998 224725"), mixed separators, and a space beside a punctuation mark.
    const documents = [at([5, " "]), at([2, " "], [7, "."]), at([3, "."], [4, " "], [6, "."], [9, "-"]), at([3, " "], [8, "\t"]), at([3, " . / "], [6, "–"]), at([1, " "], [10, " "])];
    // Where the number sits in text beside another number, said with whitespace: a date, an amount, an instalment.
    const inText = [`10/08 ${at([3, "."], [6, "."], [9, "-"])}`, `R$ 34,90 ${person}`, `${person} 03/10`, `12 ${person}`];
    for (const value of documents) {
      assert.equal(isPersonDocument({ value }), true, value);
      assert.equal(containsCpf(`NAME ${value}`), true, value);
    }
    for (const value of [...documents, ...inText]) {
      assert.equal(containsCpf(`LOJA ${value} FIM`), true, value);
      const result = await createCompanyRegistryClient({ fetch: fakeFetch(() => json(answer(NUMERIC, { razao_social: `LOJA ${value} FIM` }))).fetch }).lookup(NUMERIC);
      const name = result.status === "found" ? result.record.legalName : "";
      assert.ok(name.startsWith("LOJA") && name.endsWith("FIM") && !containsCpf(name) && !name.replace(/\D/g, "").includes(person.slice(0, 5)), `${value} -> ${name}`);
    }
    // Longer numbers are whole however they are spaced: a CNPJ, 12 digits or more joined by separators, card numbers,
    // money with a decimal comma.
    const card = (groups: string[]) => groups.join(" ");
    for (const longer of [NUMERIC, punctuated(NUMERIC), `${person}0`, `0 ${at([5, " "])}`, at([5, " "]) + " 7", card(["4111", "1111", "1111", "1111"]), card(["4111", "1111", "1111", "1111"]).replace(/ /g, ""),
      card(["3400", "123456", "78901"]), card(["4111", "1111", "1111", "1111"]).replace(/ /g, "-"), `R$ ${at([3, "."], [6, "."], [9, ","])}`]) {
      assert.equal(isPersonDocument({ value: longer }), false, longer);
      assert.equal(containsCpf(`LOJA ${longer} FIM`), false, longer);
      const kept = await createCompanyRegistryClient({ fetch: fakeFetch(() => json(answer(NUMERIC, { razao_social: `LOJA ${longer} FIM` }))).fetch }).lookup(NUMERIC);
      assert.equal(kept.status === "found" && kept.record.legalName, `LOJA ${longer} FIM`.replace(/\s+/g, " "));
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
    // Longer numbers are not cut: a CNPJ or a code in a name stays whole.
    for (const longer of [`FILIAL ${OTHER} E ${punctuated(OTHER)}`, `CODIGO ${person}0 E 0${person}`, `NUMERO ${person.slice(0, 9)}.${person.slice(9)}7 E 4${dotted}`, `CONTA 12.${person}`,
      `CARTAO 4111 1111 1111 1111`, `VALOR R$ ${person.slice(0, 3)}.${person.slice(3, 6)}.${person.slice(6, 9)},${person.slice(9)}`]) {
      const kept = await createCompanyRegistryClient({ fetch: fakeFetch(() => json(answer(NUMERIC, { razao_social: longer }))).fetch }).lookup(NUMERIC);
      assert.equal(kept.status === "found" && kept.record.legalName, longer);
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
        assert.equal(served?.status === "found" && served.record.legalName, "ZORBINA QUUXWELL CPF-");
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
      const { client: registry } = client(() => json(answer(NUMERIC)), { spacingMs: 150, sleep: async (ms) => { waits.push(ms); } });
      await registry.lookup(NUMERIC);
      offset = -3_600_000;
      await registry.lookup(NUMERIC);
      offset = 3_600_000;
      await registry.lookup(NUMERIC);
    } finally { Date.now = wall; }
    assert.equal(waits.length, 2, `waits ${waits.join(", ")}`);
    for (const wait of waits) assert.ok(wait > 0 && wait <= 150, `waits ${waits.join(", ")}`);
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
});
