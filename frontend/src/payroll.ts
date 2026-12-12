/**
 * Nómina (payroll): many workers paid at once, each with their own days per
 * week and daily rate. Pure logic, no React: amounts, CSV import/export and
 * local storage. Nothing here touches the chain; App.tsx turns each row into
 * one stream (the contract opens exactly one stream per transaction).
 */

export type Period = "semana" | "quincena" | "mes";

export const PERIODS: Record<Period, { label: string; weeks: number }> = {
  semana: { label: "Semana (7 días)", weeks: 1 },
  quincena: { label: "Quincena (14 días)", weeks: 2 },
  mes: { label: "Mes (4 semanas, 28 días)", weeks: 4 },
};

export type Category = { id: string; name: string; rate: number };

export type Employee = {
  id: string;
  name: string;
  address: string;
  categoryId: string;
  /** Days worked per week, 1 to 7. */
  days: number;
  /** ADA per day; when absent, the category's rate. */
  rate?: number;
  /** Attendance of the last week (Mon..Sun); absent = worked as planned. */
  att?: DayMark[];
};

// -------------------------------------------------------------- attendance
// The foreman marks the last week day by day. The next payment adds or
// subtracts the difference against the planned days ("ajuste"), so nothing
// on-chain changes: the stream is simply opened for the right amount.

export type DayMark =
  "trabajo" | "feriado" | "lluvia" | "enfermedad" | "ausente" | "franco";
export type Absence = "feriado" | "lluvia" | "enfermedad" | "ausente";

export const MARKS: Record<DayMark, { label: string; short: string }> = {
  trabajo: { label: "Trabajó", short: "✓" },
  feriado: { label: "Feriado", short: "F" },
  lluvia: { label: "Lluvia", short: "Ll" },
  enfermedad: { label: "Enfermedad", short: "E" },
  ausente: { label: "Ausente", short: "A" },
  franco: { label: "No trabaja ese día", short: "·" },
};
export const MARK_ORDER: DayMark[] = [
  "trabajo",
  "feriado",
  "lluvia",
  "enfermedad",
  "ausente",
  "franco",
];
export const ABSENCES: Absence[] = [
  "feriado",
  "lluvia",
  "enfermedad",
  "ausente",
];
export const WEEKDAYS = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"];

export const DEFAULT_PAID: Record<Absence, boolean> = {
  feriado: true,
  enfermedad: true,
  lluvia: false,
  ausente: false,
};

export function paidOf(p: Payroll): Record<Absence, boolean> {
  return { ...DEFAULT_PAID, ...(p.paid ?? {}) };
}

/** The planned week: the first `days` days worked, the rest off. */
export function plannedWeek(days: number): DayMark[] {
  const d = clampDays(days);
  return WEEKDAYS.map((_, i) => (i < d ? "trabajo" : "franco"));
}

export function weekOf(e: Employee): DayMark[] {
  return e.att && e.att.length === 7 ? e.att : plannedWeek(e.days);
}

/**
 * Days to add (positive) or take off (negative) from the next payment, from
 * the marked week: paid days (worked + paid absences) minus planned days.
 */
export function adjustOf(
  p: Payroll,
  e: Employee,
): { days: number; unpaid: Partial<Record<DayMark, number>> } {
  const paid = paidOf(p);
  const week = weekOf(e);
  let payable = 0;
  const unpaid: Partial<Record<DayMark, number>> = {};
  for (const m of week) {
    if (m === "trabajo") payable++;
    else if (m !== "franco") {
      if (paid[m]) payable++;
      else unpaid[m] = (unpaid[m] ?? 0) + 1;
    }
  }
  return { days: payable - clampDays(e.days), unpaid };
}

/** One line for people, e.g. "−1 día (lluvia)". Empty when there is nothing to adjust. */
export function adjustText(p: Payroll, e: Employee): string {
  const a = adjustOf(p, e);
  if (a.days === 0) return "";
  const why = Object.entries(a.unpaid)
    .map(([m, n]) => `${n} ${MARKS[m as DayMark].label.toLowerCase()}`)
    .join(", ");
  const sign = a.days > 0 ? "+" : "−";
  const n = Math.abs(a.days);
  return `${sign}${n} día${n === 1 ? "" : "s"}${a.days < 0 && why ? ` (${why})` : a.days > 0 ? " extra" : ""}`;
}

export type Payroll = {
  categories: Category[];
  employees: Employee[];
  period: Period;
  /** Which absences are paid anyway; see DEFAULT_PAID. */
  paid?: Partial<Record<Absence, boolean>>;
};

export const DEFAULT_CATEGORIES: Category[] = [
  { id: "oficial", name: "Oficial", rate: 40 },
  { id: "medio", name: "Medio oficial", rate: 30 },
  { id: "ayudante", name: "Ayudante", rate: 20 },
];

export function emptyPayroll(): Payroll {
  return { categories: DEFAULT_CATEGORIES, employees: [], period: "semana" };
}

let seq = 0;
export function newId(prefix = "e"): string {
  seq += 1;
  return `${prefix}${Date.now().toString(36)}${seq.toString(36)}`;
}

export function rateOf(p: Payroll, e: Employee): number {
  if (e.rate !== undefined && e.rate > 0) return e.rate;
  return p.categories.find((c) => c.id === e.categoryId)?.rate ?? 0;
}

/**
 * What one employee is paid for the period, in lovelace: (days per week ×
 * weeks + the attendance adjustment) × ADA per day. The stream then flows
 * evenly over the whole period.
 */
export function amountOf(p: Payroll, e: Employee): bigint {
  const days = Math.max(
    0,
    clampDays(e.days) * PERIODS[p.period].weeks + adjustOf(p, e).days,
  );
  return BigInt(Math.round(days * rateOf(p, e) * 1_000_000));
}

export function periodMs(period: Period): number {
  return PERIODS[period].weeks * 7 * 24 * 3_600_000;
}

export function clampDays(d: number): number {
  return Number.isFinite(d) ? Math.min(7, Math.max(0, Math.round(d))) : 0;
}

// --------------------------------------------------------------------- CSV

const HEADERS = ["nombre", "direccion", "categoria", "dias", "valor_dia"];

export function templateCsv(): string {
  return [
    HEADERS.join(";"),
    "Juan Pérez;addr_test1...;Oficial;5;40",
    "Ana Gómez;addr_test1...;Ayudante;3;",
  ].join("\n");
}

export function toCsv(p: Payroll): string {
  const rows = p.employees.map((e) =>
    [
      e.name,
      e.address,
      p.categories.find((c) => c.id === e.categoryId)?.name ?? "",
      String(e.days),
      // Always the effective rate, so the file stands on its own.
      String(rateOf(p, e)).replace(".", ","),
    ]
      .map((v) => (/[;"\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v))
      .join(";"),
  );
  return [HEADERS.join(";"), ...rows].join("\n");
}

function splitLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z_]/g, "");

function parseNumber(s: string): number | undefined {
  const t = s.trim().replace(/\s/g, "");
  if (!t) return undefined;
  // "1.234,5" (es-AR) or "1234.5"
  const n = Number(
    t.includes(",") ? t.replace(/\./g, "").replace(",", ".") : t,
  );
  return Number.isFinite(n) ? n : NaN;
}

/** Rows imported at once (a Cardano block fits far fewer payments anyway). */
export const MAX_IMPORT_ROWS = 500;

export type PayrollOverview = {
  team: number;
  /** Employees with a payment running now. */
  withStream: number;
  idle: number;
  /** What one period of the whole payroll costs (lovelace). */
  periodTotal: bigint;
};

/**
 * The employer's view of the team: how many people, how many are being paid
 * right now and what a period costs. `hasActive` says whether an address has
 * an active stream from this employer. (Idea from Marcos Zinga's caudal-app.)
 */
export function payrollOverview(
  p: Payroll,
  hasActive: (address: string) => boolean,
): PayrollOverview {
  const withStream = p.employees.filter(
    (e) => e.address && hasActive(e.address),
  ).length;
  return {
    team: p.employees.length,
    withStream,
    idle: p.employees.length - withStream,
    periodTotal: p.employees.reduce((a, e) => a + amountOf(p, e), 0n),
  };
}

export type ImportResult = {
  payroll: Payroll;
  added: number;
  errors: string[];
};

/**
 * Add the rows of a CSV (Excel "CSV UTF-8" or ";"/","-separated) to a payroll.
 * Unknown categories are created with the row's daily rate. Rows with a bad
 * address are skipped and reported; `isAddress` comes from the app.
 */
export function importCsv(
  text: string,
  into: Payroll,
  isAddress: (a: string) => boolean,
): ImportResult {
  const lines = text
    .replace(/^﻿/, "")
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "");
  const errors: string[] = [];
  if (lines.length === 0)
    return { payroll: into, added: 0, errors: ["El archivo está vacío."] };
  if (lines.length > MAX_IMPORT_ROWS + 1)
    return {
      payroll: into,
      added: 0,
      errors: [`Son demasiadas filas: el máximo es ${MAX_IMPORT_ROWS} por vez.`],
    };
  // Cells copied from Excel or Google Sheets arrive separated by tabs.
  const count = (ch: string) => lines[0].split(ch).length - 1;
  const sep =
    count("\t") > 0 ? "\t" : count(";") >= count(",") ? ";" : ",";
  const head = splitLine(lines[0], sep).map(norm);
  const has = head.some((h) => h.startsWith("nombre") || h.startsWith("direc"));
  const col = (names: string[], fallback: number) => {
    if (!has) return fallback;
    return head.findIndex((h) => names.some((n) => h.startsWith(n)));
  };
  const cName = col(["nombre", "name"], 0);
  const cAddr = col(["direc", "address", "wallet"], 1);
  const cCat = col(["categ", "puesto"], 2);
  const cDays = col(["dias", "days"], 3);
  const cRate = col(["valor", "tarifa", "rate", "ada"], 4);
  if (cAddr < 0)
    return {
      payroll: into,
      added: 0,
      errors: ["Falta la columna «direccion»."],
    };

  const categories = [...into.categories];
  const employees = [...into.employees];
  let added = 0;
  for (const [n, line] of lines.slice(has ? 1 : 0).entries()) {
    const row = splitLine(line, sep);
    const at = n + (has ? 2 : 1);
    const get = (i: number) => (i >= 0 ? (row[i] ?? "") : "");
    const address = get(cAddr);
    const name = get(cName) || `Empleado ${employees.length + 1}`;
    if (!isAddress(address)) {
      errors.push(
        /^addr1/.test(address)
          ? `Fila ${at} (${name}): es una dirección de mainnet; Caudal corre en la red de prueba (addr_test1…).`
          : `Fila ${at} (${name}): dirección inválida.`,
      );
      continue;
    }
    if (employees.some((e) => e.address === address)) {
      errors.push(`Fila ${at} (${name}): esa dirección ya está en la nómina.`);
      continue;
    }
    const days = parseNumber(get(cDays));
    if (days === undefined || Number.isNaN(days) || days < 1 || days > 7) {
      errors.push(`Fila ${at} (${name}): «dias» tiene que ser de 1 a 7.`);
      continue;
    }
    const rate = parseNumber(get(cRate));
    if (rate !== undefined && (Number.isNaN(rate) || rate <= 0)) {
      errors.push(`Fila ${at} (${name}): «valor_dia» no es un número válido.`);
      continue;
    }
    const catName = get(cCat) || categories[0]?.name || "General";
    let cat = categories.find((c) => norm(c.name) === norm(catName));
    if (!cat) {
      if (rate === undefined) {
        errors.push(
          `Fila ${at} (${name}): la categoría «${catName}» no existe; poné su valor por día.`,
        );
        continue;
      }
      cat = { id: newId("c"), name: catName, rate };
      categories.push(cat);
    }
    employees.push({
      id: newId(),
      name,
      address,
      categoryId: cat.id,
      days: clampDays(days),
      rate: rate !== undefined && rate !== cat.rate ? rate : undefined,
    });
    added++;
  }
  return { payroll: { ...into, categories, employees }, added, errors };
}

// ----------------------------------------------------------------- storage

const KEY = "caudal.payroll.v1";

export function loadPayroll(owner: string | undefined): Payroll | null {
  if (!owner) return null;
  try {
    const all = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<
      string,
      Payroll
    >;
    return all[owner] ?? null;
  } catch {
    return null;
  }
}

export function savePayroll(owner: string, p: Payroll) {
  let all: Record<string, Payroll> = {};
  try {
    all = JSON.parse(localStorage.getItem(KEY) ?? "{}");
  } catch {
    /* start over */
  }
  all[owner] = p;
  localStorage.setItem(KEY, JSON.stringify(all));
}

export function forgetPayroll(owner: string) {
  try {
    const all = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<
      string,
      Payroll
    >;
    const { [owner]: _gone, ...rest } = all;
    void _gone;
    localStorage.setItem(KEY, JSON.stringify(rest));
  } catch {
    /* nothing saved */
  }
}

// -------------------------------------------------------------------- XLSX

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data.slice()])
    .stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** The files of a .zip (stored or deflated), by name. */
async function unzip(buf: ArrayBuffer): Promise<Map<string, Uint8Array>> {
  const v = new DataView(buf);
  const bytes = new Uint8Array(buf);
  let eocd = -1;
  for (
    let i = buf.byteLength - 22;
    i >= Math.max(0, buf.byteLength - 66000);
    i--
  )
    if (v.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) throw new Error("No es un archivo .xlsx válido.");
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const files = new Map<string, Uint8Array>();
  for (let n = 0; n < count; n++) {
    if (v.getUint32(p, true) !== 0x02014b50) break;
    const method = v.getUint16(p + 10, true);
    const size = v.getUint32(p + 20, true);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const name = new TextDecoder().decode(
      bytes.subarray(p + 46, p + 46 + nameLen),
    );
    const lName = v.getUint16(local + 26, true);
    const lExtra = v.getUint16(local + 28, true);
    const start = local + 30 + lName + lExtra;
    const raw = bytes.subarray(start, start + size);
    if (method === 0) files.set(name, raw);
    else if (method === 8) files.set(name, await inflateRaw(raw));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

const colIndex = (ref: string) =>
  [...(ref.match(/^[A-Z]+/)?.[0] ?? "A")].reduce(
    (a, ch) => a * 26 + ch.charCodeAt(0) - 64,
    0,
  ) - 1;

/**
 * The first sheet of an Excel .xlsx as ";"-separated text, ready for
 * importCsv. Reads text (shared or inline) and numbers; formulas give their
 * last computed value.
 */
export async function xlsxToCsv(buf: ArrayBuffer): Promise<string> {
  const files = await unzip(buf);
  const text = (name: string) => {
    const f = files.get(name);
    return f ? new TextDecoder().decode(f) : "";
  };
  const xml = (s: string) =>
    new DOMParser().parseFromString(s, "application/xml");
  const shared = [
    ...xml(text("xl/sharedStrings.xml")).getElementsByTagName("si"),
  ].map((si) =>
    [...si.getElementsByTagName("t")].map((t) => t.textContent ?? "").join(""),
  );
  const sheetName =
    [...files.keys()]
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))
      .sort()[0] ?? "";
  if (!sheetName) throw new Error("El Excel no tiene hojas.");
  const doc = xml(text(sheetName));
  const lines: string[] = [];
  for (const row of [...doc.getElementsByTagName("row")]) {
    const cells: string[] = [];
    for (const c of [...row.getElementsByTagName("c")]) {
      const i = colIndex(c.getAttribute("r") ?? "A");
      const t = c.getAttribute("t");
      let val = "";
      if (t === "s")
        val = shared[Number(c.getElementsByTagName("v")[0]?.textContent)] ?? "";
      else if (t === "inlineStr")
        val = [...c.getElementsByTagName("t")]
          .map((x) => x.textContent ?? "")
          .join("");
      else val = c.getElementsByTagName("v")[0]?.textContent ?? "";
      while (cells.length < i) cells.push("");
      cells[i] = /[;"\n]/.test(val) ? `"${val.replace(/"/g, '""')}"` : val;
    }
    if (cells.some((x) => x !== "")) lines.push(cells.join(";"));
  }
  return lines.join("\n");
}
