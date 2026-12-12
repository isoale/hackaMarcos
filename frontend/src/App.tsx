import {
  Component,
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  accrued,
  creationFee,
  type HistoryEvent,
  type HistoryKind,
  type Stream,
  StreamHistory,
  summarize,
  TX_TTL_MS,
} from "../../off-chain/src/index.ts";
import { PassportCard, PassportVerifier } from "./Passport";
import {
  availableCip30,
  cip30Wallet,
  type Contact,
  createProvider,
  historySource,
  demoMnemonic,
  demoWallet,
  type DemoRole,
  ensureDemoMnemonic,
  formatAda,
  friendlyError,
  isValidAddress,
  loadContacts,
  loadDeployment,
  loadProofs,
  loadStreamMeta,
  type Proof,
  saveStreamMeta,
  signProof,
  type StreamMeta,
  verifyProof,
  lovelaceBalance,
  NET_LABEL,
  NETWORK,
  SIM,
  type Wallet,
  storeProof,
  type Profile,
  saveProfile,
  loadProfile,
  FAUCET_URL,
  DEMO_ON_DEMAND,
  pct,
  num,
  loadDevAdmin,
  demoSampleTx,
  openSession,
  paymentKeyHash,
  type Provider,
  removeContact,
  resolveNetwork,
  saveContact,
  type Session,
  setDemoMnemonic,
  shortAddr,
  signAndSubmit,
  waitForTx,
  waitUntilChain,
} from "./caudal";
import { pubKeyAddress, serializeAddressObj } from "@meshsdk/core";
import { resetDemo } from "./demo";
import {
  decodeJoinCode,
  encodeJoinCode,
  inviteLink,
  readInvite,
} from "./invite";
import {
  amountOf,
  type DayMark,
  plannedWeek,
  weekOf,
  paidOf,
  adjustOf,
  adjustText,
  WEEKDAYS,
  MARK_ORDER,
  MARKS,
  ABSENCES,
  clampDays,
  type Employee,
  emptyPayroll,
  importCsv,
  payrollOverview,
  loadPayroll,
  newId,
  type Payroll,
  type Period,
  PERIODS,
  periodMs,
  rateOf,
  savePayroll,
  forgetPayroll,
  templateCsv,
  toCsv,
  xlsxToCsv,
} from "./payroll";
import { createReviewGate } from "./review";
import { Landing } from "./Landing";

// One-screen protocol dashboard. In the real app every number is read from the
// chain (the stream UTxOs, their datums and the Settings UTxO); with `?demo`
// the same code runs against an in-browser simulated ledger (src/demo.ts).
// Deposits, claims, closures and governance changes are detected by diffing
// the chain state on each refresh, and announced as toasts + activity feed
// (+ an optional browser notification while the tab is in the background).

type Config = {
  paused: boolean;
  feeBps: number;
  pending: { paused: boolean; feeBps: number; applyAfter: number } | null;
};

const ROLE_LABEL: Record<DemoRole, string> = {
  employer: "Empresa",
  worker: "Trabajador",
  admin: "Admin",
};

const DAY_MS = 86_400_000;
const REFRESH_MS = 5_000;
const ADA = 1_000_000n;

type EventKind =
  "deposit" | "claim" | "done" | "close" | "gov" | "mine" | "info";

/**
 * Streams this tab just closed itself (final claim or cancel): the chain diff
 * then sees them vanish, but your own action already announced it.
 */
const closedByMe = new Set<string>();
type FeedItem = {
  id: number;
  kind: EventKind;
  text: string;
  tx?: string;
  at: number;
};

const KIND_ICON: Record<EventKind, string> = {
  deposit: "↓",
  claim: "↑",
  done: "✓",
  close: "⏹",
  gov: "⚙",
  mine: "✓",
  info: "•",
};

// ------------------------------------------------------------------ app log
// What happened in this browser: chain events seen, actions started, done or
// failed, and errors. Kept in localStorage (last 300) and exportable.

type LogLevel = "event" | "action" | "ok" | "error";
type LogEntry = { at: number; level: LogLevel; text: string; tx?: string };
const LOG_KEY = `caudal.${NETWORK}.log`;
const logListeners = new Set<(l: LogEntry[]) => void>();

function readLog(): LogEntry[] {
  try {
    return JSON.parse(localStorage.getItem(LOG_KEY) ?? "[]") as LogEntry[];
  } catch {
    return [];
  }
}

function appendLog(level: LogLevel, text: string, tx?: string) {
  const next = [{ at: Date.now(), level, text, tx }, ...readLog()].slice(
    0,
    300,
  );
  try {
    localStorage.setItem(LOG_KEY, JSON.stringify(next));
  } catch {
    // storage full or blocked: the log is best effort
  }
  logListeners.forEach((f) => f(next));
}

if (typeof window !== "undefined") {
  window.addEventListener("error", (e) =>
    appendLog("error", `Error de la app: ${e.message}`),
  );
  window.addEventListener("unhandledrejection", (e) =>
    appendLog(
      "error",
      `Error sin manejar: ${String((e.reason as Error)?.message ?? e.reason)}`,
    ),
  );
}

function download(name: string, text: string, type = "text/csv") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

const csvCell = (v: string) =>
  /[",\n;]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;

export function App() {
  const deployment = useMemo(loadDeployment, []);
  const provider = useMemo<Provider | null>(() => {
    try {
      return createProvider();
    } catch {
      return null;
    }
  }, []);

  // "/" is the public landing page; "#/app" is the dashboard.
  const [route, setRoute] = useState(location.hash);
  useEffect(() => {
    const on = () => {
      setRoute(location.hash);
      if (location.hash.startsWith("#/app")) window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);

  // How the user entered (wallet id + role, never a key). Per tab.
  const [access, setAccess] = useState<Access | null>(() => {
    try {
      const a = JSON.parse(
        sessionStorage.getItem(ACCESS_KEY) ?? "null",
      ) as Access | null;
      return a && (a.kind === "cip30" || NETWORK === "devnet") ? a : null;
    } catch {
      return null;
    }
  });
  const enter = (a: Access | null) => {
    if (a) sessionStorage.setItem(ACCESS_KEY, JSON.stringify(a));
    else sessionStorage.removeItem(ACCESS_KEY);
    setAccess(a);
  };

  if (route.startsWith("#/unirme"))
    return <JoinPage provider={provider} hash={route} />;
  if (route.startsWith("#/pasaporte"))
    return <PassportVerifier provider={provider} deployment={deployment} />;
  // The landing always renders; it shows live figures when it can.
  if (!route.startsWith("#/app"))
    return <Landing provider={provider} deployment={deployment} />;
  if (!deployment || !provider) return <Setup missingProvider={!provider} />;
  if (!access) return <Enter onEnter={enter} />;
  return (
    <ErrorBoundary>
      <Dashboard
        key={JSON.stringify(access)}
        provider={provider}
        access={access}
        onExit={() => enter(null)}
      />
    </ErrorBoundary>
  );
}

type Access =
  { kind: "cip30"; wallet: string } | { kind: "demo"; role: DemoRole };
const ACCESS_KEY = `caudal.${NETWORK}.access`;

const DEMO_CARD: Record<
  DemoRole,
  { title: string; text: string; icon: string }
> = {
  employer: {
    title: "Empresa demo",
    text: "Tiene ADA de prueba para abrir pagos.",
    icon: "🏢",
  },
  worker: {
    title: "Trabajador demo",
    text: "Recibe los pagos de la empresa demo.",
    icon: "👷",
  },
  admin: {
    title: "Admin demo",
    text: SIM
      ? "Gobierna el protocolo de la demo: pausa y comisión."
      : "Usa la clave del admin del devnet local, que lee el servidor de desarrollo. Nunca se pega en la página.",
    icon: "🛡️",
  },
};

/**
 * Sign-in: connect a wallet first. What you can do comes from the chain
 * afterwards (who pays you, whose key governs): choosing a screen never grants
 * a permission, the contract checks every signature.
 */
function Enter({ onEnter }: { onEnter: (a: Access) => void }) {
  const wallets = availableCip30();
  if (!SIM && NETWORK === "preprod")
    return <EnterPublic wallets={wallets} onEnter={onEnter} />;
  if (SIM) return <EnterDemo onEnter={onEnter} />;
  return (
    <div className="enter-wrap light">
      <main className="enter">
        <div className="enter-top">
          <a href="#top" className="link">
            ← Caudal
          </a>
          <NetBadge />
        </div>
        <h1>Conectá tu wallet</h1>
        <p className="lead">
          No hay usuario ni contraseña: tu identidad es tu wallet. Después de
          conectarla vas a ver lo que te corresponde: <b>Pagar</b> siempre,{" "}
          <b>Cobrar</b> si alguien te paga, y <b>Admin</b> solo si tu clave
          gobierna el protocolo. Antes de cada operación te mostramos qué vas a
          firmar; tus claves nunca salen de la wallet.
        </p>
        <NetworkBanner />

        <div className="enter-grid">
          <section className="panel enter-panel">
            <h3>🔐 Wallet CIP-30 · recomendado</h3>
            {wallets.length > 0 ? (
              <div className="enter-wallets">
                {wallets.map((w) => (
                  <button
                    key={w.id}
                    className="btn-primary"
                    onClick={() => onEnter({ kind: "cip30", wallet: w.id })}
                  >
                    <img src={w.icon} alt="" width={18} height={18} /> Conectar{" "}
                    {w.name}
                  </button>
                ))}
              </div>
            ) : (
              <>
                <p className="muted">
                  No detecté wallets instaladas. Instalá Lace o Eternl y recargá
                  la página.
                </p>
                <div className="row">
                  <a
                    className="btn-ghost btn-a"
                    href="https://www.lace.io/"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Descargar Lace
                  </a>
                  <a
                    className="btn-ghost btn-a"
                    href="https://eternl.io/"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Descargar Eternl
                  </a>
                </div>
              </>
            )}
            <p className="small muted">
              La wallet firma cada transacción en su propia ventana; la app
              nunca ve tus palabras.
              {NETWORK === "devnet" &&
                (SIM
                  ? DEMO_ON_DEMAND
                    ? " Estás en la demo simulada: usá las billeteras demo de abajo."
                    : " En la demo simulada usá las billeteras demo: las wallets reales se habilitan cuando el contrato esté en preprod."
                  : " Ojo: las wallets de navegador no se conectan a un devnet local; para probar acá usá las billeteras demo.")}
            </p>
            {DEMO_ON_DEMAND && !SIM && (
              <p className="small">
                ¿No tenés una wallet en preprod?{" "}
                <a className="link" href="/?demo#/app">
                  Probá la demo simulada
                </a>{" "}
                (sin blockchain, en tu navegador).
              </p>
            )}
            {DEMO_ON_DEMAND && SIM && (
              <p className="small">
                <a className="link" href="/#/app">
                  Ir a la app real en Cardano Preprod
                </a>
              </p>
            )}
          </section>

          {NETWORK === "devnet" && (
            <section className="panel enter-panel enter-demo">
              <h3>
                🧪 Billeteras demo{" "}
                <span className="chip chip-warn">
                  {SIM ? "simulado" : "solo devnet"}
                </span>
              </h3>
              <p className="muted small">
                Para probar sin instalar nada. Sus claves son públicas: nunca
                las uses con plata real. Empezá por la empresa: un recorrido
                guiado te lleva hasta el cobro.
              </p>
              <div className="enter-roles">
                {(Object.keys(DEMO_CARD) as DemoRole[]).map((r) => (
                  <button
                    key={r}
                    className="enter-role"
                    onClick={() => onEnter({ kind: "demo", role: r })}
                  >
                    <span className="enter-icon">{DEMO_CARD[r].icon}</span>
                    <b>{DEMO_CARD[r].title}</b>
                    <span className="muted">{DEMO_CARD[r].text}</span>
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      </main>
    </div>
  );
}

/** Network tag, always visible. */
function NetBadge() {
  return (
    <span className={`netbadge net-${SIM ? "demo" : NETWORK}`}>
      {NET_LABEL}
    </span>
  );
}

/** What network this is, what that means, and that the chain is public. */
function NetworkBanner({ scriptAddress }: { scriptAddress?: string }) {
  return (
    <div className={`netbanner net-${NETWORK}`}>
      <NetBadge />
      <span>
        {SIM
          ? "DEMO simulada, sin blockchain: las transacciones se arman y el contrato las valida en tu navegador, pero no se publican. Nada tiene valor; queda guardada en este navegador y «Reiniciar demo» la vuelve a cero."
          : NETWORK === "devnet"
            ? "Red de prueba local: el ADA no tiene valor y la cadena se borra al reiniciar el devnet."
            : "Red de prueba pública de Cardano: el ADA no tiene valor."}{" "}
        Las direcciones y los montos en Cardano son <b>públicos</b>: la app
        ordena lo que ves, pero no lo vuelve privado.
        {NETWORK === "preprod" && scriptAddress && (
          <>
            {" "}
            <a
              href={`https://preprod.cardanoscan.io/address/${scriptAddress}`}
              target="_blank"
              rel="noreferrer"
            >
              Ver el contrato en Cardanoscan ↗
            </a>
          </>
        )}
      </span>
    </div>
  );
}

// ------------------------------------------------------------- review step
// Every transaction is shown in plain words, with its real network fee,
// before the wallet is asked to sign it.

type ReviewReq = {
  title: string;
  rows: [string, ReactNode][];
  /** The network fee; null when it could not be read (signing is blocked). */
  fee: bigint | null;
  /** The fee is an estimate for several transactions (payroll batch). */
  feeEstimate?: boolean;
  note?: string;
  confirm: string;
  danger?: boolean;
};
const reviewGate = createReviewGate<ReviewReq>();

/**
 * Ask the user to review a built transaction. Resolves true to sign; with no
 * review modal mounted it cancels (false), never skips the review.
 */
function reviewTx(r: ReviewReq): Promise<boolean> {
  return reviewGate.review(r);
}

/** The built transaction's network fee, or null when it cannot be read. */
function feeOf(built: unknown): bigint | null {
  try {
    const raw = (built as { fee?: unknown }).fee;
    if (raw === undefined || raw === null || raw === "") return null;
    const fee = BigInt(String(raw));
    return fee > 0n ? fee : null;
  } catch {
    return null;
  }
}

function ReviewModal({
  req,
  onClose,
}: {
  req: ReviewReq & { resolve: (ok: boolean) => void };
  onClose: () => void;
}) {
  const done = (ok: boolean) => {
    req.resolve(ok);
    onClose();
  };
  // Keyboard: Escape backs out (same as "Volver"), never signs.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") done(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  return (
    <div
      className="modal-back"
      role="dialog"
      aria-modal="true"
      aria-label={req.title}
    >
      <div className="modal">
        <h3>{req.title}</h3>
        <p className="small muted">
          Revisá antes de firmar. Después tu wallet te va a pedir la firma:
          comprobá que muestre la misma red, el mismo monto y el mismo destino.
        </p>
        <dl className="facts review">
          <div>
            <dt>Red</dt>
            <dd>
              {SIM
                ? "Demo simulada (sin blockchain)"
                : `Cardano ${NET_LABEL} · red de prueba`}
            </dd>
          </div>
          {req.rows.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
          <div>
            <dt>
              {req.feeEstimate
                ? "Costo de red estimado (lo cobra Cardano)"
                : "Costo de red (lo cobra Cardano)"}
            </dt>
            <dd>
              {req.fee === null ? (
                <span className="hint-err">costo desconocido</span>
              ) : (
                `${req.feeEstimate ? "≈ " : ""}${formatAda(req.fee, 6)} ADA`
              )}
            </dd>
          </div>
        </dl>
        {req.fee === null && (
          <p className="hint-err small">
            No pude leer el costo de red de esta transacción, así que no te dejo
            firmarla. Volvé y armala de nuevo.
          </p>
        )}
        {req.note && <p className="small muted">{req.note}</p>}
        <p className="small muted">
          La transacción vence en {TX_TTL_MS / 60_000} minutos: si tardás más,
          la red la rechaza y la armás de nuevo.
        </p>
        <div className="row modal-actions">
          <button className="btn-ghost" onClick={() => done(false)}>
            Volver
          </button>
          <button
            className={req.danger ? "btn-danger strong" : "btn-primary"}
            onClick={() => done(true)}
            disabled={req.fee === null}
            autoFocus
          >
            {req.confirm}
          </button>
        </div>
      </div>
    </div>
  );
}

const fullAddr = (a: string) => <code className="addr">{a}</code>;

/**
 * " (5 % de este pago: se aplica el mínimo de 1 ADA)" when the 1 ADA minimum
 * makes the fee weigh more than the nominal rate; "" otherwise.
 */
function effectiveFeeNote(fee: bigint, total: bigint, feeBps: number): string {
  if (total <= 0n || fee <= 0n) return "";
  const nominal = (total * BigInt(feeBps) + 9_999n) / 10_000n;
  if (fee <= nominal) return "";
  const share = Number((fee * 10_000n) / total) / 100;
  return ` (${share.toLocaleString("es-AR", { maximumFractionDigits: 2 })} % de este pago: se aplica el mínimo de 1 ADA)`;
}

// ------------------------------------------------------------------ payroll
type RowState = {
  kind: "pagando" | "listo" | "error";
  text?: string;
  tx?: string;
};

/** Fake but well-formed test addresses for the simulated demo's sample. */
function sampleAddress(i: number): string {
  let x = (0x9e3779b9 ^ Math.imul(i, 2654435761)) >>> 0;
  let hex = "";
  for (let k = 0; k < 28; k++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    hex += ((x >>> 16) & 0xff).toString(16).padStart(2, "0");
  }
  return serializeAddressObj(pubKeyAddress(hex), 0);
}

function samplePayroll(workerAddress?: string): Payroll {
  const people: [string, string, number][] = [
    ["Carlos Medina", "oficial", 5],
    ["Lucía Fernández", "oficial", 7],
    ["Jorge Ramírez", "medio", 5],
    ["Marta Sosa", "medio", 3],
    ["Diego Acosta", "ayudante", 5],
    ["Rosa Benítez", "ayudante", 3],
    ["Pablo Ortiz", "ayudante", 2],
    ["Hugo Ledesma", "medio", 2],
    ["Sofía Romero", "oficial", 3],
    ["Raúl Giménez", "ayudante", 7],
  ];
  return {
    ...emptyPayroll(),
    employees: people.map(([name, categoryId, days], i) => ({
      id: `s${i}`,
      name: i === 0 && workerAddress ? "Trabajador (demo)" : name,
      address: i === 0 && workerAddress ? workerAddress : sampleAddress(i + 1),
      categoryId,
      days,
      att: SAMPLE_ABSENCES[i]
        ? plannedWeek(days).map((m, d) =>
            d === SAMPLE_ABSENCES[i]![0] ? SAMPLE_ABSENCES[i]![1] : m,
          )
        : undefined,
    })),
  };
}

/** Sample absences for the demo: employee index → [weekday, mark]. */
const SAMPLE_ABSENCES: Record<number, [number, DayMark]> = {
  2: [2, "lluvia"],
  3: [1, "enfermedad"],
  4: [2, "lluvia"],
  6: [0, "ausente"],
  8: [0, "feriado"],
};

function downloadText(name: string, text: string) {
  const url = URL.createObjectURL(
    new Blob(["\uFEFF" + text], { type: "text/csv;charset=utf-8" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function InviteBox({
  link,
  name,
  company,
}: {
  link: string;
  name?: string;
  company: string;
}) {
  const [copied, setCopied] = useState(false);
  const text = `${name ? `Hola ${name}: ` : "Hola: "}${company} te va a pagar el sueldo con Caudal, por streaming en Cardano. Abrí este link, conectá tu wallet y mandame el código que te da: ${link}`;
  return (
    <div className="invite-box">
      <code className="invite-link">{link}</code>
      <div className="row">
        <button
          className="btn-outline small"
          onClick={() => {
            void navigator.clipboard?.writeText(link).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            });
          }}
        >
          {copied ? "¡Copiado!" : "Copiar link"}
        </button>
        <a
          className="btn-outline small btn-a"
          href={`https://wa.me/?text=${encodeURIComponent(text)}`}
          target="_blank"
          rel="noreferrer"
        >
          Enviar por WhatsApp
        </a>
        <a
          className="btn-outline small btn-a"
          href={`mailto:?subject=${encodeURIComponent(`${company}: tu sueldo con Caudal`)}&body=${encodeURIComponent(text)}`}
        >
          Enviar por mail
        </a>
      </div>
      <p className="small muted">
        Caudal no manda mensajes: lo enviás vos, desde tu WhatsApp o tu mail.
      </p>
    </div>
  );
}

/** Where an invited employee connects their wallet and gets a signed code. */
function JoinPage({
  provider,
  hash,
}: {
  provider: Provider | null;
  hash: string;
}) {
  const inv = readInvite(hash);
  const wallets = availableCip30();
  const [name, setName] = useState(inv?.n ?? "");
  const [out, setOut] = useState<{ code: string; address: string } | null>(
    null,
  );
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const sign = async (connect: () => Promise<Wallet>) => {
    setErr(null);
    setBusy(true);
    try {
      const wallet = await connect();
      const address = await wallet.getChangeAddress();
      const proof = await signProof(wallet, address);
      setOut({
        address,
        code: encodeJoinCode({
          i: inv?.i,
          n: name.trim() || "Empleado",
          proof,
        }),
      });
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  const msg = out
    ? `Hola${inv ? ` ${inv.c}` : ""}, soy ${name.trim() || "tu empleado"}. Mi código de Caudal: ${out.code}`
    : "";
  return (
    <div className="enter-wrap light">
      <main className="enter enter-public join">
        <header className="ep-top">
          <a className="logo" href="#top" title="Qué es Caudal">
            Caudal
            <svg viewBox="0 0 90 14" aria-hidden="true">
              <path d="M2 8c10-8 20 6 30 0s20-8 30 0 18 4 26-2" />
              <path d="M14 12c8-5 16 3 24-1" />
            </svg>
          </a>
          <span className={`netpill net-${SIM ? "demo" : NETWORK}`}>
            <i />{" "}
            {SIM ? (
              "DEMO · simulado"
            ) : (
              <>
                Red de prueba · <b>{NET_LABEL}</b>
              </>
            )}
          </span>
        </header>
        {!inv ? (
          <section className="panel join-card">
            <h1>Link inválido</h1>
            <p className="muted">
              Pedile a tu empresa que te mande el link de nuevo.
            </p>
          </section>
        ) : (
          <section className="panel join-card">
            <span className="ep-kicker">Invitación</span>
            <h1>{inv.c} te invita a cobrar con Caudal</h1>
            <p className="lead">
              Tu sueldo va a fluir por segundo a tu wallet y vas a poder retirar
              lo ganado cuando quieras. Conectá tu wallet para darle tu
              dirección a la empresa, firmada por vos.
            </p>
            {!out ? (
              <>
                <label>
                  Tu nombre
                  <input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                <div className="ep-connect">
                  {SIM ? (
                    <button
                      className="btn-primary ep-big"
                      disabled={busy || !provider}
                      onClick={() =>
                        void sign(() =>
                          demoWallet(provider!, ensureDemoMnemonic("worker")),
                        )
                      }
                    >
                      Firmar con la billetera demo «Trabajador»
                    </button>
                  ) : wallets.length > 0 ? (
                    wallets.map((w) => (
                      <button
                        key={w.id}
                        className="btn-primary ep-big ep-wallet"
                        disabled={busy}
                        onClick={() => void sign(() => cip30Wallet(w.id))}
                      >
                        <img src={w.icon} alt="" width={22} height={22} />
                        <span>Conectar {w.name} y firmar</span>
                      </button>
                    ))
                  ) : (
                    <>
                      <p className="ep-note">
                        Necesitás una wallet de Cardano en el navegador (Chrome,
                        Brave o Edge), en la red <b>Preprod</b>.
                      </p>
                      <div className="ep-pair">
                        <a
                          className="btn-primary ep-big btn-a"
                          href="https://www.lace.io/"
                          target="_blank"
                          rel="noreferrer"
                        >
                          Instalar Lace
                        </a>
                        <a
                          className="btn-primary ep-big btn-a"
                          href="https://eternl.io/"
                          target="_blank"
                          rel="noreferrer"
                        >
                          Instalar Eternl
                        </a>
                      </div>
                    </>
                  )}
                </div>
                <p className="small muted">
                  La firma no mueve fondos ni cuesta nada: solo prueba que esa
                  dirección es tuya. Nunca te vamos a pedir tus palabras.
                </p>
                {err && <p className="hint-err small">{err}</p>}
              </>
            ) : (
              <>
                <p className="hint-ok">
                  ✓ Listo. Tu wallet {shortAddr(out.address)} quedó firmada.
                  Mandale este código a {inv.c}:
                </p>
                <textarea
                  className="join-code"
                  readOnly
                  value={out.code}
                  rows={4}
                />
                <div className="row">
                  <button
                    className="btn-primary"
                    onClick={() => {
                      void navigator.clipboard?.writeText(out.code).then(() => {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 2000);
                      });
                    }}
                  >
                    {copied ? "¡Copiado!" : "Copiar código"}
                  </button>
                  <a
                    className="btn-outline btn-a"
                    href={`https://wa.me/?text=${encodeURIComponent(msg)}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Enviar por WhatsApp
                  </a>
                  <a
                    className="btn-outline btn-a"
                    href={`mailto:?subject=${encodeURIComponent("Mi código de Caudal")}&body=${encodeURIComponent(msg)}`}
                  >
                    Enviar por mail
                  </a>
                </div>
                <p className="small muted">
                  Cuando la empresa abra tu pago, entrá a la app con esta misma
                  wallet y andá a «Cobrar»: vas a ver tu saldo subir cada
                  segundo.
                </p>
                <a className="link" href={SIM ? "/?demo#/app" : "/#/app"}>
                  Ir a la app →
                </a>
              </>
            )}
          </section>
        )}
      </main>
    </div>
  );
}

function PayrollPage({
  session,
  config,
  balance,
  book,
  demo,
  company,
  isVerified,
  onProof,
  disabled,
  onContacts,
  onMeta,
  run,
  note,
  activeFor,
}: {
  activeFor: (address: string) => ReactNode[];
  session: Session;
  config: Config;
  balance: bigint | null;
  book: Contact[];
  demo: boolean;
  company: string;
  isVerified: (address: string) => boolean;
  onProof: () => void;
  disabled: boolean;
  onContacts: (c: Contact[]) => void;
  onMeta: (m: Record<string, StreamMeta>) => void;
  run: Runner;
  note: Noter;
}) {
  const [p, setP] = useState<Payroll>(
    () => loadPayroll(session.address) ?? emptyPayroll(),
  );
  const [msgs, setMsgs] = useState<string[]>([]);
  const [state, setState] = useState<Record<string, RowState>>({});
  const [draft, setDraft] = useState({
    name: "",
    address: "",
    cat: "",
    days: "5",
  });
  const stop = useRef(false);
  const file = useRef<HTMLInputElement>(null);
  const [inviteFor, setInviteFor] = useState<string | null>(null);
  const [openPay, setOpenPay] = useState<string | null>(null);
  const markDay = (e: Employee, d: number) => {
    const week = weekOf(e).slice();
    week[d] = MARK_ORDER[(MARK_ORDER.indexOf(week[d]) + 1) % MARK_ORDER.length];
    const same = week.every((m, i) => m === plannedWeek(e.days)[i]);
    setEmp(e.id, { att: same ? undefined : week });
  };
  const [code, setCode] = useState("");

  const acceptCode = async () => {
    const c = decodeJoinCode(code);
    if (!c) {
      setMsgs(["Ese texto no es un código de Caudal (empieza con CAUDAL1.)."]);
      return;
    }
    const a = c.proof.address;
    if (!isValidAddress(a) || !(await verifyProof(c.proof, a))) {
      setMsgs([
        "La firma del código no es válida: no lo cargué. Pedile que lo genere de nuevo desde su link.",
      ]);
      return;
    }
    if (self(a)) {
      setMsgs([
        "Ese código es de tu propia wallet: no podés pagarte a vos mismo.",
      ]);
      return;
    }
    const other = p.employees.find((e) => e.address === a && e.id !== c.i);
    if (other) {
      setMsgs([`Esa dirección ya es de ${other.name} en la nómina.`]);
      return;
    }
    storeProof(c.proof);
    onProof();
    const row = c.i ? p.employees.find((e) => e.id === c.i) : undefined;
    if (row) {
      setEmp(row.id, { address: a });
      setMsgs([
        `Listo: registré la wallet de ${row.name} (firma verificada ✓).`,
      ]);
    } else {
      update({
        ...p,
        employees: [
          ...p.employees,
          {
            id: newId(),
            name: c.n || `Empleado ${p.employees.length + 1}`,
            address: a,
            categoryId: p.categories[0]?.id ?? "",
            days: 5,
          },
        ],
      });
      setMsgs([
        `Listo: agregué a ${c.n} con su wallet verificada ✓. Revisá su categoría y sus días.`,
      ]);
    }
    setCode("");
  };

  const update = (next: Payroll) => {
    setP(next);
    savePayroll(session.address, next);
  };
  const setEmp = (id: string, patch: Partial<Employee>) =>
    update({
      ...p,
      employees: p.employees.map((e) => (e.id === id ? { ...e, ...patch } : e)),
    });

  const self = (a: string) => paymentKeyHash(a) === session.pkh;
  const problemOf = (e: Employee) =>
    !e.address
      ? "esperando su wallet"
      : !isValidAddress(e.address)
        ? "dirección inválida"
        : self(e.address)
          ? "es tu propia wallet"
          : amountOf(p, e) <= 0n
            ? "monto en 0"
            : null;
  const weeks = PERIODS[p.period].weeks;
  const deposit = BigInt(session.deployment.minDeposit);
  const rows = p.employees.map((e) => {
    const amount = amountOf(p, e);
    const fee = minFee(creationFee(amount, config.feeBps));
    return { e, amount, fee, problem: problemOf(e) };
  });
  const payable = rows.filter(
    (r) => !r.problem && state[r.e.id]?.kind !== "listo",
  );
  const sum = (f: (r: (typeof rows)[number]) => bigint) =>
    payable.reduce((a, r) => a + f(r), 0n);
  const totalAmount = sum((r) => r.amount);
  const totalFees = sum((r) => r.fee);
  const totalDeposits = deposit * BigInt(payable.length);
  const netEstimate = 600_000n * BigInt(payable.length);
  const needed = totalAmount + totalFees + totalDeposits + netEstimate;
  const short = balance !== null && balance < needed;
  const done = rows.filter((r) => state[r.e.id]?.kind === "listo").length;

  const [paste, setPaste] = useState<string | null>(null);
  const onPaste = () => {
    if (!paste?.trim()) return;
    const r = importCsv(paste, p, isValidAddress);
    update(r.payroll);
    setMsgs([
      `Importé ${r.added} empleado${r.added === 1 ? "" : "s"}.`,
      ...r.errors,
    ]);
    if (r.added > 0) setPaste(null);
  };
  const overview = payrollOverview(p, (a) => activeFor(a).length > 0);

  const onFile = async (f: File) => {
    let text: string;
    try {
      text = /\.xlsx$/i.test(f.name)
        ? await xlsxToCsv(await f.arrayBuffer())
        : await f.text();
    } catch (e) {
      setMsgs([`No pude leer «${f.name}»: ${(e as Error).message}`]);
      return;
    }
    const r = importCsv(text, p, isValidAddress);
    update(r.payroll);
    setMsgs([
      `Importé ${r.added} empleado${r.added === 1 ? "" : "s"}.`,
      ...r.errors,
    ]);
  };

  const addRow = () => {
    const address = draft.address.trim();
    if (address && !isValidAddress(address)) {
      setMsgs(["La dirección no es válida: tiene que empezar con addr_test1."]);
      return;
    }
    if (address && p.employees.some((e) => e.address === address)) {
      setMsgs(["Esa dirección ya está en la nómina."]);
      return;
    }
    update({
      ...p,
      employees: [
        ...p.employees,
        {
          id: newId(),
          name: draft.name.trim() || `Empleado ${p.employees.length + 1}`,
          address,
          categoryId: draft.cat || p.categories[0]?.id || "",
          days: clampDays(Number(draft.days)) || 5,
        },
      ],
    });
    setDraft({ ...draft, name: "", address: "" });
    setMsgs(
      address
        ? []
        : [
            "Lo agregué sin wallet: tocá «Invitar» en su fila y mandale el link.",
          ],
    );
  };

  const pay = () =>
    run("Pagando la nómina", async (step) => {
      const queue = rows.filter(
        (r) => !r.problem && state[r.e.id]?.kind !== "listo",
      );
      if (queue.length === 0) return;
      stop.current = false;
      const ok = await reviewTx({
        title: `Revisá la nómina: ${queue.length} pagos`,
        confirm: `Empezar: ${queue.length} firma${queue.length === 1 ? "" : "s"}`,
        fee: netEstimate,
        feeEstimate: true,
        rows: [
          ["Período", PERIODS[p.period].label],
          ["Empleados", String(queue.length)],
          [
            "Sueldos que fluyen",
            <b key="a">{formatAda(totalAmount, 2)} ADA</b>,
          ],
          [
            `Comisiones (${pct(config.feeBps)}, mín. 1 ADA c/u)`,
            `${formatAda(totalFees, 2)} ADA`,
          ],
          [
            "Depósitos reembolsables",
            `${formatAda(totalDeposits, 2)} ADA (vuelven al cerrar cada pago)`,
          ],
          [
            "Sale de tu billetera (aprox., con red)",
            <b key="t">{formatAda(needed, 2)} ADA</b>,
          ],
        ],
        note: `El contrato abre un pago por transacción (es una de sus garantías), así que tu wallet te va a pedir ${queue.length} firma${queue.length === 1 ? "" : "s"}, una por empleado. Cada pago empieza ahora y fluye de corrido durante el período: el monto ya contempla los días que trabaja cada uno. El costo de red es aproximado.`,
      });
      if (!ok) return;
      let paid = 0;
      for (const [i, r] of queue.entries()) {
        if (stop.current) break;
        const label = `${i + 1} de ${queue.length} · ${r.e.name}`;
        setState((s) => ({ ...s, [r.e.id]: { kind: "pagando" } }));
        try {
          step(`${label}: armando`);
          const start = Date.now();
          const { built, id } = await session.caudal.createStream({
            recipient: r.e.address,
            total: r.amount,
            start,
            end: start + periodMs(p.period),
          });
          step(`${label}: firmá en tu wallet`);
          const tx = await signAndSubmit(built);
          onMeta(
            saveStreamMeta(id, {
              worker: r.e.name,
              concept: `Nómina · ${PERIODS[p.period].label}`,
            }),
          );
          if (!book.some((c) => c.address === r.e.address))
            onContacts(saveContact({ name: r.e.name, address: r.e.address }));
          step(`${label}: esperando confirmación`);
          await waitForTx(session.provider, tx);
          setState((s) => ({ ...s, [r.e.id]: { kind: "listo", tx } }));
          setP((cur) => {
            const next = {
              ...cur,
              employees: cur.employees.map((x) =>
                x.id === r.e.id ? { ...x, att: undefined } : x,
              ),
            };
            savePayroll(session.address, next);
            return next;
          });
          paid++;
        } catch (e) {
          setState((s) => ({
            ...s,
            [r.e.id]: { kind: "error", text: friendlyError(e) },
          }));
          if (paid > 0)
            note("info", `Nómina: ${paid} de ${queue.length} pagos abiertos.`);
          throw e;
        }
      }
      note(
        "mine",
        `Pagaste la nómina: ${paid} pago${paid === 1 ? "" : "s"} por ${PERIODS[p.period].label.toLowerCase()}`,
      );
    });

  const catName = (id: string) =>
    p.categories.find((c) => c.id === id)?.name ?? "—";

  return (
    <div className="payroll stack">
      <section className="card">
        <div className="card-head pr-head">
          <h2>Empleados ({p.employees.length})</h2>
          <div className="row">
            <button className="btn-ghost" onClick={() => file.current?.click()}>
              Importar Excel / CSV
            </button>
            <button
              className="btn-ghost"
              onClick={() => setPaste(paste === null ? "" : null)}
            >
              Pegar desde Excel
            </button>
            <a
              className="btn-ghost btn-a"
              href="/ejemplos/nomina-constructora.xlsx"
              download
              title="60 empleados ficticios de La Constructora SRL, con direcciones de prueba de preprod"
            >
              Excel de ejemplo (60)
            </a>
            <button
              className="btn-ghost"
              onClick={() =>
                downloadText("nomina-plantilla.csv", templateCsv())
              }
            >
              Descargar plantilla
            </button>
            {p.employees.length > 0 && (
              <button
                className="btn-ghost"
                onClick={() => downloadText("nomina.csv", toCsv(p))}
              >
                Exportar
              </button>
            )}
            {p.employees.length > 0 && (
              <button
                className="btn-ghost"
                title="Borra la nómina guardada en este navegador"
                onClick={() => {
                  if (
                    !window.confirm(
                      "¿Borrar la nómina de este navegador? Se pierden nombres, direcciones, días y asistencia. Los pagos ya abiertos no cambian. Si la querés conservar, exportala antes.",
                    )
                  )
                    return;
                  forgetPayroll(session.address);
                  setP(emptyPayroll());
                  setState({});
                  setMsgs(["Borré la nómina de este navegador."]);
                }}
              >
                Borrar
              </button>
            )}
            {demo && p.employees.length === 0 && (
              <button
                className="btn-outline"
                onClick={() =>
                  update(
                    samplePayroll(
                      book.find((c) => c.name === "Trabajador")?.address,
                    ),
                  )
                }
              >
                Cargar ejemplo: 10 empleados
              </button>
            )}
            <input
              ref={file}
              type="file"
              accept=".csv,.xlsx,text/csv"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void onFile(f);
                e.target.value = "";
              }}
            />
          </div>
        </div>
        <div className="card-body">
          {p.employees.length > 0 && (
            <dl className="pr-overview" aria-label="Resumen del equipo">
              <div>
                <dt>Equipo</dt>
                <dd>{overview.team}</dd>
              </div>
              <div>
                <dt>Con pago activo</dt>
                <dd>
                  {overview.withStream} / {overview.team}
                </dd>
              </div>
              <div>
                <dt>Sin pago</dt>
                <dd>{overview.idle}</dd>
              </div>
              <div>
                <dt>Nómina por {PERIODS[p.period].label.toLowerCase()}</dt>
                <dd>{formatAda(overview.periodTotal, 2)} ADA</dd>
              </div>
            </dl>
          )}
          {paste !== null && (
            <div className="pr-paste">
              <label>
                Copiá las celdas en Excel o Google Sheets (con la fila de
                títulos) y pegalas acá
                <textarea
                  rows={5}
                  value={paste}
                  onChange={(e) => setPaste(e.target.value)}
                  placeholder={"nombre\tdireccion\tcategoria\tdias\tvalor_dia"}
                />
              </label>
              <div className="row">
                <button
                  className="btn-primary"
                  disabled={!paste.trim()}
                  onClick={onPaste}
                >
                  Importar lo pegado
                </button>
                <button className="btn-ghost" onClick={() => setPaste(null)}>
                  Cancelar
                </button>
              </div>
            </div>
          )}
          <p className="small muted">
            Subí tu Excel (.xlsx) o un CSV con las columnas nombre, direccion,
            categoria, dias (por semana) y valor_dia (en ADA; si falta, usa el
            de la categoría). Las categorías nuevas se crean solas.
          </p>
          <p className="small pr-privacy">
            🔒 La nómina (nombres, direcciones, días y asistencia) se guarda
            solo en este navegador: no va a la cadena ni a ningún servidor. No
            la uses en una computadora compartida; podés exportarla o borrarla
            cuando quieras.
          </p>
          <div className="pr-join">
            <div>
              <b>Sumá empleados con un link</b>
              <span className="small muted">
                Cada empleado abre el link, conecta su wallet y te manda un
                código firmado. Lo pegás acá: la dirección se carga sola y
                verificada, sin copiar direcciones a mano.
              </span>
            </div>
            <button
              className="btn-ghost"
              onClick={() => setInviteFor(inviteFor === "*" ? null : "*")}
            >
              Link general
            </button>
          </div>
          {inviteFor === "*" && (
            <InviteBox
              link={inviteLink({ c: company }, demo)}
              company={company}
            />
          )}
          <div className="pr-code">
            <input
              placeholder="Pegá acá el código que te mandó el empleado (CAUDAL1.…)"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            <button
              className="btn-outline"
              disabled={!code.trim()}
              onClick={() => void acceptCode()}
            >
              Cargar código
            </button>
          </div>
          {msgs.length > 0 && (
            <div className="pr-msgs">
              {msgs.map((m, i) => (
                <p
                  key={i}
                  className={
                    i === 0 && /^(Import|Listo|Lo agregué|Borré)/.test(m)
                      ? "hint-ok small"
                      : "hint-err small"
                  }
                >
                  {m}
                </p>
              ))}
            </div>
          )}

          {p.employees.length > 0 && (
            <div className="pr-table-wrap">
              <table className="pr-table">
                <thead>
                  <tr>
                    <th>Empleado</th>
                    <th>Categoría</th>
                    <th>Días/sem.</th>
                    <th>ADA/día</th>
                    <th className="num">A pagar</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {rows.map(({ e, amount, problem }) => {
                    const st = state[e.id];
                    const active = e.address ? activeFor(e.address) : [];
                    return (
                      <Fragment key={e.id}>
                        <tr className={st?.kind ?? ""}>
                          <td>
                            <input
                              className="pr-name"
                              value={e.name}
                              onChange={(ev) =>
                                setEmp(e.id, { name: ev.target.value })
                              }
                            />
                            <span className="pr-addr">
                              {e.address ? (
                                <code title={e.address}>
                                  {shortAddr(e.address)}
                                </code>
                              ) : null}
                              {e.address && isVerified(e.address) ? (
                                <span className="pr-ok"> ✓ registrado</span>
                              ) : (
                                <button
                                  className="pr-invite"
                                  onClick={() =>
                                    setInviteFor(
                                      inviteFor === e.id ? null : e.id,
                                    )
                                  }
                                >
                                  {e.address
                                    ? "pedir verificación"
                                    : "⏳ pendiente · Invitar"}
                                </button>
                              )}
                              {problem && e.address && (
                                <span className="hint-err small">
                                  {" "}
                                  · {problem}
                                </span>
                              )}
                            </span>
                            {inviteFor === e.id && (
                              <InviteBox
                                link={inviteLink(
                                  { c: company, n: e.name, i: e.id },
                                  demo,
                                )}
                                name={e.name}
                                company={company}
                              />
                            )}
                          </td>
                          <td>
                            <select
                              value={e.categoryId}
                              onChange={(ev) =>
                                setEmp(e.id, {
                                  categoryId: ev.target.value,
                                  rate: undefined,
                                })
                              }
                            >
                              {p.categories.map((c) => (
                                <option key={c.id} value={c.id}>
                                  {c.name}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td>
                            <select
                              value={e.days}
                              onChange={(ev) =>
                                setEmp(e.id, { days: Number(ev.target.value) })
                              }
                            >
                              {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                                <option key={d} value={d}>
                                  {d}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td>
                            <input
                              className="pr-rate"
                              inputMode="decimal"
                              value={String(rateOf(p, e)).replace(".", ",")}
                              onChange={(ev) => {
                                const v = Number(
                                  ev.target.value.replace(",", "."),
                                );
                                setEmp(e.id, {
                                  rate:
                                    Number.isFinite(v) && v > 0 ? v : undefined,
                                });
                              }}
                            />
                          </td>
                          <td className="num">
                            <b>{formatAda(amount, 2)}</b>
                            <span className="muted small">
                              {" "}
                              {e.days}×{num(rateOf(p, e), 2)}×{weeks}
                            </span>
                            {adjustText(p, e) && (
                              <span
                                className={`pr-adj small ${adjustOf(p, e).days < 0 ? "neg" : "pos"}`}
                              >
                                {adjustText(p, e)}
                              </span>
                            )}
                          </td>
                          <td className="pr-state">
                            {st?.kind === "listo" ? (
                              <span className="hint-ok small">✓ pagado</span>
                            ) : st?.kind === "pagando" ? (
                              <span className="small muted">pagando…</span>
                            ) : st?.kind === "error" ? (
                              <span className="hint-err small" title={st.text}>
                                falló
                              </span>
                            ) : (
                              <button
                                className="btn-icon"
                                title={`Quitar a ${e.name} (${catName(e.categoryId)})`}
                                disabled={disabled}
                                onClick={() =>
                                  update({
                                    ...p,
                                    employees: p.employees.filter(
                                      (x) => x.id !== e.id,
                                    ),
                                  })
                                }
                              >
                                ✕
                              </button>
                            )}
                            {active.length > 0 && (
                              <button
                                className="pr-live"
                                title="Ver o cancelar su pago en curso"
                                onClick={() =>
                                  setOpenPay(openPay === e.id ? null : e.id)
                                }
                              >
                                ● en curso
                              </button>
                            )}
                          </td>
                        </tr>
                        {openPay === e.id && active.length > 0 && (
                          <tr className="pr-live-row">
                            <td colSpan={6}>
                              <p className="small muted">
                                Si {e.name} va a faltar varios días, cancelá su
                                pago en curso: se queda con lo que ya ganó y el
                                resto vuelve a vos. Después le abrís uno nuevo
                                cuando vuelva.
                              </p>
                              {active}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div className="pr-add">
            <input
              placeholder="Nombre"
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            />
            <input
              placeholder="Dirección addr_test1… (o vacío e invitalo)"
              value={draft.address}
              onChange={(e) => setDraft({ ...draft, address: e.target.value })}
            />
            <select
              value={draft.cat || p.categories[0]?.id}
              onChange={(e) => setDraft({ ...draft, cat: e.target.value })}
            >
              {p.categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            <select
              value={draft.days}
              onChange={(e) => setDraft({ ...draft, days: e.target.value })}
              title="Días por semana"
            >
              {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                <option key={d} value={d}>
                  {d} día{d === 1 ? "" : "s"}
                </option>
              ))}
            </select>
            <button className="btn-outline" onClick={addRow}>
              + Agregar
            </button>
          </div>

          {p.employees.length > 0 && (
            <div className="att">
              <div className="att-head">
                <div>
                  <b>Asistencia de la semana</b>
                  <span className="small muted">
                    Tocá un día para marcarlo: ✓ trabajó, F feriado, Ll lluvia,
                    E enfermedad, A ausente, · no trabaja ese día. El próximo
                    pago suma o descuenta la diferencia, y la planilla de ese
                    empleado vuelve a su semana normal.
                  </span>
                </div>
                <div className="att-paid">
                  <span className="small">Se pagan igual:</span>
                  {ABSENCES.map((a) => (
                    <label key={a} className="small">
                      <input
                        type="checkbox"
                        checked={paidOf(p)[a]}
                        onChange={(ev) =>
                          update({
                            ...p,
                            paid: { ...paidOf(p), [a]: ev.target.checked },
                          })
                        }
                      />{" "}
                      {MARKS[a].label}
                    </label>
                  ))}
                </div>
              </div>
              <div className="pr-table-wrap">
                <table className="att-table">
                  <thead>
                    <tr>
                      <th>Empleado</th>
                      {WEEKDAYS.map((d) => (
                        <th key={d}>{d}</th>
                      ))}
                      <th className="num">Ajuste</th>
                    </tr>
                  </thead>
                  <tbody>
                    {p.employees.map((e) => {
                      const adj = adjustOf(p, e);
                      return (
                        <tr key={e.id}>
                          <td>{e.name}</td>
                          {weekOf(e).map((m, d) => (
                            <td key={d}>
                              <button
                                className={`att-day m-${m}${
                                  m !== "trabajo" && m !== "franco"
                                    ? paidOf(p)[
                                        m as keyof ReturnType<typeof paidOf>
                                      ]
                                      ? " paid"
                                      : " unpaid"
                                    : ""
                                }`}
                                title={`${WEEKDAYS[d]}: ${MARKS[m].label}`}
                                disabled={disabled}
                                onClick={() => markDay(e, d)}
                              >
                                {MARKS[m].short}
                              </button>
                            </td>
                          ))}
                          <td className="num">
                            {adj.days === 0 ? (
                              <span className="muted small">—</span>
                            ) : (
                              <span
                                className={`pr-adj small ${adj.days < 0 ? "neg" : "pos"}`}
                              >
                                {adjustText(p, e)} · {adj.days < 0 ? "−" : "+"}
                                {num(Math.abs(adj.days) * rateOf(p, e), 2)} ADA
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </section>

      <div className="pr-side">
        <section className="card">
          <div className="card-head">
            <h2>Categorías</h2>
          </div>
          <div className="card-body">
            {p.categories.map((c) => (
              <div key={c.id} className="pr-cat">
                <input
                  value={c.name}
                  onChange={(e) =>
                    update({
                      ...p,
                      categories: p.categories.map((x) =>
                        x.id === c.id ? { ...x, name: e.target.value } : x,
                      ),
                    })
                  }
                />
                <div className="suffix">
                  <input
                    inputMode="decimal"
                    value={String(c.rate).replace(".", ",")}
                    onChange={(e) => {
                      const v = Number(e.target.value.replace(",", "."));
                      if (!Number.isFinite(v) || v < 0) return;
                      update({
                        ...p,
                        categories: p.categories.map((x) =>
                          x.id === c.id ? { ...x, rate: v } : x,
                        ),
                      });
                    }}
                  />
                  <span>ADA/día</span>
                </div>
              </div>
            ))}
            <button
              className="btn-ghost small"
              onClick={() =>
                update({
                  ...p,
                  categories: [
                    ...p.categories,
                    { id: newId("c"), name: "Nueva categoría", rate: 25 },
                  ],
                })
              }
            >
              + Categoría
            </button>
          </div>
        </section>

        <section className="card">
          <div className="card-head">
            <h2>Pagar el período</h2>
          </div>
          <div className="card-body">
            <label>
              Período
              <select
                value={p.period}
                onChange={(e) =>
                  update({ ...p, period: e.target.value as Period })
                }
              >
                {(Object.keys(PERIODS) as Period[]).map((k) => (
                  <option key={k} value={k}>
                    {PERIODS[k].label}
                  </option>
                ))}
              </select>
            </label>
            <div className="summary">
              <div>
                <span>Empleados a pagar</span>
                <b>{payable.length}</b>
              </div>
              <div>
                <span>Sueldos</span>
                <b>{formatAda(totalAmount, 2)} ADA</b>
              </div>
              <div>
                <span>Comisiones</span>
                <b>{formatAda(totalFees, 2)} ADA</b>
              </div>
              <div>
                <span>Depósitos (vuelven)</span>
                <b>{formatAda(totalDeposits, 2)} ADA</b>
              </div>
              <div className="total">
                <span>Sale de tu billetera ≈</span>
                <b>{formatAda(needed, 2)} ADA</b>
              </div>
            </div>
            <p className="small muted">
              Cada pago fluye de corrido durante el período, y el monto ya
              contempla los días que trabaja cada uno: alguien de 3 días a 20
              ADA cobra 60 ADA por semana, repartidos en los 7 días. Puede
              retirar lo ganado cuando quiera.
            </p>
            {short && (
              <p className="small hint-warn">
                No te alcanza: tenés {formatAda(balance ?? 0n, 2)} ADA y
                necesitás ≈ {formatAda(needed, 2)}.
              </p>
            )}
            {done > 0 && (
              <p className="small hint-ok">
                {done} de {rows.length} ya pagados en esta sesión.
              </p>
            )}
            <button
              className="btn-primary big"
              disabled={disabled || payable.length === 0 || short}
              onClick={pay}
            >
              Pagar nómina ({payable.length}) →
            </button>
            {disabled && (
              <button
                className="btn-ghost small"
                onClick={() => {
                  stop.current = true;
                }}
              >
                Detener después del pago en curso
              </button>
            )}
            <p className="small muted center">
              Una firma por empleado: el contrato abre un pago por transacción.
            </p>
          </div>
        </section>
      </div>
    </div>
  );
}
const when = (ms: number) =>
  new Date(ms).toLocaleString("es-AR", { hour12: false });

/** A render bug shows a way out instead of a blank page. */
export class ErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error) {
    appendLog("error", `La pantalla falló: ${error.message}`);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <main className="setup">
        <Brand />
        <section className="panel">
          <h2>Algo se rompió en la pantalla</h2>
          <p className="muted">
            Tus fondos no se tocan: están en el contrato y solo se mueven con tu
            firma. Recargá la página; el detalle quedó en el log.
          </p>
          <pre>{this.state.error.message}</pre>
          <button className="btn-primary" onClick={() => location.reload()}>
            Recargar
          </button>
        </section>
      </main>
    );
  }
}

function Setup({ missingProvider }: { missingProvider: boolean }) {
  // On the published site this is a visitor, not a developer.
  if (import.meta.env.PROD)
    return (
      <div className="enter-wrap light">
        <main className="enter">
          <div className="enter-top">
            <a href="#top" className="link">
              ← Caudal
            </a>
            <NetBadge />
          </div>
          <h1>La app se habilita pronto</h1>
          <p className="lead">
            Estamos publicando el contrato de Caudal en{" "}
            {NETWORK === "preprod" ? "Cardano Preprod" : NETWORK}, la red de
            prueba pública. Apenas esté listo, desde acá vas a poder conectar tu
            wallet, crear pagos que fluyen por segundo y cobrarlos.
          </p>
          <div className="row">
            <a className="btn-primary btn-a" href="#como">
              Ver cómo funciona
            </a>
            <a
              className="btn-ghost btn-a"
              href="https://github.com/isoale/hackaMarcos"
              target="_blank"
              rel="noreferrer"
            >
              Ver el código
            </a>
          </div>
        </main>
      </div>
    );
  return (
    <main className="setup">
      <Brand />
      <section className="panel">
        <h2>Falta un paso</h2>
        {missingProvider ? (
          <p>
            Para <b>{NETWORK}</b> definí <code>VITE_BLOCKFROST_PROJECT_ID</code>{" "}
            en <code>frontend/.env.local</code> (o en las variables de entorno
            del proyecto en Vercel) y volvé a desplegar.
          </p>
        ) : (
          <>
            <p>
              No encontré <code>deployments/{NETWORK}.json</code>. Lanzá el
              protocolo una vez desde la terminal y recargá:
            </p>
            <pre>just -f off-chain/Justfile settings-init</pre>
            {NETWORK === "preprod" && (
              <p className="muted small">
                En preprod, ese comando escribe deployments/preprod.json: hay
                que subirlo al repo para que la versión publicada lo incluya.
              </p>
            )}
          </>
        )}
      </section>
    </main>
  );
}

function Brand() {
  return (
    <a className="brand" href="#top" title="Volver a la portada">
      <span className="dot" />
      <b>Caudal</b>
      <span className="muted">El sueldo se suelta segundo a segundo</span>
    </a>
  );
}

// ------------------------------------------------------------------ helpers

function lovelaceIn(s: Stream): bigint {
  return BigInt(
    s.utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
  );
}

/** Lovelace per ms, as a float (display only). */
function rate(s: Stream): number {
  return Number(s.datum.total) / (s.datum.end - s.datum.start);
}

function flowingAt(s: Stream, now: number): boolean {
  return now >= s.datum.start && now < s.datum.end;
}

function timeLeft(ms: number): string {
  if (ms <= 0) return "terminado";
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `termina en ${d} d ${h} h`;
  if (h > 0) return `termina en ${h} h ${m} min`;
  if (m > 0) return `termina en ${m} min ${s % 60} s`;
  return `termina en ${s} s`;
}

function minFee(fee: bigint): bigint {
  return fee < ADA ? ADA : fee;
}

// ---------------------------------------------------------------- dashboard

type Step = (text: string) => void;
type Runner = (
  label: string,
  fn: (step: Step) => Promise<void>,
) => Promise<void>;
type Noter = (kind: EventKind, text: string, tx?: string) => void;

function Dashboard({
  provider,
  access,
  onExit,
}: {
  provider: Provider;
  access: Access;
  onExit: () => void;
}) {
  const deployment = useMemo(() => loadDeployment()!, []);
  const demo = access.kind === "demo";
  const [session, setSession] = useState<Session | null>(null);
  const [role, setRole] = useState<DemoRole>(
    access.kind === "demo" ? access.role : "employer",
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [toasts, setToasts] = useState<FeedItem[]>([]);
  const [streams, setStreams] = useState<Stream[]>([]);
  const [config, setConfig] = useState<Config | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [demoBook, setDemoBook] = useState<Contact[]>([]);
  const [contacts, setContacts] = useState<Contact[]>(loadContacts);
  const [now, setNow] = useState(Date.now());
  const [viewSel, setViewSel] = useState<DemoRole>("employer");
  // With a real wallet the first screen follows the chain: "Cobrar" when
  // someone pays you, otherwise "Pagar". You can switch any time.
  const viewPicked = useRef(false);
  const [review, setReview] = useState<
    (ReviewReq & { resolve: (ok: boolean) => void }) | null
  >(null);
  useEffect(() => reviewGate.register(setReview), []);
  const [lastSync, setLastSync] = useState<number | null>(null);
  const [browserAlerts, setBrowserAlerts] = useState(
    () =>
      typeof Notification !== "undefined" &&
      Notification.permission === "granted",
  );
  const [unseen, setUnseen] = useState(0);
  const [page, setPage] = useState<Page>("resumen");
  const [hist, setHist] = useState<"history" | "feed" | "log">("history");
  const [logSince, setLogSince] = useState(() => Date.now());
  const [log, setLog] = useState<LogEntry[]>(readLog);
  useEffect(() => {
    logListeners.add(setLog);
    return () => void logListeners.delete(setLog);
  }, []);
  // Errors of this visit only (older ones stay readable in the log).
  const logErrors = log.filter(
    (l) => l.level === "error" && l.at >= logSince,
  ).length;
  const [meta, setMeta] = useState<Record<string, StreamMeta>>(loadStreamMeta);
  const [proofs, setProofs] = useState<Record<string, Proof>>(loadProofs);
  const [verified, setVerified] = useState<Set<string>>(new Set());
  const nextId = useRef(1);

  // Re-check every stored proof of control (signature against its address).
  useEffect(() => {
    (async () => {
      const ok = new Set<string>();
      for (const [address, proof] of Object.entries(proofs)) {
        if (await verifyProof(proof, address)) ok.add(paymentKeyHash(address));
      }
      setVerified(ok);
    })();
  }, [proofs]);
  const isVerified = useCallback(
    (address: string) => verified.has(paymentKeyHash(address)),
    [verified],
  );

  // Names for addresses: saved contacts first, then the devnet demo wallets.
  // Simulated demo: the employer starts with a 10-employee sample payroll,
  // and those employees are in the agenda (Trabajadores, Crear pago).
  const [payrollTick, setPayrollTick] = useState(0);
  useEffect(() => {
    if (!SIM) return;
    const boss = demoBook.find((c) => c.name === ROLE_LABEL.employer)?.address;
    const worker = demoBook.find((c) => c.name === ROLE_LABEL.worker)?.address;
    if (!boss || !worker) return;
    let p = loadPayroll(boss);
    if (!p) {
      p = samplePayroll(worker);
      savePayroll(boss, p);
    }
    const have = new Set(loadContacts().map((c) => c.address));
    let list: Contact[] | null = null;
    for (const e of p.employees)
      if (e.address && e.address !== worker && !have.has(e.address))
        list = saveContact({ name: e.name, address: e.address });
    if (list) setContacts(list);
    setPayrollTick((t) => t + 1);
  }, [demoBook]);
  const payrollSummary = useMemo(() => {
    if (!session?.address) return null;
    const p = loadPayroll(session.address);
    if (!p) return null;
    let total = 0n;
    for (const e of p.employees) total += amountOf(p, e);
    return {
      count: p.employees.length,
      total,
      period: PERIODS[p.period].label,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, payrollTick, page]);

  const book = useMemo(() => [...contacts, ...demoBook], [contacts, demoBook]);
  const names = useMemo(() => {
    const map: Record<string, string> = {};
    for (const c of [...demoBook, ...contacts])
      map[paymentKeyHash(c.address)] = c.name;
    map[deployment.settings.authKeyHash] ??= "Admin";
    return map;
  }, [demoBook, contacts, deployment]);
  const nameOf = useCallback(
    (address: string) => names[paymentKeyHash(address)] ?? shortAddr(address),
    [names],
  );
  const nameOfRef = useRef(nameOf);
  nameOfRef.current = nameOf;

  // ---- notifications
  const browserAlertsRef = useRef(browserAlerts);
  browserAlertsRef.current = browserAlerts;

  const seenTx = useRef(new Set<string>());
  const note: Noter = useCallback((kind, text, tx) => {
    // One entry per transaction: your own action and the chain event it
    // causes are the same thing.
    if (tx) {
      if (seenTx.current.has(tx)) return;
      seenTx.current.add(tx);
    }
    const item: FeedItem = {
      id: nextId.current++,
      kind,
      text,
      tx,
      at: Date.now(),
    };
    appendLog(kind === "mine" ? "ok" : "event", text, tx);
    setFeed((f) => [item, ...f].slice(0, 40));
    setToasts((t) => [...t, item].slice(-4));
    setTimeout(
      () => setToasts((t) => t.filter((x) => x.id !== item.id)),
      6_000,
    );
    if (document.hidden) {
      setUnseen((n) => n + 1);
      if (
        browserAlertsRef.current &&
        typeof Notification !== "undefined" &&
        kind !== "info"
      ) {
        new Notification("Caudal", { body: text, tag: `caudal-${item.id}` });
      }
    }
  }, []);

  useEffect(() => {
    const onVisible = () => !document.hidden && setUnseen(0);
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);
  useEffect(() => {
    document.title =
      unseen > 0
        ? `(${unseen}) Caudal`
        : "Caudal · pagos que fluyen por segundo";
  }, [unseen]);

  const toggleBrowserAlerts = async () => {
    if (typeof Notification === "undefined") {
      setError("Este navegador no soporta notificaciones.");
      return;
    }
    if (browserAlerts) return setBrowserAlerts(false);
    const permission = await Notification.requestPermission();
    setBrowserAlerts(permission === "granted");
    if (permission !== "granted")
      setError("No diste permiso de notificaciones al navegador.");
  };

  // ---- wallets
  useEffect(() => {
    if (NETWORK !== "devnet") return;
    (async () => {
      const out: Contact[] = [];
      for (const r of ["employer", "worker", "admin"] as DemoRole[]) {
        const words =
          r === "admin" ? demoMnemonic("admin") : ensureDemoMnemonic(r);
        if (!words) continue;
        const w = await demoWallet(provider, words);
        out.push({ name: ROLE_LABEL[r], address: await w.getChangeAddress() });
      }
      setDemoBook(out);
    })().catch(() => {});
  }, [provider, session]);

  const connectDemo = useCallback(
    async (r: DemoRole) => {
      setError(null);
      const words =
        r === "admin"
          ? (demoMnemonic("admin") ??
            (SIM ? ensureDemoMnemonic("admin") : await loadDevAdmin()))
          : ensureDemoMnemonic(r);
      if (!words) {
        setSession(null);
        return;
      }
      const network = await resolveNetwork(provider);
      const wallet = await demoWallet(provider, words);
      setSession(await openSession(provider, network, deployment, wallet));
    },
    [provider, deployment],
  );

  useEffect(() => {
    if (demo) connectDemo(role).catch((e) => setError(friendlyError(e)));
  }, [demo, role, connectDemo]);

  const connectCip30 = async (name: string) => {
    try {
      setError(null);
      const network = await resolveNetwork(provider);
      setSession(
        await openSession(
          provider,
          network,
          deployment,
          await cip30Wallet(name),
        ),
      );
    } catch (e) {
      setError(friendlyError(e));
    }
  };
  useEffect(() => {
    if (access.kind === "cip30") void connectCip30(access.wallet);
    // Connect once, with the wallet chosen on the sign-in screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- chain state + event detection
  const prevStreams = useRef<Map<string, Stream> | null>(null);
  const prevConfig = useRef<Config | null>(null);

  const detectEvents = useCallback(
    (list: Stream[], cfg: Config) => {
      const name = nameOfRef.current;
      const prev = prevStreams.current;
      if (prev) {
        const current = new Map(list.map((s) => [s.id, s]));
        for (const s of list) {
          const before = prev.get(s.id);
          if (!before) {
            note(
              "deposit",
              `Depósito: ${name(s.datum.sender)} abrió un stream de ${formatAda(s.datum.total, 2)} ADA para ${name(s.datum.recipient)}`,
              s.utxo.input.txHash,
            );
          } else if (s.datum.withdrawn > before.datum.withdrawn) {
            note(
              "claim",
              `Retiro: ${name(s.datum.recipient)} cobró ${formatAda(s.datum.withdrawn - before.datum.withdrawn, 2)} ADA`,
              s.utxo.input.txHash,
            );
          }
        }
        for (const [id, s] of prev) {
          if (!current.has(id) && !closedByMe.has(id)) {
            const completed = Date.now() >= s.datum.end;
            note(
              completed ? "done" : "close",
              completed
                ? `Stream completado: ${name(s.datum.recipient)} recibió los ${formatAda(s.datum.total, 2)} ADA y el depósito volvió a ${name(s.datum.sender)}`
                : `Stream cancelado: ${name(s.datum.sender)} cerró el pago a ${name(s.datum.recipient)}; lo ganado fue al trabajador`,
            );
          }
        }
      }
      prevStreams.current = new Map(list.map((s) => [s.id, s]));

      const pc = prevConfig.current;
      if (pc) {
        if (pc.paused !== cfg.paused)
          note(
            "gov",
            cfg.paused
              ? "Protocolo en pausa: no se abren streams nuevos (cobrar y cancelar siguen funcionando)"
              : "Protocolo reanudado",
          );
        if (pc.feeBps !== cfg.feeBps)
          note("gov", `Comisión cambiada: ${pc.feeBps} → ${cfg.feeBps} bps`);
        if (!pc.pending && cfg.pending)
          note(
            "gov",
            `Cambio anunciado: pausa=${cfg.pending.paused}, fee=${cfg.pending.feeBps} bps, aplicable desde ${new Date(cfg.pending.applyAfter).toLocaleString("es-AR", { hour12: false })}`,
          );
      }
      prevConfig.current = cfg;
    },
    [note],
  );

  const lastSyncError = useRef<string | null>(null);
  const refresh = useCallback(async () => {
    if (!session) return;
    try {
      const [s, c, b] = await Promise.all([
        session.caudal.listStreams(),
        session.settings.read(),
        lovelaceBalance(provider, session.address),
      ]);
      detectEvents(s, c);
      setStreams(s);
      setConfig(c);
      setBalance(b);
      setLastSync(Date.now());
      lastSyncError.current = null;
    } catch (e) {
      const msg = friendlyError(e);
      // A dropped connection repeats every 5 s: report it once.
      if (lastSyncError.current !== msg) {
        lastSyncError.current = msg;
        setError(msg);
        appendLog("error", `Lectura de la cadena: ${msg}`);
      }
    }
  }, [session, provider, detectEvents]);

  // ---- history, rebuilt from the chain
  const [history, setHistory] = useState<HistoryEvent[]>([]);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const historyReader = useMemo(
    () =>
      session
        ? new StreamHistory(historySource(provider), {
            scriptAddress: session.caudal.scriptAddress,
            policyId: session.caudal.policyId,
            treasury: deployment.treasury,
            networkId: NETWORK === "devnet" || NETWORK === "preprod" ? 0 : 1,
          })
        : null,
    // One reader per deployment: switching wallets keeps the cache.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [provider, deployment, !!session],
  );
  const refreshHistory = useCallback(async () => {
    if (!historyReader) return;
    try {
      setHistory(await historyReader.refresh());
      setHistoryError(null);
    } catch (e) {
      setHistoryError(friendlyError(e));
    }
  }, [historyReader]);
  useEffect(() => {
    refreshHistory();
    const id = setInterval(refreshHistory, 12_000);
    return () => clearInterval(id);
  }, [refreshHistory]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(id);
  }, [refresh]);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(id);
  }, []);

  const busyRef = useRef(false);
  const run: Runner = async (label, fn) => {
    // One action at a time: a double click never builds two transactions.
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(label);
    setError(null);
    appendLog("action", label);
    try {
      await fn((text) => setBusy(`${label} · ${text}`));
    } catch (e) {
      const msg = `${label}: ${friendlyError(e)}`;
      setError(msg);
      appendLog(
        "error",
        `${msg} [${String((e as Error)?.message ?? e).slice(0, 300)}]`,
      );
    } finally {
      busyRef.current = false;
      setBusy(null);
      refresh();
      refreshHistory();
    }
  };

  const faucet = () =>
    run("Fondeando", async (step) => {
      if (!session) return;
      step("pidiendo ADA de prueba al faucet");
      await (
        provider as { addressTopup(a: string, n: string): Promise<void> }
      ).addressTopup(session.address, "10000");
      note("info", `+10.000 ADA de prueba para ${nameOf(session.address)}`);
    });

  const pkh = session?.pkh ?? "";
  const isAdmin = !!session && pkh === deployment.settings.authKeyHash;

  // --- metrics, all from on-chain state
  const m = useMemo(() => {
    let available = 0n;
    let availableMine = 0n;
    let locked = 0n;
    let committed = 0n;
    let claimed = 0n;
    let flowed = 0n;
    let perMs = 0;
    let today = 0;
    let fees = 0n;
    let flowing = 0;
    let minePerMs = 0;
    let mineClaimed = 0n;
    let mineCommitted = 0n;
    let mineFlowed = 0n;
    let mineCount = 0;
    let payPerMs = 0;
    let payLocked = 0n;
    let payCount = 0;
    let payAvailable = 0n;
    let payDeposits = 0n;
    for (const s of streams) {
      const a = accrued(s.datum.total, s.datum.start, s.datum.end, now);
      const avail = a - s.datum.withdrawn;
      available += avail;
      if (paymentKeyHash(s.datum.recipient) === pkh) {
        availableMine += avail;
        mineCount += 1;
        mineClaimed += s.datum.withdrawn;
        mineCommitted += s.datum.total;
        mineFlowed += a;
        if (flowingAt(s, now)) minePerMs += rate(s);
      }
      if (paymentKeyHash(s.datum.sender) === pkh) {
        payCount += 1;
        payAvailable += avail;
        payDeposits += s.datum.deposit;
        payLocked += lovelaceIn(s);
        if (flowingAt(s, now)) payPerMs += rate(s);
      }
      locked += lovelaceIn(s);
      committed += s.datum.total;
      claimed += s.datum.withdrawn;
      flowed += a;
      if (flowingAt(s, now)) {
        flowing += 1;
        perMs += rate(s);
        today += rate(s) * Math.min(DAY_MS, s.datum.end - now);
      }
      if (config) fees += minFee(creationFee(s.datum.total, config.feeBps));
    }
    return {
      available,
      availableMine,
      locked,
      committed,
      claimed,
      flowed,
      perMs,
      today,
      fees,
      flowing,
      minePerMs,
      mineClaimed,
      mineCommitted,
      mineFlowed,
      mineCount,
      payPerMs,
      payLocked,
      payCount,
      payAvailable,
      payDeposits,
    };
  }, [streams, now, pkh, config]);

  // What the screen is about: on devnet the demo role, with a real wallet
  // the view the user picks. Each view shows its own streams first.
  const canAdmin = !!session && session.pkh === deployment.settings.authKeyHash;
  const view: DemoRole = demo
    ? role
    : viewSel === "admin" && !canAdmin
      ? "employer"
      : viewSel;
  useEffect(() => {
    if (demo || viewPicked.current || !session || streams.length === 0) return;
    if (
      streams.some((st) => paymentKeyHash(st.datum.recipient) === session.pkh)
    )
      setViewSel("worker");
    viewPicked.current = true;
  }, [demo, session, streams]);
  const isMineFor = (st: Stream) =>
    view === "worker"
      ? paymentKeyHash(st.datum.recipient) === pkh
      : view === "employer"
        ? paymentKeyHash(st.datum.sender) === pkh
        : true;
  // Employer and worker see only their own streams; the admin sees them all.
  const visible = (view !== "admin" ? streams.filter(isMineFor) : streams)
    .slice()
    .sort((a, b) => {
      const ma = isMineFor(a) ? 1 : 0;
      const mb = isMineFor(b) ? 1 : 0;
      if (ma !== mb) return mb - ma;
      return a.datum.end - b.datum.end;
    });
  const roleCount = streams.filter(isMineFor).length;
  const acct = useMemo(
    () =>
      summarize(
        history,
        paymentKeyHash,
        view === "admin" ? undefined : pkh || "-",
      ),
    [history, pkh, view],
  );

  const claimable = streams.filter(
    (st) =>
      paymentKeyHash(st.datum.recipient) === pkh &&
      accrued(st.datum.total, st.datum.start, st.datum.end, Date.now()) >
        st.datum.withdrawn,
  );
  const claimAll = () =>
    run("Cobrando todo", async (step) => {
      if (!session) return;
      let total = 0n;
      for (const [i, st] of claimable.entries()) {
        step(`stream ${i + 1} de ${claimable.length}: armando y firmando`);
        const { built, amount } = await session.caudal.claim(st);
        const ok = await reviewTx({
          title: `Cobro ${i + 1} de ${claimable.length}`,
          confirm: `Firmar y cobrar ${formatAda(amount, 2)} ADA`,
          fee: feeOf(built),
          rows: [
            ["De", meta[st.id]?.company ?? nameOf(st.datum.sender)],
            [
              "Disponible que cobrás",
              <b key="a">{formatAda(amount, 6)} ADA</b>,
            ],
            ["Ya cobrado antes", `${formatAda(st.datum.withdrawn, 2)} ADA`],
          ],
          note: "Cada pago es una transacción aparte: tu wallet pide una firma por cada uno.",
        });
        if (!ok) continue;
        if (amount + st.datum.withdrawn === st.datum.total)
          closedByMe.add(st.id);
        const tx = await signAndSubmit(built);
        step(`stream ${i + 1} de ${claimable.length}: esperando confirmación`);
        await waitForTx(session.provider, tx);
        total += amount;
        note(
          "mine",
          `Cobraste ${formatAda(amount, 2)} ADA de ${meta[st.id]?.company ?? nameOf(st.datum.sender)}`,
          tx,
        );
      }
      if (claimable.length > 1)
        note(
          "info",
          `Total cobrado: ${formatAda(total, 2)} ADA de ${claimable.length} streams`,
        );
    });

  // Closed streams (completed or cancelled) for this role, newest first.
  const finished = history
    .filter((e) => e.kind === "complete" || e.kind === "cancel")
    .filter((e) =>
      view === "worker"
        ? paymentKeyHash(e.recipient) === pkh
        : view === "employer"
          ? paymentKeyHash(e.sender) === pkh
          : true,
    )
    .slice()
    .reverse();
  const created = new Map(
    history.filter((e) => e.kind === "create").map((e) => [e.id, e]),
  );

  const streamsTitle =
    view === "worker"
      ? "Te pagan"
      : view === "employer"
        ? "Tu nómina"
        : "Todos los streams";

  const syncedAgo = lastSync
    ? Math.max(0, Math.round((now - lastSync) / 1000))
    : null;

  const [profile, setProfile] = useState<Profile>(() =>
    loadProfile(session?.address),
  );
  useEffect(
    () => setProfile(loadProfile(session?.address)),
    [session?.address],
  );
  const roleName =
    view === "employer"
      ? "Empresa"
      : view === "worker"
        ? "Trabajador"
        : "Admin";
  const hello = profile.name || roleName;
  const helloSub =
    view === "employer"
      ? "Administrá los pagos que fluyen en tiempo real."
      : view === "worker"
        ? "Mirá lo que ganás segundo a segundo y cobralo cuando quieras."
        : "Estado del protocolo y de todos los pagos en curso.";
  const nav: { id: Page; label: string; icon: IconName }[] = [
    { id: "resumen", label: "Resumen", icon: "home" },
    { id: "pagos", label: "Pagos", icon: "play" },
    ...(view === "employer"
      ? [
          {
            id: "nomina" as Page,
            label: "Nómina",
            icon: "cal" as IconName,
          },
          {
            id: "personas" as Page,
            label: "Trabajadores",
            icon: "users" as IconName,
          },
        ]
      : view === "worker"
        ? [
            {
              id: "personas" as Page,
              label: "Identidad",
              icon: "user" as IconName,
            },
          ]
        : []),
    { id: "historial", label: "Historial", icon: "clock" },
  ];
  const modes: { id: DemoRole; label: string }[] = demo
    ? [
        { id: "employer", label: "Empresa" },
        { id: "worker", label: "Trabajador" },
        { id: "admin", label: "Admin" },
      ]
    : [
        { id: "employer", label: "Pagar" },
        { id: "worker", label: "Cobrar" },
        ...(canAdmin ? [{ id: "admin" as DemoRole, label: "Admin" }] : []),
      ];
  const pickMode = (r: DemoRole) => {
    if (demo) setRole(r);
    else {
      viewPicked.current = true;
      setViewSel(r);
    }
    if (page === "personas" && r === "admin") setPage("resumen");
    if (page === "nomina" && r !== "employer") setPage("resumen");
  };

  /** Take the person to the «Crear pago» form (as Empresa in the demo). */
  const goCreate = () => {
    if (view !== "employer") pickMode("employer");
    setPage("resumen");
    const at = Date.now();
    const find = () => {
      const el = document.getElementById("crear-pago");
      if (!el) {
        if (Date.now() - at < 8000) setTimeout(find, 250);
        return;
      }
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.classList.remove("flash");
      void el.offsetWidth;
      el.classList.add("flash");
      el.querySelector<HTMLElement>("select, input")?.focus({
        preventScroll: true,
      });
    };
    setTimeout(find, 150);
  };

  const ROLE_INFO: Record<DemoRole, { sub: string }> = {
    employer: { sub: "paga los sueldos" },
    worker: { sub: "recibe y cobra" },
    admin: { sub: "gobierna el protocolo" },
  };
  const addrOf = (r: DemoRole) =>
    demoBook.find((c) => c.name === ROLE_LABEL[r])?.address;

  const emptyBlock =
    visible.length === 0 ? (
      <div className="empty">
        {finished.length > 0 ? (
          <p>No hay pagos en curso ahora. Los terminados están en «Pagos».</p>
        ) : view === "worker" ? (
          <>
            <p>Todavía nadie te paga con esta billetera.</p>
            <p className="muted small">
              Cuando una empresa abra un pago a tu dirección, vas a ver acá el
              saldo subir cada segundo.
            </p>
          </>
        ) : view === "employer" ? (
          <>
            <p>Todavía no abriste pagos.</p>
            <p className="muted small">
              {balance === 0n && NETWORK === "devnet"
                ? "Tocá «+ Fondear» arriba y después usá «Crear pago»."
                : "Usá «Crear pago»: elegí un trabajador, un monto y una duración."}
            </p>
          </>
        ) : (
          <p>No hay pagos en curso en el protocolo.</p>
        )}
      </div>
    ) : null;

  const cards = visible.map((s) => (
    <StreamCard
      key={s.id}
      stream={s}
      now={now}
      session={session}
      paused={config?.paused ?? false}
      disabled={!!busy}
      nameOf={nameOf}
      meta={meta[s.id]}
      verified={isVerified(s.datum.recipient)}
      role={demo ? role : null}
      run={run}
      note={note}
    />
  ));

  const finishedBlock =
    finished.length > 0 ? (
      <section className="card">
        <div className="card-head">
          <h2>Terminados ({finished.length})</h2>
        </div>
        <div className="finished">
          {finished.map((e) => {
            const c = created.get(e.id);
            const fm = meta[e.id];
            return (
              <div key={e.tx} className="finished-row">
                <span
                  className={`pill ${e.kind === "complete" ? "pill-activo" : "pill-programado"}`}
                >
                  {e.kind === "complete" ? "✓ completado" : "⏹ cancelado"}
                </span>
                <span className="finished-who">
                  <b>
                    {view === "worker"
                      ? (fm?.company ?? nameOf(e.sender))
                      : (fm?.worker ?? nameOf(e.recipient))}
                  </b>
                  {fm?.concept && (
                    <span className="muted"> · {fm.concept}</span>
                  )}
                </span>
                <span className="muted small">
                  {c ? `${formatAda(c.total, 2)} ADA` : ""}
                  {e.kind === "cancel" && view !== "worker" && e.refund > 0n
                    ? ` · volvieron ${formatAda(e.refund, 2)}`
                    : ""}
                </span>
                <span className="muted small">
                  {new Date(e.time).toLocaleString("es-AR", { hour12: false })}
                </span>
              </div>
            );
          })}
        </div>
      </section>
    ) : null;

  const tour = demo && (
    <DemoTour
      history={history}
      demoBook={demoBook}
      role={role}
      balance={balance}
      onRole={setRole}
      onFaucet={faucet}
      onCreate={goCreate}
      busy={!!busy}
    />
  );

  const sideColumn = (
    <>
      {tour}
      {!demo && session && balance === 0n && (
        <FundCard address={session.address} />
      )}
      {!session && (
        <section className="card">
          <div className="card-body">
            <p className="muted">
              {demo && role === "admin"
                ? "No pude leer la clave del admin del devnet. Abrí la app con «npm run dev» (el servidor de desarrollo la lee de off-chain/.env.local) y con el devnet levantado. Mientras tanto ves todo en modo lectura."
                : "Esperando que apruebes la conexión en tu wallet…"}
            </p>
          </div>
        </section>
      )}
      {session && config && view === "employer" && (
        <div id="crear-pago">
          <CreateStream
            session={session}
            config={config}
            balance={balance}
            // Only people you could pay: never yourself or the admin.
            book={book.filter(
              (c) =>
                paymentKeyHash(c.address) !== session.pkh && c.name !== "Admin",
            )}
            disabled={!!busy}
            onFaucet={NETWORK === "devnet" ? faucet : undefined}
            onContacts={setContacts}
            onMeta={setMeta}
            isVerified={isVerified}
            run={run}
            note={note}
          />
        </div>
      )}
      {session && view === "worker" && (
        <section className="card claim-card">
          <div className="card-title">
            <span className="icon-badge">
              <Icon name="coins" />
            </span>
            <h2>Cobrar</h2>
          </div>
          <div className="card-body">
            <small className="muted">Disponible ahora</small>
            <div className="hero-amount">
              {formatAda(m.availableMine, 6)} <span>ADA</span>
            </div>
            <small className="muted">
              {m.mineCount === 0
                ? "Todavía nadie te paga con esta billetera."
                : `Te llegan ${num((m.minePerMs * 3_600_000) / 1e6, 4)} ADA/h de ${m.mineCount} pagos`}
            </small>
            <dl className="feebox">
              <div>
                <dt>Ya cobraste</dt>
                <dd>{formatAda(m.mineClaimed, 2)} ADA</dd>
              </div>
              <div>
                <dt>Todavía no devengado</dt>
                <dd>{formatAda(m.mineCommitted - m.mineFlowed, 2)} ADA</dd>
              </div>
              <div>
                <dt>Total comprometido</dt>
                <dd>{formatAda(m.mineCommitted, 2)} ADA</dd>
              </div>
            </dl>
            <button
              className="btn-primary wide big"
              disabled={!!busy || claimable.length === 0}
              onClick={claimAll}
            >
              {claimable.length > 1
                ? `Cobrar todo (${claimable.length} pagos) →`
                : `Cobrar ${formatAda(m.availableMine, 2)} ADA →`}
            </button>
            <p className="small muted center">
              El contrato paga todo lo disponible hasta ese momento. Antes de
              firmar ves el detalle.
            </p>
            {balance === 0n && (
              <p className="small hint-warn">
                Necesitás unos pocos ADA para el costo de red al cobrar
                {NETWORK === "devnet" ? ": tocá «+ Fondear» arriba." : "."}
              </p>
            )}
          </div>
        </section>
      )}
      {view === "admin" && (
        <Governance
          session={session}
          config={config}
          isAdmin={isAdmin}
          disabled={!!busy}
          run={run}
          note={note}
        />
      )}
    </>
  );

  const titles: Record<Page, [string, string]> = {
    resumen: [`Hola, ${hello}`, helloSub],
    pagos: ["Pagos", "Los pagos en curso y los que ya terminaron."],
    nomina: [
      "Nómina de empleados",
      "Cargá a todo el equipo, con sus días y su valor por día, y pagá el período entero.",
    ],
    personas:
      view === "employer"
        ? [
            "Trabajadores",
            "Tu agenda: a quién le pagás y si certificó su billetera.",
          ]
        : [
            "Tu identidad",
            "Demostrá con una firma que controlás esta billetera.",
          ],
    historial: [
      "Historial",
      "Todo sale de la cadena: depósitos, cobros, cancelaciones.",
    ],
    ayuda: ["Ayuda", "Cómo funciona Caudal y qué estás viendo."],
  };

  return (
    <div className="shell light">
      {review && <ReviewModal req={review} onClose={() => setReview(null)} />}

      {/* ------------------------------------------------------------ sidebar */}
      <aside className="sidenav">
        <a className="logo" href="#top" title="Volver a la portada">
          Caudal
          <svg viewBox="0 0 90 14" aria-hidden="true">
            <path d="M2 8c10-8 20 6 30 0s20-8 30 0 18 4 26-2" />
            <path d="M14 12c8-5 16 3 24-1" />
          </svg>
        </a>
        <div className="mode">
          <small>{demo ? "Billeteras de la demo" : "Qué querés hacer"}</small>
          {demo ? (
            <div className="roles">
              {modes.map((x) => {
                const a = addrOf(x.id);
                return (
                  <button
                    key={x.id}
                    className={`role-card role-${x.id} ${view === x.id ? "on" : ""}`}
                    onClick={() => pickMode(x.id)}
                    title={a ?? x.label}
                  >
                    <span className="role-av">{x.label[0]}</span>
                    <span className="role-txt">
                      <b>{x.label}</b>
                      <small>
                        {ROLE_INFO[x.id].sub}
                        {a ? ` · ${shortAddr(a)}` : ""}
                      </small>
                    </span>
                    {view === x.id && <span className="role-on">en uso</span>}
                  </button>
                );
              })}
              <p className="roles-note">
                Cada una es una billetera distinta. Tocá otra para cambiar de
                persona.
              </p>
            </div>
          ) : (
            <div className="mode-seg">
              {modes.map((x) => (
                <button
                  key={x.id}
                  className={view === x.id ? "on" : ""}
                  onClick={() => pickMode(x.id)}
                >
                  {x.label}
                </button>
              ))}
            </div>
          )}
        </div>
        <nav>
          {nav.map((n) => (
            <button
              key={n.id}
              className={page === n.id ? "on" : ""}
              onClick={() => setPage(n.id)}
            >
              <Icon name={n.icon} /> {n.label}
              {n.id === "historial" && logErrors > 0 && (
                <span className="badge-err" title="Errores en esta visita">
                  {logErrors}
                </span>
              )}
            </button>
          ))}
        </nav>
        <nav className="nav-bottom">
          <button
            className={page === "ayuda" ? "on" : ""}
            onClick={() => setPage("ayuda")}
          >
            <Icon name="help" /> Ayuda
          </button>
        </nav>
      </aside>

      <div className="main">
        {/* ---------------------------------------------------------- top bar */}
        <header className="top">
          <span
            className={`netpill net-${SIM ? "demo" : NETWORK}`}
            title="Las direcciones y los montos en Cardano son públicos"
          >
            <i />{" "}
            {SIM ? (
              <>
                <b>DEMO</b> · simulación local, no publica transacciones
              </>
            ) : (
              <>
                Red de prueba · <b>{NET_LABEL}</b>
              </>
            )}
          </span>
          {config && !SIM && (
            <span className={`chip ${config.paused ? "chip-danger" : ""}`}>
              {config.paused ? "Protocolo en pausa" : "Protocolo activo"}
            </span>
          )}
          {config && SIM && config.paused && (
            <span className="chip chip-danger">Demo en pausa</span>
          )}
          <span
            className="chip"
            title={
              SIM
                ? "Se lee del registro simulado de tu navegador cada 5 segundos"
                : "Se consulta la cadena cada 5 segundos"
            }
          >
            <span
              className={`dot ${syncedAgo !== null && syncedAgo < 12 ? "dot-live" : "dot-warn"}`}
            />
            {syncedAgo === null
              ? "conectando…"
              : SIM
                ? `simulación · hace ${syncedAgo} s`
                : `en vivo · hace ${syncedAgo} s`}
          </span>
          <div className="top-right">
            {!SIM && <span className="built-on">Construido en Cardano</span>}

            {session && NETWORK === "devnet" && (
              <button
                className={balance === 0n ? "btn-primary pulse" : "btn-outline"}
                disabled={!!busy}
                onClick={faucet}
                title="Faucet del devnet: 10.000 ADA de prueba"
              >
                + Fondear
              </button>
            )}
            {session && (
              <div className="walletchip" title={session.address}>
                <Icon name="wallet" size={18} />
                <span>{shortAddr(session.address)}</span>
                <b className={balance === 0n ? "warn" : ""}>
                  {balance === null ? "…" : `${formatAda(balance, 2)} ADA`}
                </b>
              </div>
            )}
            <UserMenu
              initial={hello[0].toUpperCase()}
              color={profile.color}
              profile={profile}
              defaultName={roleName}
              onProfile={
                session
                  ? (pr) => setProfile(saveProfile(session.address, pr))
                  : undefined
              }
              label={demo ? `Billetera demo · ${hello}` : hello}
              address={session?.address}
              balance={balance}
              alerts={browserAlerts}
              onAlerts={toggleBrowserAlerts}
              onReset={
                SIM
                  ? () => {
                      const boss = demoBook.find(
                        (c) => c.name === ROLE_LABEL.employer,
                      )?.address;
                      if (boss) forgetPayroll(boss);
                      resetDemo();
                    }
                  : undefined
              }
              onExit={onExit}
            />
          </div>
        </header>

        <div className="page">
          <div className="hello">
            <div>
              <h1>{titles[page][0]}</h1>
              <p>{titles[page][1]}</p>
              {demo && (
                <p className="using">
                  Estás usando la billetera{" "}
                  <b>{modes.find((x) => x.id === view)?.label}</b>
                  {addrOf(view) ? ` (${shortAddr(addrOf(view)!)})` : ""}. Para
                  ver el otro lado, cambiá de billetera en la barra lateral.
                </p>
              )}
            </div>
            {view === "employer" &&
              (page === "resumen" || page === "pagos") && (
                <button className="btn-primary cta-create" onClick={goCreate}>
                  + Crear pago
                </button>
              )}
          </div>

          {page === "resumen" && (
            <>
              <section className="stats">
                {view === "worker" ? (
                  <>
                    <Stat
                      icon="coins"
                      accent
                      label="Disponible para cobrar"
                      value={`${formatAda(m.availableMine, 2)} ADA`}
                    />
                    <Stat
                      icon="arrow"
                      label="Ya cobrado"
                      value={`${formatAda(acct.received, 2)} ADA`}
                    />
                    <Stat
                      icon="lock"
                      label="Todavía no devengado"
                      value={`${formatAda(m.mineCommitted - m.mineFlowed, 2)} ADA`}
                    />
                    <Stat
                      icon="play"
                      label="Te llega"
                      value={`${num((m.minePerMs * 3_600_000) / 1e6, 2)} ADA/h`}
                    />
                  </>
                ) : view === "employer" ? (
                  <>
                    <Stat
                      icon="lock"
                      label="Bloqueado en contratos"
                      value={`${formatAda(m.payLocked, 2)} ADA`}
                    />
                    <Stat
                      icon="coins"
                      accent
                      label="Disponible para trabajadores"
                      value={`${formatAda(m.payAvailable, 2)} ADA`}
                    />
                    <Stat
                      icon="arrow"
                      label="Pagado"
                      value={`${formatAda(acct.paidToWorkers, 2)} ADA`}
                    />
                    <Stat
                      icon="play"
                      label="Pagos activos"
                      value={String(m.payCount)}
                    />
                  </>
                ) : (
                  <>
                    <Stat
                      icon="lock"
                      label="Bloqueado en el contrato"
                      value={`${formatAda(m.locked, 2)} ADA`}
                    />
                    <Stat
                      icon="coins"
                      accent
                      label="Fluyendo ahora"
                      value={`${num((m.perMs * 3_600_000) / 1e6, 2)} ADA/h`}
                    />
                    <Stat
                      icon="arrow"
                      label="Comisiones cobradas"
                      value={`${formatAda(acct.feesPaid, 2)} ADA`}
                    />
                    <Stat
                      icon="play"
                      label="Pagos activos"
                      value={String(streams.length)}
                    />
                  </>
                )}
              </section>

              {view === "employer" && (
                <section className="card payroll-hint">
                  <div>
                    <b>
                      {payrollSummary && payrollSummary.count > 0
                        ? `Nómina: ${payrollSummary.count} empleado${payrollSummary.count === 1 ? "" : "s"}`
                        : "Nómina de empleados"}
                    </b>
                    <span className="small muted">
                      {payrollSummary && payrollSummary.count > 0
                        ? `${formatAda(payrollSummary.total, 2)} ADA de sueldos por ${payrollSummary.period.toLowerCase()}. Pagás a todo el equipo desde una sola pantalla.`
                        : "Cargá a tu equipo desde un Excel o invitalos con un link, y pagá el período entero."}
                    </span>
                  </div>
                  <button
                    className="btn-primary"
                    onClick={() => setPage("nomina")}
                  >
                    {payrollSummary && payrollSummary.count > 0
                      ? "Pagar la nómina →"
                      : "Armar la nómina →"}
                  </button>
                </section>
              )}

              <div className="resumen">
                <div className="col-main">
                  <section className="card">
                    <div className="card-head">
                      <h2>
                        {view === "worker"
                          ? "Te están pagando"
                          : view === "employer"
                            ? "Pagos en curso"
                            : "Todos los pagos en curso"}
                      </h2>
                      <span className="muted small">{visible.length}</span>
                    </div>
                    <div className="pays">
                      {emptyBlock}
                      {cards}
                    </div>
                  </section>
                  <div className="trust">
                    <Icon name="shield" size={34} />
                    <div>
                      <b>
                        Las reglas del pago las verifica el contrato de Cardano.
                      </b>
                      <span>
                        El monto se bloquea en el contrato y se libera de forma
                        continua según lo acordado. Las direcciones y los montos
                        son públicos en la cadena.
                      </span>
                    </div>
                  </div>
                </div>
                <div className="col-side">{sideColumn}</div>
              </div>
              {view === "worker" && session && (
                <PassportCard
                  events={history}
                  wallet={session.wallet}
                  address={session.address}
                  scriptAddress={session.caudal.scriptAddress}
                  policyId={session.caudal.policyId}
                />
              )}
            </>
          )}

          {page === "pagos" && (
            <div className="stack">
              <section className="card">
                <div className="card-head">
                  <h2>En curso ({visible.length})</h2>
                </div>
                <div className="pays">
                  {emptyBlock}
                  {cards}
                </div>
              </section>
              {finishedBlock}
            </div>
          )}

          {page === "nomina" && session && config && (
            <PayrollPage
              session={session}
              config={config}
              balance={balance}
              book={book}
              demo={SIM}
              company={profile.name || "Tu empresa"}
              isVerified={isVerified}
              onProof={() => setProofs(loadProofs())}
              disabled={!!busy}
              onContacts={setContacts}
              onMeta={setMeta}
              run={run}
              note={note}
              activeFor={(a) => {
                let pkh = "";
                try {
                  pkh = paymentKeyHash(a);
                } catch {
                  return [];
                }
                return streams
                  .filter(
                    (s) =>
                      s.datum.sender === session.address &&
                      paymentKeyHash(s.datum.recipient) === pkh,
                  )
                  .map((s) => (
                    <StreamCard
                      key={s.id}
                      stream={s}
                      now={now}
                      session={session}
                      paused={config?.paused ?? false}
                      disabled={!!busy}
                      nameOf={nameOf}
                      meta={meta[s.id]}
                      verified={isVerified(s.datum.recipient)}
                      role={demo ? role : null}
                      run={run}
                      note={note}
                    />
                  ));
              }}
            />
          )}

          {page === "personas" && session && (
            <div className="stack two">
              {view === "employer" && (
                <People
                  book={book.filter(
                    (c) =>
                      paymentKeyHash(c.address) !== session.pkh &&
                      c.name !== "Admin",
                  )}
                  isVerified={isVerified}
                  onContacts={setContacts}
                />
              )}
              <Identity
                session={session}
                verified={isVerified(session.address)}
                disabled={!!busy}
                run={run}
                note={note}
                onProof={() => setProofs(loadProofs())}
              />
            </div>
          )}

          {page === "historial" && (
            <section className="card hist">
              <div className="tabs">
                <button
                  className={hist === "history" ? "on" : ""}
                  onClick={() => setHist("history")}
                >
                  Movimientos ({history.length})
                </button>
                <button
                  className={hist === "feed" ? "on" : ""}
                  onClick={() => setHist("feed")}
                >
                  Actividad en vivo
                </button>
                <button
                  className={hist === "log" ? "on" : ""}
                  onClick={() => setHist("log")}
                >
                  Log técnico{logErrors > 0 ? ` (${logErrors} errores)` : ""}
                </button>
              </div>
              {hist === "history" && (
                <HistoryPanel
                  events={history}
                  error={historyError}
                  pkh={pkh}
                  nameOf={nameOf}
                  meta={meta}
                  mineDefault={view !== "admin"}
                />
              )}
              {hist === "feed" && (
                <div className="scroll">
                  {feed.length === 0 && (
                    <p className="muted small">
                      Acá aparecen, apenas los ve la cadena, los depósitos, los
                      cobros, las cancelaciones y los cambios del protocolo.
                    </p>
                  )}
                  <ul className="log">
                    {feed.map((l) => (
                      <li key={l.id} className={`ev ev-${l.kind}`}>
                        <span className="ev-icon">{KIND_ICON[l.kind]}</span>
                        <div>
                          <span>{l.text}</span>
                          <small className="muted">
                            {new Date(l.at).toLocaleTimeString("es-AR", {
                              hour12: false,
                            })}
                            {l.tx && (
                              <>
                                {" "}
                                · <code>{l.tx.slice(0, 10)}…</code>
                              </>
                            )}
                          </small>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {hist === "log" && (
                <>
                  {logErrors > 0 && (
                    <p className="small muted">
                      {logErrors} errores en esta visita.{" "}
                      <button
                        className="btn-link"
                        onClick={() => setLogSince(Date.now())}
                      >
                        marcar como vistos
                      </button>
                    </p>
                  )}
                  <LogPanel entries={log} />
                </>
              )}
            </section>
          )}

          {page === "ayuda" && (
            <div className="stack two">
              <div className="stack">
                {tour}
                <section className="card">
                  <div className="card-head">
                    <h2>Cómo funciona</h2>
                  </div>
                  <ol className="howto">
                    <li>
                      <b>La empresa crea un pago.</b> Elige trabajador, monto y
                      duración. El monto queda bloqueado en el contrato.
                    </li>
                    <li>
                      <b>El dinero fluye.</b> Cada segundo, una parte pasa a ser
                      del trabajador según lo acordado.
                    </li>
                    <li>
                      <b>El trabajador cobra cuando quiere.</b> El contrato le
                      paga todo lo disponible hasta ese momento.
                    </li>
                    <li>
                      <b>La empresa puede cancelar.</b> El trabajador recibe lo
                      ganado y el resto vuelve a la empresa.
                    </li>
                  </ol>
                  <p className="small muted">
                    Antes de cada firma ves la dirección completa, el monto, las
                    fechas, la comisión, el depósito reembolsable y el costo de
                    red. Elegir «Pagar», «Cobrar» o «Admin» no da permisos: el
                    contrato verifica la firma de cada operación.
                  </p>
                </section>
              </div>
              <div className="stack">
                <NetworkBanner scriptAddress={session?.caudal.scriptAddress} />
                <section className="card">
                  <div className="card-head">
                    <h2>Protocolo</h2>
                  </div>
                  <dl className="feebox">
                    <div>
                      <dt>Estado</dt>
                      <dd>
                        {config
                          ? config.paused
                            ? "en pausa (solo frena pagos nuevos)"
                            : "activo"
                          : "…"}
                      </dd>
                    </div>
                    <div>
                      <dt>Comisión al crear</dt>
                      <dd>
                        {config ? `${pct(config.feeBps)} (mín. 1 ADA)` : "…"}
                      </dd>
                    </div>
                    <div>
                      <dt>Depósito reembolsable</dt>
                      <dd>{formatAda(BigInt(deployment.minDeposit), 2)} ADA</dd>
                    </div>
                    <div>
                      <dt>Contrato</dt>
                      <dd>
                        <code className="addr">
                          {session?.caudal.scriptAddress ??
                            "conectá una wallet"}
                        </code>
                      </dd>
                    </div>
                  </dl>
                  <p className="small muted">
                    Revisión interna de seguridad, sin auditoría formal externa.
                    Es una red de prueba: no uses fondos reales.
                  </p>
                </section>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ------------------------------------------------- toasts + status */}
      <div className="toasts">
        {busy && <div className="toast toast-busy">⏳ {busy}…</div>}
        {error && (
          <div className="toast toast-err">
            <span>{error}</span>
            <button className="btn-link" onClick={() => setError(null)}>
              cerrar
            </button>
          </div>
        )}
        {toasts.map((t) => (
          <div key={t.id} className={`toast ev-${t.kind}`}>
            <span className="ev-icon">{KIND_ICON[t.kind]}</span> {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Devnet demo, step by step: each step is checked from the chain. */
function DemoTour({
  history,
  demoBook,
  role,
  balance,
  onRole,
  onFaucet,
  onCreate,
  busy,
}: {
  onCreate: () => void;
  history: HistoryEvent[];
  demoBook: Contact[];
  role: DemoRole;
  balance: bigint | null;
  onRole: (r: DemoRole) => void;
  onFaucet: () => void;
  busy: boolean;
}) {
  const [hidden, setHidden] = useState(
    () => localStorage.getItem("caudal.tour.hidden") === "1",
  );
  const pkhOf = (name: string) => {
    const c = demoBook.find((x) => x.name === name);
    return c ? paymentKeyHash(c.address) : "-";
  };
  const emp = pkhOf("Empresa");
  const wrk = pkhOf("Trabajador");
  const opened = history.some(
    (e) =>
      e.kind === "create" &&
      e.tx !== demoSampleTx() &&
      paymentKeyHash(e.sender) === emp &&
      paymentKeyHash(e.recipient) === wrk,
  );
  const claimed = history.some(
    (e) =>
      (e.kind === "claim" || e.kind === "complete") &&
      paymentKeyHash(e.recipient) === wrk,
  );
  const funded = opened || (role === "employer" && (balance ?? 0n) > 0n);
  const switched = claimed || (opened && role === "worker");
  const steps: {
    title: string;
    text: string;
    done: boolean;
    action?: ReactNode;
  }[] = [
    {
      title: "Fondeá la empresa",
      text: "Con la billetera demo Empresa, pedí ADA de prueba.",
      done: funded,
      action:
        role !== "employer" ? (
          <button className="btn-link" onClick={() => onRole("employer")}>
            Ir a Empresa
          </button>
        ) : (
          <button className="btn-link" disabled={busy} onClick={onFaucet}>
            + Fondear
          </button>
        ),
    },
    {
      title: "Abrí un pago",
      text: "Como Empresa, en «Crear pago» elegí Trabajador, poné monto y duración, tocá «Continuar», revisá y firmá.",
      done: opened,
      action: (
        <button className="btn-link" onClick={onCreate}>
          Ir a «Crear pago»
        </button>
      ),
    },
    {
      title: "Cambiá al trabajador",
      text: "Pasá a la billetera demo Trabajador: vas a ver el saldo subir cada segundo.",
      done: switched,
      action: opened && role !== "worker" && (
        <button className="btn-link" onClick={() => onRole("worker")}>
          Ir a Trabajador
        </button>
      ),
    },
    {
      title: "Cobrá",
      text:
        role === "worker" && (balance ?? 0n) === 0n
          ? "Antes, fondeá la billetera del trabajador: necesita un poco de ADA para el costo de red. Después tocá «Cobrar», revisá y firmá."
          : "Tocá «Cobrar», revisá el detalle y firmá. Lo cobrado llega a la billetera del trabajador.",
      done: claimed,
      action: role === "worker" && (balance ?? 0n) === 0n && (
        <button className="btn-link" disabled={busy} onClick={onFaucet}>
          + Fondear
        </button>
      ),
    },
  ];
  const next = steps.findIndex((x) => !x.done);
  if (hidden) {
    return (
      <button
        className="btn-ghost small"
        onClick={() => {
          localStorage.removeItem("caudal.tour.hidden");
          setHidden(false);
        }}
      >
        Mostrar el recorrido guiado
      </button>
    );
  }
  return (
    <section className="panel tour">
      <div className="panel-head">
        <h3>Recorrido de la demo</h3>
        <button
          className="btn-link"
          onClick={() => {
            localStorage.setItem("caudal.tour.hidden", "1");
            setHidden(true);
          }}
        >
          ocultar
        </button>
      </div>
      <ol>
        {steps.map((st, i) => (
          <li
            key={st.title}
            className={st.done ? "done" : i === next ? "on" : ""}
          >
            <b>
              {st.done ? "✓ " : `${i + 1}. `}
              {st.title}
            </b>
            {i === next && (
              <span className="small muted">
                {" "}
                {st.text} {st.action}
              </span>
            )}
          </li>
        ))}
      </ol>
      {next === -1 && (
        <p className="small hint-ok">
          ¡Listo! Hiciste el circuito completo: pagar, fluir y cobrar.
        </p>
      )}
    </section>
  );
}

type Page = "resumen" | "pagos" | "nomina" | "personas" | "historial" | "ayuda";

const ICONS = {
  home: "M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z",
  play: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM10 8.5v7l6-3.5z",
  users:
    "M16 20v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM22 20v-1a4 4 0 0 0-3-3.9M16 4.1a3.5 3.5 0 0 1 0 6.8",
  user: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0",
  clock: "M12 7v5l3 2M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z",
  help: "M9.1 9a3 3 0 0 1 5.8 1c0 2-3 2.5-3 4.5M12 17.5h.01M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z",
  lock: "M5 11h14v10H5zM8 11V7.5a4 4 0 0 1 8 0V11",
  coins:
    "M12 4c4.4 0 8 1.3 8 3s-3.6 3-8 3-8-1.3-8-3 3.6-3 8-3zM4 7v5c0 1.7 3.6 3 8 3s8-1.3 8-3V7M4 12v5c0 1.7 3.6 3 8 3s8-1.3 8-3v-5",
  arrow: "M7 17 17 7M9 7h8v8",
  shield: "M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6z",
  cal: "M4 6h16v14H4zM4 10h16M8 3v4M16 3v4",
  bell: "M6 16v-5a6 6 0 1 1 12 0v5l2 2H4zM10 21a2 2 0 0 0 4 0",
  wallet:
    "M3 7h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM3 7l12-3v3M17 13.5h.01",
  info: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v6M12 7.5h.01",
} as const;
type IconName = keyof typeof ICONS;

function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="icon"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

function Stat(props: {
  icon: IconName;
  label: string;
  value: string;
  accent?: boolean;
}) {
  return (
    <div className={`stat ${props.accent ? "stat-accent" : ""}`}>
      <span className="stat-icon">
        <Icon name={props.icon} size={22} />
      </span>
      <div>
        <small>{props.label}</small>
        <b>{props.value}</b>
      </div>
    </div>
  );
}

/** The employer's address book: who you pay and whether they proved it. */
function People({
  book,
  isVerified,
  onContacts,
}: {
  book: Contact[];
  isVerified: (address: string) => boolean;
  onContacts: (c: Contact[]) => void;
}) {
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const ok = !!name.trim() && isValidAddress(address.trim());
  return (
    <section className="card">
      <div className="card-head">
        <h2>Agenda ({book.length})</h2>
      </div>
      <div className="people">
        {book.length === 0 && (
          <p className="muted small">Todavía no guardaste trabajadores.</p>
        )}
        {book.map((c) => (
          <div key={c.address} className="person">
            <span className="avatar-lg">
              <Icon name="user" />
            </span>
            <div>
              <b>{c.name}</b>
              <small className="muted">{shortAddr(c.address)}</small>
            </div>
            {isVerified(c.address) ? (
              <span className="pill pill-activo">✓ certificó su billetera</span>
            ) : (
              <span
                className="pill"
                title="Pedile que entre a Caudal con su billetera y toque «Certificar mi billetera»"
              >
                sin certificar
              </span>
            )}
            {!["Empresa", "Empleador", "Trabajador", "Admin"].includes(
              c.name,
            ) && (
              <button
                className="btn-link"
                onClick={() => onContacts(removeContact(c.address))}
              >
                quitar
              </button>
            )}
          </div>
        ))}
      </div>
      <h3 className="sub">Agregar trabajador</h3>
      <div className="row">
        <input
          placeholder="Nombre (ej. Marcos)"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <input
          placeholder="Dirección addr_test1…"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          className={
            address && !isValidAddress(address.trim()) ? "invalid" : ""
          }
        />
        <button
          className="btn-primary"
          disabled={!ok}
          onClick={() => {
            onContacts(
              saveContact({ name: name.trim(), address: address.trim() }),
            );
            setName("");
            setAddress("");
          }}
        >
          Guardar
        </button>
      </div>
      <p className="small muted">
        La agenda queda solo en este navegador: en la cadena no hay nombres.
      </p>
    </section>
  );
}

/** Sign-in for the real app on a public test network. */
function EnterPublic({
  wallets,
  onEnter,
}: {
  wallets: ReturnType<typeof availableCip30>;
  onEnter: (a: Access) => void;
}) {
  const has = wallets.length > 0;
  const steps: {
    icon: IconName;
    title: string;
    text: ReactNode;
    link?: [string, string];
  }[] = [
    {
      icon: "wallet",
      title: "Instalá Lace",
      text: "O Eternl. Es una extensión del navegador, no una web.",
      link: ["https://www.lace.io/", "Descargar"],
    },
    {
      icon: "lock",
      title: "Creá tu wallet",
      text: "Anotá las 24 palabras en papel. Nadie te las va a pedir.",
    },
    {
      icon: "shield",
      title: "Elegí Preprod",
      text: (
        <>
          En Lace: <b>Configuración → Red → Preprod</b>.
        </>
      ),
    },
    {
      icon: "arrow",
      title: "Cargá tADA gratis",
      text: "Copiá tu dirección en «Recibir» y pedí ADA de prueba.",
      link: [FAUCET_URL, "Abrir faucet"],
    },
    {
      icon: "play",
      title: "Conectá",
      text: "Recargá esta página y tocá «Conectar Lace».",
    },
  ];
  return (
    <div className="enter-wrap light">
      <main className="enter enter-public">
        <header className="ep-top">
          <a className="logo" href="#top" title="Volver a la portada">
            Caudal
            <svg viewBox="0 0 90 14" aria-hidden="true">
              <path d="M2 8c10-8 20 6 30 0s20-8 30 0 18 4 26-2" />
              <path d="M14 12c8-5 16 3 24-1" />
            </svg>
          </a>
          <span
            className="netpill net-preprod"
            title="Red de prueba pública de Cardano: el ADA no tiene valor"
          >
            <i /> Red de prueba · <b>{NET_LABEL}</b>
          </span>
        </header>

        <div className="ep-hero">
          <div>
            <h1>Conectá tu wallet</h1>
            <p className="lead">
              Sin usuario ni contraseña: tu wallet es tu cuenta. Antes de cada
              firma te mostramos qué hace la operación.
            </p>

            <div className="ep-connect">
              {(
                [
                  ["lace", "Lace", "https://www.lace.io/"],
                  ["eternl", "Eternl", "https://eternl.io/"],
                ] as const
              ).map(([id, label, url]) => {
                const found = wallets.find((w) => w.id.toLowerCase() === id);
                return found ? (
                  <button
                    key={id}
                    className="btn-primary ep-big ep-wallet"
                    onClick={() => onEnter({ kind: "cip30", wallet: found.id })}
                  >
                    <img src={found.icon} alt="" width={22} height={22} />
                    <span>Conectar {label}</span>
                    <span className="ep-found">✓ detectada</span>
                  </button>
                ) : (
                  <a
                    key={id}
                    className="btn-outline ep-big btn-a ep-wallet"
                    href={url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <Icon name="wallet" size={20} />
                    <span>Instalar {label}</span>
                    <span className="ep-missing">no detectada</span>
                  </a>
                );
              })}
              {wallets
                .filter((w) => !["lace", "eternl"].includes(w.id.toLowerCase()))
                .map((w) => (
                  <button
                    key={w.id}
                    className="btn-primary ep-big ep-wallet"
                    onClick={() => onEnter({ kind: "cip30", wallet: w.id })}
                  >
                    <img src={w.icon} alt="" width={22} height={22} />
                    <span>Conectar {w.name}</span>
                    <span className="ep-found">✓ detectada</span>
                  </button>
                ))}
              {!has && (
                <p className="ep-note">
                  Instalá la <b>extensión</b> del navegador (Chrome, Brave o
                  Edge) y recargá. La web de Eternl abierta en una pestaña no se
                  conecta con otras apps.
                </p>
              )}
            </div>

            <ul className="ep-facts">
              <li>
                <Icon name="lock" size={16} /> Tus claves nunca salen de la
                wallet
              </li>
              <li>
                <Icon name="info" size={16} /> Red de prueba: el ADA no tiene
                valor y todo es público
              </li>
            </ul>
          </div>

          <aside className="ep-roles" aria-label="Qué vas a poder hacer">
            <span className="ep-kicker">Al conectar vas a poder</span>
            {(
              [
                ["play", "Pagar", "Abrí pagos que fluyen por segundo."],
                [
                  "arrow",
                  "Cobrar",
                  "Retirá lo que ya ganaste, cuando quieras.",
                ],
                [
                  "shield",
                  "Gobernar",
                  "Solo si tu wallet administra el protocolo.",
                ],
              ] as [IconName, string, string][]
            ).map(([icon, title, text]) => (
              <div key={title} className="ep-role">
                <span className="icon-badge">
                  <Icon name={icon} />
                </span>
                <div>
                  <b>{title}</b>
                  <span className="muted small">{text}</span>
                </div>
              </div>
            ))}
          </aside>
        </div>

        <section className="ep-steps-wrap">
          <div className="ep-steps-head">
            <h2>¿Primera vez con Cardano?</h2>
            <span className="muted">5 pasos · unos 5 minutos</span>
          </div>
          <ol className="ep-steps">
            {steps.map((st, i) => {
              const done = i === 0 && has;
              return (
                <li key={st.title} className={done ? "done" : ""}>
                  <span className="ep-num">{done ? "✓" : i + 1}</span>
                  <span className="ep-icon">
                    <Icon name={st.icon} size={22} />
                  </span>
                  <b>{st.title}</b>
                  <span className="muted small">{st.text}</span>
                  {st.link && !done && (
                    <a
                      className="link small"
                      href={st.link[0]}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {st.link[1]} ↗
                    </a>
                  )}
                </li>
              );
            })}
          </ol>
        </section>

        {DEMO_ON_DEMAND && (
          <section className="ep-demo">
            <div>
              <b>¿Solo querés ver cómo funciona?</b>
              <span className="muted">
                Probá la demo simulada: sin wallet, sin blockchain, en tu
                navegador.
              </span>
            </div>
            <a className="btn-outline ep-big btn-a" href="/?demo#/app">
              Probar la demo
            </a>
          </section>
        )}
      </main>
    </div>
  );
}

/** Sign-in of the simulated demo: same look as EnterPublic, demo wallets first. */
function EnterDemo({ onEnter }: { onEnter: (a: Access) => void }) {
  const roles: [DemoRole, IconName, string, string][] = [
    [
      "employer",
      "play",
      "Empresa",
      "Tiene ADA de prueba y una nómina de 10 empleados. Empezá por acá.",
    ],
    [
      "worker",
      "arrow",
      "Trabajador",
      "Recibe los pagos de la empresa y los cobra cuando quiere.",
    ],
    [
      "admin",
      "shield",
      "Admin",
      "Gobierna el protocolo de la demo: pausa y comisión.",
    ],
  ];
  return (
    <div className="enter-wrap light">
      <main className="enter enter-public">
        <header className="ep-top">
          <a className="logo" href="#top" title="Volver a la portada">
            Caudal
            <svg viewBox="0 0 90 14" aria-hidden="true">
              <path d="M2 8c10-8 20 6 30 0s20-8 30 0 18 4 26-2" />
              <path d="M14 12c8-5 16 3 24-1" />
            </svg>
          </a>
          <span
            className="netpill net-demo"
            title="Simulado en tu navegador: no hay blockchain ni plata real"
          >
            <i /> DEMO · simulado
          </span>
        </header>

        <div className="ep-hero">
          <div>
            <span className="ep-kicker">Demo sin instalar nada</span>
            <h1>Probá Caudal con billeteras demo</h1>
            <p className="lead">
              Todo pasa en tu navegador: el contrato valida cada operación, pero
              nada se publica ni tiene valor. Elegí con quién entrar; después
              podés cambiar de billetera desde la barra lateral.
            </p>
            <div className="ep-connect">
              <button
                className="btn-primary ep-big ep-wallet"
                onClick={() => onEnter({ kind: "demo", role: "employer" })}
              >
                <Icon name="play" size={20} />
                <span>Entrar como Empresa</span>
                <span className="ep-found">recomendado</span>
              </button>
            </div>
            <ul className="ep-facts">
              <li>
                <Icon name="info" size={16} /> Simulación local del contrato:
                no publica transacciones, sin wallet ni plata real
              </li>
              <li>
                <Icon name="lock" size={16} /> Las claves demo son públicas:
                nunca las uses con fondos reales
              </li>
            </ul>
          </div>

          <aside className="ep-roles" aria-label="Billeteras demo">
            <span className="ep-kicker">Billeteras demo</span>
            {roles.map(([role, icon, title, text]) => (
              <button
                key={role}
                className="ep-role ep-role-btn"
                onClick={() => onEnter({ kind: "demo", role })}
              >
                <span className="icon-badge">
                  <Icon name={icon} />
                </span>
                <div>
                  <b>{title}</b>
                  <span className="muted small">{text}</span>
                </div>
                <span className="ep-go" aria-hidden="true">
                  →
                </span>
              </button>
            ))}
          </aside>
        </div>

        <section className="ep-demo">
          <div>
            <b>¿Ya tenés Lace o Eternl en Preprod?</b>
            <span className="muted">
              Usá la app real: pagos de verdad en la red de prueba de Cardano.
            </span>
          </div>
          <a className="btn-outline ep-big btn-a" href="/#/app">
            Ir a la app real
          </a>
        </section>
      </main>
    </div>
  );
}

/** Shown while a real wallet has no test ADA yet. */
function FundCard({ address }: { address: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <section className="panel fund-card">
      <h3>Tu wallet no tiene ADA de prueba</h3>
      <p className="small muted">
        Para abrir o cobrar pagos necesitás tADA (no tiene valor). Pedilo gratis
        en el faucet de Cardano: <b>Preprod Testnet</b> →{" "}
        <b>Receive test ADA</b> → pegá tu dirección → <b>Request funds</b>.
        Llega en un par de minutos; el saldo se actualiza solo.
      </p>
      <div className="row">
        <button
          className="btn-outline"
          onClick={() => {
            void navigator.clipboard?.writeText(address).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            });
          }}
        >
          {copied ? "¡Copiada!" : "Copiar mi dirección"}
        </button>
        <a
          className="btn-primary btn-a"
          href={FAUCET_URL}
          target="_blank"
          rel="noreferrer"
        >
          Abrir el faucet
        </a>
      </div>
    </section>
  );
}

/** The avatar: account details and settings, with «Salir» inside. */
const AVATAR_COLORS = [
  "#0f6e5c",
  "#2563eb",
  "#7c3aed",
  "#db2777",
  "#ea580c",
  "#ca8a04",
  "#475569",
];

function UserMenu(props: {
  initial: string;
  color?: string;
  profile: Profile;
  defaultName: string;
  onProfile?: (p: Profile) => void;
  label: string;
  address?: string;
  balance: bigint | null;
  alerts: boolean;
  onAlerts: () => void;
  onReset?: () => void;
  onExit: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const [color, setColor] = useState<string | undefined>();
  const ref = useRef<HTMLDivElement>(null);
  const startEdit = () => {
    setName(props.profile.name ?? "");
    setColor(props.profile.color);
    setEditing(true);
  };
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) {
        setOpen(false);
        setEditing(false);
      }
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  return (
    <div className="usermenu" ref={ref}>
      <button
        className="avatar"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Tu cuenta"
        style={props.color ? { background: props.color } : undefined}
        onClick={() => {
          setOpen(!open);
          setEditing(false);
        }}
      >
        {props.initial}
      </button>
      {open && (
        <div className="usermenu-pop" role="menu">
          <div className="usermenu-head">
            <b>{props.label}</b>
            {props.address && (
              <code title={props.address}>{shortAddr(props.address)}</code>
            )}
            {props.balance !== null && (
              <span className="muted small">
                Saldo: {formatAda(props.balance, 2)} ADA
              </span>
            )}
          </div>
          {props.onProfile &&
            (editing ? (
              <form
                className="usermenu-edit"
                onSubmit={(e) => {
                  e.preventDefault();
                  props.onProfile!({ name, color });
                  setEditing(false);
                }}
              >
                <label>
                  Nombre que se muestra
                  <input
                    autoFocus
                    value={name}
                    maxLength={40}
                    placeholder={props.defaultName}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                <span className="small muted">Color del avatar</span>
                <div className="swatches">
                  {AVATAR_COLORS.map((c) => (
                    <button
                      type="button"
                      key={c}
                      aria-label={`Color ${c}`}
                      className={(color ?? AVATAR_COLORS[0]) === c ? "on" : ""}
                      style={{ background: c }}
                      onClick={() => setColor(c)}
                    />
                  ))}
                </div>
                <p className="small muted">
                  Se guarda solo en este navegador, no en la cadena.
                </p>
                <div className="row">
                  <button type="submit" className="btn-primary">
                    Guardar
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => setEditing(false)}
                  >
                    Cancelar
                  </button>
                </div>
              </form>
            ) : (
              <button role="menuitem" onClick={startEdit}>
                ⚙ Personalizar perfil
              </button>
            ))}
          {props.address && (
            <button
              role="menuitem"
              onClick={() => {
                void navigator.clipboard
                  ?.writeText(props.address!)
                  .then(() => setCopied(true));
              }}
            >
              {copied ? "✓ Dirección copiada" : "Copiar mi dirección"}
            </button>
          )}
          {props.address && NETWORK === "preprod" && !SIM && (
            <a
              role="menuitem"
              href={`https://preprod.cardanoscan.io/address/${props.address}`}
              target="_blank"
              rel="noreferrer"
            >
              Ver mi wallet en el explorador
            </a>
          )}
          <button role="menuitem" onClick={props.onAlerts}>
            {props.alerts
              ? "🔔 Avisos del navegador: activados"
              : "🔕 Activar avisos del navegador"}
          </button>
          {props.onReset && (
            <button
              role="menuitem"
              onClick={() => {
                if (
                  confirm("¿Reiniciar la demo? Se borran los pagos simulados.")
                )
                  props.onReset!();
              }}
            >
              Reiniciar la demo
            </button>
          )}
          <button role="menuitem" className="danger" onClick={props.onExit}>
            Salir (desconectar)
          </button>
        </div>
      )}
    </div>
  );
}

const UNITS = { min: 60_000, h: 3_600_000, d: DAY_MS } as const;
type Unit = keyof typeof UNITS;

const DURATIONS: { label: string; ms: number }[] = [
  { label: "10 minutos", ms: 10 * 60_000 },
  { label: "1 hora", ms: 3_600_000 },
  { label: "1 día", ms: DAY_MS },
  { label: "7 días", ms: 7 * DAY_MS },
  { label: "30 días", ms: 30 * DAY_MS },
];

function CreateStream({
  session,
  config,
  balance,
  book,
  disabled,
  onFaucet,
  onContacts,
  onMeta,
  isVerified,
  run,
  note,
}: {
  session: Session;
  config: Config;
  balance: bigint | null;
  book: Contact[];
  disabled: boolean;
  onFaucet?: () => void;
  onContacts: (c: Contact[]) => void;
  onMeta: (m: Record<string, StreamMeta>) => void;
  isVerified: (address: string) => boolean;
  run: Runner;
  note: Noter;
}) {
  // Step 1: who. Step 2: how much and for how long. Step 3 is the review
  // window that opens on «Continuar», before the wallet signs.
  // A contact's address, or "other". With an empty agenda, go straight to
  // pasting an address: an empty dropdown left first-time users stuck.
  const [pick, setPick] = useState(book.length === 0 ? "other" : "");
  const [other, setOther] = useState("");
  const [ada, setAda] = useState("100");
  const [dur, setDur] = useState(String(3_600_000));
  const [length, setLength] = useState("2");
  const [unit, setUnit] = useState<Unit>("h");
  const [more, setMore] = useState(false);
  const [workerName, setWorkerName] = useState("");
  const [concept, setConcept] = useState("");
  const [company, setCompany] = useState("");
  const [scheduled, setScheduled] = useState(false);
  const [startAt, setStartAt] = useState("");

  const contact = book.find((c) => c.address === pick);
  const q = pick === "other" ? other.trim() : "";
  const typed = q
    ? book.find((c) => c.name.toLowerCase() === q.toLowerCase())
    : undefined;
  const resolved =
    contact?.address ?? typed?.address ?? (q && isValidAddress(q) ? q : null);
  const isSelf = resolved !== null && paymentKeyHash(resolved) === session.pkh;
  const known = resolved ? book.find((c) => c.address === resolved) : undefined;

  const total = BigInt(
    Math.max(0, Math.round(Number(ada.replace(",", ".")) * 1e6) || 0),
  );
  const durationMs =
    dur === "custom"
      ? Math.max(0, Number(length) || 0) * UNITS[unit]
      : Number(dur);
  const fee = minFee(creationFee(total, config.feeBps));
  const deposit = BigInt(session.deployment.minDeposit);
  const needed = total + fee + deposit + 2n * ADA; // + network fee and change headroom
  const short = balance !== null && balance < needed;
  const perHour =
    durationMs > 0 ? (Number(total) / 1e6 / durationMs) * 3_600_000 : 0;
  const startMs = scheduled && startAt ? new Date(startAt).getTime() : null;
  const badStart =
    scheduled &&
    (startMs === null ||
      Number.isNaN(startMs) ||
      startMs < Date.now() - 60_000);
  const verifiedRecipient = resolved ? isVerified(resolved) : false;
  const name = workerName.trim() || contact?.name || known?.name;

  const problem =
    pick === "other" && q
      ? !resolved
        ? `«${q}» no es una dirección válida ni un contacto de tu agenda.`
        : isSelf
          ? "Ese destinatario sos vos mismo."
          : null
      : null;

  const submit = () =>
    run("Abriendo pago", async (step) => {
      if (!resolved) throw new Error("invalid address");
      step("armando la transacción");
      const start = startMs ?? Date.now();
      const { built, id } = await session.caudal.createStream({
        recipient: resolved,
        total,
        start,
        end: start + durationMs,
      });
      const netFee = feeOf(built);
      step("revisá la operación");
      const ok = await reviewTx({
        title: "Revisá el pago antes de firmar",
        confirm: "Firmar y abrir el pago",
        fee: netFee,
        rows: [
          ["Para", name || "dirección sin nombre"],
          ["Dirección completa", fullAddr(resolved)],
          ["Activo", "ADA"],
          ["Monto que fluye", `${formatAda(total, 2)} ADA`],
          ["Empieza", when(start)],
          ["Termina", when(start + durationMs)],
          ["Ritmo", `${num(perHour, 4)} ADA por hora`],
          [
            `Comisión del protocolo (${pct(config.feeBps)}, mín. 1 ADA)`,
            `${formatAda(fee, 2)} ADA${effectiveFeeNote(fee, total, config.feeBps)}`,
          ],
          [
            "Depósito reembolsable",
            `${formatAda(deposit, 2)} ADA (vuelve cuando el pago se cierra)`,
          ],
          [
            "Sale de tu billetera en total",
            <b key="t">
              {netFee === null
                ? `${formatAda(total + fee + deposit, 2)} ADA + costo de red`
                : `${formatAda(total + fee + deposit + netFee, 2)} ADA`}
            </b>,
          ],
        ],
        note: "El trabajador va a poder cobrar lo ganado en cualquier momento. Vos podés cancelar: le pagás lo ganado hasta ese momento y te vuelve el resto.",
      });
      if (!ok) return;
      step("firmando en tu wallet");
      const tx = await signAndSubmit(built);
      // Details stay off-chain (no personal data in the datum).
      onMeta(
        saveStreamMeta(id, {
          worker: name || undefined,
          concept: concept.trim() || undefined,
          company: company.trim() || undefined,
        }),
      );
      if (workerName.trim() && !book.some((c) => c.address === resolved)) {
        onContacts(saveContact({ name: workerName.trim(), address: resolved }));
      }
      step("esperando confirmación en la cadena");
      await waitForTx(session.provider, tx);
      note(
        "mine",
        `Abriste un pago de ${formatAda(total, 2)} ADA para ${name ?? shortAddr(resolved)}${concept.trim() ? ` (${concept.trim()})` : ""}`,
        tx,
      );
    });

  return (
    <section className="card create">
      <div className="card-title">
        <span className="icon-badge">
          <Icon name="play" />
        </span>
        <h2>Crear pago</h2>
      </div>
      <div className="card-body">
        <label>
          Trabajador
          <select value={pick} onChange={(e) => setPick(e.target.value)}>
            {book.length > 0 && (
              <option value="">Seleccioná un trabajador</option>
            )}
            {book.map((c) => (
              <option key={c.address} value={c.address}>
                {c.name} · {shortAddr(c.address)}
              </option>
            ))}
            <option value="other">+ Agregar trabajador nuevo…</option>
          </select>
        </label>
        {pick === "other" && (
          <>
            <input
              value={other}
              onChange={(e) => setOther(e.target.value)}
              placeholder="Pegá su dirección: addr_test1…"
              className={problem ? "invalid" : resolved ? "valid" : ""}
            />
            <input
              value={workerName}
              onChange={(e) => setWorkerName(e.target.value)}
              placeholder="Su nombre, para guardarlo en tu agenda (opcional)"
            />
            {!q && (
              <p className="small muted">
                Pedile a la persona su dirección de Cardano Preprod (en Lace:
                «Recibir» → copiar). ¿Querés probar solo? En Lace creá una
                segunda cuenta y usá su dirección: no podés pagarte a la misma.
              </p>
            )}
          </>
        )}
        {problem ? (
          <p className="hint-err small">{problem}</p>
        ) : resolved ? (
          <p className="hint-ok small">
            {shortAddr(resolved)} ·{" "}
            {verifiedRecipient ? (
              <span className="verified">✓ certificó su billetera</span>
            ) : (
              <span className="muted">sin certificar</span>
            )}
          </p>
        ) : null}

        <label>
          Monto
          <div className="suffix">
            <input
              value={ada}
              onChange={(e) => setAda(e.target.value)}
              inputMode="decimal"
            />
            <span>ADA</span>
          </div>
        </label>
        <label>
          Duración
          <select value={dur} onChange={(e) => setDur(e.target.value)}>
            {DURATIONS.map((x) => (
              <option key={x.ms} value={String(x.ms)}>
                {x.label}
              </option>
            ))}
            <option value="custom">Personalizada…</option>
          </select>
        </label>
        {dur === "custom" && (
          <div className="row nowrap">
            <input
              value={length}
              onChange={(e) => setLength(e.target.value)}
              inputMode="numeric"
            />
            <select
              value={unit}
              onChange={(e) => setUnit(e.target.value as Unit)}
            >
              <option value="min">minutos</option>
              <option value="h">horas</option>
              <option value="d">días</option>
            </select>
          </div>
        )}

        <button className="btn-link more" onClick={() => setMore((x) => !x)}>
          {more ? "− Menos opciones" : "+ Concepto, empresa o fecha de inicio"}
        </button>
        {more && (
          <>
            <input
              value={concept}
              onChange={(e) => setConcept(e.target.value)}
              placeholder="Puesto o concepto (ej. Desarrollo frontend)"
            />
            <input
              value={company}
              onChange={(e) => setCompany(e.target.value)}
              placeholder="Empresa (opcional)"
            />
            <div className="row nowrap">
              <label className="check">
                <input
                  type="checkbox"
                  checked={scheduled}
                  onChange={(e) => setScheduled(e.target.checked)}
                />
                Programar inicio
              </label>
              {scheduled && (
                <input
                  type="datetime-local"
                  value={startAt}
                  onChange={(e) => setStartAt(e.target.value)}
                  className={badStart ? "invalid" : ""}
                />
              )}
            </div>
            <p className="small muted">
              Estos datos quedan solo en tu navegador, no en la cadena.
            </p>
          </>
        )}

        <dl className="feebox">
          <div>
            <dt>
              <Icon name="play" size={16} /> Ritmo
            </dt>
            <dd>{num(perHour, 4)} ADA/h</dd>
          </div>
          <div>
            <dt>
              <Icon name="info" size={16} /> Comisión ({pct(config.feeBps)},
              mín. 1 ADA)
            </dt>
            <dd>
              {formatAda(fee, 2)} ADA
              {total > 0n && (
                <small className="muted">
                  {effectiveFeeNote(fee, total, config.feeBps)}
                </small>
              )}
            </dd>
          </div>
          <div>
            <dt>
              <Icon name="shield" size={16} /> Depósito reembolsable
            </dt>
            <dd>{formatAda(deposit, 2)} ADA</dd>
          </div>
          <div className="total">
            <dt>Sale de tu billetera</dt>
            <dd>≈ {formatAda(total + fee + deposit, 2)} ADA</dd>
          </div>
        </dl>

        {short && (
          <div className="hint-warn small">
            No te alcanza: tenés {formatAda(balance ?? 0n, 2)} ADA y necesitás ≈{" "}
            {formatAda(needed, 2)}.
            {onFaucet && (
              <button className="btn-link" onClick={onFaucet}>
                Fondear ahora
              </button>
            )}
          </div>
        )}

        <button
          className="btn-primary wide big"
          disabled={
            disabled ||
            config.paused ||
            !resolved ||
            isSelf ||
            total <= 0n ||
            durationMs <= 0 ||
            short ||
            badStart
          }
          onClick={submit}
        >
          {config.paused
            ? "Protocolo en pausa: no se abren pagos nuevos"
            : "Continuar →"}
        </button>
        <p className="small muted center">
          Antes de firmar vas a ver el detalle completo.
        </p>
      </div>
    </section>
  );
}

function StreamCard({
  stream,
  now,
  session,
  paused,
  disabled,
  nameOf,
  meta,
  verified,
  role,
  run,
  note,
}: {
  stream: Stream;
  now: number;
  session: Session | null;
  paused: boolean;
  disabled: boolean;
  nameOf: (address: string) => string;
  meta?: StreamMeta;
  verified: boolean;
  role: DemoRole | null;
  run: Runner;
  note: Noter;
}) {
  const d = stream.datum;
  const flowed = accrued(d.total, d.start, d.end, now);
  const available = flowed - d.withdrawn;
  const pct = Number((flowed * 10_000n) / d.total) / 100;
  const claimedPct = Number((d.withdrawn * 10_000n) / d.total) / 100;
  // Without a wallet (admin before importing its key) the card is read-only.
  const pkh = session?.pkh ?? "";
  const isRecipient = !!pkh && paymentKeyHash(d.recipient) === pkh;
  const isSender = !!pkh && paymentKeyHash(d.sender) === pkh;
  const done = now >= d.end;
  const status = done ? "terminado" : now < d.start ? "programado" : "activo";
  const perHour = (Number(d.total) / 1e6 / (d.end - d.start)) * 3_600_000;
  const [open, setOpen] = useState(false);

  const claim = () =>
    run("Cobrando", async (step) => {
      if (!session) return;
      step("armando la transacción");
      const { built, amount } = await session.caudal.claim(stream);
      const final = amount + d.withdrawn === d.total;
      const netFee = feeOf(built);
      step("revisá la operación");
      const ok = await reviewTx({
        title: final ? "Revisá tu último cobro" : "Revisá tu cobro",
        confirm: `Firmar y cobrar ${formatAda(amount, 2)} ADA`,
        fee: netFee,
        rows: [
          ["De", meta?.company ?? nameOf(d.sender)],
          [
            "Disponible que cobrás ahora",
            <b key="a">{formatAda(amount, 6)} ADA</b>,
          ],
          ["Ya cobrado antes", `${formatAda(d.withdrawn, 2)} ADA`],
          [
            "Todavía no devengado",
            `${formatAda(d.total - d.withdrawn - amount, 2)} ADA`,
          ],
          [
            "Llega a tu billetera (menos el costo de red)",
            netFee === null
              ? `${formatAda(amount, 4)} ADA menos el costo de red`
              : `≈ ${formatAda(amount - netFee, 4)} ADA`,
          ],
        ],
        note: final
          ? "Es el último cobro: el pago se cierra y el depósito vuelve a la empresa."
          : "El contrato paga todo lo disponible hasta este momento; el resto sigue fluyendo.",
      });
      if (!ok) return;
      if (final) closedByMe.add(stream.id);
      step("firmando en tu wallet");
      const tx = await signAndSubmit(built);
      step("esperando confirmación en la cadena");
      await waitForTx(session.provider, tx);
      note(
        "mine",
        final
          ? `Cobraste los últimos ${formatAda(amount, 2)} ADA: pago completado y cerrado. El depósito volvió a ${nameOf(d.sender)}`
          : `Cobraste ${formatAda(amount, 2)} ADA de ${nameOf(d.sender)}`,
        tx,
      );
    });

  const cancel = () =>
    run("Cancelando", async (step) => {
      if (!session) return;
      step("armando la transacción");
      const { built, toRecipient } = await session.caudal.cancel(stream);
      const back = d.total - d.withdrawn - toRecipient + d.deposit;
      step("revisá la operación");
      const ok = await reviewTx({
        title: "Revisá la cancelación",
        confirm: "Firmar y cancelar el pago",
        danger: true,
        fee: feeOf(built),
        rows: [
          ["Trabajador", meta?.worker ?? nameOf(d.recipient)],
          ["Dirección del trabajador", fullAddr(d.recipient)],
          [
            "Recibe lo ganado hasta ahora",
            <b key="r">{formatAda(toRecipient, 4)} ADA</b>,
          ],
          [
            "Vuelve a vos",
            `${formatAda(back, 2)} ADA (incluye ${formatAda(d.deposit, 2)} de depósito)`,
          ],
        ],
        note: `Se paga lo ganado hasta que confirme la red (máx. ${TX_TTL_MS / 60_000} min), así que el trabajador puede recibir un poco más. No se puede deshacer.`,
      });
      if (!ok) return;
      closedByMe.add(stream.id);
      step("firmando en tu wallet");
      const tx = await signAndSubmit(built);
      step("esperando confirmación en la cadena");
      await waitForTx(session.provider, tx);
      note(
        "mine",
        `Cancelaste el pago: ${formatAda(toRecipient, 2)} ADA a ${nameOf(d.recipient)}, el resto volvió a vos`,
        tx,
      );
    });

  const title = isRecipient
    ? (meta?.company ?? nameOf(d.sender))
    : (meta?.worker ?? nameOf(d.recipient));
  const subtitle =
    meta?.concept ??
    (isRecipient
      ? "te paga"
      : isSender
        ? "trabajador"
        : `pagado por ${meta?.company ?? nameOf(d.sender)}`);
  const pivot = now < d.start ? d.start : d.end;
  const pivotDate = new Date(pivot);
  const sameDay = pivotDate.toDateString() === new Date(now).toDateString();
  const day = pivotDate.toLocaleDateString("es-AR", {
    day: "numeric",
    month: "short",
  });
  const endLabel = done
    ? "Terminó"
    : now < d.start
      ? sameDay
        ? "Empieza hoy"
        : `Empieza el ${day}`
      : sameDay
        ? "Finaliza hoy"
        : `Finaliza el ${day}`;
  const endTime = pivotDate.toLocaleTimeString("es-AR", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  });

  return (
    <article className={`pay ${isRecipient ? "pay-mine" : ""}`}>
      <div className="pay-main">
        <span className="avatar-lg">
          <Icon name="user" size={24} />
        </span>
        <div className="pay-who">
          <b>
            {title}
            {verified && (
              <span
                className="verified"
                title="El trabajador firmó con su billetera que la controla"
              >
                {" "}
                ✓
              </span>
            )}
          </b>
          <small className="muted">{subtitle}</small>
        </div>
        <div className="pay-avail">
          <small>Disponible para cobrar</small>
          <strong>{formatAda(available, 2)} ADA</strong>
        </div>
        <div className="pay-end" title={timeLeft(d.end - now)}>
          <Icon name="cal" size={22} />
          <div>
            <small>{endLabel}</small>
            <b>{endTime}</b>
          </div>
        </div>
      </div>
      <div className="bar">
        <div className="bar-fill" style={{ width: `${Math.min(100, pct)}%` }} />
        <div
          className="bar-claimed"
          style={{ width: `${Math.min(100, claimedPct)}%` }}
        />
      </div>
      <div className="split small">
        <span>
          <i className="sw sw-avail" /> Disponible{" "}
          <b>{formatAda(available, 2)}</b>
        </span>
        <span>
          <i className="sw sw-claimed" /> Ya cobrado{" "}
          <b>{formatAda(d.withdrawn, 2)}</b>
        </span>
        <span>
          <i className="sw sw-future" /> Sin devengar{" "}
          <b>{formatAda(d.total - flowed, 2)}</b>
        </span>
        <span className="muted">de {formatAda(d.total, 2)} ADA</span>
      </div>
      <div className="pay-foot">
        <button className="btn-outline" onClick={() => setOpen((o) => !o)}>
          {open ? "Ocultar detalles" : "Ver detalles"}
        </button>
        {isSender && (
          <button
            className="btn-text"
            disabled={disabled}
            onClick={cancel}
            title="Paga lo ganado al trabajador y te devuelve el resto. Antes de firmar ves el detalle."
          >
            Cancelar pago
          </button>
        )}
        <span className="grow" />
        {!isSender && !isRecipient && (
          <small
            className="muted"
            title="Solo el trabajador puede cobrar y solo quien abrió el pago puede cancelarlo: lo exige el contrato con la firma de su billetera."
          >
            {role === "employer"
              ? "Lo abrió otra billetera"
              : role === "worker"
                ? "Cobra solo la billetera del trabajador"
                : "Solo lectura"}
          </small>
        )}
        {isSender && !isRecipient && available > 0n && (
          <small className="muted">cobra el trabajador</small>
        )}
        <span className={`pill pill-${status}`}>{status}</span>
        {isRecipient && (
          <button
            className="btn-primary"
            disabled={disabled || available <= 0n}
            onClick={claim}
            title={
              paused
                ? "El protocolo está en pausa, pero lo ganado siempre se puede cobrar"
                : ""
            }
          >
            Cobrar {formatAda(available, 2)} ADA
          </button>
        )}
      </div>
      {open && (
        <dl className="feebox pay-details">
          <div>
            <dt>Ritmo</dt>
            <dd>{num(perHour, 4)} ADA/h</dd>
          </div>
          <div>
            <dt>Empieza / termina</dt>
            <dd>
              {when(d.start)} → {when(d.end)}
            </dd>
          </div>
          <div>
            <dt>Queda</dt>
            <dd>{done ? "nada: ya fluyó todo" : timeLeft(d.end - now)}</dd>
          </div>
          <div>
            <dt>Trabajador</dt>
            <dd>{fullAddr(d.recipient)}</dd>
          </div>
          <div>
            <dt>Empresa</dt>
            <dd>{fullAddr(d.sender)}</dd>
          </div>
          <div>
            <dt>Depósito reembolsable</dt>
            <dd>{formatAda(d.deposit, 2)} ADA</dd>
          </div>
          <div>
            <dt>ID del pago</dt>
            <dd>
              <code className="addr">{stream.id}</code>
            </dd>
          </div>
        </dl>
      )}
    </article>
  );
}

function Identity({
  session,
  verified,
  disabled,
  run,
  note,
  onProof,
}: {
  session: Session;
  verified: boolean;
  disabled: boolean;
  run: Runner;
  note: Noter;
  onProof: () => void;
}) {
  const certify = () =>
    run("Certificando", async (step) => {
      step("firmá el mensaje en tu billetera");
      await signProof(session.wallet, session.address);
      onProof();
      note(
        "mine",
        "Certificaste tu billetera: firmaste que la controlás (CIP-30 signData)",
      );
    });

  return (
    <section className="panel">
      <div className="panel-head">
        <h3>Identidad</h3>
        <span className={`pill ${verified ? "pill-activo" : ""}`}>
          {verified ? "✓ certificada" : "sin certificar"}
        </span>
      </div>
      <p className="small muted">
        En Caudal la identidad es la billetera: solo quien firma con la clave
        del trabajador puede cobrar, y el contrato lo exige. Para que el
        empleador sepa que la dirección es tuya, firmá un mensaje (sin costo y
        sin publicar nada).
      </p>
      <button className="btn-ghost wide" disabled={disabled} onClick={certify}>
        {verified ? "Volver a firmar" : "Certificar mi billetera"}
      </button>
    </section>
  );
}

function Governance({
  session,
  config,
  isAdmin,
  disabled,
  run,
  note,
}: {
  session: Session | null;
  config: Config | null;
  isAdmin: boolean;
  disabled: boolean;
  run: Runner;
  note: Noter;
}) {
  const [fee, setFee] = useState("");

  const change = (target: { paused: boolean; feeBps: number }, label: string) =>
    run(label, async (step) => {
      if (!session || !config) return;
      let applyAfter: number;
      const p = config.pending;
      if (p && p.paused === target.paused && p.feeBps === target.feeBps) {
        applyAfter = p.applyAfter;
      } else {
        step("proponiendo el cambio");
        const proposal = await session.settings.proposeConfig(target);
        const tx = await signAndSubmit(proposal.built);
        await waitForTx(session.provider, tx);
        applyAfter = proposal.applyAfter;
      }
      if (applyAfter - Date.now() > 5 * 60_000) {
        // A real time-lock (e.g. 24 h): announce now, apply later.
        note(
          "mine",
          `Cambio anunciado (pausa=${target.paused}, fee=${target.feeBps} bps). Se puede aplicar desde ${new Date(applyAfter).toLocaleString("es-AR", { hour12: false })}`,
        );
        return;
      }
      step(
        `time-lock hasta las ${new Date(applyAfter).toLocaleTimeString("es-AR", { hour12: false })}`,
      );
      await waitUntilChain(session.provider, applyAfter);
      step("aplicando");
      const apply = await session.settings.apply();
      const tx = await signAndSubmit(apply);
      await waitForTx(session.provider, tx);
      note(
        "mine",
        `Aplicaste: pausa=${target.paused}, fee=${target.feeBps} bps`,
        tx,
      );
    });

  return (
    <section className="panel">
      <div className="panel-head">
        <h3>Gobernanza</h3>
        {config && (
          <span
            className={`pill ${config.paused ? "pill-en-pausa" : "pill-activo"}`}
          >
            {config.paused ? "en pausa" : "activo"}
          </span>
        )}
      </div>
      {config?.pending && (
        <div className="hint-warn small">
          Cambio anunciado: pausa={config.pending.paused ? "sí" : "no"}, fee=
          {config.pending.feeBps} bps. Aplicable desde{" "}
          {new Date(config.pending.applyAfter).toLocaleString("es-AR", {
            hour12: false,
          })}
          .
          {isAdmin && Date.now() >= config.pending.applyAfter && (
            <button
              className="btn-link"
              disabled={disabled}
              onClick={() =>
                change(
                  {
                    paused: config.pending!.paused,
                    feeBps: config.pending!.feeBps,
                  },
                  "Aplicando cambio",
                )
              }
            >
              Aplicar ahora
            </button>
          )}
        </div>
      )}
      {config && isAdmin ? (
        <>
          <div className="row">
            {config.paused ? (
              <button
                className="btn-primary"
                disabled={disabled}
                onClick={() =>
                  change({ paused: false, feeBps: config.feeBps }, "Reanudando")
                }
              >
                ▶ Reanudar
              </button>
            ) : (
              <button
                className="btn-danger"
                disabled={disabled}
                onClick={() =>
                  change({ paused: true, feeBps: config.feeBps }, "Pausando")
                }
              >
                ❚❚ Pausar
              </button>
            )}
            <input
              placeholder="fee bps"
              value={fee}
              onChange={(e) => setFee(e.target.value)}
              inputMode="numeric"
              className="narrow"
            />
            <button
              className="btn-ghost"
              disabled={
                disabled ||
                !/^\d+$/.test(fee) ||
                Number(fee) > (session?.deployment.maxFeeBps ?? 0)
              }
              onClick={() =>
                change(
                  { paused: config.paused, feeBps: Number(fee) },
                  "Cambiando fee",
                )
              }
              title={`Máximo ${session?.deployment.maxFeeBps} bps (tope del contrato)`}
            >
              Fijar
            </button>
          </div>
          <p className="small muted">
            Todo cambio se anuncia primero y se aplica después del time-lock de
            Settings (contracts-library). La pausa solo frena streams nuevos:
            cobrar y cancelar siguen funcionando.
          </p>
        </>
      ) : (
        <p className="small muted">
          Pausa y comisión las controla la clave admin, siempre con aviso previo
          (time-lock). La pausa solo frena streams nuevos: lo ganado siempre se
          puede cobrar. La comisión nunca puede superar el tope fijado en el
          contrato.
        </p>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ history

const KIND_LABEL: Record<HistoryKind, string> = {
  create: "Depósito",
  claim: "Cobro",
  complete: "Completado",
  cancel: "Cancelado",
};

function mainAmount(e: HistoryEvent): bigint {
  return e.kind === "create" ? e.total : e.toRecipient;
}

function detail(e: HistoryEvent): string {
  switch (e.kind) {
    case "create":
      return `comisión ${formatAda(e.fee, 2)} · depósito ${formatAda(e.deposit, 2)}`;
    case "claim":
      return "al trabajador";
    case "complete":
      return `al trabajador · depósito ${formatAda(e.deposit, 2)} devuelto`;
    case "cancel":
      return `al trabajador · ${formatAda(e.refund, 2)} + depósito ${formatAda(e.deposit, 2)} devueltos`;
  }
}

function HistoryPanel({
  events,
  error,
  pkh,
  nameOf,
  meta,
  mineDefault,
}: {
  events: HistoryEvent[];
  error: string | null;
  pkh: string;
  nameOf: (a: string) => string;
  meta: Record<string, StreamMeta>;
  mineDefault: boolean;
}) {
  const [kind, setKind] = useState<HistoryKind | "all">("all");
  // Employer and worker see only their own movements; the admin sees all.
  const mine = mineDefault;
  const [q, setQ] = useState("");
  const rows = events
    .filter((e) => kind === "all" || e.kind === kind)
    .filter(
      (e) =>
        !mine ||
        paymentKeyHash(e.sender) === pkh ||
        paymentKeyHash(e.recipient) === pkh,
    )
    .filter((e) => {
      if (!q.trim()) return true;
      const hay = [
        nameOf(e.sender),
        nameOf(e.recipient),
        meta[e.id]?.worker,
        meta[e.id]?.concept,
        e.tx,
        e.id,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q.trim().toLowerCase());
    })
    .slice()
    .reverse();

  const exportCsv = () => {
    const head = [
      "fecha",
      "tipo",
      "stream",
      "de",
      "para",
      "monto_ada",
      "comision_ada",
      "deposito_ada",
      "devuelto_ada",
      "tx",
    ];
    const lines = rows.map((e) =>
      [
        new Date(e.time).toISOString(),
        KIND_LABEL[e.kind],
        e.id,
        e.sender,
        e.recipient,
        formatAda(mainAmount(e), 6).replace(",", "."),
        formatAda(e.fee, 6).replace(",", "."),
        formatAda(e.deposit, 6).replace(",", "."),
        formatAda(e.refund, 6).replace(",", "."),
        e.tx,
      ]
        .map((v) => csvCell(String(v)))
        .join(","),
    );
    download(
      `caudal-historial-${new Date().toISOString().slice(0, 10)}.csv`,
      [head.join(","), ...lines].join("\n"),
    );
  };

  return (
    <>
      <p className="small muted history-scope">
        {mine
          ? "Ves solo los movimientos de tu billetera. Ojo: la cadena es pública, así que cualquiera puede consultar estas transacciones en un explorador."
          : "Vista de admin: todos los movimientos del protocolo."}
      </p>
      <div className="panel-head filters">
        <select
          value={kind}
          onChange={(e) => setKind(e.target.value as HistoryKind | "all")}
        >
          <option value="all">Todo</option>
          <option value="create">Depósitos</option>
          <option value="claim">Cobros</option>
          <option value="complete">Completados</option>
          <option value="cancel">Cancelados</option>
        </select>
        <input
          placeholder="buscar nombre, stream o tx"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <button
          className="btn-ghost"
          disabled={rows.length === 0}
          onClick={exportCsv}
        >
          CSV
        </button>
      </div>
      {error && (
        <p className="hint-err small">No pude leer el historial: {error}</p>
      )}
      <div className="scroll">
        {rows.length === 0 ? (
          <p className="muted small">
            Sin movimientos{mine ? " tuyos" : ""} todavía. El historial se arma
            leyendo la cadena: incluye todo lo que pasó en el contrato, aunque
            no tuvieras la página abierta.
          </p>
        ) : (
          <table className="history">
            <thead>
              <tr>
                <th>Fecha</th>
                <th>Tipo</th>
                <th>De → Para</th>
                <th className="num">Monto</th>
                <th>Detalle</th>
                <th>Tx</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e) => (
                <tr key={`${e.tx}-${e.id}`}>
                  <td className="muted">
                    {new Date(e.time).toLocaleString("es-AR", {
                      hour12: false,
                    })}
                  </td>
                  <td>
                    <span className={`pill pill-${e.kind}`}>
                      {KIND_LABEL[e.kind]}
                    </span>
                  </td>
                  <td>
                    {nameOf(e.sender)} →{" "}
                    {meta[e.id]?.worker ?? nameOf(e.recipient)}
                    <small className="muted"> #{e.id.slice(0, 6)}</small>
                  </td>
                  <td className="num">{formatAda(mainAmount(e), 2)} ADA</td>
                  <td className="muted">{detail(e)}</td>
                  <td>
                    <code title={e.tx}>{e.tx.slice(0, 8)}…</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------- log

const LEVEL_LABEL: Record<LogLevel, string> = {
  event: "cadena",
  action: "acción",
  ok: "hecho",
  error: "error",
};

function LogPanel({ entries }: { entries: LogEntry[] }) {
  const [onlyErrors, setOnlyErrors] = useState(false);
  const rows = onlyErrors
    ? entries.filter((e) => e.level === "error")
    : entries;
  const exportLog = () =>
    download(
      `caudal-log-${new Date().toISOString().slice(0, 10)}.csv`,
      [
        "fecha,tipo,detalle,tx",
        ...entries.map((e) =>
          [
            new Date(e.at).toISOString(),
            LEVEL_LABEL[e.level],
            e.text,
            e.tx ?? "",
          ]
            .map(csvCell)
            .join(","),
        ),
      ].join("\n"),
    );
  const clear = () => {
    localStorage.removeItem(LOG_KEY);
    logListeners.forEach((f) => f([]));
  };
  return (
    <>
      <div className="panel-head filters">
        <label className="check">
          <input
            type="checkbox"
            checked={onlyErrors}
            onChange={(e) => setOnlyErrors(e.target.checked)}
          />{" "}
          solo errores
        </label>
        <button
          className="btn-ghost"
          disabled={entries.length === 0}
          onClick={exportLog}
        >
          Exportar
        </button>
        <button
          className="btn-link"
          disabled={entries.length === 0}
          onClick={clear}
        >
          Borrar
        </button>
      </div>
      <div className="scroll">
        {rows.length === 0 && (
          <p className="muted small">
            Nada registrado{onlyErrors ? ": sin errores" : ""}.
          </p>
        )}
        <ul className="applog">
          {rows.map((e, i) => (
            <li key={`${e.at}-${i}`} className={`lv-${e.level}`}>
              <small className="muted">
                {new Date(e.at).toLocaleTimeString("es-AR", { hour12: false })}{" "}
                · {LEVEL_LABEL[e.level]}
              </small>
              <span>{e.text}</span>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}
