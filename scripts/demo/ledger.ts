// The fake household behind the demo ledger, as Pluggy API responses.
//
// Everything here is invented: the owner, the people she pays, every
// merchant, institution, document and account number. Nothing reads the
// clock or the environment: the same responses come out on every run.
import { createHash } from "node:crypto";

export const DATA_FROM = "2026-05-01";
/** The last day with transactions that already happened. Card installments
 * the issuer has scheduled for later months are dated after it, as Pluggy
 * serves them. */
export const DATA_THROUGH = "2026-11-13";
/** When the demo's one sync ran, unless the seed is told otherwise. */
export const DEFAULT_SYNCED_AT = "2026-11-14T09:30:00.000Z";

export const OWNER_NAME = "Marina Exemplo Ribeiro";

// ---------------------------------------------------------------------------
// Determinism helpers
// ---------------------------------------------------------------------------

/** A UUID-shaped ID derived from a label, so IDs are stable across runs. */
export function stableId(label: string): string {
  const hex = createHash("sha256").update(`saldo-demo:${label}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** mulberry32, seeded from a label: one independent stream per part of the
 * ledger, so changing one part never shifts the numbers of another. */
function stream(label: string) {
  let state = createHash("sha256").update(`saldo-demo-seed-2026:${label}`).digest().readUInt32LE(0);
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    /** Whole cents between two amounts in reais, inclusive. */
    cents: (min: number, max: number) => Math.round(min * 100) + Math.floor(next() * (Math.round(max * 100) - Math.round(min * 100) + 1)),
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(values: readonly T[]) => values[Math.floor(next() * values.length)],
    /** A time of day between 08:00 and 21:59 in Brasília (UTC-3). */
    // A local time between 08:00 and 21:59, written in UTC (three hours ahead). The last local hour would be 24:xx,
    // which is not a time, so it stays at 23:xx of the same day.
    time: () => { const minutes = 8 * 60 + Math.floor(next() * 14 * 60); return `${String(Math.min(23, Math.floor(minutes / 60) + 3)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`; },
  };
}

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------

const toDate = (text: string) => new Date(`${text}T00:00:00Z`);
const fromDate = (date: Date) => date.toISOString().slice(0, 10);
export const ymd = (year: number, month: number, day: number) => `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
const addDays = (text: string, days: number) => { const date = toDate(text); date.setUTCDate(date.getUTCDate() + days); return fromDate(date); };
const addMonths = (text: string, months: number) => {
  const [year, month, day] = text.split("-").map(Number);
  const target = new Date(Date.UTC(year, month - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  return ymd(target.getUTCFullYear(), target.getUTCMonth() + 1, Math.min(day, last));
};
const weekday = (text: string) => toDate(text).getUTCDay();
const daysIn = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();
// National holidays inside the window, when banks post nothing.
const HOLIDAYS = new Set(["2026-05-01", "2026-09-07", "2026-10-12", "2026-11-02"]);
const isBusinessDay = (text: string) => weekday(text) !== 0 && weekday(text) !== 6 && !HOLIDAYS.has(text);
/** The day itself, or the next business day. */
const businessDay = (text: string) => { let day = text; while (!isBusinessDay(day)) day = addDays(day, 1); return day; };
/** The nth business day of a month. */
const nthBusinessDay = (year: number, month: number, n: number) => {
  let day = ymd(year, month, 1), seen = 0;
  for (;;) { if (isBusinessDay(day)) { seen += 1; if (seen === n) return day; } day = addDays(day, 1); }
};
/** The Saturday closest to a date (at most three days before or after). */
const nearestSaturday = (text: string) => { const ahead = 6 - weekday(text); return addDays(text, ahead > 3 ? ahead - 7 : ahead); };
/** Every date of a weekday (0 Sunday … 6 Saturday) in a month. */
const weekdaysOf = (year: number, month: number, day: number) => {
  const dates: string[] = [];
  for (let d = 1; d <= daysIn(year, month); d += 1) if (weekday(ymd(year, month, d)) === day) dates.push(ymd(year, month, d));
  return dates;
};

/** The months the ledger covers, with the last day that has data. */
const MONTHS: Array<{ year: number; month: number; lastDay: number }> = [5, 6, 7, 8, 9, 10, 11].map((month) => ({
  year: 2026, month, lastDay: month === 11 ? Number(DATA_THROUGH.slice(8)) : daysIn(2026, month),
}));

// ---------------------------------------------------------------------------
// Parties. Document numbers are placeholders that no validator accepts (a
// CPF or CNPJ of one repeated digit), built here so no literal looks real.
// ---------------------------------------------------------------------------

interface Party { name: string; type: "CPF" | "CNPJ"; document: string }
const cpf = (digit: number) => String(digit).repeat(11);
const cnpj = (digit: number) => String(digit).repeat(14);
const owner: Party = { name: OWNER_NAME, type: "CPF", document: cpf(0) };
const people = {
  cida: { name: "Cida Inventada Souza", type: "CPF", document: cpf(1) },
  rafael: { name: "Rafael Ficticio Costa", type: "CPF", document: cpf(2) },
  joana: { name: "Joana Inventada Lima", type: "CPF", document: cpf(3) },
} satisfies Record<string, Party>;
const companies = {
  employer: { name: "Arara Azul Software Exemplo Ltda", type: "CNPJ", document: cnpj(4) },
  landlord: { name: "Imobiliaria Quintal Verde Ltda", type: "CNPJ", document: cnpj(5) },
  energy: { name: "Cia Energetica Vagalume S.A.", type: "CNPJ", document: cnpj(6) },
  school: { name: "Escola Ciranda do Saber Ltda", type: "CNPJ", document: cnpj(7) },
  condo: { name: "Condominio Residencial Jardim dos Ipes", type: "CNPJ", document: cnpj(8) },
  cardIssuer: { name: "Ipe Cartoes S.A.", type: "CNPJ", document: cnpj(9) },
} satisfies Record<string, Party>;

// ---------------------------------------------------------------------------
// Transactions, before they take Pluggy's shape
// ---------------------------------------------------------------------------

export type AccountKey = "checking" | "pitanga" | "card";
type Rail = "PIX" | "BOLETO" | "TED" | null;

interface DemoTransaction {
  account: AccountKey;
  date: string;
  time: string;
  description: string;
  /** Magnitude in cents; the direction is `type`. */
  cents: number;
  type: "DEBIT" | "CREDIT";
  category: string | null;
  rail: Rail;
  counterparty?: Party;
  installment?: { number: number; total: number; purchaseDate: string; totalCents: number };
}

// Pluggy category names as the importer receives them, with an ID each.
const CATEGORY_IDS: Record<string, string> = {
  "Salary": "01010000",
  "Same person transfer": "04000000",
  "Transfer - PIX": "05070000",
  "Credit card payment": "05100000",
  "Fixed income": "03010000",
  "Rent": "13010000",
  "Housing": "13000000",
  "Electricity": "13030000",
  "Water": "13020000",
  "Telecommunications": "07000000",
  "Health insurance": "19030000",
  "School": "08030000",
  "Bank fees": "17000000",
  "Groceries": "11010000",
  "Eating out": "11020000",
  "Food delivery": "11030000",
  "Taxi and ride-hailing": "15020000",
  "Gas stations": "16020000",
  "Parking": "16030000",
  "Pharmacy": "14030000",
  "Dentist": "14020000",
  "Video streaming": "10020000",
  "Music streaming": "10030000",
  "Wellness and fitness": "09000000",
  "Clothing": "09020000",
  "Online shopping": "09010000",
  "Electronics": "09030000",
  "Houseware": "13050000",
  "Bookstore": "09060000",
  "Cinema, theater and concerts": "09080000",
  "Pet supplies and vet": "09040000",
  "Travel": "18000000",
};

class Builder {
  readonly transactions: DemoTransaction[] = [];
  add(transaction: Omit<DemoTransaction, "rail"> & { rail?: Rail }) {
    if (transaction.date < DATA_FROM) return;
    if (transaction.category !== null && !(transaction.category in CATEGORY_IDS)) throw new Error(`unknown category ${transaction.category}`);
    this.transactions.push({ rail: null, ...transaction });
  }
}

// ---------------------------------------------------------------------------
// The household
// ---------------------------------------------------------------------------

const SALARY = 16_240_00;
const TRANSFER_TO_PITANGA = 2_000_00;
const CDB_APPLICATION = 1_500_00;
// One electricity bill a month, paid by boleto around the 15th. It is higher
// in October, as the weather warms.
const ELECTRICITY: Record<number, number> = { 5: 231_47, 6: 208_15, 7: 197_62, 8: 204_88, 9: 239_10, 10: 276_35 };
const WATER: Record<number, number> = { 5: 98_40, 6: 94_12, 7: 91_77, 8: 96_05, 9: 104_63, 10: 117_29, 11: 0 };

/** Card installment plans: one transaction a month from the purchase date. */
const INSTALLMENT_PLANS = [
  { description: "MAGAZINE CASA FELIZ", category: "Houseware", purchaseDate: "2026-03-15", total: 10, cents: 289_90 },
  { description: "CLINICA SORRISO PLENO", category: "Dentist", purchaseDate: "2026-06-22", total: 6, cents: 350_00 },
  { description: "TECNOLAR INFORMATICA", category: "Electronics", purchaseDate: "2026-08-18", total: 12, cents: 316_58 },
  { description: "TURISMO VENTO NORTE", category: "Travel", purchaseDate: "2026-09-02", total: 5, cents: 412_00 },
];

/** The wholesale shop that first appears in October and drives scene 2. */
export const NEW_GROCERY_MERCHANT = "ATACAREJO TUCANO";
/** October groceries against the average of May to September. */
const OCTOBER_GROCERY_UPLIFT = 1.33;

function checkingAccount(build: Builder) {
  const r = stream("checking");
  const friendPix: Record<string, { party: Party; cents: number }> = {
    "2026-06-13": { party: people.joana, cents: 85_00 },
    "2026-08-22": { party: people.rafael, cents: 60_00 },
    "2026-10-22": { party: people.rafael, cents: 150_00 },
  };
  for (const { year, month, lastDay } of MONTHS) {
    const within = (date: string) => Number(date.slice(8)) <= lastDay && date.slice(5, 7) === String(month).padStart(2, "0");
    const add = (date: string, rest: Omit<DemoTransaction, "account" | "date" | "time" | "rail"> & { rail?: Rail }) => {
      if (within(date)) build.add({ account: "checking", date, time: r.time(), ...rest });
    };
    const payday = nthBusinessDay(year, month, 5);
    add(payday, { description: "CREDITO SALARIO ARARA AZUL SOFTWARE", cents: SALARY, type: "CREDIT", category: "Salary", rail: "TED", counterparty: companies.employer });
    add(payday, { description: `PIX ENVIADO ${OWNER_NAME.toUpperCase()}`, cents: TRANSFER_TO_PITANGA, type: "DEBIT", category: "Same person transfer", rail: "PIX", counterparty: owner });
    add(businessDay(ymd(year, month, 7)), { description: "PAGAMENTO DE BOLETO IMOBILIARIA QUINTAL VERDE", cents: 3_150_00, type: "DEBIT", category: "Rent", rail: "BOLETO", counterparty: companies.landlord });
    add(businessDay(ymd(year, month, 8)), { description: "DEBITO AUTOMATICO MANACA SAUDE", cents: 712_36, type: "DEBIT", category: "Health insurance" });
    add(businessDay(ymd(year, month, 10)), { description: "PAGAMENTO DE BOLETO COND JARDIM DOS IPES", cents: 812_40, type: "DEBIT", category: "Housing", rail: "BOLETO", counterparty: companies.condo });
    add(businessDay(ymd(year, month, 10)), { description: "PAGAMENTO DE BOLETO ESCOLA CIRANDA DO SABER", cents: 1_890_00, type: "DEBIT", category: "School", rail: "BOLETO", counterparty: companies.school });
    if (ELECTRICITY[month]) add(businessDay(ymd(year, month, 15)), { description: "PAGAMENTO DE BOLETO CIA ENERGETICA VAGALUME", cents: ELECTRICITY[month], type: "DEBIT", category: "Electricity", rail: "BOLETO", counterparty: companies.energy });
    add(businessDay(ymd(year, month, 18)), { description: "DEBITO AUTOMATICO FIBRA COLIBRI TELECOM", cents: 149_90, type: "DEBIT", category: "Telecommunications" });
    if (WATER[month]) add(businessDay(ymd(year, month, 20)), { description: "DEBITO AUTOMATICO AGUAS CORREGO AZUL", cents: WATER[month], type: "DEBIT", category: "Water" });
    add(businessDay(ymd(year, month, 25)), { description: "TARIFA PACOTE DE SERVICOS", cents: 39_90, type: "DEBIT", category: "Bank fees" });
    // The cleaner, paid by PIX on the first and third Friday. The bank labels
    // it a transfer, so Saldo counts it as an Uncategorized expense.
    for (const friday of weekdaysOf(year, month, 5).filter((_, index) => index === 0 || index === 2)) {
      add(friday, { description: "PIX ENVIADO CIDA INVENTADA SOUZA", cents: 190_00, type: "DEBIT", category: "Transfer - PIX", rail: "PIX", counterparty: people.cida });
    }
    for (const [date, { party, cents }] of Object.entries(friendPix)) {
      add(date, { description: `PIX ENVIADO ${party.name.toUpperCase()}`, cents, type: "DEBIT", category: "Transfer - PIX", rail: "PIX", counterparty: party });
    }
  }
}

function pitangaAccount(build: Builder) {
  const r = stream("pitanga");
  for (const { year, month, lastDay } of MONTHS) {
    const days = Array.from({ length: lastDay }, (_, index) => ymd(year, month, index + 1));
    const add = (date: string, rest: Omit<DemoTransaction, "account" | "date" | "time" | "rail"> & { rail?: Rail }) => build.add({ account: "pitanga", date, time: r.time(), ...rest });
    const payday = nthBusinessDay(year, month, 5);
    add(payday, { description: `PIX RECEBIDO ${OWNER_NAME.toUpperCase()}`, cents: TRANSFER_TO_PITANGA, type: "CREDIT", category: "Same person transfer", rail: "PIX", counterparty: owner });
    add(businessDay(addDays(payday, 1)), { description: "APLICACAO CDB PITANGA LIQUIDEZ DIARIA", cents: CDB_APPLICATION, type: "DEBIT", category: "Fixed income" });
    const october = month === 10;
    // The bakery near home, on the debit card; in October also a new one the
    // bank has no category for (below).
    for (let visit = 0; visit < (october ? 3 : r.int(5, 7)); visit += 1) {
      add(r.pick(days), { description: "PADARIA TRIGAL", cents: r.cents(9.5, 36), type: "DEBIT", category: "Eating out" });
    }
    if (month !== 11) {
      add(october ? "2026-10-14" : r.pick(days), october
        ? { description: "CASA DE RACAO GATO FELIZ", cents: 138_00, type: "DEBIT", category: null }
        : { description: "PET SHOP CAO AMIGO", cents: r.cents(85, 160), type: "DEBIT", category: "Pet supplies and vet" });
    }
    for (let visit = 0; visit < r.int(1, 2); visit += 1) {
      add(r.pick(days), { description: "MERCADINHO DA PRACA", cents: r.cents(18, 65), type: "DEBIT", category: "Groceries" });
    }
  }
  // On the debit card, not by PIX QR code: `--redact` masks a PIX payee's
  // name in the description and reads "QR CODE" after "PIX" as a person's
  // name, so on camera a PIX bakery would show as "[PERSON] [COUNTERPARTY]".
  build.add({ account: "pitanga", date: "2026-10-11", time: "12:41", description: "PANIFICADORA FORNO DE BARRO", cents: 28_50, type: "DEBIT", category: null });
  build.add({ account: "pitanga", date: "2026-10-25", time: "11:07", description: "PANIFICADORA FORNO DE BARRO", cents: 34_20, type: "DEBIT", category: null });
}

/** Regular card spending, except groceries. */
function cardSpending(build: Builder) {
  const r = stream("card");
  const restaurants = ["RESTAURANTE SABOR DE CASA", "PIZZARIA FORNO DO VALE", "BISTRO JABUTICABA", "LANCHONETE TATU BOLA", "BOTECO DO CAJU", "CANTINA NONNA ROSA"];
  for (const { year, month, lastDay } of MONTHS) {
    const days = Array.from({ length: lastDay }, (_, index) => ymd(year, month, index + 1)).filter((day) => day > "2026-05-01");
    const weekends = days.filter((day) => weekday(day) === 5 || weekday(day) === 6);
    const add = (date: string, description: string, cents: number, category: string | null) => {
      if (date <= ymd(year, month, lastDay)) build.add({ account: "card", date, time: r.time(), description, cents, type: "DEBIT", category });
    };
    const october = month === 10, november = month === 11;
    const scale = november ? 0.45 : 1;
    for (let i = 0; i < Math.round(r.int(9, 11) * scale); i += 1) add(r.pick(days), r.pick(restaurants), r.cents(32, 185), "Eating out");
    const weekdays = days.filter((day) => isBusinessDay(day));
    for (let i = 0; i < Math.round(r.int(5, 7) * scale); i += 1) add(r.pick(weekdays), "CAFE COADO E CIA", r.cents(8.5, 24), "Eating out");
    for (let i = 0; i < Math.round(r.int(1, 2) * scale); i += 1) add(r.pick(weekends), "SORVETERIA GELATO DO PARQUE", r.cents(18, 46), "Eating out");
    for (let i = 0; i < Math.round(r.int(4, 5) * scale); i += 1) add(r.pick(weekends), "PEDE AQUI DELIVERY", r.cents(48, 98), "Food delivery");
    for (let i = 0; i < Math.round((october ? 8 : r.int(10, 12)) * scale); i += 1) add(r.pick(days), "UBER *TRIP", r.cents(11.9, 46.8), "Taxi and ride-hailing");
    for (let i = 0; i < (october ? 1 : Math.round(2 * scale)); i += 1) add(r.pick(days), "POSTO BEM-TE-VI", r.cents(180, 260), "Gas stations");
    for (let i = 0; i < Math.round(r.int(1, 2) * scale); i += 1) add(r.pick(days), "ESTACIONAMENTO PATIO CENTRAL", r.cents(15, 38), "Parking");
    for (let i = 0; i < (october ? 1 : Math.round(2 * scale)); i += 1) add(r.pick(days), "DROGARIA HORTELA", r.cents(24, 135), "Pharmacy");
    add(ymd(year, month, 5), "ACADEMIA CORPO ATIVO", 139_90, "Wellness and fitness");
    add(ymd(year, month, 12), "NETFLIX.COM", 44_90, "Video streaming");
    add(ymd(year, month, 20), "SPOTIFY", 21_90, "Music streaming");
    if (!november) add(r.pick(weekends), "CINE ESTACAO LUZ", r.cents(56, 84), "Cinema, theater and concerts");
    if (month % 2 === 0) add(r.pick(days), "LOJA VESTE BEM", r.cents(120, 380), "Clothing");
    if (month % 2 === 1 && !november) add(r.pick(days), "CASA E CIA ONLINE", r.cents(60, 240), "Online shopping");
    if (month === 7) add(r.pick(days), "LIVRARIA PAGINA VIVA", r.cents(48, 130), "Bookstore");
    if (month >= 10) add(ymd(year, month, 9), "DISNEY PLUS", 43_90, null);
  }
  // October's purchases the bank left without a category; each says plainly what it is.
  const uncategorized: Array<[string, string, number]> = [
    ["2026-10-06", "DL *UBER RIDES", 23_40],
    ["2026-10-17", "DL *UBER RIDES", 31_75],
    ["2026-10-28", "DL *UBER RIDES", 18_90],
    ["2026-10-08", "DROGARIA CAMOMILA", 67_80],
    ["2026-10-21", "FARMACIA ALECRIM", 42_15],
    ["2026-10-19", "AUTO POSTO SERIEMA", 215_60],
  ];
  for (const [date, description, cents] of uncategorized) build.add({ account: "card", date, time: r.time(), description, cents, type: "DEBIT", category: null });
}

/** Groceries: a weekly supermarket shop, the greengrocer and the butcher,
 * then in October the wholesale shop on top. */
function groceries(build: Builder) {
  const r = stream("groceries");
  const monthly = new Map<number, number>();
  for (const { year, month, lastDay } of MONTHS) {
    const add = (date: string, description: string, cents: number) => {
      if (date > "2026-05-01" && date <= ymd(year, month, lastDay)) {
        build.add({ account: "card", date, time: r.time(), description, cents, type: "DEBIT", category: "Groceries" });
        monthly.set(month, (monthly.get(month) ?? 0) + cents);
      }
    };
    // Four weekly shops, on the Saturday nearest the 4th, 11th, 18th and 25th.
    for (const anchor of [4, 11, 18, 25]) add(nearestSaturday(ymd(year, month, anchor)), "SUPERMERCADO CESTA FARTA", r.cents(235, 315));
    for (const wednesday of weekdaysOf(year, month, 3).slice(0, 4)) add(wednesday, "HORTIFRUTI PE DE ALFACE", r.cents(52, 88));
    for (const anchor of [9, 23]) add(businessDay(ymd(year, month, anchor)), "ACOUGUE BOI MANSO", r.cents(92, 138));
  }
  // The bank-account corner shop also counts as groceries.
  for (const transaction of build.transactions) {
    if (transaction.category === "Groceries" && transaction.account === "pitanga") {
      const month = Number(transaction.date.slice(5, 7));
      monthly.set(month, (monthly.get(month) ?? 0) + transaction.cents);
    }
  }
  const earlier = [5, 6, 7, 8, 9].reduce((sum, month) => sum + (monthly.get(month) ?? 0), 0) / 5;
  const extra = Math.round(earlier * OCTOBER_GROCERY_UPLIFT) - (monthly.get(10) ?? 0);
  if (extra < 400_00) throw new Error("the October grocery uplift needs a larger wholesale purchase");
  // Two wholesale shops in October that make up the uplift, and one in November.
  const first = Math.round(extra * 0.57) + 3;
  for (const [date, cents] of [["2026-10-03", first], ["2026-10-24", extra - first], ["2026-11-07", 318_47]] as const) {
    build.add({ account: "card", date, time: r.time(), description: NEW_GROCERY_MERCHANT, cents, type: "DEBIT", category: "Groceries" });
  }
}

function installmentPlans(build: Builder) {
  const r = stream("installments");
  for (const plan of INSTALLMENT_PLANS) {
    for (let number = 1; number <= plan.total; number += 1) {
      build.add({
        account: "card", date: addMonths(plan.purchaseDate, number - 1), time: r.time(),
        description: `${plan.description} ${String(number).padStart(2, "0")}/${String(plan.total).padStart(2, "0")}`,
        cents: plan.cents, type: "DEBIT", category: plan.category,
        installment: { number, total: plan.total, purchaseDate: plan.purchaseDate, totalCents: plan.cents * plan.total },
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Card statements. A statement closes on the 1st and falls due on the 8th;
// each is paid in full from the checking account on its due date (or the
// next business day).
// ---------------------------------------------------------------------------

interface Bill { id: string; closeDate: string; dueDate: string; cents: number }

/** The statement a card transaction dated `date` falls into, as its close date. */
const closeDateFor = (date: string) => (Number(date.slice(8)) === 1 ? date : addMonths(`${date.slice(0, 8)}01`, 1));

function cardBills(build: Builder): Bill[] {
  const bills: Bill[] = [];
  for (const closeDate of ["2026-06-01", "2026-07-01", "2026-08-01", "2026-09-01", "2026-10-01", "2026-11-01"]) {
    const cents = build.transactions.filter((t) => t.account === "card" && t.type === "DEBIT" && closeDateFor(t.date) === closeDate).reduce((sum, t) => sum + t.cents, 0);
    bills.push({ id: stableId(`bill:${closeDate}`), closeDate, dueDate: addDays(closeDate, 7), cents });
  }
  // April's statement predates the ledger; only its payment is in it.
  const payments = [{ dueDate: "2026-05-08", cents: 5_318_64 }, ...bills.map((bill) => ({ dueDate: bill.dueDate, cents: bill.cents }))];
  for (const payment of payments) {
    const date = businessDay(payment.dueDate);
    build.add({ account: "checking", date, time: "10:15", description: "PAGAMENTO DE FATURA IPE CARTOES", cents: payment.cents, type: "DEBIT", category: "Credit card payment", rail: "BOLETO", counterparty: companies.cardIssuer });
    build.add({ account: "card", date, time: "10:15", description: "PAGAMENTO RECEBIDO", cents: payment.cents, type: "CREDIT", category: "Credit card payment" });
  }
  return bills;
}

// ---------------------------------------------------------------------------
// Pluggy shapes
// ---------------------------------------------------------------------------

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };
const reais = (cents: number) => cents / 100;

export interface DemoItem {
  item: JsonObject;
  consents: JsonObject[];
  identity: JsonObject;
  accounts: Array<{ account: JsonObject; transactions: JsonObject[]; bills: JsonObject[] | null }>;
  investments: Array<{ investment: JsonObject; transactions: JsonObject[] }>;
}

export interface DemoLedger {
  items: DemoItem[];
  syncedAt: string;
}

const CONNECTORS = {
  sabia: { id: 9101, name: "Banco Sabiá", institutionUrl: "https://example.invalid/sabia", primaryColor: "C2410C", type: "PERSONAL_BANK", country: "BR", isOpenFinance: true },
  pitanga: { id: 9102, name: "Pitanga Digital", institutionUrl: "https://example.invalid/pitanga", primaryColor: "BE123C", type: "PERSONAL_BANK", country: "BR", isOpenFinance: true },
  ipe: { id: 9103, name: "Ipê Cartões", institutionUrl: "https://example.invalid/ipe", primaryColor: "A16207", type: "PERSONAL_BANK", country: "BR", isOpenFinance: true },
};

function party(value: Party): JsonObject {
  return { name: value.name, documentNumber: { type: value.type, value: value.document }, accountNumber: null, branchNumber: null, routingNumber: null, routingNumberISPB: null };
}

function pluggyTransaction(transaction: DemoTransaction, accountId: string, cardNumber: string | null, billIds: Map<string, string>, syncedAt: string): JsonObject {
  const isCard = transaction.account === "card";
  // Bank amounts are signed by direction; card purchases are positive and
  // payments to the card negative.
  const sign = isCard ? (transaction.type === "DEBIT" ? 1 : -1) : (transaction.type === "DEBIT" ? -1 : 1);
  const date = `${transaction.date}T${transaction.time}:00.000Z`;
  const future = transaction.date > DATA_THROUGH;
  const pending = future || (isCard && transaction.type === "DEBIT" && transaction.date >= addDays(DATA_THROUGH, -2));
  const paymentData: Json = transaction.rail && transaction.counterparty
    ? {
      payer: transaction.type === "DEBIT" ? party(owner) : party(transaction.counterparty),
      receiver: transaction.type === "DEBIT" ? party(transaction.counterparty) : party(owner),
      paymentMethod: transaction.rail, referenceNumber: null, reason: null, receiverReferenceId: null,
    }
    : null;
  const billId = isCard && transaction.type === "DEBIT" ? billIds.get(closeDateFor(transaction.date)) ?? null : null;
  const creditCardMetadata: Json = isCard
    ? {
      cardNumber, billId,
      purchaseDate: `${transaction.installment?.purchaseDate ?? transaction.date}T00:00:00.000Z`,
      ...(transaction.installment ? {
        installmentNumber: transaction.installment.number, totalInstallments: transaction.installment.total, totalAmount: reais(transaction.installment.totalCents),
      } : {}),
    }
    : null;
  return {
    id: stableId(`tx:${transaction.account}:${transaction.date}:${transaction.time}:${transaction.description}:${transaction.cents}`),
    accountId, date, description: transaction.description, descriptionRaw: null,
    currencyCode: "BRL", amount: sign * reais(transaction.cents), amountInAccountCurrency: null, balance: null,
    category: transaction.category, categoryId: transaction.category ? CATEGORY_IDS[transaction.category] : null,
    providerCode: null, providerId: null, status: pending ? "PENDING" : "POSTED", type: transaction.type,
    operationType: transaction.rail, paymentData, creditCardMetadata, merchant: null,
    createdAt: future ? syncedAt : `${addDays(transaction.date, 1)}T06:00:00.000Z`, updatedAt: future ? syncedAt : `${addDays(transaction.date, 1)}T06:00:00.000Z`,
  };
}

const order = (a: DemoTransaction, b: DemoTransaction) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.description.localeCompare(b.description) || a.cents - b.cents;

/** Every response the demo's sync reads, built from scratch. */
export function buildDemoLedger(syncedAt = DEFAULT_SYNCED_AT): DemoLedger {
  const build = new Builder();
  checkingAccount(build);
  pitangaAccount(build);
  cardSpending(build);
  groceries(build);
  installmentPlans(build);
  const bills = cardBills(build);
  const billIds = new Map(bills.map((bill) => [bill.closeDate, bill.id]));
  const transactions = [...build.transactions].sort(order);
  const ids = new Set<string>();

  const accountIds = { checking: stableId("account:checking"), pitanga: stableId("account:pitanga"), card: stableId("account:card") };
  const itemIds = { sabia: stableId("item:sabia"), pitanga: stableId("item:pitanga"), ipe: stableId("item:ipe") };
  const cardNumber = "4821";

  function bankTransactions(key: "checking" | "pitanga", opening: number) {
    let balance = opening;
    const rows = transactions.filter((t) => t.account === key).map((t) => {
      balance += t.type === "DEBIT" ? -t.cents : t.cents;
      const row: JsonObject = { ...pluggyTransaction(t, accountIds[key], null, billIds, syncedAt), balance: reais(balance) };
      return row;
    });
    return { rows, balance };
  }
  const checking = bankTransactions("checking", 6_842_17);
  const pitanga = bankTransactions("pitanga", 1_215_40);
  const cardRows = transactions.filter((t) => t.account === "card").map((t) => pluggyTransaction(t, accountIds.card, cardNumber, billIds, syncedAt));
  for (const row of [...checking.rows, ...pitanga.rows, ...cardRows]) {
    if (ids.has(String(row.id))) throw new Error(`duplicate transaction ID for ${row.description} on ${row.date}`);
    ids.add(String(row.id));
  }
  // What the card owes now: the open statement's purchases so far.
  const openCents = transactions.filter((t) => t.account === "card" && t.type === "DEBIT" && t.date > "2026-11-01" && t.date <= DATA_THROUGH).reduce((sum, t) => sum + t.cents, 0);
  const creditLimit = 18_000_00;

  const lastUpdated = syncedAt;
  const item = (id: string, connector: (typeof CONNECTORS)[keyof typeof CONNECTORS], products: string[]): JsonObject => ({
    id, connector, status: "UPDATED", executionStatus: "SUCCESS", clientUserId: "saldo-demo",
    createdAt: "2026-04-20T13:00:00.000Z", updatedAt: lastUpdated, lastUpdatedAt: lastUpdated, nextAutoSyncAt: null,
    consentExpiresAt: "2027-04-20T13:00:00.000Z", statusDetail: null, error: null, products,
  });
  const consent = (itemId: string, products: string[]): JsonObject[] => [{
    id: stableId(`consent:${itemId}`), itemId, products, openFinancePermissionsGranted: ["ACCOUNTS_READ", "ACCOUNTS_BALANCES_READ", "RESOURCES_READ"],
    createdAt: "2026-04-20T13:00:00.000Z", expiresAt: "2027-04-20T13:00:00.000Z", revokedAt: null,
  }];
  const identity = (itemId: string): JsonObject => ({
    id: stableId(`identity:${itemId}`), itemId, fullName: OWNER_NAME, socialName: null, birthDate: "1988-03-14T00:00:00.000Z",
    taxNumber: owner.document, document: owner.document, documentType: "CPF", jobTitle: "Analista de Sistemas", companyName: null,
    addresses: [{ city: "Cidade Exemplo", state: "XX", country: "Brasil", type: "Personal" }], phoneNumbers: [], emails: [], relations: [],
  });
  const bankAccount = (id: string, itemId: string, name: string, marketingName: string, number: string, balance: number): JsonObject => ({
    id, itemId, type: "BANK", subtype: "CHECKING_ACCOUNT", name, marketingName, number, owner: OWNER_NAME, taxNumber: owner.document,
    balance: reais(balance), currencyCode: "BRL",
    bankData: { transferNumber: `0001/${number}`, closingBalance: reais(balance), automaticallyInvestedBalance: 0 },
    creditData: null,
  });

  const bankProducts = ["ACCOUNTS", "TRANSACTIONS", "IDENTITY"];
  const cdbBuys = transactions.filter((t) => t.account === "pitanga" && t.category === "Fixed income");
  const cdbPrincipal = 20_000_00 + cdbBuys.reduce((sum, t) => sum + t.cents, 0);
  const cdbValue = 32_187_54;
  const investments: DemoItem["investments"] = [
    {
      investment: {
        id: stableId("investment:cdb"), itemId: itemIds.pitanga, type: "FIXED_INCOME", subtype: "CDB", name: "CDB Pitanga Liquidez Diária",
        code: null, isin: null, number: null, owner: OWNER_NAME, issuer: "Pitanga Digital", issueDate: "2025-11-20T00:00:00.000Z", dueDate: "2028-11-20T00:00:00.000Z",
        rate: 102, rateType: "CDI", fixedAnnualRate: null, balance: reais(cdbValue), amount: reais(cdbValue), amountOriginal: reais(cdbPrincipal),
        amountProfit: reais(cdbValue - cdbPrincipal), amountWithdrawal: reais(cdbValue), taxes: null, currencyCode: "BRL", quantity: 1, value: reais(cdbValue),
        status: "ACTIVE", lastUpdatedAt: lastUpdated,
      },
      transactions: [
        { id: stableId("invtx:cdb:initial"), type: "BUY", movementType: "CREDIT", description: "Aplicação", date: "2025-11-20T00:00:00.000Z", tradeDate: "2025-11-20T00:00:00.000Z", quantity: 1, value: 20000, amount: 20000, netAmount: 20000 },
        ...cdbBuys.map((t) => ({ id: stableId(`invtx:cdb:${t.date}`), type: "BUY", movementType: "CREDIT", description: "Aplicação", date: `${t.date}T00:00:00.000Z`, tradeDate: `${t.date}T00:00:00.000Z`, quantity: 1, value: reais(t.cents), amount: reais(t.cents), netAmount: reais(t.cents) })),
      ],
    },
    {
      investment: {
        id: stableId("investment:treasury"), itemId: itemIds.pitanga, type: "FIXED_INCOME", subtype: "TREASURY", name: "Tesouro Selic 2029",
        code: null, isin: null, number: null, owner: OWNER_NAME, issuer: "Tesouro Nacional", issueDate: "2025-03-10T00:00:00.000Z", dueDate: "2029-03-01T00:00:00.000Z",
        rate: null, rateType: "SELIC", fixedAnnualRate: null, balance: 17640.22, amount: 17640.22, amountOriginal: 15000, amountProfit: 2640.22,
        amountWithdrawal: 17418.6, taxes: null, currencyCode: "BRL", quantity: 1.0947, value: 16114.13, status: "ACTIVE", lastUpdatedAt: lastUpdated,
      },
      transactions: [
        { id: stableId("invtx:treasury:initial"), type: "BUY", movementType: "CREDIT", description: "Compra", date: "2025-03-10T00:00:00.000Z", tradeDate: "2025-03-10T00:00:00.000Z", quantity: 1.0947, value: 13702.38, amount: 15000, netAmount: 15000 },
      ],
    },
  ];

  const items: DemoItem[] = [
    {
      item: item(itemIds.sabia, CONNECTORS.sabia, bankProducts),
      consents: consent(itemIds.sabia, bankProducts),
      identity: identity(itemIds.sabia),
      accounts: [{ account: bankAccount(accountIds.checking, itemIds.sabia, "Conta Corrente", "Conta Sabiá", "0004321-0", checking.balance), transactions: checking.rows, bills: null }],
      investments: [],
    },
    {
      item: item(itemIds.pitanga, CONNECTORS.pitanga, [...bankProducts, "INVESTMENTS"]),
      consents: consent(itemIds.pitanga, [...bankProducts, "INVESTMENTS"]),
      identity: identity(itemIds.pitanga),
      accounts: [{ account: bankAccount(accountIds.pitanga, itemIds.pitanga, "Conta de Pagamento", "Conta Pitanga", "0001234-0", pitanga.balance), transactions: pitanga.rows, bills: null }],
      investments,
    },
    {
      item: item(itemIds.ipe, CONNECTORS.ipe, ["ACCOUNTS", "CREDIT_CARDS", "TRANSACTIONS", "IDENTITY"]),
      consents: consent(itemIds.ipe, ["ACCOUNTS", "CREDIT_CARDS", "TRANSACTIONS", "IDENTITY"]),
      identity: identity(itemIds.ipe),
      accounts: [{
        account: {
          id: accountIds.card, itemId: itemIds.ipe, type: "CREDIT", subtype: "CREDIT_CARD", name: "Cartão Ipê", marketingName: "Ipê Mastercard Platinum",
          number: cardNumber, owner: OWNER_NAME, taxNumber: owner.document, balance: reais(openCents), currencyCode: "BRL", bankData: null,
          creditData: {
            level: "PLATINUM", brand: "MASTERCARD", balanceCloseDate: "2026-12-01T00:00:00.000Z", balanceDueDate: "2026-12-08T00:00:00.000Z",
            availableCreditLimit: reais(creditLimit - openCents), creditLimit: reais(creditLimit), minimumPayment: reais(Math.round(openCents * 0.15)),
            isLimitFlexible: false, status: "ACTIVE", holderType: "MAIN", additionalCards: [],
          },
        },
        transactions: cardRows,
        bills: bills.map((bill) => ({
          id: bill.id, dueDate: `${bill.dueDate}T00:00:00.000Z`, closeDate: `${bill.closeDate}T00:00:00.000Z`, state: "CLOSED",
          totalAmount: reais(bill.cents), minimumPayment: reais(Math.round(bill.cents * 0.15)), currencyCode: "BRL", allowsInstallments: true, financeCharges: [],
        })),
      }],
      investments: [],
    },
  ];
  return { items, syncedAt };
}
