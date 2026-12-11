import assert from "node:assert/strict";
import { test } from "node:test";

import {
  amountOf,
  emptyPayroll,
  importCsv,
  type Payroll,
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
