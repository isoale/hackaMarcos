import {
  Component,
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
import {
  availableCip30,
  cip30Wallet,
  type Contact,
  createProvider,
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
  NETWORK,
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
import { Landing } from "./Landing";

// One-screen protocol dashboard. Every number is read from the chain (the
// stream UTxOs, their datums and the Settings UTxO); nothing is simulated.
// Deposits, claims, closures and governance changes are detected by diffing
// the chain state on each refresh, and announced as toasts + activity feed
// (+ an optional browser notification while the tab is in the background).

type Config = {
  paused: boolean;
  feeBps: number;
  pending: { paused: boolean; feeBps: number; applyAfter: number } | null;
};

const ROLE_LABEL: Record<DemoRole, string> = {
  employer: "Empleador",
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

  if (!deployment || !provider) return <Setup missingProvider={!provider} />;
  if (!route.startsWith("#/app"))
    return <Landing provider={provider} deployment={deployment} />;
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
    text: "Pegás la clave de off-chain/.env.local (queda solo en memoria).",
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
  return (
    <div className="enter-wrap">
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
                " Ojo: las wallets de navegador no se conectan a un devnet local; para probar acá usá las billeteras demo."}
            </p>
          </section>

          {NETWORK === "devnet" && (
            <section className="panel enter-panel enter-demo">
              <h3>
                🧪 Billeteras demo{" "}
                <span className="chip chip-warn">solo devnet</span>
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
    <span className={`netbadge net-${NETWORK}`}>{NETWORK.toUpperCase()}</span>
  );
}

/** What network this is, what that means, and that the chain is public. */
function NetworkBanner({ scriptAddress }: { scriptAddress?: string }) {
  return (
    <div className={`netbanner net-${NETWORK}`}>
      <NetBadge />
      <span>
        {NETWORK === "devnet"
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
  fee: bigint;
  note?: string;
  confirm: string;
  danger?: boolean;
};
let openReview:
  ((r: ReviewReq & { resolve: (ok: boolean) => void }) => void) | null = null;

/** Ask the user to review a built transaction. Resolves true to sign. */
function reviewTx(r: ReviewReq): Promise<boolean> {
  return new Promise((resolve) =>
    openReview ? openReview({ ...r, resolve }) : resolve(true),
  );
}

function feeOf(built: unknown): bigint {
  try {
    return BigInt(String((built as { fee?: unknown }).fee ?? 0));
  } catch {
    return 0n;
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
          Revisá antes de firmar. Después tu wallet te va a pedir la firma.
        </p>
        <dl className="facts review">
          {req.rows.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
          <div>
            <dt>Costo de red (lo cobra Cardano)</dt>
            <dd>{formatAda(req.fee, 6)} ADA</dd>
          </div>
        </dl>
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
const when = (ms: number) => new Date(ms).toLocaleString();

/** A render bug shows a way out instead of a blank page. */
class ErrorBoundary extends Component<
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
  return (
    <main className="setup">
      <Brand />
      <section className="panel">
        <h2>Falta un paso</h2>
        {missingProvider ? (
          <p>
            Para <b>{NETWORK}</b> definí <code>VITE_BLOCKFROST_PROJECT_ID</code>{" "}
            en <code>frontend/.env.local</code>.
          </p>
        ) : (
          <>
            <p>
              No encontré <code>deployments/{NETWORK}.json</code>. Lanzá el
              protocolo una vez desde la terminal y recargá:
            </p>
            <pre>just -f off-chain/Justfile settings-init</pre>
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
  useEffect(() => {
    openReview = setReview;
    return () => {
      openReview = null;
    };
  }, []);
  const [lastSync, setLastSync] = useState<number | null>(null);
  const [browserAlerts, setBrowserAlerts] = useState(
    () =>
      typeof Notification !== "undefined" &&
      Notification.permission === "granted",
  );
  const [unseen, setUnseen] = useState(0);
  const [center, setCenter] = useState<"streams" | "history">("streams");
  const [right, setRight] = useState<"feed" | "log">("feed");
  const [log, setLog] = useState<LogEntry[]>(readLog);
  useEffect(() => {
    logListeners.add(setLog);
    return () => void logListeners.delete(setLog);
  }, []);
  const logErrors = log.filter(
    (l) => l.level === "error" && Date.now() - l.at < 3_600_000,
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
        r === "admin" ? demoMnemonic("admin") : ensureDemoMnemonic(r);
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
            `Cambio anunciado: pausa=${cfg.pending.paused}, fee=${cfg.pending.feeBps} bps, aplicable desde ${new Date(cfg.pending.applyAfter).toLocaleString()}`,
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
        ? new StreamHistory(provider, {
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

  return (
    <div className="app">
      {/* ------------------------------------------------------------ top bar */}
      <header className="topbar">
        <Brand />
        <div className="chips">
          <span className="chip">
            <span className={`dot ${NETWORK === "devnet" ? "dot-warn" : ""}`} />
            {NETWORK}
          </span>
          {config && (
            <span className={`chip ${config.paused ? "chip-danger" : ""}`}>
              {config.paused ? "en pausa" : "activo"}
            </span>
          )}
          {config && (
            <span className="chip">
              fee {(config.feeBps / 100).toFixed(2)} % al crear
            </span>
          )}
          <span className="chip" title="Se consulta la cadena cada 5 segundos">
            <span
              className={`dot ${syncedAgo !== null && syncedAgo < 12 ? "dot-live" : "dot-warn"}`}
            />
            {syncedAgo === null
              ? "conectando…"
              : `en vivo · hace ${syncedAgo} s`}
          </span>
        </div>
        <div className="who">
          <button
            className={`btn-icon ${browserAlerts ? "on" : ""}`}
            onClick={toggleBrowserAlerts}
            title={
              browserAlerts
                ? "Avisos del navegador activados (depósitos, retiros y cambios). Clic para apagar."
                : "Activar avisos del navegador cuando la pestaña está en segundo plano"
            }
          >
            {browserAlerts ? "🔔" : "🔕"}
          </button>
          {demo ? (
            <div className="seg" title="Cada botón es otra billetera demo">
              <span className="seg-label">Billetera demo</span>
              {(Object.keys(ROLE_LABEL) as DemoRole[]).map((r) => (
                <button
                  key={r}
                  className={role === r ? "on" : ""}
                  onClick={() => setRole(r)}
                >
                  {r === "employer" ? "Empresa" : ROLE_LABEL[r]}
                </button>
              ))}
            </div>
          ) : (
            <div className="seg" title="Lo que podés hacer con esta wallet">
              <button
                className={view === "employer" ? "on" : ""}
                onClick={() => {
                  viewPicked.current = true;
                  setViewSel("employer");
                }}
              >
                Pagar
              </button>
              <button
                className={view === "worker" ? "on" : ""}
                onClick={() => {
                  viewPicked.current = true;
                  setViewSel("worker");
                }}
              >
                Cobrar
              </button>
              {canAdmin && (
                <button
                  className={view === "admin" ? "on" : ""}
                  onClick={() => setViewSel("admin")}
                >
                  Admin
                </button>
              )}
            </div>
          )}
          {demo && (
            <span
              className="chip chip-warn"
              title="Claves públicas de prueba, solo devnet"
            >
              demo
            </span>
          )}
          {session && (
            <div className="wallet" title={session.address}>
              <small>
                {nameOf(session.address)} · {shortAddr(session.address)}
              </small>
              <b className={balance === 0n ? "warn" : ""}>
                {balance === null ? "…" : `${formatAda(balance, 2)} ADA`}
              </b>
            </div>
          )}
          <button
            className="btn-ghost"
            onClick={onExit}
            title="Desconectar y elegir otra wallet"
          >
            Salir
          </button>
          {session && NETWORK === "devnet" && (
            <button
              className={balance === 0n ? "btn-primary pulse" : "btn-ghost"}
              disabled={!!busy}
              onClick={faucet}
              title="Faucet del devnet: 10.000 ADA de prueba"
            >
              + Fondear
            </button>
          )}
        </div>
      </header>
      <NetworkBanner scriptAddress={session?.caudal.scriptAddress} />
      {review && <ReviewModal req={review} onClose={() => setReview(null)} />}

      {/* ------------------------------------------------------------ metrics */}
      <section className="kpis">
        {view === "worker" ? (
          <>
            <Kpi
              label="Tuyo para cobrar"
              value={`${formatAda(m.availableMine, 2)} ADA`}
              accent
              sub={`de ${m.mineCount} streams activos`}
            />
            <Kpi
              label="Ganado en total"
              value={`${formatAda(acct.received + m.availableMine, 2)} ADA`}
              sub="cobrado + listo para cobrar"
            />
            <Kpi
              label="Ya cobrado"
              value={`${formatAda(acct.received, 2)} ADA`}
              sub={`${acct.claims} cobros · ${acct.closed} streams cerrados`}
            />
            <Kpi
              label="Falta que fluya"
              value={`${formatAda(m.mineCommitted - m.mineFlowed, 2)} ADA`}
              sub={`de ${formatAda(m.mineCommitted, 2)} ADA comprometidos`}
              progress={
                m.mineCommitted > 0n
                  ? Number((m.mineFlowed * 1000n) / m.mineCommitted) / 10
                  : 0
              }
            />
            <Kpi
              label="Te llega"
              value={`${((m.minePerMs * 3_600_000) / 1e6).toFixed(2)} ADA/h`}
              sub="sumando todos tus streams"
            />
          </>
        ) : view === "employer" ? (
          <>
            <Kpi
              label="Tu nómina fluye a"
              value={`${((m.payPerMs * 3_600_000) / 1e6).toFixed(2)} ADA/h`}
              accent
              sub={`${m.payCount} streams activos`}
            />
            <Kpi
              label="Depositado en streams"
              value={`${formatAda(acct.committed, 2)} ADA`}
              sub={`${acct.created} streams · comisiones ${formatAda(acct.feesPaid, 2)} ADA`}
            />
            <Kpi
              label="Pagado a trabajadores"
              value={`${formatAda(acct.paidToWorkers, 2)} ADA`}
              sub={`+ ${formatAda(m.payAvailable, 2)} ADA ya ganados, sin cobrar`}
            />
            <Kpi
              label="Devuelto a vos"
              value={`${formatAda(acct.refunded + acct.depositsBack, 2)} ADA`}
              sub={`${formatAda(acct.refunded, 2)} no usados + ${formatAda(acct.depositsBack, 2)} de depósitos`}
            />
            <Kpi
              label="Bloqueado ahora"
              value={`${formatAda(m.payLocked, 2)} ADA`}
              sub={`incluye ${formatAda(m.payDeposits, 2)} ADA de depósitos reembolsables`}
            />
          </>
        ) : (
          <>
            <Kpi
              label="Bloqueado en el contrato (TVL)"
              value={`${formatAda(m.locked, 2)} ADA`}
              accent
              sub={`${streams.length} streams activos · ${m.flowing} fluyendo`}
            />
            <Kpi
              label="Volumen total"
              value={`${formatAda(acct.committed, 2)} ADA`}
              sub={`${acct.created} streams creados · ${acct.closed} cerrados`}
            />
            <Kpi
              label="Comisiones cobradas"
              value={`${formatAda(acct.feesPaid, 2)} ADA`}
              sub={
                config
                  ? `${config.feeBps} bps al crear (mín. 1 ADA) · tope ${deployment.maxFeeBps} bps`
                  : "…"
              }
            />
            <Kpi
              label="Pagado a trabajadores"
              value={`${formatAda(acct.paidToWorkers, 2)} ADA`}
              sub={`devuelto a empleadores ${formatAda(acct.refunded + acct.depositsBack, 2)} ADA`}
            />
            <Kpi
              label="Fluyendo ahora"
              value={`${((m.perMs * 1000) / 1e6).toFixed(4)} ADA/s`}
              sub={`${formatAda(BigInt(Math.floor(m.today)), 2)} ADA en las próximas 24 h`}
            />
          </>
        )}
      </section>

      {/* -------------------------------------------------------------- body */}
      <main className="body">
        <aside className="side">
          {demo && (
            <DemoTour
              history={history}
              demoBook={demoBook}
              role={role}
              balance={balance}
              onRole={setRole}
              onFaucet={faucet}
              busy={!!busy}
            />
          )}
          {!session && (
            <section className="panel">
              <p className="muted">
                {demo && role === "admin"
                  ? "Pegá el MNEMONIC de off-chain/.env.local para actuar como admin (queda solo en memoria)."
                  : "Esperando que apruebes la conexión en tu wallet…"}
              </p>
              {demo && role === "admin" && (
                <AdminImport onDone={() => connectDemo("admin")} />
              )}
            </section>
          )}
          {session && view === "worker" && (
            <>
              <section className="panel hero">
                <small className="muted">Tuyo, disponible ahora</small>
                <div className="hero-amount">
                  {formatAda(m.availableMine, 6)} <span>ADA</span>
                </div>
                <small className="muted">
                  {m.mineCount === 0
                    ? "Todavía nadie te paga con esta billetera."
                    : `Te llegan ${((m.minePerMs * 3_600_000) / 1e6).toFixed(4)} ADA/h de ${m.mineCount} streams`}
                </small>
                <button
                  className="btn-primary wide big"
                  disabled={!!busy || claimable.length === 0}
                  onClick={claimAll}
                >
                  {claimable.length > 1
                    ? `Cobrar todo (${claimable.length} streams)`
                    : `Cobrar ${formatAda(m.availableMine, 2)} ADA`}
                </button>
                <dl className="facts">
                  <div>
                    <dt>Ya cobraste</dt>
                    <dd>{formatAda(m.mineClaimed, 2)} ADA</dd>
                  </div>
                  <div>
                    <dt>Falta que fluya</dt>
                    <dd>{formatAda(m.mineCommitted - m.mineFlowed, 2)} ADA</dd>
                  </div>
                  <div>
                    <dt>Total comprometido</dt>
                    <dd>{formatAda(m.mineCommitted, 2)} ADA</dd>
                  </div>
                </dl>
                {balance === 0n && (
                  <p className="small muted">
                    No necesitás ADA para empezar a ganar, pero sí unos pocos
                    para pagar la red al cobrar
                    {NETWORK === "devnet" ? ": tocá «+ Fondear»." : "."}
                  </p>
                )}
              </section>
              <Identity
                session={session}
                verified={isVerified(session.address)}
                disabled={!!busy}
                run={run}
                note={note}
                onProof={() => setProofs(loadProofs())}
              />
            </>
          )}
          {session && config && view === "employer" && (
            <CreateStream
              session={session}
              config={config}
              balance={balance}
              // Only people you could pay: never yourself or the admin.
              book={book.filter(
                (c) =>
                  paymentKeyHash(c.address) !== session.pkh &&
                  c.name !== "Admin",
              )}
              disabled={!!busy}
              onFaucet={NETWORK === "devnet" ? faucet : undefined}
              onContacts={setContacts}
              onMeta={setMeta}
              isVerified={isVerified}
              run={run}
              note={note}
            />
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
        </aside>

        <section className="streams panel">
          <div className="tabs">
            <button
              className={center === "streams" ? "on" : ""}
              onClick={() => setCenter("streams")}
            >
              Streams
            </button>
            <button
              className={center === "history" ? "on" : ""}
              onClick={() => setCenter("history")}
            >
              Historial ({history.length})
            </button>
          </div>
          {center === "history" ? (
            <HistoryPanel
              events={history}
              error={historyError}
              pkh={pkh}
              nameOf={nameOf}
              meta={meta}
              mineDefault={view !== "admin"}
            />
          ) : (
            <>
              <div className="panel-head">
                <h3>
                  {streamsTitle} (
                  {view === "admin" ? streams.length : roleCount})
                </h3>
              </div>
              <div className="scroll grid-streams">
                {visible.length === 0 && finished.length > 0 && (
                  <div className="empty">
                    <p>No tenés streams activos ahora.</p>
                    <p className="muted small">
                      Abajo están los que ya terminaron.
                    </p>
                  </div>
                )}
                {visible.length === 0 && finished.length === 0 && (
                  <div className="empty">
                    {view === "worker" ? (
                      <>
                        <p>Todavía nadie te paga con esta billetera.</p>
                        <ol className="muted small">
                          <li>
                            Pasá a «Empleador» y abrí un stream para
                            «Trabajador» (está en la agenda).
                          </li>
                          <li>
                            Volvé a «Trabajador»: vas a ver el saldo subir cada
                            segundo y el botón Cobrar.
                          </li>
                        </ol>
                      </>
                    ) : (
                      <>
                        <p>No hay streams todavía.</p>
                        <ol className="muted small">
                          {balance === 0n && (
                            <li>Tocá «+ Fondear» para tener ADA de prueba.</li>
                          )}
                          <li>Elegí un trabajador de la agenda y un monto.</li>
                          <li>
                            Tocá «Abrir stream» y mirá cómo fluye segundo a
                            segundo.
                          </li>
                        </ol>
                      </>
                    )}
                  </div>
                )}
                {session &&
                  visible.map((s) => (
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
                  ))}
                {finished.length > 0 && (
                  <div className="finished">
                    <h4>Finalizados ({finished.length})</h4>
                    {finished.map((e) => {
                      const c = created.get(e.id);
                      const m = meta[e.id];
                      return (
                        <div key={e.tx} className="finished-row">
                          <span
                            className={`pill ${e.kind === "complete" ? "pill-activo" : "pill-programado"}`}
                          >
                            {e.kind === "complete"
                              ? "✓ completado"
                              : "⏹ cancelado"}
                          </span>
                          <span className="finished-who">
                            <b>
                              {view === "worker"
                                ? (m?.company ?? nameOf(e.sender))
                                : (m?.worker ?? nameOf(e.recipient))}
                            </b>
                            {m?.concept && (
                              <span className="muted"> · {m.concept}</span>
                            )}
                          </span>
                          <span className="muted small">
                            {c ? `${formatAda(c.total, 2)} ADA` : ""}
                            {e.kind === "cancel" &&
                            view !== "worker" &&
                            e.refund > 0n
                              ? ` · volvieron ${formatAda(e.refund, 2)}`
                              : ""}
                          </span>
                          <span className="muted small">
                            {new Date(e.time).toLocaleString()}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </section>

        <aside className="activity panel">
          <div className="tabs">
            <button
              className={right === "feed" ? "on" : ""}
              onClick={() => setRight("feed")}
            >
              Actividad
            </button>
            <button
              className={right === "log" ? "on" : ""}
              onClick={() => setRight("log")}
            >
              Log{logErrors > 0 ? ` (${logErrors} errores)` : ""}
            </button>
          </div>
          {right === "log" ? (
            <LogPanel entries={log} />
          ) : (
            <>
              <div className="scroll">
                {feed.length === 0 && (
                  <p className="muted small">
                    Acá aparecen, apenas los ve la cadena, los depósitos, los
                    cobros, las cancelaciones y los cambios del protocolo, de
                    cualquier billetera.
                  </p>
                )}
                <ul className="log">
                  {feed.map((l) => (
                    <li key={l.id} className={`ev ev-${l.kind}`}>
                      <span className="ev-icon">{KIND_ICON[l.kind]}</span>
                      <div>
                        <span>{l.text}</span>
                        <small className="muted">
                          {new Date(l.at).toLocaleTimeString()}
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
              <p className="foot muted small">
                Cancelar funciona aunque el protocolo esté en pausa: los fondos
                nunca quedan atrapados.
              </p>
            </>
          )}
        </aside>
      </main>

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
  busy,
}: {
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
  const emp = pkhOf("Empleador");
  const wrk = pkhOf("Trabajador");
  const opened = history.some(
    (e) =>
      e.kind === "create" &&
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
      text: "En «Pagar con un stream» elegí Trabajador, poné monto y duración, revisá y firmá.",
      done: opened,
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

function Kpi(props: {
  label: string;
  value: string;
  sub: string;
  accent?: boolean;
  progress?: number;
}) {
  return (
    <div className="kpi">
      <small>{props.label}</small>
      <b className={props.accent ? "accent" : ""}>{props.value}</b>
      <small className="muted">{props.sub}</small>
      {props.progress !== undefined && (
        <div className="bar thin">
          <div
            className="bar-fill"
            style={{ width: `${Math.min(100, props.progress)}%` }}
          />
        </div>
      )}
    </div>
  );
}

function AdminImport({ onDone }: { onDone: () => void }) {
  const [words, setWords] = useState("");
  return (
    <div className="stack">
      <textarea
        placeholder="24 palabras del MNEMONIC del admin (solo devnet)"
        value={words}
        onChange={(e) => setWords(e.target.value)}
      />
      <button
        className="btn-primary"
        disabled={words.trim().split(/\s+/).length < 12}
        onClick={() => {
          setDemoMnemonic("admin", words.trim().split(/\s+/));
          onDone();
        }}
      >
        Usar como admin
      </button>
    </div>
  );
}

const UNITS = { min: 60_000, h: 3_600_000, d: DAY_MS } as const;
type Unit = keyof typeof UNITS;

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
  const [recipient, setRecipient] = useState("");
  const [ada, setAda] = useState("100");
  const [length, setLength] = useState("10");
  const [unit, setUnit] = useState<Unit>("min");
  const [newName, setNewName] = useState("");
  const [adding, setAdding] = useState(false);
  const [workerName, setWorkerName] = useState("");
  const [concept, setConcept] = useState("");
  const [company, setCompany] = useState("");
  const [scheduled, setScheduled] = useState(false);
  const [startAt, setStartAt] = useState("");
  const [wiz, setWiz] = useState<1 | 2>(1);

  // The recipient may be typed as a contact name or a raw address.
  const q = recipient.trim();
  const contact = book.find((c) => c.name.toLowerCase() === q.toLowerCase());
  const resolved = contact?.address ?? (isValidAddress(q) ? q : null);
  const isSelf = resolved !== null && paymentKeyHash(resolved) === session.pkh;
  const known = resolved ? book.find((c) => c.address === resolved) : undefined;

  const total = BigInt(
    Math.max(0, Math.round(Number(ada.replace(",", ".")) * 1e6) || 0),
  );
  const durationMs = Math.max(0, Number(length) || 0) * UNITS[unit];
  const fee = minFee(creationFee(total, config.feeBps));
  const deposit = BigInt(session.deployment.minDeposit);
  const needed = total + fee + deposit + 2n * ADA; // + network fee and change headroom
  const short = balance !== null && balance < needed;
  const perHour =
    durationMs > 0 ? (Number(total) / 1e6 / durationMs) * 3_600_000 : 0;
  const perMonth = perHour * 24 * 30;
  const startMs = scheduled && startAt ? new Date(startAt).getTime() : null;
  const badStart =
    scheduled &&
    (startMs === null ||
      Number.isNaN(startMs) ||
      startMs < Date.now() - 60_000);
  const verifiedRecipient = resolved ? isVerified(resolved) : false;

  const problem = !q
    ? null
    : !resolved
      ? `«${q}» no es una dirección válida ni un contacto de tu agenda.`
      : isSelf
        ? "Ese destinatario sos vos mismo."
        : null;

  const submit = () =>
    run("Abriendo stream", async (step) => {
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
        confirm: `Firmar y abrir el pago`,
        fee: netFee,
        rows: [
          [
            "Para",
            workerName.trim() ||
              contact?.name ||
              known?.name ||
              "dirección sin nombre",
          ],
          ["Dirección completa", fullAddr(resolved)],
          ["Activo", "ADA"],
          ["Monto que fluye", `${formatAda(total, 2)} ADA`],
          ["Empieza", when(start)],
          ["Termina", when(start + durationMs)],
          ["Ritmo", `${perHour.toFixed(4)} ADA por hora`],
          [
            `Comisión del protocolo (${config.feeBps / 100} %)`,
            `${formatAda(fee, 2)} ADA`,
          ],
          [
            "Depósito reembolsable",
            `${formatAda(deposit, 2)} ADA (vuelve cuando el stream se cierra)`,
          ],
          [
            "Sale de tu billetera en total",
            <b key="t">{formatAda(total + fee + deposit + netFee, 2)} ADA</b>,
          ],
        ],
        note: "El trabajador va a poder cobrar lo ganado en cualquier momento. Vos podés cancelar: le pagás lo ganado hasta ese momento y te vuelve el resto.",
      });
      if (!ok) return;
      step("firmando en tu wallet");
      const tx = await signAndSubmit(built);
      const name = workerName.trim() || contact?.name || known?.name;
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
        `Abriste un stream de ${formatAda(total, 2)} ADA para ${name ?? shortAddr(resolved)}${concept.trim() ? ` (${concept.trim()})` : ""}`,
        tx,
      );
      setWiz(1);
    });

  const addContact = () => {
    if (!resolved || !newName.trim()) return;
    onContacts(saveContact({ name: newName.trim(), address: resolved }));
    setRecipient(newName.trim());
    setNewName("");
    setAdding(false);
  };

  return (
    <section className="panel">
      <h3>Pagar con un stream</h3>
      <p className="muted small">
        El monto se bloquea en el contrato y se libera mientras corre el tiempo.
      </p>
      <ol className="wizard">
        <li className={wiz === 1 ? "on" : "done"}>Destinatario</li>
        <li className={wiz === 2 ? "on" : ""}>Monto y duración</li>
        <li>Revisión y firma</li>
      </ol>
      {wiz === 1 && (
        <>
          <div className="row">
            <label>
              Nombre del trabajador
              <input
                value={workerName}
                onChange={(e) => setWorkerName(e.target.value)}
                placeholder="Marcos Pérez"
              />
            </label>
            <label>
              Puesto o concepto
              <input
                value={concept}
                onChange={(e) => setConcept(e.target.value)}
                placeholder="Dev frontend · diciembre"
              />
            </label>
          </div>
          <label>
            Empresa (opcional)
            <input
              value={company}
              onChange={(e) => setCompany(e.target.value)}
              placeholder="Estudio Pampa"
            />
          </label>
          <label>
            Billetera del trabajador
            <input
              value={recipient}
              onChange={(e) => setRecipient(e.target.value)}
              placeholder="contacto de la agenda o dirección addr_test1…"
              list="caudal-book"
              className={problem ? "invalid" : resolved ? "valid" : ""}
            />
            <datalist id="caudal-book">
              {book.map((c) => (
                <option key={c.address} value={c.name}>
                  {shortAddr(c.address)}
                </option>
              ))}
            </datalist>
          </label>
          {problem ? (
            <p className="hint-err small">{problem}</p>
          ) : resolved ? (
            <p className="hint-ok small">
              → {contact?.name ?? known?.name ?? "dirección válida"} ·{" "}
              {shortAddr(resolved)} ·{" "}
              {verifiedRecipient ? (
                <span className="verified">
                  ✓ firmó que controla esta billetera
                </span>
              ) : (
                <span
                  className="muted"
                  title="Pedile que entre a Caudal con su billetera y toque «Certificar mi billetera»"
                >
                  sin certificar
                </span>
              )}
            </p>
          ) : null}

          <div className="book">
            {book.map((c) => (
              <span key={c.address} className="contact" title={c.address}>
                <button
                  className="chip-btn"
                  onClick={() => setRecipient(c.name)}
                >
                  {c.name}
                </button>
                {!["Empleador", "Trabajador", "Admin"].includes(c.name) && (
                  <button
                    className="chip-x"
                    title="Quitar de la agenda"
                    onClick={() => onContacts(removeContact(c.address))}
                  >
                    ×
                  </button>
                )}
              </span>
            ))}
            {!adding ? (
              <button
                className="chip-btn ghost"
                onClick={() => setAdding(true)}
              >
                + contacto
              </button>
            ) : (
              <div className="row add-contact">
                <input
                  placeholder="nombre (ej. Marcos)"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                />
                <button
                  className="btn-ghost"
                  disabled={!resolved || !newName.trim()}
                  onClick={addContact}
                >
                  Guardar
                </button>
              </div>
            )}
          </div>
          {adding && (
            <p className="muted small">
              Pegá la dirección en «Billetera del trabajador», escribí un nombre
              y guardala.
            </p>
          )}
          <button
            className="btn-primary wide"
            disabled={!resolved || isSelf}
            onClick={() => setWiz(2)}
          >
            Siguiente: monto y duración →
          </button>
        </>
      )}
      {wiz === 2 && (
        <>
          <p className="small hint-ok">
            Para{" "}
            {workerName.trim() ||
              contact?.name ||
              known?.name ||
              "este trabajador"}{" "}
            · {resolved ? shortAddr(resolved) : ""}{" "}
            <button className="btn-link" onClick={() => setWiz(1)}>
              cambiar
            </button>
          </p>

          <div className="row">
            <label>
              Monto total (ADA)
              <input
                value={ada}
                onChange={(e) => setAda(e.target.value)}
                inputMode="decimal"
              />
            </label>
            <label>
              Duración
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
                  <option value="min">min</option>
                  <option value="h">horas</option>
                  <option value="d">días</option>
                </select>
              </div>
            </label>
          </div>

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

          <dl className="facts">
            <div>
              <dt>Fluye a</dt>
              <dd>
                {perHour.toFixed(4)} ADA/h · ≈ {perMonth.toFixed(0)} ADA/mes
              </dd>
            </div>
            <div>
              <dt>{scheduled ? "Empieza / termina" : "Termina"}</dt>
              <dd>
                {durationMs > 0
                  ? `${scheduled && startMs ? `${new Date(startMs).toLocaleString()} → ` : ""}${new Date((startMs ?? Date.now()) + durationMs).toLocaleString()}`
                  : "—"}
              </dd>
            </div>
            <div>
              <dt>Comisión ({config.feeBps / 100} %, mín. 1)</dt>
              <dd>{formatAda(fee, 2)} ADA</dd>
            </div>
            <div>
              <dt>Depósito reembolsable</dt>
              <dd>{formatAda(deposit, 0)} ADA</dd>
            </div>
            <div className="total">
              <dt>Sale de tu billetera</dt>
              <dd>≈ {formatAda(total + fee + deposit, 2)} ADA</dd>
            </div>
          </dl>

          {short && (
            <div className="hint-warn small">
              No te alcanza: tenés {formatAda(balance ?? 0n, 2)} ADA y necesitás
              ≈ {formatAda(needed, 2)}.
              {onFaucet && (
                <button className="btn-link" onClick={onFaucet}>
                  Fondear ahora
                </button>
              )}
            </div>
          )}

          <div className="row nowrap">
            <button className="btn-ghost" onClick={() => setWiz(1)}>
              ← Atrás
            </button>
            <button
              className="btn-primary wide"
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
                : "Revisar y firmar →"}
            </button>
          </div>
        </>
      )}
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
  session: Session;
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
  const isRecipient = paymentKeyHash(d.recipient) === session.pkh;
  const isSender = paymentKeyHash(d.sender) === session.pkh;
  const done = now >= d.end;
  const status = done ? "terminado" : now < d.start ? "programado" : "activo";
  const perHour = (Number(d.total) / 1e6 / (d.end - d.start)) * 3_600_000;

  const claim = () =>
    run("Cobrando", async (step) => {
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
            `≈ ${formatAda(amount - netFee, 4)} ADA`,
          ],
        ],
        note: final
          ? "Es el último cobro: el stream se cierra y el depósito vuelve a la empresa."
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
        amount + d.withdrawn === d.total
          ? `Cobraste los últimos ${formatAda(amount, 2)} ADA: stream completado y cerrado. El depósito volvió a ${nameOf(d.sender)}`
          : `Cobraste ${formatAda(amount, 2)} ADA de ${nameOf(d.sender)}`,
        tx,
      );
    });

  const cancel = () =>
    run("Cancelando", async (step) => {
      step("armando la transacción");
      const { built, toRecipient } = await session.caudal.cancel(stream);
      const back = d.total - d.withdrawn - toRecipient + d.deposit;
      step("revisá la operación");
      const ok = await reviewTx({
        title: "Revisá la cancelación",
        confirm: "Firmar y cancelar el stream",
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
        `Cancelaste el stream: ${formatAda(toRecipient, 2)} ADA a ${nameOf(d.recipient)}, el resto volvió a vos`,
        tx,
      );
    });

  return (
    <article className={`stream ${isRecipient ? "stream-mine" : ""}`}>
      <div className="stream-head">
        <div>
          <b>
            {isRecipient
              ? `Te paga ${meta?.company ?? nameOf(d.sender)}`
              : (meta?.worker ?? nameOf(d.recipient))}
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
          <small className="muted">
            {[meta?.concept, !isRecipient && meta?.company]
              .filter(Boolean)
              .join(" · ") ||
              (isRecipient
                ? "vos sos el trabajador"
                : `de ${nameOf(d.sender)}`)}
          </small>
          <small className="muted">
            {perHour.toFixed(2)} ADA/h · {shortAddr(d.recipient)} · #
            {stream.id.slice(0, 6)}
          </small>
        </div>
        <span className={`pill pill-${status.replace(" ", "-")}`}>
          {status}
        </span>
      </div>
      <small className="muted">Disponible para cobrar</small>
      <div className="amount">
        {formatAda(available, 4)} <span>ADA</span>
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
      </div>
      <div className="stream-foot">
        <small className="muted" title={new Date(d.end).toLocaleString()}>
          {timeLeft(d.end - now)}
        </small>
        <div className="row">
          {isSender && (
            <button
              className="btn-ghost"
              disabled={disabled}
              onClick={cancel}
              title="Paga lo ganado al trabajador y te devuelve el resto. Antes de firmar ves el detalle."
            >
              Cancelar
            </button>
          )}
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
          {!isSender && !isRecipient && (
            <small
              className="muted hint-inline"
              title="Solo el trabajador del stream puede cobrar y solo quien lo abrió puede cancelarlo: lo exige el contrato con la firma de su billetera."
            >
              {role === "employer"
                ? "Lo abrió otra billetera: no podés cancelarlo"
                : "Cobra solo la billetera del trabajador"}
            </small>
          )}
          {isSender &&
            !isRecipient &&
            role === "employer" &&
            available > 0n && (
              <small
                className="muted hint-inline"
                title="Pasá a «Trabajador» arriba para cobrar con su billetera"
              >
                cobra el trabajador
              </small>
            )}
        </div>
      </div>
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
          `Cambio anunciado (pausa=${target.paused}, fee=${target.feeBps} bps). Se puede aplicar desde ${new Date(applyAfter).toLocaleString()}`,
        );
        return;
      }
      step(`time-lock hasta las ${new Date(applyAfter).toLocaleTimeString()}`);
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
          {new Date(config.pending.applyAfter).toLocaleString()}.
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
                  <td className="muted">{new Date(e.time).toLocaleString()}</td>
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
                {new Date(e.at).toLocaleTimeString()} · {LEVEL_LABEL[e.level]}
              </small>
              <span>{e.text}</span>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}
