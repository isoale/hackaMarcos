import { type ReactNode, useEffect, useState } from "react";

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
  NET_NAME,
  NETWORK,
  SIM,
  DEMO_ON_DEMAND,
  type Provider,
  historySource,
  resolveNetwork,
  shortAddr,
} from "./caudal";

// Public landing page. Like the dashboard, every figure comes from the chain:
// the live stream UTxOs, the Settings UTxO and the script's transaction history.
// Nothing here is sample data.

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

export function Landing({
  provider,
  deployment,
}: {
  provider: Provider | null;
  deployment: CaudalDeployment | null;
}) {
  const [live, setLive] = useState<Live | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  // Without a deployment (e.g. preprod not launched yet) the page still
  // explains the product; only the live figures are missing.
  const offline = !provider || !deployment;
  // Arriving with "#como" (e.g. from the app's "Ver cómo funciona"): the
  // section only exists after this render, so scroll to it now.
  useEffect(() => {
    const id = location.hash.slice(1);
    if (id && id !== "top") document.getElementById(id)?.scrollIntoView();
  }, []);
  const wait = offline ? "—" : "…";
  useEffect(() => {
    if (!provider || !deployment) return;
    let stop = false;
    let history: StreamHistory | null = null;
    const load = async () => {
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
        const [streams, settings, events] = await Promise.all([
          contract.listStreams(),
          contract.settings(),
          history.refresh().catch(() => null),
        ]);
        const acct = events ? summarize(events, () => "") : null;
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
        }
      } catch (e) {
        if (!stop) setError(e instanceof Error ? e.message : String(e));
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
  }, [provider, deployment]);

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
  const featured = [...flowing].sort((a, b) =>
    b.datum.total > a.datum.total ? 1 : -1,
  )[0];
  const fee = live
    ? `${(live.feeBps / 100).toLocaleString("es-AR", { maximumFractionDigits: 2 })} % (mín. 1 ADA)`
    : wait;

  return (
    <div className="landing light">
      <a className="skip" href="#main">
        Saltar al contenido
      </a>
      <nav className="lnav">
        <a href="#top" className="lnav-brand">
          <span className="dot dot-live" /> Caudal
        </a>
        <span className={`netbadge net-${SIM ? "demo" : NETWORK}`}>
          {NET_LABEL}
        </span>
        <a href="#como">Cómo funciona</a>
        <a href="#seguridad">Seguridad</a>
        <a href="#preguntas">Preguntas</a>
        <a href="#/app" className="btn-primary lnav-cta">
          Abrir la app
        </a>
      </nav>

      <main id="main">
        <section className="lhero" id="top">
          <div>
            <p className="eyebrow">
              Pagos por segundo sobre Cardano · {NET_NAME}
            </p>
            <h1>El sueldo se suelta segundo a segundo.</h1>
            <p className="lead">
              La empresa deposita el monto una sola vez y la plata se libera
              sola. El trabajador entra, ve cuánto tiene disponible y cobra
              cuando quiere. Si la empresa cancela, el trabajador cobra lo
              trabajado y el resto vuelve.
            </p>
            <div className="row">
              <a href="#/app" className="btn-primary big">
                Abrir la app
              </a>
              <a href="#como" className="link">
                Ver cómo funciona
              </a>
            </div>
            <p className="small muted">
              Contrato en Aiken + Settings de la contracts-library de IOG ·
              comisión {fee} al crear · pausa de emergencia que nunca retiene
              sueldos
            </p>
          </div>

          <div className="lcard">
            {featured ? (
              <FeaturedStream stream={featured} now={now} />
            ) : (
              <div>
                <div className="lcard-head">
                  <b>Ningún stream fluyendo ahora</b>
                  <span className="chip">
                    {live
                      ? SIM
                        ? "simulado"
                        : "en vivo"
                      : offline
                        ? "próximamente"
                        : "conectando…"}
                  </span>
                </div>
                <p className="muted">
                  Cuando una empresa abra un stream en {NET_NAME}, acá vas a ver
                  su saldo subir segundo a segundo
                  {SIM
                    ? " (en la demo, simulado)."
                    : ", leído directo de la cadena."}
                </p>
                <a href="#/app" className="btn-primary">
                  Abrir el primero
                </a>
              </div>
            )}
            <p className="small muted lcard-foot">
              {featured
                ? SIM
                  ? "Stream de ejemplo de la demo simulada (sin blockchain)."
                  : "Stream real, leído de la cadena ahora mismo. Es solo para mirar: esta página no firma ni mueve fondos."
                : ""}
              {error ? ` No pude leer la cadena: ${error}` : ""}
            </p>
          </div>
        </section>

        <section className="lstats" aria-label="El protocolo en vivo">
          <Stat
            label="Streams activos"
            value={live ? String(ada.length) : wait}
          />
          <Stat
            label="ADA bloqueados en el contrato"
            value={live ? formatAda(locked, 2) : wait}
          />
          <Stat
            label="Fluyendo ahora"
            value={live ? `${formatAda(perHour, 2)} ADA/h` : wait}
          />
          <Stat
            label="Pagado a trabajadores"
            value={
              live?.paidToWorkers != null
                ? `${formatAda(live.paidToWorkers, 2)} ADA`
                : wait
            }
          />
          <Stat
            label="Protocolo"
            value={
              live
                ? live.paused
                  ? "en pausa"
                  : "activo"
                : offline
                  ? "próximamente"
                  : "…"
            }
            tone={live?.paused ? "warn" : "ok"}
          />
        </section>
        <p className="small muted lpublic">
          Datos de{" "}
          {SIM
            ? DEMO_ON_DEMAND
              ? "una demo simulada en tu navegador (sin blockchain; la app real está en Cardano Preprod)"
              : "una demo simulada en tu navegador (sin blockchain; el contrato real se publica en preprod en breve)"
            : NETWORK === "devnet"
              ? "un devnet local (red de prueba, el ADA no tiene valor)"
              : "Cardano Preprod (red de prueba pública)"}
          . Las direcciones y los montos en Cardano son públicos: cualquiera
          puede verlos en un explorador.
        </p>
        {offline && (
          <p className="lpending">
            La app en {NETWORK === "preprod" ? "Cardano Preprod" : NETWORK} se
            habilita en breve. Mientras tanto podés ver cómo funciona y revisar
            el código; los números en vivo aparecen apenas el contrato esté
            publicado.
          </p>
        )}
        {live?.pending && (
          <p className="hint-warn small lpending">
            Cambio de gobernanza anunciado: pausa=
            {live.pending.paused ? "sí" : "no"}, comisión=
            {live.pending.feeBps} bps. No puede aplicarse antes de{" "}
            {new Date(live.pending.applyAfter).toLocaleString("es-AR", {
              hour12: false,
            })}
            .
          </p>
        )}

        <section id="como" className="lsection">
          <h2>Tres pasos, cero planillas</h2>
          <p className="muted">
            La plata no queda en la cuenta de nadie: queda en un contrato que
            solo paga lo que el tiempo ya justificó.
          </p>
          <div className="lsteps">
            <Step n="01" title="La empresa abre el stream">
              Una transacción acuña un NFT único y bloquea el monto en el
              script. Desde ese momento la plata ya no está en la wallet de
              nadie.
            </Step>
            <Step n="02" title="El saldo se devenga solo">
              El contrato calcula cuánto corresponde por segundo. Nadie firma
              nada para que avance: el tiempo hace el trabajo.
            </Step>
            <Step n="03" title="El trabajador cobra cuando quiere">
              Retira lo disponible y el stream sigue con el resto. El último
              cobro cierra el stream y le devuelve el depósito a la empresa. Si
              la empresa cancela, el trabajador cobra lo trabajado y el sobrante
              vuelve.
            </Step>
          </div>
        </section>

        <section id="seguridad" className="lsection">
          <h2>Qué garantiza el contrato</h2>
          <p className="muted">
            Son invariantes del validador, no promesas de la interfaz. Incluye
            71 pruebas automatizadas contra distintos intentos de alterar pagos,
            más un recorrido de punta a punta en un devnet. Todavía no tiene una
            auditoría formal externa.
          </p>
          <div className="lsteps">
            <Step title="Nunca paga de más">
              Solo se puede retirar lo devengado hasta el inicio del rango de
              validez de la transacción, con redondeo hacia abajo. El contrato
              no confía en el reloj de nadie.
            </Step>
            <Step title="No se cobra dos veces">
              Cada cobro reescribe el estado del stream: lo retirado solo sube y
              el resto queda bloqueado con el valor exacto. Una transacción no
              puede tocar dos streams.
            </Step>
            <Step title="La pausa no retiene sueldos">
              La pausa solo frena la creación de streams nuevos. Cobrar y
              cancelar no leen la configuración: funcionan siempre, aunque el
              protocolo esté en pausa.
            </Step>
            <Step title="Solo el dueño de cada rol firma">
              Cobra solo el trabajador, cancela solo la empresa. Un stream falso
              sin el NFT no se puede gastar como si fuera real.
            </Step>
            <Step title="Cambios con aviso">
              Pausa y comisión se anuncian primero y se aplican después de un
              time-lock (24 h en redes públicas). La comisión tiene un tope fijo
              en el script.
            </Step>
            <Step title="Todo es verificable">
              {live && !SIM ? (
                <>
                  Contrato:{" "}
                  <code title={live.scriptAddress}>
                    {shortAddr(live.scriptAddress)}
                  </code>
                  .
                  {live.created != null &&
                    ` ${live.created} streams creados en ${NET_NAME}.`}
                </>
              ) : (
                <>
                  El código del contrato, las pruebas y la especificación son
                  públicos en{" "}
                  <a
                    className="link"
                    href="https://github.com/isoale/hackaMarcos"
                    target="_blank"
                    rel="noreferrer"
                  >
                    GitHub
                  </a>
                  . La dirección del contrato aparece acá apenas esté publicado
                  en {SIM ? "Cardano Preprod" : NET_NAME}.
                </>
              )}
            </Step>
          </div>
        </section>

        <section id="preguntas" className="lsection">
          <h2>Preguntas que van a hacer</h2>
          <div className="faq">
            <details>
              <summary>¿Qué pasa si la empresa cancela el stream?</summary>
              <p>
                La cancelación paga al trabajador todo lo devengado hasta ese
                momento, en la misma transacción, y devuelve a la empresa lo que
                faltaba devengar más el depósito. La empresa no puede fechar la
                cancelación hacia atrás para pagar menos.
              </p>
            </details>
            <details>
              <summary>¿Se puede cobrar dos veces lo mismo?</summary>
              <p>
                No. El stream guarda cuánto se retiró y el contrato exige que
                ese número solo suba, que el resto quede bloqueado con el valor
                exacto y que cada transacción toque un solo stream.
              </p>
            </details>
            <details>
              <summary>¿Qué pasa si el protocolo se pausa?</summary>
              <p>
                No se pueden abrir streams nuevos. Los que ya existen siguen
                corriendo: el trabajador cobra lo ganado y la empresa puede
                cancelar. Ni el admin puede congelar sueldos ya devengados.
              </p>
            </details>
            <details>
              <summary>¿Cuánto cuesta?</summary>
              <p>
                Una comisión única al crear el stream ({fee}, con tope fijo en
                el contrato) más el costo de red de cada transacción. Cobrar no
                paga comisión. La empresa deja un depósito chico (unos 3 ADA)
                que vuelve cuando el stream se cierra.
              </p>
            </details>
            <details>
              <summary>¿Necesito una cuenta?</summary>
              <p>
                No hay usuario ni contraseña: la identidad es tu wallet y los
                permisos salen de la cadena.
                {SIM
                  ? " Mientras tanto, la demo simulada trae billeteras de prueba para empresa, trabajador y admin."
                  : NETWORK === "devnet"
                    ? " En el devnet local la app trae billeteras de prueba para empresa, trabajador y admin."
                    : " Funciona con wallets CIP-30 como Lace o Eternl."}
              </p>
            </details>
            <details>
              <summary>¿Esto ya está corriendo en Cardano?</summary>
              <p>
                {SIM
                  ? DEMO_ON_DEMAND
                    ? "Sí, en Cardano Preprod. Esta página es la demo simulada (sin blockchain); la app real está en la misma dirección sin «?demo»."
                    : "Todavía no: el contrato está listo y probado, y se publica en Cardano Preprod en breve. Mientras tanto, la app corre como demo simulada en tu navegador, con las mismas reglas del contrato."
                  : `Sí: esta página lee los streams reales de ${NETWORK} ahora mismo. Cada número de arriba sale de la cadena, no de una base de datos.`}
              </p>
            </details>
          </div>
        </section>

        <section className="lsection lcta">
          <h2>Conectá la wallet y abrí el primero</h2>
          <p className="muted">
            {SIM
              ? DEMO_ON_DEMAND
                ? "Estás en la demo simulada: sin blockchain ni firmas reales. En la app real, los streams son reales y los firma tu wallet."
                : "Probalo en la demo simulada: sin blockchain ni firmas reales. Cuando el contrato esté en preprod, los streams van a ser reales y firmados por tu wallet."
              : "Streams reales, firmados por tu wallet. La empresa puede cancelar cuando quiera y el trabajador cobra cuando quiere."}
          </p>
          <div className="row">
            <a href="#/app" className="btn-primary big">
              Abrir la app
            </a>
            {DEMO_ON_DEMAND && !SIM && (
              <a href="/?demo#/app" className="btn-ghost big btn-a">
                Probar la demo simulada
              </a>
            )}
            {NETWORK !== "devnet" && availableCip30().length === 0 && (
              <>
                <a
                  className="link"
                  href="https://www.lace.io/"
                  target="_blank"
                  rel="noreferrer"
                >
                  Descargar Lace
                </a>
                <a
                  className="link"
                  href="https://eternl.io/"
                  target="_blank"
                  rel="noreferrer"
                >
                  Descargar Eternl
                </a>
              </>
            )}
          </div>
        </section>
      </main>
      <footer className="lfoot small muted">
        Caudal · Cardano DevX Hackathon · {NET_NAME}
      </footer>
    </div>
  );
}

function FeaturedStream({ stream, now }: { stream: Stream; now: number }) {
  const d = stream.datum;
  const earned = accrued(d.total, d.start, d.end, now);
  const available = earned - d.withdrawn;
  const pct = Number((earned * 1000n) / d.total) / 10;
  const days = Math.max(0, Math.ceil((d.end - now) / 86_400_000));
  const mins = Math.max(0, Math.ceil((d.end - now) / 60_000));
  return (
    <div>
      <div className="lcard-head">
        <div>
          <b>{SIM ? "Stream de ejemplo" : "Stream en vivo"}</b>
          <div className="small muted">
            #{stream.id.slice(0, 6)} · solo puede cobrarlo el trabajador, desde
            su wallet
          </div>
        </div>
        <span className="chip chip-live">devengando</span>
      </div>
      <div className="small muted">Disponible ahora</div>
      <div className="lbig">
        {formatAda(available, 4)} <span>ADA</span>
      </div>
      <div className="small muted">
        de {formatAda(d.total, 2)} ADA · termina en{" "}
        {days >= 2 ? `${days} días` : `${mins} min`}
      </div>
      <div className="bar">
        <i className="bar-fill" style={{ width: `${pct}%` }} />
      </div>
      <div className="lcard-row">
        <div>
          <div className="small muted">Cobrado</div>
          <b>{formatAda(d.withdrawn, 4)} ADA</b>
        </div>
        <span className="lreadonly" title="Esta tarjeta solo muestra datos">
          Solo lectura
        </span>
      </div>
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
