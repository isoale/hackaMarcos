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

// One-screen protocol dashboard. Every number is read from the chain (the
// stream UTxOs, their datums and the Settings UTxO); nothing is simulated.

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
  return <Dashboard provider={provider} />;
}

function Setup({ missingProvider }: { missingProvider: boolean }) {
  return (
    <main className="setup">
      <Brand />
      <section className="panel">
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
              la terminal y recargá:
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
    <div className="brand">
      <span className="dot" />
      <b>Caudal</b>
      <span className="muted">El sueldo se suelta segundo a segundo</span>
    </div>
  );
}

// ------------------------------------------------------------------ helpers

function lovelaceIn(s: Stream): bigint {
  return BigInt(s.utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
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

function errText(e: unknown): string {
  const msg = String((e as Error)?.message ?? e);
  return msg.length > 300 ? `${msg.slice(0, 300)}…` : msg;
}

// ---------------------------------------------------------------- dashboard

type Runner = (label: string, fn: () => Promise<void>) => Promise<void>;
type Noter = (text: string, tx?: string) => void;

function Dashboard({ provider }: { provider: Provider }) {
  const deployment = useMemo(() => loadDeployment()!, []);
  const [session, setSession] = useState<Session | null>(null);
  const [role, setRole] = useState<DemoRole>("employer");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<{ text: string; tx?: string; at: number }[]>([]);
  const [streams, setStreams] = useState<Stream[]>([]);
  const [config, setConfig] = useState<Config | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [now, setNow] = useState(Date.now());
  const [filter, setFilter] = useState<"all" | "mine">("all");

  const note: Noter = (text, tx) =>
    setLog((l) => [{ text, tx, at: Date.now() }, ...l].slice(0, 12));

  // Names for the devnet demo wallets, by payment key hash.
  useEffect(() => {
    if (NETWORK !== "devnet") return;
    (async () => {
      const out: Record<string, string> = {};
      for (const r of ["employer", "worker", "admin"] as DemoRole[]) {
        const words = r === "admin" ? demoMnemonic("admin") : ensureDemoMnemonic(r);
        if (!words) continue;
        const w = await demoWallet(provider, words);
        out[paymentKeyHash(await w.getChangeAddress())] = ROLE_LABEL[r];
      }
      out[deployment.settings.authKeyHash] ??= "Admin";
      setLabels(out);
    })().catch(() => {});
  }, [provider, deployment, session]);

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
    if (NETWORK === "devnet") connectDemo(role).catch((e) => setError(errText(e)));
  }, [role, connectDemo]);

  const connectCip30 = async (name: string) => {
    try {
      setError(null);
      const network = await resolveNetwork(provider);
      setSession(await openSession(provider, network, deployment, await cip30Wallet(name)));
    } catch (e) {
      setError(errText(e));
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
      setError(errText(e));
    }
  }, [session, provider]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 6_000);
    return () => clearInterval(id);
  }, [refresh]);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(id);
  }, []);

  const run: Runner = async (label, fn) => {
    setBusy(label);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(`${label}: ${errText(e)}`);
    } finally {
      setBusy(null);
      refresh();
    }
  };

  const faucet = () =>
    run("Fondeando", async () => {
      if (!session) return;
      await (provider as { addressTopup(a: string, n: string): Promise<void> }).addressTopup(
        session.address,
        "10000",
      );
      note("+10.000 ₳ de prueba del faucet");
    });

  const pkh = session?.pkh ?? "";
  const isAdmin = !!session && pkh === deployment.settings.authKeyHash;
  const nameOf = (address: string) => labels[paymentKeyHash(address)] ?? shortAddr(address);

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
    for (const s of streams) {
      const a = accrued(s.datum.total, s.datum.start, s.datum.end, now);
      const avail = a - s.datum.withdrawn;
      available += avail;
      if (paymentKeyHash(s.datum.recipient) === pkh) availableMine += avail;
      locked += lovelaceIn(s);
      committed += s.datum.total;
      claimed += s.datum.withdrawn;
      flowed += a;
      if (flowingAt(s, now)) {
        flowing += 1;
        perMs += rate(s);
        today += rate(s) * Math.min(DAY_MS, s.datum.end - now);
      }
      if (config) {
        const fee = creationFee(s.datum.total, config.feeBps);
        fees += fee < 1_000_000n ? 1_000_000n : fee;
      }
    }
    return { available, availableMine, locked, committed, claimed, flowed, perMs, today, fees, flowing };
  }, [streams, now, pkh, config]);

  const visible =
    filter === "mine"
      ? streams.filter(
          (s) => paymentKeyHash(s.datum.recipient) === pkh || paymentKeyHash(s.datum.sender) === pkh,
        )
      : streams;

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
          {config && <span className="chip">fee {(config.feeBps / 100).toFixed(2)} % al crear</span>}
        </div>
        <div className="who">
          {NETWORK === "devnet" ? (
            <div className="seg">
              {(Object.keys(ROLE_LABEL) as DemoRole[]).map((r) => (
                <button key={r} className={role === r ? "on" : ""} onClick={() => setRole(r)}>
                  {ROLE_LABEL[r]}
                </button>
              ))}
            </div>
          ) : (
            <div className="seg">
              {availableCip30().map((w) => (
                <button key={w.id} onClick={() => connectCip30(w.id)}>
                  <img src={w.icon} alt="" width={14} height={14} /> {w.name}
                </button>
              ))}
              {availableCip30().length === 0 && <span className="muted">Instalá Lace o Eternl</span>}
            </div>
          )}
          {session && (
            <div className="wallet" title={session.address}>
              <small>{nameOf(session.address)} · {shortAddr(session.address)}</small>
              <b>{balance === null ? "…" : `${formatAda(balance, 2)} ADA`}</b>
            </div>
          )}
          {session && NETWORK === "devnet" && (
            <button className="btn-ghost" disabled={!!busy} onClick={faucet} title="Faucet del devnet">
              + Fondear
            </button>
          )}
        </div>
      </header>

      {/* ------------------------------------------------------------ metrics */}
      <section className="kpis">
        <Kpi
          label="Disponible para cobrar"
          value={`${formatAda(m.available, 2)} ADA`}
          accent
          sub={pkh && m.availableMine > 0n ? `tuyo: ${formatAda(m.availableMine, 2)} ADA` : "suma de todos los streams"}
        />
        <Kpi
          label="Fluyendo ahora"
          value={`${(m.perMs * 1000 / 1e6).toFixed(4)} ADA/s`}
          sub={`${formatAda(BigInt(Math.floor(m.today)), 2)} ADA en las próximas 24 h`}
        />
        <Kpi
          label="Bloqueado en el contrato"
          value={`${formatAda(m.locked, 2)} ADA`}
          sub={`${streams.length} streams · ${m.flowing} fluyendo`}
        />
        <Kpi
          label="Ya cobrado"
          value={`${formatAda(m.claimed, 2)} ADA`}
          sub={`fluyó ${formatAda(m.flowed, 2)} de ${formatAda(m.committed, 2)} ADA`}
          progress={m.committed > 0n ? Number((m.flowed * 1000n) / m.committed) / 10 : 0}
        />
        <Kpi
          label="Comisiones del protocolo"
          value={`${formatAda(m.fees, 2)} ADA`}
          sub={
            config
              ? `${config.feeBps} bps al crear (mín. 1 ADA) · tope ${deployment.maxFeeBps} bps`
              : "…"
          }
        />
      </section>

      {(error || busy) && (
        <div className={error ? "banner banner-err" : "banner"}>
          {error ?? `⏳ ${busy}…`}
          {error && (
            <button className="btn-link" onClick={() => setError(null)}>
              cerrar
            </button>
          )}
        </div>
      )}

      {/* -------------------------------------------------------------- body */}
      <main className="body">
        <aside className="side">
          {session && config ? (
            <CreateStream
              session={session}
              config={config}
              disabled={!!busy}
              run={run}
              note={note}
            />
          ) : (
            <section className="panel">
              <p className="muted">
                {NETWORK === "devnet" && role === "admin"
                  ? "Pegá el MNEMONIC de off-chain/.env.local para actuar como admin."
                  : "Conectá una billetera para empezar."}
              </p>
              {NETWORK === "devnet" && role === "admin" && !session && (
                <AdminImport onDone={() => connectDemo("admin")} />
              )}
            </section>
          )}
          <Governance
            session={session}
            config={config}
            isAdmin={isAdmin}
            disabled={!!busy}
            run={run}
            note={note}
          />
        </aside>

        <section className="streams panel">
          <div className="panel-head">
            <h3>Streams</h3>
            <div className="seg small">
              <button className={filter === "all" ? "on" : ""} onClick={() => setFilter("all")}>
                Todos ({streams.length})
              </button>
              <button className={filter === "mine" ? "on" : ""} onClick={() => setFilter("mine")}>
                Míos
              </button>
            </div>
          </div>
          <div className="scroll grid-streams">
            {visible.length === 0 && (
              <p className="muted empty">
                No hay streams{filter === "mine" ? " tuyos" : ""}. Abrí uno desde el panel de la izquierda.
              </p>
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
                  run={run}
                  note={note}
                />
              ))}
          </div>
        </section>

        <aside className="activity panel">
          <div className="panel-head">
            <h3>Actividad</h3>
          </div>
          <div className="scroll">
            {log.length === 0 && <p className="muted small">Las transacciones que firmes aparecen acá.</p>}
            <ul className="log">
              {log.map((l, i) => (
                <li key={i}>
                  <span>{l.text}</span>
                  <small className="muted">
                    {new Date(l.at).toLocaleTimeString()}
                    {l.tx && <> · <code>{l.tx.slice(0, 10)}…</code></>}
                  </small>
                </li>
              ))}
            </ul>
          </div>
          <p className="foot muted small">
            Cancelar funciona aunque el protocolo esté en pausa: los fondos nunca quedan atrapados.
          </p>
        </aside>
      </main>
    </div>
  );
}

function Kpi(props: { label: string; value: string; sub: string; accent?: boolean; progress?: number }) {
  return (
    <div className="kpi">
      <small>{props.label}</small>
      <b className={props.accent ? "accent" : ""}>{props.value}</b>
      <small className="muted">{props.sub}</small>
      {props.progress !== undefined && (
        <div className="bar thin">
          <div className="bar-fill" style={{ width: `${Math.min(100, props.progress)}%` }} />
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
  const shownFee = fee < 1_000_000n ? 1_000_000n : fee;
  const perSecond = Number(minutes) > 0 ? Number(total) / 1e6 / (Number(minutes) * 60) : 0;

  const submit = () =>
    run("Abriendo stream", async () => {
      const now = Date.now();
      const { built, id } = await session.caudal.createStream({
        recipient: recipient.trim(),
        total,
        start: now,
        end: now + Number(minutes) * 60_000,
      });
      const tx = await signAndSubmit(built);
      note(`Stream ${id.slice(0, 6)} abierto: ${ada} ADA en ${minutes} min`, tx);
      await waitForTx(session.provider, tx);
    });

  return (
    <section className="panel">
      <h3>Abrir un stream</h3>
      <p className="muted small">El monto se bloquea en el contrato y se libera mientras corre el tiempo.</p>
      <label>
        Trabajador (dirección)
        <div className="row">
          <input value={recipient} onChange={(e) => setRecipient(e.target.value)} placeholder="addr_test1…" />
          {workerAddr && (
            <button className="btn-ghost" onClick={() => setRecipient(workerAddr)}>
              Demo
            </button>
          )}
        </div>
      </label>
      <div className="row">
        <label>
          Monto total (ADA)
          <input value={ada} onChange={(e) => setAda(e.target.value)} inputMode="decimal" />
        </label>
        <label>
          Duración (min)
          <input value={minutes} onChange={(e) => setMinutes(e.target.value)} inputMode="numeric" />
        </label>
      </div>
      <dl className="facts">
        <div><dt>Fluye a</dt><dd>{perSecond.toFixed(6)} ADA/s</dd></div>
        <div><dt>Comisión ({config.feeBps / 100} %)</dt><dd>{formatAda(shownFee, 2)} ADA</dd></div>
        <div><dt>Depósito reembolsable</dt><dd>{formatAda(BigInt(session.deployment.minDeposit), 0)} ADA</dd></div>
      </dl>
      <button
        className="btn-primary wide"
        disabled={disabled || config.paused || !recipient.trim() || total <= 0n}
        onClick={submit}
      >
        {config.paused ? "Protocolo en pausa" : "Abrir stream"}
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
  nameOf,
  run,
  note,
}: {
  stream: Stream;
  now: number;
  session: Session;
  paused: boolean;
  disabled: boolean;
  nameOf: (address: string) => string;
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
  const status = paused ? "en pausa" : done ? "terminado" : now < d.start ? "programado" : "activo";

  const claim = () =>
    run("Cobrando", async () => {
      const { built, amount } = await session.caudal.claim(stream);
      const tx = await signAndSubmit(built);
      note(`Cobraste ${formatAda(amount, 2)} ADA (stream ${stream.id.slice(0, 6)})`, tx);
      await waitForTx(session.provider, tx);
    });

  const cancel = () =>
    run("Cancelando", async () => {
      const { built, toRecipient } = await session.caudal.cancel(stream);
      const tx = await signAndSubmit(built);
      note(`Stream ${stream.id.slice(0, 6)} cancelado: ${formatAda(toRecipient, 2)} ADA al trabajador`, tx);
      await waitForTx(session.provider, tx);
    });

  return (
    <article className="stream">
      <div className="stream-head">
        <div>
          <b>{nameOf(d.recipient)}</b>
          <small className="muted">
            de {nameOf(d.sender)} · #{stream.id.slice(0, 8)}
          </small>
        </div>
        <span className={`pill pill-${status.replace(" ", "-")}`}>{status}</span>
      </div>
      <small className="muted">Disponible</small>
      <div className="amount">
        {formatAda(available, 4)} <span>ADA</span>
      </div>
      <div className="bar">
        <div className="bar-fill" style={{ width: `${Math.min(100, pct)}%` }} />
        <div className="bar-claimed" style={{ width: `${Math.min(100, claimedPct)}%` }} />
      </div>
      <div className="row space small muted">
        <span>{formatAda(flowed, 2)} de {formatAda(d.total, 2)} ADA</span>
        <span>cobrado {formatAda(d.withdrawn, 2)}</span>
      </div>
      <div className="stream-foot">
        <small className="muted">{timeLeft(d.end - now)}</small>
        <div className="row">
          {isSender && (
            <button className="btn-ghost" disabled={disabled} onClick={cancel}>
              Cancelar
            </button>
          )}
          {isRecipient && (
            <button
              className="btn-primary"
              disabled={disabled || paused || available <= 0n}
              onClick={claim}
              title={paused ? "Protocolo en pausa: los cobros están deshabilitados" : ""}
            >
              Cobrar {formatAda(available, 2)} ADA
            </button>
          )}
        </div>
      </div>
    </article>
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
      note(`Se aplica después de ${new Date(applyAfter).toLocaleTimeString()} (time-lock)`);
      await waitUntilChain(session.provider, applyAfter);
      const apply = await session.settings.apply();
      const tx = await signAndSubmit(apply);
      note(`Aplicado: pausa=${target.paused}, fee=${target.feeBps} bps`, tx);
      await waitForTx(session.provider, tx);
    });

  return (
    <section className="panel">
      <div className="panel-head">
        <h3>Gobernanza</h3>
        {config && (
          <span className={`pill ${config.paused ? "pill-en-pausa" : "pill-activo"}`}>
            {config.paused ? "en pausa" : "activo"}
          </span>
        )}
      </div>
      {config?.pending && (
        <p className="small muted">
          Pendiente: pausa={String(config.pending.paused)}, fee={config.pending.feeBps} bps
        </p>
      )}
      {config && isAdmin ? (
        <>
          <div className="row">
            {config.paused ? (
              <button
                className="btn-primary"
                disabled={disabled}
                onClick={() => change({ paused: false, feeBps: config.feeBps }, "Reanudando")}
              >
                ▶ Reanudar
              </button>
            ) : (
              <button
                className="btn-danger"
                disabled={disabled}
                onClick={() => change({ paused: true, feeBps: config.feeBps }, "Pausando")}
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
              disabled={disabled || !/^\d+$/.test(fee)}
              onClick={() => change({ paused: config.paused, feeBps: Number(fee) }, "Cambiando fee")}
            >
              Fijar
            </button>
          </div>
          <p className="small muted">Propuesta + time-lock de Settings (contracts-library): ~3 min.</p>
        </>
      ) : (
        <p className="small muted">
          Pausa y comisión las controla la clave admin, con time-lock. La comisión nunca puede superar el
          tope fijado en el contrato.
        </p>
      )}
    </section>
  );
}
