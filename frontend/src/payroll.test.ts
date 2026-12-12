import assert from "node:assert/strict";
import { test } from "node:test";

import {
  amountOf,
  emptyPayroll,
  importCsv,
  MAX_IMPORT_ROWS,
  type Payroll,
  payrollOverview,
  periodMs,
  toCsv,
} from "./payroll.ts";

const ok = (a: string) => a.startsWith("addr_test1");

test("amount = days per week × rate × weeks", () => {
  const p: Payroll = {
    ...emptyPayroll(),
    period: "mes",
    employees: [
      {
        id: "1",
        name: "A",
        address: "addr_test1a",
        categoryId: "ayudante",
        days: 3,
      },
      {
        id: "2",
        name: "B",
        address: "addr_test1b",
        categoryId: "oficial",
        days: 5,
        rate: 45.5,
      },
    ],
  };
  assert.equal(amountOf(p, p.employees[0]), 240_000_000n); // 3 × 20 × 4
  assert.equal(amountOf(p, p.employees[1]), 910_000_000n); // 5 × 45.5 × 4
  assert.equal(periodMs("quincena"), 14 * 86_400_000);
});

test("CSV import: Excel ';' with es-AR decimals, new category, bad rows reported", () => {
  const csv = [
    "﻿nombre;direccion;categoria;dias;valor_dia",
    "Juan;addr_test1juan;Oficial;5;",
    "Ana;addr_test1ana;Electricista;2;55,5",
    "Mal;addr1mainnet;Oficial;5;",
    "Sin dias;addr_test1x;Oficial;9;",
    "Nueva sin valor;addr_test1y;Pintor;3;",
  ].join("\r\n");
  const r = importCsv(csv, emptyPayroll(), ok);
  assert.equal(r.added, 2);
  assert.equal(r.errors.length, 3);
  const ana = r.payroll.employees[1];
  const cat = r.payroll.categories.find((c) => c.id === ana.categoryId)!;
  assert.equal(cat.name, "Electricista");
  assert.equal(cat.rate, 55.5);
  assert.equal(ana.rate, undefined);
  const again = importCsv(toCsv(r.payroll), emptyPayroll(), ok);
  assert.equal(again.added, 2);
  assert.deepEqual(
    again.payroll.employees.map((e) => amountOf(again.payroll, e)),
    r.payroll.employees.map((e) => amountOf(r.payroll, e)),
  );
});

test("CSV import: ',' separator, duplicates skipped", () => {
  const csv = "nombre,direccion,dias\nA,addr_test1a,5\nB,addr_test1a,3";
  const r = importCsv(csv, emptyPayroll(), ok);
  assert.equal(r.added, 1);
  assert.match(r.errors[0], /ya está/);
});

test("attendance adjusts the next payment", () => {
  const p: Payroll = { ...emptyPayroll(), period: "quincena" };
  const base = {
    id: "a",
    name: "A",
    address: "",
    categoryId: "oficial",
    days: 5,
  };
  // 5 días × 40 × 2 semanas = 400
  assert.equal(amountOf(p, base), 400_000_000n);
  // lluvia (unpaid) on Wednesday: −1 day
  const rain = {
    ...base,
    att: [
      "trabajo",
      "trabajo",
      "lluvia",
      "trabajo",
      "trabajo",
      "franco",
      "franco",
    ] as const,
  };
  assert.equal(amountOf(p, { ...rain, att: [...rain.att] }), 360_000_000n);
  // feriado is paid by default: no change
  const hol = [
    "feriado",
    "trabajo",
    "trabajo",
    "trabajo",
    "trabajo",
    "franco",
    "franco",
  ] as const;
  assert.equal(amountOf(p, { ...base, att: [...hol] }), 400_000_000n);
  // unless the company says it is not paid
  assert.equal(
    amountOf({ ...p, paid: { feriado: false } }, { ...base, att: [...hol] }),
    360_000_000n,
  );
  // an extra Saturday worked: +1 day
  const extra = [
    "trabajo",
    "trabajo",
    "trabajo",
    "trabajo",
    "trabajo",
    "trabajo",
    "franco",
  ] as const;
  assert.equal(amountOf(p, { ...base, att: [...extra] }), 440_000_000n);
});

// Paste from Excel / Google Sheets and the employer overview (ideas from
// Marcos Zinga's caudal-app, adapted to this payroll).

test("cells pasted from Excel (tab-separated) import like a CSV", () => {
  const pasted = [
    "nombre\tdireccion\tcategoria\tdias\tvalor_dia",
    "Ana\taddr_test1ana\tOficial\t5\t40,5",
    "Beto\taddr_test1beto\tAyudante\t3\t",
  ].join("\r\n");
  const r = importCsv(pasted, emptyPayroll(), ok);
  assert.equal(r.added, 2);
  assert.deepEqual(r.errors, []);
  assert.equal(r.payroll.employees[0].name, "Ana");
  assert.equal(r.payroll.employees[0].rate, 40.5);
});

test("a mainnet address gets a clear error", () => {
  const r = importCsv("Ana;addr1qxyz;Oficial;5;40", emptyPayroll(), ok);
  assert.equal(r.added, 0);
  assert.match(r.errors[0], /mainnet/);
});

test("too many rows are refused at once", () => {
  const rows = Array.from(
    { length: MAX_IMPORT_ROWS + 1 },
    (_, i) => `E${i};addr_test1x${i};Oficial;5;40`,
  );
  const r = importCsv(["nombre;direccion;categoria;dias;valor_dia", ...rows].join("\n"), emptyPayroll(), ok);
  assert.equal(r.added, 0);
  assert.match(r.errors[0], /demasiadas/);
});

test("overview counts who is being paid and what a period costs", () => {
  const base = importCsv(
    "Ana;addr_test1ana;Oficial;5;40\nBeto;addr_test1beto;Oficial;5;40",
    emptyPayroll(),
    ok,
  ).payroll;
  const o = payrollOverview(base, (a) => a === "addr_test1ana");
  assert.equal(o.team, 2);
  assert.equal(o.withStream, 1);
  assert.equal(o.idle, 1);
  assert.equal(
    o.periodTotal,
    base.employees.reduce((a, e) => a + amountOf(base, e), 0n),
  );
});
