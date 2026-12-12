import { useMemo, useState } from "react";

import {
  buildPassport,
  CaudalContract,
  caudalParamsFor,
  canonicalize,
  checkPassport,
  type CaudalDeployment,
  type HistoryEvent,
  type PassportCheck,
  type PassportEnvelope,
  type PassportMetrics,
  type PassportNetwork,
  parsePassport,
  StreamHistory,
} from "../../off-chain/src/index.ts";
import {
  formatAda,
  friendlyError,
  historySource,
  NET_LABEL,
  NETWORK,
  type Provider,
  resolveNetwork,
  SIM,
  type Wallet,
} from "./caudal";

// Income passport (idea from Marcos Zinga's caudal-app): the worker signs,
// with their own wallet, a summary of what they earned through Caudal. Anyone
// can verify it at #/pasaporte: the signature, that it is about this contract,
// and every figure recomputed from the chain. Nothing is uploaded anywhere:
// the worker downloads the file and shares it.

const PASSPORT_NET: PassportNetwork =
  NETWORK === "preprod" ? "preprod" : "devnet";
// Caudal runs only on test networks (devnet, preprod) for now.
const NETWORK_ID = 0;

const ada = (lovelace: string) => `${formatAda(BigInt(lovelace), 2)} ADA`;
const day = (ms: number | null) =>
  ms === null ? "—" : new Date(ms).toLocaleDateString("es-AR");

function MetricsTable({ m }: { m: PassportMetrics }) {
  const rows: [string, string][] = [
    ["Ganado en el período", ada(m.earned)],
    ["Ya cobrado", ada(m.settled)],
    ["Disponible para cobrar", ada(m.claimable)],
    ["Comprometido por las empresas", ada(m.contracted)],
    ["Promedio mensual", ada(m.averageMonthly)],
    [
      "Pagos",
      `${m.streams} (${m.activeStreams} activos, ${m.closedStreams} cerrados)`,
    ],
    ["Empresas que le pagaron", String(m.employers)],
    [
      "Período",
      `${day(m.firstPayment)} → ${day(m.lastPayment)} (${m.daysCovered} días)`,
    ],
  ];
  return (
    <dl className="passport-metrics">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Worker side: build, sign and download the passport. */
export function PassportCard({
  events,
  wallet,
  address,
  scriptAddress,
  policyId,
}: {
  events: HistoryEvent[];
  wallet: Wallet;
  address: string;
  scriptAddress: string;
  policyId: string;
}) {
  const [privateMode, setPrivateMode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const build = (snapshotAt: number) =>
    buildPassport({
      events,
      workerAddress: address,
      network: PASSPORT_NET,
      scriptAddress,
      policyId,
      snapshotAt,
      privateMode,
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const preview = useMemo(() => build(Date.now()), [events, address, privateMode]);

  const sign = async () => {
    setErr(null);
    setDone(null);
    setBusy(true);
    try {
      // One fixed snapshot: the file holds exactly the figures that were signed.
      const payload = build(Date.now());
      const sig = await (
        wallet as {
          signData(
            payload: string,
            address?: string,
          ): Promise<{ key: string; signature: string }>;
        }
      ).signData(canonicalize(payload), address);
      const envelope: PassportEnvelope = {
        payload,
        signature: { key: sig.key, signature: sig.signature },
      };
      const name = `caudal-pasaporte-${new Date(payload.snapshotAt).toISOString().slice(0, 10)}.json`;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(
        new Blob([JSON.stringify(envelope, null, 2)], {
          type: "application/json",
        }),
      );
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      setDone(name);
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card passport" aria-labelledby="passport-title">
      <h2 id="passport-title">Pasaporte de ingresos</h2>
      <p className="muted small">
        Una constancia de lo que ganaste con Caudal, firmada con tu wallet. Sirve
        para mostrar ingresos (por ejemplo, para alquilar) sin recibos en papel:
        cualquiera puede comprobarla contra la cadena en{" "}
        <a className="btn-link" href="#/pasaporte">
          Verificar un pasaporte
        </a>
        . Firmar no mueve fondos ni publica nada.
      </p>
      <MetricsTable m={preview.metrics} />
      <label className="passport-private">
        <input
          type="checkbox"
          checked={privateMode}
          onChange={(e) => setPrivateMode(e.target.checked)}
        />{" "}
        Modo privado: solo totales, sin el detalle de cada pago ni las
        direcciones de las empresas
      </label>
      <div className="passport-actions">
        <button
          className="btn-primary"
          disabled={busy || preview.metrics.streams === 0}
          onClick={() => void sign()}
        >
          {busy ? "Esperando la firma…" : "Firmar y descargar"}
        </button>
        {preview.metrics.streams === 0 && (
          <span className="small muted">
            Todavía no recibiste pagos con Caudal.
          </span>
        )}
      </div>
      {done && (
        <p className="small" role="status">
          Listo: descargaste {done}. Compartilo con quien te lo pida.
        </p>
      )}
      {err && (
        <p className="small passport-err" role="alert">
          {err}
        </p>
      )}
    </section>
  );
}

/** Anyone: check a passport against the chain. */
export function PassportVerifier({
  provider,
  deployment,
}: {
  provider: Provider | null;
  deployment: CaudalDeployment | null;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<{
    env: PassportEnvelope;
    check: PassportCheck;
  } | null>(null);

  const verify = async (raw: string) => {
    setErr(null);
    setResult(null);
    setBusy(true);
    try {
      const env = parsePassport(raw);
      if (!provider || !deployment)
        throw new Error("No hay conexión con la red.");
      const network = await resolveNetwork(provider);
      // Read-only: nothing is ever signed from this page.
      const contract = new CaudalContract({
        provider,
        network,
        wallet: {} as never,
        params: caudalParamsFor(deployment, NETWORK_ID),
      });
      const events = await new StreamHistory(historySource(provider), {
        scriptAddress: contract.scriptAddress,
        policyId: contract.policyId,
        treasury: deployment.treasury,
        networkId: NETWORK_ID,
      }).refresh();
      const check = await checkPassport(env, events, {
        network: PASSPORT_NET,
        scriptAddress: contract.scriptAddress,
        policyId: contract.policyId,
      });
      setResult({ env, check });
    } catch (e) {
      setErr(e instanceof Error ? e.message : friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  const c = result?.check;
  const bound = !!c && c.binding.network && c.binding.script && c.binding.policy;
  const ok = !!c && c.signature && bound && c.chain === "match";
  const mark = (good: boolean) => (good ? "✓" : "✗");

  return (
    <div className="enter-wrap light">
      <main className="enter enter-public passport-page">
        <header className="ep-top">
          <a className="logo" href="#top" title="Qué es Caudal">
            Caudal
          </a>
          <span className={`netpill net-${SIM ? "demo" : NETWORK}`}>
            <i />{" "}
            {SIM ? (
              "DEMO · simulación local"
            ) : (
              <>
                Red de prueba · <b>{NET_LABEL}</b>
              </>
            )}
          </span>
        </header>
        <section className="panel join-card">
          <span className="ep-kicker">Verificar</span>
          <h1>Pasaporte de ingresos</h1>
          <p className="lead">
            Subí o pegá el archivo que te pasó el trabajador. Comprobamos su
            firma, que sea de este contrato y recalculamos cada cifra desde la
            cadena. El archivo no sale de tu navegador.
          </p>
          <label>
            Archivo del pasaporte (.json)
            <input
              type="file"
              accept="application/json,.json"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                const t = await f.text();
                setText(t);
                void verify(t);
              }}
            />
          </label>
          <label>
            O pegá su contenido
            <textarea
              rows={6}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder='{"payload": …, "signature": …}'
            />
          </label>
          <button
            className="btn-primary"
            disabled={busy || !text.trim()}
            onClick={() => void verify(text)}
          >
            {busy ? "Leyendo la cadena…" : "Verificar"}
          </button>
          {err && (
            <p className="passport-err" role="alert">
              {err}
            </p>
          )}
          {result && c && (
            <div
              className={`passport-result ${ok ? "is-ok" : "is-bad"}`}
              role="status"
            >
              <h2>
                {ok
                  ? "Pasaporte válido"
                  : "No se puede confiar en este pasaporte"}
              </h2>
              <ul>
                <li>
                  {mark(c.signature)} Firmado por la wallet del trabajador{" "}
                  <code>{result.env.payload.worker.address.slice(0, 24)}…</code>
                </li>
                <li>
                  {mark(bound)} Es de este contrato y esta red ({NET_LABEL})
                </li>
                <li>
                  {mark(c.chain === "match")}{" "}
                  {c.chain === "match"
                    ? "Las cifras coinciden con la cadena"
                    : `No coinciden con la cadena: ${c.mismatches.join(", ")}`}
                </li>
              </ul>
              <p className="small muted">
                Foto al{" "}
                {new Date(result.env.payload.snapshotAt).toLocaleString(
                  "es-AR",
                )}
                {result.env.payload.streams === undefined &&
                  " · modo privado (solo totales)"}
                . Cifras recalculadas desde la cadena:
              </p>
              <MetricsTable m={c.recomputed} />
            </div>
          )}
          <p className="small">
            <a className="btn-link" href="#top">
              ← Volver a Caudal
            </a>
          </p>
        </section>
      </main>
    </div>
  );
}
