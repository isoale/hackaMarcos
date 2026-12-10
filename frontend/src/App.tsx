import { useCallback, useEffect, useMemo, useState } from "react";

import { accrued, creationFee, type Stream } from "../../off-chain/src/index.ts";
import {
  availableCip30,
  cip30Wallet,
  createProvider,
  demoMnemonic,
  demoWallet,
  type DemoRole,
  ensureDemoMnemonic,
  formatAda,
  loadDeployment,
  lovelaceBalance,
  NETWORK,
  openSession,
  paymentKeyHash,
  type Provider,
  resolveNetwork,
  type Session,
  setDemoMnemonic,
  shortAddr,
  signAndSubmit,
  waitForTx,
  waitUntilChain,
} from "./caudal";

type Config = { paused: boolean; feeBps: number; pending: { paused: boolean; feeBps: number; applyAfter: number } | null };

const ROLE_LABEL: Record<DemoRole, string> = {
  employer: "Empleador",
  worker: "Trabajador",
  admin: "Admin del protocolo",
};

export function App() {
  const deployment = useMemo(loadDeployment, []);
  const provider = useMemo<Provider | null>(() => {
    try {
      return createProvider();
    } catch {
      return null;
    }
  }, []);

  if (!deployment || !provider) return <Setup missingProvider={!provider} />;
  return <Dapp provider={provider} />;
}

function Setup({ missingProvider }: { missingProvider: boolean }) {
  return (
    <main className="shell">
      <Header />
      <section className="card">
        <h2>Falta un paso</h2>
        {missingProvider ? (
          <p>
            Para <b>{NETWORK}</b> definí <code>VITE_BLOCKFROST_PROJECT_ID</code> en{" "}
            <code>frontend/.env.local</code>.
          </p>
        ) : (
          <>
            <p>
              No encontré <code>deployments/{NETWORK}.json</code>. Lanzá el protocolo una vez desde
              la terminal:
            </p>
            <pre>just -f off-chain/Justfile settings-init</pre>
            <p>y recargá esta página.</p>
          </>
        )}
      </section>
    </main>
  );
}

function Header({ right }: { right?: React.ReactNode }) {
  return (
    <header className="header">
      <div className="brand">
        <span className="logo">≋</span>
        <div>
          <h1>Caudal</h1>
          <p className="tagline">Tu sueldo fluye por segundo, en Cardano.</p>
        </div>
      </div>
      <div className="header-right">
        <span className={`badge badge-${NETWORK}`}>{NETWORK}</span>
        {right}
      </div>
    </header>
  );
}

function Dapp({ provider }: { provider: Provider }) {
  const deployment = loadDeployment()!;
  const [session, setSession] = useState<Session | null>(null);
  const [role, setRole] = useState<DemoRole>("employer");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<{ text: string; tx?: string }[]>([]);
  const [streams, setStreams] = useState<Stream[]>([]);
  const [config, setConfig] = useState<Config | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [tick, setTick] = useState(0);

  const note = (text: string, tx?: string) => setLog((l) => [{ text, tx }, ...l].slice(0, 8));

  // Devnet: connect the selected demo role automatically.
  const connectDemo = useCallback(
    async (r: DemoRole) => {
      setError(null);
      const words = r === "admin" ? demoMnemonic("admin") : ensureDemoMnemonic(r);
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
    if (NETWORK === "devnet") connectDemo(role).catch((e) => setError(String(e?.message ?? e)));
  }, [role, connectDemo]);

  const connectCip30 = async (name: string) => {
    try {
      setError(null);
      const network = await resolveNetwork(provider);
      const wallet = await cip30Wallet(name);
      setSession(await openSession(provider, network, deployment, wallet));
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    }
  };

  const refresh = useCallback(async () => {
    if (!session) return;
    try {
      const [s, c, b] = await Promise.all([
        session.caudal.listStreams(),
        session.settings.read(),
        lovelaceBalance(provider, session.address),
      ]);
      setStreams(s);
      setConfig(c);
      setBalance(b);
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    }
  }, [session, provider]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 6_000);
    return () => clearInterval(id);
  }, [refresh]);

  // Drives the live counters.
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 100);
    return () => clearInterval(id);
  }, []);

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await fn();
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      setError(`${label}: ${msg.length > 400 ? `${msg.slice(0, 400)}…` : msg}`);
    } finally {
      setBusy(null);
      refresh();
    }
  };

  const faucet = () =>
    run("Fondear", async () => {
      if (!session) return;
      await (provider as { addressTopup(a: string, n: string): Promise<void> }).addressTopup(
        session.address,
        "10000",
      );
      note("Recibiste 10.000 ADA de prueba del faucet del devnet");
    });

  const isAdmin = !!session && session.pkh === deployment.settings.authKeyHash;
  const now = Date.now();
  void tick;

  return (
    <main className="shell">
      <Header
        right={
          session && (
            <div className="wallet-pill" title={session.address}>
              <span>{shortAddr(session.address)}</span>
              <b>{balance === null ? "…" : `${formatAda(balance, 2)} ₳`}</b>
            </div>
          )
        }
      />

      <section className="card wallet-card">
        {NETWORK === "devnet" ? (
          <>
            <div className="row">
              <span className="muted">Actuar como:</span>
              {(Object.keys(ROLE_LABEL) as DemoRole[]).map((r) => (
                <button
                  key={r}
                  className={`tab ${role === r ? "tab-on" : ""}`}
                  onClick={() => setRole(r)}
                >
                  {ROLE_LABEL[r]}
                </button>
              ))}
              {session && (
                <button className="ghost" disabled={!!busy} onClick={faucet}>
                  Fondear 10.000 ₳ (faucet)
                </button>
              )}
            </div>
            {role === "admin" && !session && <AdminImport onDone={() => connectDemo("admin")} />}
            <p className="hint">
              Billeteras de prueba generadas en este navegador (solo devnet). El admin es la billetera
              que corrió <code>settings-init</code>: pegá su MNEMONIC de <code>off-chain/.env.local</code>.
            </p>
          </>
        ) : (
          <div className="row">
            <span className="muted">Conectá tu billetera:</span>
            {availableCip30().map((w) => (
              <button key={w.id} className="tab" onClick={() => connectCip30(w.id)}>
                <img src={w.icon} alt="" width={18} height={18} /> {w.name}
              </button>
            ))}
            {availableCip30().length === 0 && (
              <span className="muted">No encontré billeteras CIP-30 (Lace, Eternl…).</span>
            )}
          </div>
        )}
      </section>

      {error && <div className="alert">{error}</div>}
      {busy && <div className="busy">⏳ {busy}…</div>}

      <div className="grid">
        <div className="col">
          {session && config && (
            <CreateStream
              session={session}
              config={config}
              disabled={!!busy}
              run={run}
              note={note}
            />
          )}
          <ProtocolPanel
            session={session}
            config={config}
            isAdmin={isAdmin}
            disabled={!!busy}
            run={run}
            note={note}
          />
          <section className="card">
            <h3>Actividad</h3>
            {log.length === 0 && <p className="muted">Todavía nada.</p>}
            <ul className="log">
              {log.map((l, i) => (
                <li key={i}>
                  {l.text}
                  {l.tx && <code className="tx">{l.tx.slice(0, 16)}…</code>}
                </li>
              ))}
            </ul>
          </section>
        </div>

        <div className="col">
          <section className="card">
            <div className="row space">
              <h3>Streams activos</h3>
              <span className="muted">{streams.length}</span>
            </div>
            {streams.length === 0 && (
              <p className="muted">No hay streams. Creá uno como Empleador.</p>
            )}
            {session &&
              streams.map((s) => (
                <StreamCard
                  key={s.id}
                  stream={s}
                  now={now}
                  session={session}
                  paused={config?.paused ?? false}
                  disabled={!!busy}
                  run={run}
                  note={note}
                />
              ))}
          </section>
        </div>
      </div>

      <footer className="footer">
        Caudal · brigada (isoale, marcoszinga94) · Cancel funciona incluso con el protocolo pausado:
        los fondos nunca quedan atrapados.
      </footer>
    </main>
  );
}

type Runner = (label: string, fn: () => Promise<void>) => Promise<void>;
type Noter = (text: string, tx?: string) => void;

function AdminImport({ onDone }: { onDone: () => void }) {
  const [words, setWords] = useState("");
  return (
    <div className="admin-import">
      <textarea
        placeholder="24 palabras del MNEMONIC del admin (solo devnet)"
        value={words}
        onChange={(e) => setWords(e.target.value)}
      />
      <button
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

function CreateStream({
  session,
  config,
  disabled,
  run,
  note,
}: {
  session: Session;
  config: Config;
  disabled: boolean;
  run: Runner;
  note: Noter;
}) {
  const [recipient, setRecipient] = useState("");
  const [ada, setAda] = useState("100");
  const [minutes, setMinutes] = useState("10");
  const [workerAddr, setWorkerAddr] = useState<string | null>(null);

  useEffect(() => {
    if (NETWORK !== "devnet") return;
    const words = demoMnemonic("worker");
    if (!words) return;
    demoWallet(session.provider, words)
      .then((w) => w.getChangeAddress())
      .then(setWorkerAddr)
      .catch(() => {});
  }, [session]);

  const total = BigInt(Math.max(0, Math.round(Number(ada) * 1_000_000) || 0));
  const fee = creationFee(total, config.feeBps);
  const perSecond = Number(minutes) > 0 ? Number(total) / 1e6 / (Number(minutes) * 60) : 0;

  const submit = () =>
    run("Crear stream", async () => {
      const now = Date.now();
      const { built, id } = await session.caudal.createStream({
        recipient: recipient.trim(),
        total,
        start: now,
        end: now + Number(minutes) * 60_000,
      });
      const tx = await signAndSubmit(built);
      note(`Stream ${id.slice(0, 8)} creado: ${ada} ₳ en ${minutes} min`, tx);
      await waitForTx(session.provider, tx);
    });

  return (
    <section className="card">
      <h3>Nuevo stream de pago</h3>
      <label>
        Destinatario (dirección)
        <div className="row">
          <input value={recipient} onChange={(e) => setRecipient(e.target.value)} placeholder="addr_test1…" />
          {workerAddr && (
            <button className="ghost" onClick={() => setRecipient(workerAddr)}>
              Trabajador demo
            </button>
          )}
        </div>
      </label>
      <div className="row">
        <label>
          Monto total (₳)
          <input value={ada} onChange={(e) => setAda(e.target.value)} inputMode="decimal" />
        </label>
        <label>
          Duración (minutos)
          <input value={minutes} onChange={(e) => setMinutes(e.target.value)} inputMode="numeric" />
        </label>
      </div>
      <p className="muted">
        Fluye a {perSecond.toFixed(6)} ₳/s · comisión {config.feeBps / 100}% = {formatAda(fee)} ₳
        (mínimo 1 ₳ por min-UTxO) · depósito {formatAda(BigInt(session.deployment.minDeposit), 0)} ₳
        reembolsable
      </p>
      <button
        className="primary"
        disabled={disabled || config.paused || !recipient.trim() || total <= 0n}
        onClick={submit}
      >
        {config.paused ? "Protocolo en pausa" : "Crear stream"}
      </button>
    </section>
  );
}

function StreamCard({
  stream,
  now,
  session,
  paused,
  disabled,
  run,
  note,
}: {
  stream: Stream;
  now: number;
  session: Session;
  paused: boolean;
  disabled: boolean;
  run: Runner;
  note: Noter;
}) {
  const d = stream.datum;
  const flowed = accrued(d.total, d.start, d.end, now);
  const available = flowed - d.withdrawn;
  const pct = Number((flowed * 10_000n) / d.total) / 100;
  const isRecipient = paymentKeyHash(d.recipient) === session.pkh;
  const isSender = paymentKeyHash(d.sender) === session.pkh;
  const done = now >= d.end;

  const claim = () =>
    run("Cobrar", async () => {
      const { built, amount } = await session.caudal.claim(stream);
      const tx = await signAndSubmit(built);
      note(`Cobraste ${formatAda(amount)} ₳ del stream ${stream.id.slice(0, 8)}`, tx);
      await waitForTx(session.provider, tx);
    });

  const cancel = () =>
    run("Cancelar", async () => {
      const { built, toRecipient } = await session.caudal.cancel(stream);
      const tx = await signAndSubmit(built);
      note(
        `Stream ${stream.id.slice(0, 8)} cancelado: ${formatAda(toRecipient)} ₳ al trabajador, el resto vuelve`,
        tx,
      );
      await waitForTx(session.provider, tx);
    });

  return (
    <div className="stream">
      <div className="row space">
        <code className="muted">#{stream.id.slice(0, 10)}</code>
        <span className="muted">
          {isRecipient ? "te pagan a vos" : isSender ? "pagás vos" : ""}
          {done ? " · terminado" : ""}
        </span>
      </div>
      <div className="counter">
        {formatAda(available)} <span>₳ disponibles</span>
      </div>
      <div className="bar">
        <div className="bar-fill" style={{ width: `${Math.min(100, pct)}%` }} />
        <div
          className="bar-claimed"
          style={{ width: `${Math.min(100, Number((d.withdrawn * 10_000n) / d.total) / 100)}%` }}
        />
      </div>
      <div className="row space muted small">
        <span>
          fluyó {formatAda(flowed, 2)} de {formatAda(d.total, 2)} ₳ ({pct.toFixed(2)}%)
        </span>
        <span>cobrado {formatAda(d.withdrawn, 2)} ₳</span>
      </div>
      <div className="row small muted">
        <span>de {shortAddr(d.sender)}</span>
        <span>→ {shortAddr(d.recipient)}</span>
        <span>termina {new Date(d.end).toLocaleTimeString()}</span>
      </div>
      <div className="row">
        {isRecipient && (
          <button
            className="primary"
            disabled={disabled || paused || available <= 0n}
            onClick={claim}
            title={paused ? "Protocolo en pausa: Claim deshabilitado" : ""}
          >
            {paused ? "Pausado" : "Cobrar"}
          </button>
        )}
        {isSender && (
          <button className="danger" disabled={disabled} onClick={cancel}>
            Cancelar stream
          </button>
        )}
      </div>
    </div>
  );
}

function ProtocolPanel({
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
    run(label, async () => {
      if (!session || !config) return;
      let applyAfter: number;
      const p = config.pending;
      if (p && p.paused === target.paused && p.feeBps === target.feeBps) {
        applyAfter = p.applyAfter;
      } else {
        const proposal = await session.settings.proposeConfig(target);
        const tx = await signAndSubmit(proposal.built);
        note(`Propuesto: pausa=${target.paused}, fee=${target.feeBps} bps`, tx);
        await waitForTx(session.provider, tx);
        applyAfter = proposal.applyAfter;
      }
      note(`Aplicando después de ${new Date(applyAfter).toLocaleTimeString()} (time-lock)`);
      await waitUntilChain(session.provider, applyAfter);
      const apply = await session.settings.apply();
      const tx = await signAndSubmit(apply);
      note(`Aplicado: pausa=${target.paused}, fee=${target.feeBps} bps`, tx);
      await waitForTx(session.provider, tx);
    });

  return (
    <section className="card">
      <div className="row space">
        <h3>Protocolo</h3>
        {config && (
          <span className={`badge ${config.paused ? "badge-paused" : "badge-live"}`}>
            {config.paused ? "En pausa" : "Activo"}
          </span>
        )}
      </div>
      {config ? (
        <p className="muted">
          Comisión de creación: <b>{config.feeBps} bps</b> ({config.feeBps / 100}%) · tope on-chain{" "}
          {session?.deployment.maxFeeBps} bps
          {config.pending && (
            <>
              <br />
              Cambio pendiente: pausa={String(config.pending.paused)}, fee={config.pending.feeBps} bps
            </>
          )}
        </p>
      ) : (
        <p className="muted">Cargando…</p>
      )}
      {config && isAdmin && (
        <div className="admin">
          <p className="hint">
            Sos el admin. Cada cambio se propone y luego se aplica (Settings de contracts-library):
            tarda unos 3 minutos.
          </p>
          <div className="row">
            {config.paused ? (
              <button
                className="primary"
                disabled={disabled}
                onClick={() => change({ paused: false, feeBps: config.feeBps }, "Reanudar")}
              >
                Reanudar protocolo
              </button>
            ) : (
              <button
                className="danger"
                disabled={disabled}
                onClick={() => change({ paused: true, feeBps: config.feeBps }, "Pausar")}
              >
                Pausar protocolo
              </button>
            )}
          </div>
          <div className="row">
            <input
              placeholder="nuevo fee (bps)"
              value={fee}
              onChange={(e) => setFee(e.target.value)}
              inputMode="numeric"
            />
            <button
              className="ghost"
              disabled={disabled || !/^\d+$/.test(fee)}
              onClick={() => change({ paused: config.paused, feeBps: Number(fee) }, "Cambiar fee")}
            >
              Cambiar fee
            </button>
          </div>
        </div>
      )}
      {config && !isAdmin && (
        <p className="hint">Solo la clave admin puede pausar o cambiar la comisión.</p>
      )}
    </section>
  );
}
