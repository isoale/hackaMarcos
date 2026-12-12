import { type ReactNode, useCallback, useEffect, useState } from "react";

import {
  accrued,
  CaudalContract,
  caudalParamsFor,
  type CaudalDeployment,
  type Stream,
  StreamHistory,
  summarize,
} from "../../off-chain/src/index.ts";
import {
  availableCip30,
  formatAda,
  NET_LABEL,
  NETWORK,
  SIM,
  DEMO_ON_DEMAND,
  type Provider,
  historySource,
  resolveNetwork,
  shortAddr,
} from "./caudal";
import { type Lang, useLang } from "./lang";

// Public landing page. Like the dashboard, every figure comes from the chain
// (the live stream UTxOs, the Settings UTxO and the script's history), or from
// the simulated ledger with `?demo`. Nothing here signs: it only reads.

type Live = {
  streams: Stream[];
  paused: boolean;
  feeBps: number;
  pending: { paused: boolean; feeBps: number; applyAfter: number } | null;
  paidToWorkers: bigint | null;
  created: number | null;
  scriptAddress: string;
};

const isAda = (s: Stream) =>
  s.datum.assetPolicy === "" && s.datum.assetName === "";

const EXPLORER: string | null =
  (NETWORK as string) === "preprod" ? "https://preprod.cardanoscan.io" : null;

/** Where the real app and the simulated demo live. */
const REAL_APP = "/#/app";
const DEMO_APP = "/?demo#/app";
const HAS_REAL = !SIM || DEMO_ON_DEMAND;
const NET_PRETTY = SIM
  ? "Preprod"
  : NETWORK.charAt(0).toUpperCase() + NETWORK.slice(1);
const NET_HUMAN = `Cardano ${NET_PRETTY}`;

// ------------------------------------------------------------------ texts
const TX = {
  es: {
    skip: "Saltar al contenido",
    navHow: "Cómo funciona",
    navSec: "Seguridad",
    navFaq: "Preguntas",
    navCta: SIM ? "Abrir la demo" : "Abrir la app",
    eyebrow: "Sueldos que fluyen por segundo, sobre Cardano",
    h1: "El sueldo se suelta segundo a segundo.",
    lead: "La empresa deposita el sueldo una sola vez y se libera solo, segundo a segundo. El trabajador ve cuánto ganó y lo cobra cuando quiere, sin esperar a fin de mes. Si la empresa cancela, el trabajador se queda con lo trabajado y el resto vuelve.",
    ctaReal: `Abrir la app en ${NET_HUMAN}`,
    ctaRealNote: "Con tu wallet (Lace o Eternl), en la red de prueba",
    ctaDemo: "Probar la demo",
    ctaDemoNote: "Simulación local del contrato en tu navegador: no publica transacciones",
    ctaHow: "Ver cómo funciona",
    youAreDemo:
      "Estás en la demo simulada: nada de esto está en la blockchain.",
    // live card
    loading: `Consultando ${NET_HUMAN}…`,
    errTitle: `No pude conectar con ${NET_HUMAN}`,
    errBody:
      "Puede ser la red o el proveedor de datos. Los contratos siguen funcionando igual.",
    retry: "Reintentar",
    explorer: "Ver el contrato en el explorador",
    updated: (t: string) => `Actualizado a las ${t}`,
    noneTitle: "Ningún pago fluyendo ahora",
    noneBody: `Cuando una empresa abra un pago en ${NET_HUMAN}, acá vas a ver su saldo subir segundo a segundo.`,
    noneCta: "Abrir el primero",
    soon: "próximamente",
    simChip: "simulado",
    liveChip: "en vivo",
    liveTitle: SIM ? "Pago de ejemplo" : `Pago real en ${NET_PRETTY}`,
    accruing: "devengando",
    onlyWorker: "solo puede cobrarlo el trabajador, desde su wallet",
    availableNow: "Disponible ahora",
    of: (total: string, left: string) => `de ${total} ADA · termina en ${left}`,
    days: (n: number) => `${n} días`,
    mins: (n: number) => `${n} min`,
    claimed: "Cobrado",
    readOnly: "Solo lectura",
    readOnlyTitle: "Esta tarjeta solo muestra datos",
    footSim: "Pago de ejemplo de la demo: una simulación local del contrato que no publica transacciones.",
    footReal:
      "Pago real, leído de la cadena ahora mismo. Esta página solo mira: no firma ni mueve fondos.",
    viewTx: "Verlo en el explorador ↗",
    // stats
    statsLabel: "El protocolo en vivo",
    sActive: "Pagos activos",
    sLocked: "ADA bloqueados en el contrato",
    sFlow: "Fluyendo ahora",
    sPaid: "Pagado a trabajadores",
    sProto: "Protocolo",
    paused: "en pausa",
    active: "activo",
    perHour: "ADA/h",
    dataFrom: SIM
      ? DEMO_ON_DEMAND
        ? "Datos de una demo simulada en tu navegador (sin blockchain; la app real está en Cardano Preprod)."
        : "Datos de una demo simulada en tu navegador (sin blockchain)."
      : NETWORK === "devnet"
        ? "Datos de un devnet local (red de prueba, el ADA no tiene valor)."
        : `Datos de ${NET_HUMAN}, la red de prueba pública: el ADA no tiene valor.`,
    publicData:
      "Las direcciones y los montos en Cardano son públicos: cualquiera puede verlos en un explorador.",
    offline: `La app en ${NET_HUMAN} se habilita en breve. Mientras tanto podés ver cómo funciona y probar la demo.`,
    pending: (p: boolean, bps: number, when: string) =>
      `Cambio de configuración anunciado: pausa=${p ? "sí" : "no"}, comisión=${bps} bps. No puede aplicarse antes de ${when}.`,
    // how
    howH: "Tres pasos, cero planillas",
    howP: "La plata no queda en la cuenta de nadie: queda en un contrato que solo paga lo que el tiempo ya justificó.",
    s1t: "La empresa abre el pago",
    s1: "Deposita el sueldo del período en el contrato. Desde ese momento la plata ya no está en la wallet de nadie.",
    s2t: "El saldo se devenga solo",
    s2: "El contrato calcula cuánto corresponde por segundo. Nadie tiene que firmar nada para que avance.",
    s3t: "El trabajador cobra cuando quiere",
    s3: "Retira lo disponible y el pago sigue con el resto. Si la empresa cancela, el trabajador cobra lo trabajado y el sobrante vuelve.",
    // security
    secH: "Qué garantiza el contrato",
    secP: "Son reglas del contrato, no promesas de la interfaz. Tiene 71 pruebas automatizadas contra intentos de alterar pagos y un recorrido completo en un devnet. Todavía no tiene una auditoría formal externa.",
    g1t: "Nunca paga de más",
    g1: "Solo se puede retirar lo devengado hasta ese momento, redondeando hacia abajo. El contrato no confía en el reloj de nadie.",
    g2t: "No se cobra dos veces",
    g2: "Cada cobro actualiza cuánto se retiró, y ese número solo sube. Una transacción no puede tocar dos pagos.",
    g3t: "La pausa no retiene sueldos",
    g3: "La pausa solo frena pagos nuevos. Cobrar y cancelar funcionan siempre, aunque el protocolo esté en pausa.",
    g4t: "Solo el dueño de cada rol firma",
    g4: "Cobra solo el trabajador y cancela solo la empresa. Un pago falso sin su NFT no se puede gastar como si fuera real.",
    g5t: "Una clave de administración, con límites",
    g5: "Hoy una sola clave puede pausar los pagos nuevos y cambiar la comisión. Cada cambio se anuncia y recién se aplica 24 h después, la comisión tiene un tope fijo del 1 % y esa clave no puede mover los fondos de ningún pago. Es una sola clave, no una multifirma: el time-lock y el tope limitan lo que puede hacer, pero no la convierten en una.",
    g6t: "Todo es verificable",
    contract: "Contrato",
    createdN: (n: number) => ` ${n} pagos creados en ${NET_HUMAN}.`,
    code: "El código del contrato, las pruebas y la especificación son públicos en",
    techH: "Detalles técnicos",
    tech: (fee: string) =>
      `Contrato en Aiken (Plutus V3) · configuración con Settings de la contracts-library de IOG · comisión ${fee} al crear, con tope del 1 % en el contrato · depósito de 3 ADA que vuelve al cerrar · pausa de emergencia que nunca retiene sueldos.`,
    minFee: "mín. 1 ADA",
    // faq
    faqH: "Preguntas frecuentes",
    q1: "¿Qué pasa si la empresa cancela el pago?",
    a1: "La cancelación le paga al trabajador todo lo devengado hasta ese momento, en la misma transacción, y le devuelve a la empresa lo que faltaba más el depósito. La empresa no puede fechar la cancelación hacia atrás para pagar menos.",
    q2: "¿Se puede cobrar dos veces lo mismo?",
    a2: "No. El contrato guarda cuánto se retiró, exige que ese número solo suba y que cada transacción toque un solo pago.",
    q3: "¿Qué pasa si el protocolo se pausa?",
    a3: "No se pueden abrir pagos nuevos. Los que ya existen siguen corriendo: el trabajador cobra lo ganado y la empresa puede cancelar. Ni el administrador puede congelar sueldos ya devengados.",
    q4: "¿Cuánto cuesta?",
    a4: (fee: string, small: string) =>
      `Una comisión única al abrir el pago (${fee}, con tope fijo en el contrato) más el costo de red de cada transacción. ${small} Cobrar no paga comisión. La empresa deja un depósito chico (3 ADA) que vuelve cuando el pago se cierra.`,
    feeSmall: (pct20: string, pct100: string, from: string) =>
      `La comisión nunca baja de 1 ADA, así que pesa más en pagos chicos: en uno de 20 ADA es 1 ADA (${pct20} del pago), en uno de 100 ADA ${pct100}, y recién desde ${from} ADA se cobra el porcentaje nominal.`,
    q5: "¿Necesito una cuenta?",
    a5: SIM
      ? "No hay usuario ni contraseña: tu identidad es tu wallet. En la demo simulada hay billeteras de prueba para empresa, trabajador y admin."
      : "No hay usuario ni contraseña: tu identidad es tu wallet (Lace o Eternl, en Preprod). Si no tenés una, probá la demo.",
    q6: "¿Esto ya está corriendo en Cardano?",
    a6: SIM
      ? DEMO_ON_DEMAND
        ? "Sí, en Cardano Preprod. Esta página es la demo simulada (sin blockchain); la app real está en la misma dirección sin «?demo»."
        : "El contrato está listo y probado; mientras tanto la app corre como demo simulada en tu navegador, con las mismas reglas."
      : `Sí: esta página lee los pagos reales de ${NET_HUMAN} ahora mismo. Cada número de arriba sale de la cadena, no de una base de datos.`,
    // final cta
    endH: "Probalo ahora",
    endP: HAS_REAL
      ? "Con una wallet en Preprod abrís pagos reales en la red de prueba. Sin wallet, la demo simulada muestra todo el recorrido: empresa, trabajador y admin."
      : "La demo simulada muestra todo el recorrido: empresa, trabajador y admin.",
    getLace: "Descargar Lace",
    getEternl: "Descargar Eternl",
    foot: "Caudal · Cardano DevX Hackathon",
    langLabel: "Idioma",
  },
  en: {
    skip: "Skip to content",
    navHow: "How it works",
    navSec: "Security",
    navFaq: "FAQ",
    navCta: SIM ? "Open the demo" : "Open the app",
    eyebrow: "Salaries that flow by the second, on Cardano",
    h1: "Pay that flows second by second.",
    lead: "The employer deposits the salary once and it is released on its own, every second. The worker sees what they have earned and withdraws it whenever they want, without waiting for payday. If the employer cancels, the worker keeps what they worked for and the rest goes back.",
    ctaReal: `Open the app on ${NET_HUMAN}`,
    ctaRealNote: "With your wallet (Lace or Eternl), on the test network",
    ctaDemo: "Try the demo",
    ctaDemoNote:
      "A local simulation of the contract in your browser: publishes no transactions",
    ctaHow: "See how it works",
    youAreDemo:
      "You are in the simulated demo: none of this is on the blockchain.",
    loading: `Querying ${NET_HUMAN}…`,
    errTitle: `Could not reach ${NET_HUMAN}`,
    errBody:
      "It may be the network or the data provider. The contracts keep working regardless.",
    retry: "Retry",
    explorer: "See the contract on the explorer",
    updated: (t: string) => `Updated at ${t}`,
    noneTitle: "No payment flowing right now",
    noneBody: `When an employer opens a payment on ${NET_HUMAN}, you will see its balance grow here, second by second.`,
    noneCta: "Open the first one",
    soon: "coming soon",
    simChip: "simulated",
    liveChip: "live",
    liveTitle: SIM ? "Sample payment" : `Real payment on ${NET_PRETTY}`,
    accruing: "accruing",
    onlyWorker: "only the worker can claim it, from their wallet",
    availableNow: "Available now",
    of: (total: string, left: string) => `of ${total} ADA · ends in ${left}`,
    days: (n: number) => `${n} days`,
    mins: (n: number) => `${n} min`,
    claimed: "Claimed",
    readOnly: "Read only",
    readOnlyTitle: "This card only shows data",
    footSim: "Sample payment from the demo: a local simulation of the contract that publishes no transactions.",
    footReal:
      "A real payment, read from the chain right now. This page only looks: it signs nothing and moves no funds.",
    viewTx: "View it on the explorer ↗",
    statsLabel: "The protocol, live",
    sActive: "Active payments",
    sLocked: "ADA locked in the contract",
    sFlow: "Flowing now",
    sPaid: "Paid to workers",
    sProto: "Protocol",
    paused: "paused",
    active: "active",
    perHour: "ADA/h",
    dataFrom: SIM
      ? DEMO_ON_DEMAND
        ? "Data from a demo simulated in your browser (no blockchain; the real app runs on Cardano Preprod)."
        : "Data from a demo simulated in your browser (no blockchain)."
      : NETWORK === "devnet"
        ? "Data from a local devnet (test network, the ADA has no value)."
        : `Data from ${NET_HUMAN}, the public test network: the ADA has no value.`,
    publicData:
      "Addresses and amounts on Cardano are public: anyone can see them on an explorer.",
    offline: `The app on ${NET_HUMAN} opens soon. Meanwhile you can see how it works and try the demo.`,
    pending: (p: boolean, bps: number, when: string) =>
      `Configuration change announced: pause=${p ? "yes" : "no"}, fee=${bps} bps. It cannot apply before ${when}.`,
    howH: "Three steps, no spreadsheets",
    howP: "The money sits in nobody's account: it sits in a contract that only pays what time has already earned.",
    s1t: "The employer opens the payment",
    s1: "They deposit the period's salary in the contract. From then on the money is in nobody's wallet.",
    s2t: "The balance accrues on its own",
    s2: "The contract works out what is due each second. Nobody has to sign anything for it to advance.",
    s3t: "The worker claims whenever they want",
    s3: "They withdraw what is available and the payment continues with the rest. If the employer cancels, the worker gets what they worked for and the remainder goes back.",
    secH: "What the contract guarantees",
    secP: "These are contract rules, not promises of the interface. It has 71 automated tests against attempts to tamper with payments, plus an end-to-end run on a devnet. It has not had a formal external audit yet.",
    g1t: "Never overpays",
    g1: "Only what has accrued so far can be withdrawn, rounded down. The contract trusts nobody's clock.",
    g2t: "No double claims",
    g2: "Every claim records how much was withdrawn, and that number only goes up. One transaction cannot touch two payments.",
    g3t: "Pausing never holds salaries",
    g3: "A pause only stops new payments. Claiming and cancelling always work, even while the protocol is paused.",
    g4t: "Only the right person signs",
    g4: "Only the worker claims and only the employer cancels. A fake payment without its NFT cannot be spent as a real one.",
    g5t: "One admin key, with limits",
    g5: "Today a single key can pause new payments and change the fee. Every change is announced and only applies 24 h later, the fee has a fixed 1 % cap, and that key cannot move the funds of any payment. It is one key, not a multisig: the time-lock and the cap limit what it can do, but do not make it one.",
    g6t: "Everything is verifiable",
    contract: "Contract",
    createdN: (n: number) => ` ${n} payments created on ${NET_HUMAN}.`,
    code: "The contract code, tests and specification are public on",
    techH: "Technical details",
    tech: (fee: string) =>
      `Aiken contract (Plutus V3) · configuration through Settings from IOG's contracts-library · ${fee} fee on creation, capped at 1 % by the contract · 3 ADA deposit returned on close · emergency pause that never holds salaries.`,
    minFee: "min. 1 ADA",
    faqH: "Frequently asked questions",
    q1: "What happens if the employer cancels?",
    a1: "Cancelling pays the worker everything accrued so far, in the same transaction, and returns to the employer what was left plus the deposit. The employer cannot backdate a cancellation to pay less.",
    q2: "Can the same amount be claimed twice?",
    a2: "No. The contract records how much was withdrawn, requires that number to only go up, and lets each transaction touch a single payment.",
    q3: "What happens if the protocol is paused?",
    a3: "No new payments can be opened. Existing ones keep running: the worker claims what they earned and the employer can cancel. Not even the admin can freeze salaries already earned.",
    q4: "How much does it cost?",
    a4: (fee: string, small: string) =>
      `A one-off fee when the payment is opened (${fee}, capped by the contract) plus the network cost of each transaction. ${small} Claiming pays no fee. The employer leaves a small deposit (3 ADA) that comes back when the payment closes.`,
    feeSmall: (pct20: string, pct100: string, from: string) =>
      `The fee is never below 1 ADA, so it weighs more on small payments: on a 20 ADA payment it is 1 ADA (${pct20} of it), on 100 ADA it is ${pct100}, and only from ${from} ADA up is the nominal rate charged.`,
    q5: "Do I need an account?",
    a5: SIM
      ? "There is no username or password: your wallet is your identity. The simulated demo has test wallets for employer, worker and admin."
      : "There is no username or password: your wallet is your identity (Lace or Eternl, on Preprod). If you have none, try the demo.",
    q6: "Is this already running on Cardano?",
    a6: SIM
      ? DEMO_ON_DEMAND
        ? "Yes, on Cardano Preprod. This page is the simulated demo (no blockchain); the real app is at the same address without “?demo”."
        : "The contract is ready and tested; meanwhile the app runs as a demo simulated in your browser, with the same rules."
      : `Yes: this page reads the real payments on ${NET_HUMAN} right now. Every number above comes from the chain, not from a database.`,
    endH: "Try it now",
    endP: HAS_REAL
      ? "With a Preprod wallet you open real payments on the test network. Without one, the simulated demo shows the whole journey: employer, worker and admin."
      : "The simulated demo shows the whole journey: employer, worker and admin.",
    getLace: "Get Lace",
    getEternl: "Get Eternl",
    foot: "Caudal · Cardano DevX Hackathon",
    langLabel: "Language",
  },
};
type Texts = (typeof TX)["es"];

const locale = (lang: Lang) => (lang === "en" ? "en-US" : "es-AR");

/** Rejects if `p` has not settled after `ms` milliseconds. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No answer after ${ms / 1000} s`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export function Landing({
  provider,
  deployment,
}: {
  provider: Provider | null;
  deployment: CaudalDeployment | null;
}) {
  const [lang, setLang] = useLang();
  const t: Texts = TX[lang];
  const [live, setLive] = useState<Live | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const [reloadTick, setReloadTick] = useState(0);
  const retry = useCallback(() => setReloadTick((n) => n + 1), []);

  // Without a deployment (e.g. preprod not launched yet) the page still
  // explains the product; only the live figures are missing.
  const offline = !provider || !deployment;
  // Arriving with "#como" (e.g. from the app's "Ver cómo funciona"): the
  // section only exists after this render, so scroll to it now.
  useEffect(() => {
    const id = location.hash.slice(1);
    if (id && id !== "top") document.getElementById(id)?.scrollIntoView();
  }, []);
  useEffect(() => {
    if (!provider || !deployment) return;
    let stop = false;
    let history: StreamHistory | null = null;
    const load = async () => {
      setLoading(true);
      try {
        const network = await resolveNetwork(provider);
        const networkId = NETWORK === "devnet" || NETWORK === "preprod" ? 0 : 1;
        // Read-only: no wallet is ever asked to sign from this page.
        const contract = new CaudalContract({
          provider,
          network,
          wallet: {} as never,
          params: caudalParamsFor(deployment, networkId),
        });
        history ??= new StreamHistory(historySource(provider), {
          scriptAddress: contract.scriptAddress,
          policyId: contract.policyId,
          treasury: deployment.treasury,
          networkId,
        });
        // A public indexer can hang without answering: give up after 20 s so
        // the page shows the error and "Retry" instead of loading forever.
        const [streams, settings, events] = await withTimeout(
          Promise.all([
            contract.listStreams(),
            contract.settings(),
            // History is optional: if it is slow, show the rest without it.
            withTimeout(history.refresh(), 15_000).catch(() => null),
          ]),
          20_000,
        );
        const full = events ? summarize(events, () => "") : null;
        // The history comes from a public indexer and can come back partial.
        // If it counts fewer payments ever created than are open right now,
        // it is incomplete: show no history figures rather than wrong ones.
        const acct = full && full.created >= streams.length ? full : null;
        if (!stop) {
          setLive({
            streams,
            paused: settings.paused,
            feeBps: settings.feeBps,
            pending: settings.pending,
            paidToWorkers: acct ? acct.paidToWorkers : null,
            created: acct ? acct.created : null,
            scriptAddress: contract.scriptAddress,
          });
          setError(null);
          setUpdatedAt(Date.now());
        }
      } catch (e) {
        if (!stop) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!stop) setLoading(false);
      }
    };
    load();
    const poll = setInterval(load, 20_000);
    const tick = setInterval(() => setNow(Date.now()), 250);
    return () => {
      stop = true;
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [provider, deployment, reloadTick]);

  const ada = live?.streams.filter(isAda) ?? [];
  const locked = ada.reduce(
    (sum, s) => sum + (s.datum.total - s.datum.withdrawn),
    0n,
  );
  const flowing = ada.filter((s) => now >= s.datum.start && now < s.datum.end);
  // Lovelace per hour across every stream that is flowing right now.
  const perHour = flowing.reduce(
    (sum, s) =>
      sum + (s.datum.total * 3_600_000n) / BigInt(s.datum.end - s.datum.start),
    0n,
  );
  // The one that keeps flowing longest: the standing Preprod sample payment.
  const featured = [...flowing].sort((a, b) => b.datum.end - a.datum.end)[0];
  const fee = live
    ? `${(live.feeBps / 100).toLocaleString(locale(lang), { maximumFractionDigits: 2 })} % (${t.minFee})`
    : "0,3 %";
  // What the 1 ADA minimum fee means in practice, at the live rate.
  const bps = live?.feeBps ?? 30;
  const share = (adaAmount: number) =>
    `${(Math.max((adaAmount * bps) / 10_000, 1) / adaAmount * 100).toLocaleString(locale(lang), { maximumFractionDigits: 2 })} %`;
  const feeSmall =
    bps > 0
      ? t.feeSmall(
          share(20),
          share(100),
          Math.ceil(10_000 / bps).toLocaleString(locale(lang)),
        )
      : "";
  const scriptAddress =
    live?.scriptAddress ?? deployment?.derived?.streamAddress ?? null;
  const explorerHref =
    !SIM && EXPLORER && scriptAddress
      ? `${EXPLORER}/address/${scriptAddress}`
      : null;
  const time = (ms: number) =>
    new Date(ms).toLocaleTimeString(locale(lang), { hour12: false });
  // What the live figures show while they are not there: an explicit state.
  const status: "offline" | "loading" | "error" | "ok" = offline
    ? "offline"
    : live
      ? "ok"
      : error
        ? "error"
        : "loading";
  const dash = "—";

  const ctas = (big: boolean) => (
    <div className="lctas">
      {SIM ? (
        <>
          <a href="#/app" className={`btn-primary ${big ? "big" : ""}`}>
            <span>{t.ctaDemo}</span>
            <small>{t.ctaDemoNote}</small>
          </a>
          {HAS_REAL && (
            <a
              href={REAL_APP}
              className={`btn-outline btn-a ${big ? "big" : ""}`}
            >
              <span>{t.ctaReal}</span>
              <small>{t.ctaRealNote}</small>
            </a>
          )}
        </>
      ) : (
        <>
          <a href={REAL_APP} className={`btn-primary ${big ? "big" : ""}`}>
            <span>{t.ctaReal}</span>
            <small>{t.ctaRealNote}</small>
          </a>
          {DEMO_ON_DEMAND && (
            <a
              href={DEMO_APP}
              className={`btn-outline btn-a ${big ? "big" : ""}`}
            >
              <span>{t.ctaDemo}</span>
              <small>{t.ctaDemoNote}</small>
            </a>
          )}
        </>
      )}
    </div>
  );

  return (
    <div className="landing light">
      <a className="skip" href="#main">
        {t.skip}
      </a>
      <nav className="lnav">
        <a href="#top" className="lnav-brand">
          <span className="dot dot-live" /> Caudal
        </a>
        <span className={`netbadge net-${SIM ? "demo" : NETWORK}`}>
          {NET_LABEL}
        </span>
        <a href="#como">{t.navHow}</a>
        <a href="#seguridad">{t.navSec}</a>
        <a href="#preguntas">{t.navFaq}</a>
        <div className="langsw" role="group" aria-label={t.langLabel}>
          {(["es", "en"] as Lang[]).map((l) => (
            <button
              key={l}
              className={lang === l ? "on" : ""}
              aria-pressed={lang === l}
              onClick={() => setLang(l)}
            >
              {l.toUpperCase()}
            </button>
          ))}
        </div>
        <a href="#/app" className="btn-primary lnav-cta">
          {t.navCta}
        </a>
      </nav>

      <main id="main">
        <section className="lhero" id="top">
          <div>
            <p className="eyebrow">{t.eyebrow}</p>
            <h1>{t.h1}</h1>
            <p className="lead">{t.lead}</p>
            {ctas(true)}
            <p className="small">
              <a href="#como" className="link">
                {t.ctaHow}
              </a>
            </p>
            {SIM && <p className="small muted">{t.youAreDemo}</p>}
          </div>

          <div className="lcard" aria-live="polite">
            {featured ? (
              <FeaturedStream
                stream={featured}
                now={now}
                t={t}
                lang={lang}
                explorer={explorerHref}
              />
            ) : status === "loading" ? (
              <div className="lstate">
                <span className="spinner" aria-hidden="true" />
                <b>{t.loading}</b>
              </div>
            ) : status === "error" ? (
              <div className="lstate lstate-err">
                <b>{t.errTitle}</b>
                <p className="small muted">{t.errBody}</p>
                <div className="row">
                  <button
                    className="btn-primary"
                    onClick={retry}
                    disabled={loading}
                  >
                    {loading ? t.loading : t.retry}
                  </button>
                  {explorerHref && (
                    <a
                      className="link"
                      href={explorerHref}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {t.explorer} ↗
                    </a>
                  )}
                </div>
              </div>
            ) : (
              <div>
                <div className="lcard-head">
                  <b>{t.noneTitle}</b>
                  <span className="chip">
                    {status === "offline"
                      ? t.soon
                      : SIM
                        ? t.simChip
                        : t.liveChip}
                  </span>
                </div>
                <p className="muted">{t.noneBody}</p>
                <a href="#/app" className="btn-primary">
                  {t.noneCta}
                </a>
              </div>
            )}
            {featured && (
              <p className="small muted lcard-foot">
                {SIM ? t.footSim : t.footReal}
              </p>
            )}
          </div>
        </section>

        <div className="lstatus small" aria-live="polite">
          {status === "ok" && updatedAt && (
            <span>
              <span className="dot dot-live" /> {t.updated(time(updatedAt))}
              {error && ` · ${t.errTitle}`}
            </span>
          )}
          {status === "loading" && (
            <span>
              <span className="spinner sm" aria-hidden="true" /> {t.loading}
            </span>
          )}
          {status === "error" && (
            <span className="hint-err">
              {t.errTitle} ·{" "}
              <button className="linkbtn" onClick={retry} disabled={loading}>
                {t.retry}
              </button>
            </span>
          )}
          {explorerHref && (
            <a
              className="link"
              href={explorerHref}
              target="_blank"
              rel="noreferrer"
            >
              {t.explorer} ↗
            </a>
          )}
        </div>
        <section className="lstats" aria-label={t.statsLabel}>
          <Stat label={t.sActive} value={live ? String(ada.length) : dash} />
          <Stat label={t.sLocked} value={live ? formatAda(locked, 2) : dash} />
          <Stat
            label={t.sFlow}
            value={live ? `${formatAda(perHour, 2)} ${t.perHour}` : dash}
          />
          <Stat
            label={t.sPaid}
            value={
              live?.paidToWorkers != null
                ? `${formatAda(live.paidToWorkers, 2)} ADA`
                : dash
            }
          />
          <Stat
            label={t.sProto}
            value={
              live
                ? live.paused
                  ? t.paused
                  : t.active
                : status === "offline"
                  ? t.soon
                  : dash
            }
            tone={live ? (live.paused ? "warn" : "ok") : undefined}
          />
        </section>
        <p className="small muted lpublic">
          {t.dataFrom} {t.publicData}
        </p>
        {offline && <p className="lpending">{t.offline}</p>}
        {live?.pending && (
          <p className="hint-warn small lpending">
            {t.pending(
              live.pending.paused,
              live.pending.feeBps,
              new Date(live.pending.applyAfter).toLocaleString(locale(lang), {
                hour12: false,
              }),
            )}
          </p>
        )}

        <section id="como" className="lsection">
          <h2>{t.howH}</h2>
          <p className="muted">{t.howP}</p>
          <div className="lsteps">
            <Step n="01" title={t.s1t}>
              {t.s1}
            </Step>
            <Step n="02" title={t.s2t}>
              {t.s2}
            </Step>
            <Step n="03" title={t.s3t}>
              {t.s3}
            </Step>
          </div>
        </section>

        <section id="seguridad" className="lsection">
          <h2>{t.secH}</h2>
          <p className="muted">{t.secP}</p>
          <div className="lsteps">
            <Step title={t.g1t}>{t.g1}</Step>
            <Step title={t.g2t}>{t.g2}</Step>
            <Step title={t.g3t}>{t.g3}</Step>
            <Step title={t.g4t}>{t.g4}</Step>
            <Step title={t.g5t}>{t.g5}</Step>
            <Step title={t.g6t}>
              {live && !SIM ? (
                <>
                  {t.contract}:{" "}
                  {explorerHref ? (
                    <a
                      className="link"
                      href={explorerHref}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <code title={live.scriptAddress}>
                        {shortAddr(live.scriptAddress)}
                      </code>
                    </a>
                  ) : (
                    <code title={live.scriptAddress}>
                      {shortAddr(live.scriptAddress)}
                    </code>
                  )}
                  .{live.created != null && t.createdN(live.created)}
                </>
              ) : (
                <>
                  {t.code}{" "}
                  <a
                    className="link"
                    href="https://github.com/isoale/hackaMarcos"
                    target="_blank"
                    rel="noreferrer"
                  >
                    GitHub
                  </a>
                  .
                </>
              )}
            </Step>
          </div>
          <details className="ltech">
            <summary>{t.techH}</summary>
            <p className="small muted">{t.tech(fee)}</p>
          </details>
        </section>

        <section id="preguntas" className="lsection">
          <h2>{t.faqH}</h2>
          <div className="faq">
            <details>
              <summary>{t.q1}</summary>
              <p>{t.a1}</p>
            </details>
            <details>
              <summary>{t.q2}</summary>
              <p>{t.a2}</p>
            </details>
            <details>
              <summary>{t.q3}</summary>
              <p>{t.a3}</p>
            </details>
            <details>
              <summary>{t.q4}</summary>
              <p>{t.a4(fee, feeSmall)}</p>
            </details>
            <details>
              <summary>{t.q5}</summary>
              <p>{t.a5}</p>
            </details>
            <details>
              <summary>{t.q6}</summary>
              <p>{t.a6}</p>
            </details>
          </div>
        </section>

        <section className="lsection lcta">
          <h2>{t.endH}</h2>
          <p className="muted">{t.endP}</p>
          {ctas(true)}
          {HAS_REAL &&
            NETWORK !== "devnet" &&
            availableCip30().length === 0 && (
              <p className="small">
                <a
                  className="link"
                  href="https://www.lace.io/"
                  target="_blank"
                  rel="noreferrer"
                >
                  {t.getLace}
                </a>
                {" · "}
                <a
                  className="link"
                  href="https://eternl.io/"
                  target="_blank"
                  rel="noreferrer"
                >
                  {t.getEternl}
                </a>
              </p>
            )}
        </section>
      </main>
      <footer className="lfoot small muted">
        {t.foot} · {NET_HUMAN}
      </footer>
    </div>
  );
}

function FeaturedStream({
  stream,
  now,
  t,
  lang,
  explorer,
}: {
  stream: Stream;
  now: number;
  t: Texts;
  lang: Lang;
  explorer: string | null;
}) {
  const d = stream.datum;
  const earned = accrued(d.total, d.start, d.end, now);
  const available = earned - d.withdrawn;
  const pct = Number((earned * 1000n) / d.total) / 10;
  const days = Math.max(0, Math.ceil((d.end - now) / 86_400_000));
  const mins = Math.max(0, Math.ceil((d.end - now) / 60_000));
  void lang;
  return (
    <div>
      <div className="lcard-head">
        <div>
          <b>{t.liveTitle}</b>
          <div className="small muted">
            #{stream.id.slice(0, 6)} · {t.onlyWorker}
          </div>
        </div>
        <span className="chip chip-live">{t.accruing}</span>
      </div>
      <div className="small muted">{t.availableNow}</div>
      <div className="lbig">
        {formatAda(available, 4)} <span>ADA</span>
      </div>
      <div className="small muted">
        {t.of(formatAda(d.total, 2), days >= 2 ? t.days(days) : t.mins(mins))}
      </div>
      <div className="bar">
        <i className="bar-fill" style={{ width: `${pct}%` }} />
      </div>
      <div className="lcard-row">
        <div>
          <div className="small muted">{t.claimed}</div>
          <b>{formatAda(d.withdrawn, 4)} ADA</b>
        </div>
        <span className="lreadonly" title={t.readOnlyTitle}>
          {t.readOnly}
        </span>
      </div>
      {explorer && (
        <p className="small lcard-x">
          <a className="link" href={explorer} target="_blank" rel="noreferrer">
            {t.viewTx}
          </a>
        </p>
      )}
    </div>
  );
}

function Stat({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: "ok" | "warn";
}) {
  return (
    <div className="lstat">
      <div className="small muted">{label}</div>
      <b className={tone === "warn" ? "warn" : tone === "ok" ? "accent" : ""}>
        {value}
      </b>
    </div>
  );
}

function Step({
  n,
  title,
  children,
}: {
  n?: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="lstep">
      {n && <span className="lstep-n">{n}</span>}
      <h3>{title}</h3>
      <p className="muted">{children}</p>
    </div>
  );
}
