import { readFile } from "node:fs/promises";

import { expect, type Page, test } from "@playwright/test";

// End-to-end tests in the simulated demo: the real contract logic, run
// locally, with demo wallets. Nothing is published. Flows adapted from Marcos
// Zinga's caudal-app (passport.spec.ts, team.spec.ts) to this app.

// Made-up key hashes (0x11…, 0x22…): valid test addresses nobody controls.
const LUCIA = "addr_test1vqg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygxrcya6";
const JORGE = "addr_test1vq3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygswahgq5";

async function enterAsEmployer(page: Page) {
  await page.goto("/?demo#/app");
  await page.getByRole("button", { name: /Entrar como Empresa/ }).click();
  await expect(page.getByRole("heading", { name: "Crear pago" })).toBeVisible();
}

test("the employer pastes the team from Excel and sees the overview", async ({ page }) => {
  await enterAsEmployer(page);
  await page.getByRole("button", { name: "Nómina", exact: true }).click();
  // The demo company already has a payroll: count who is there first.
  const overview = page.getByLabel("Resumen del equipo");
  const team = async () =>
    Number(await overview.locator("dt", { hasText: "Equipo" }).locator("+ dd").textContent());
  const before = await team();
  await page.getByRole("button", { name: "Pegar desde Excel" }).click();
  await page
    .getByLabel(/pegalas acá/)
    .fill(
      [
        "nombre\tdireccion\tcategoria\tdias\tvalor_dia",
        `Lucía\t${LUCIA}\tOficial\t5\t40`,
        `Jorge\t${JORGE}\tAyudante\t3\t`,
        "Mainnet\taddr1qxy0000000000000000000000000000000000000000\tOficial\t5\t40",
      ].join("\n"),
    );
  await page.getByRole("button", { name: "Importar lo pegado" }).click();

  await expect(page.getByText("Importé 2 empleados.")).toBeVisible();
  await expect(page.getByText(/es una dirección de mainnet/)).toBeVisible();
  await expect.poll(team).toBe(before + 2);
  await expect(overview).toContainText(`/ ${before + 2}`);
});

test("a worker signs an income passport and anyone can verify it", async ({ page }) => {
  await enterAsEmployer(page);

  // The employer opens a 10-minute payment to the demo worker.
  const create = page.locator("section", {
    has: page.getByRole("heading", { name: "Crear pago" }),
  });
  const who = create.locator("select").first();
  const worker = await who
    .locator("option", { hasText: /^Trabajador ·/ })
    .getAttribute("value");
  await who.selectOption(worker!);
  await create.locator("select").nth(1).selectOption("600000");
  await page.getByRole("button", { name: "Continuar →" }).click();
  await page.getByRole("button", { name: "Firmar y abrir el pago" }).click();
  await expect(page.getByRole("button", { name: "Firmar y abrir el pago" })).toBeHidden();

  // The worker signs the passport and downloads it.
  await page.getByRole("button", { name: /recibe y cobra/ }).click();
  const card = page.locator("section.passport");
  await expect(card.getByRole("heading", { name: "Pasaporte de ingresos" })).toBeVisible();
  const sign = card.getByRole("button", { name: "Firmar y descargar" });
  await expect(sign).toBeEnabled({ timeout: 30_000 });
  const [download] = await Promise.all([page.waitForEvent("download"), sign.click()]);
  expect(download.suggestedFilename()).toMatch(/^caudal-pasaporte-.*\.json$/);
  const file = await download.path();
  const text = await readFile(file, "utf8");

  // Anyone verifies it against the chain.
  await page.goto("/?demo#/pasaporte");
  await page.getByLabel("Archivo del pasaporte (.json)").setInputFiles({
    name: "pasaporte.json",
    mimeType: "application/json",
    buffer: Buffer.from(text),
  });
  const result = page.locator(".passport-result");
  await expect(result).toContainText("Pasaporte válido");
  await expect(result).toContainText("✓ Las cifras coinciden con la cadena");

  // A forged figure is caught: the signature breaks and the chain disagrees.
  const forged = JSON.parse(text);
  forged.payload.metrics.earned = "999000000000";
  await page.getByLabel("O pegá su contenido").fill(JSON.stringify(forged));
  await page.getByRole("button", { name: "Verificar" }).click();
  await expect(result).toContainText("No se puede confiar en este pasaporte");
  await expect(result).toContainText("No coinciden con la cadena: earned");
});

test("the verifier explains a file that is not a passport", async ({ page }) => {
  await page.goto("/?demo#/pasaporte");
  await page.getByLabel("O pegá su contenido").fill("hola");
  await page.getByRole("button", { name: "Verificar" }).click();
  await expect(page.getByRole("alert")).toHaveText("El archivo no es un JSON válido.");
});
