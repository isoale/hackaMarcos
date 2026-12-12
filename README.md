# Caudal: tu sueldo fluye por segundo
[![CI](https://github.com/isoale/hackaMarcos/actions/workflows/ci.yml/badge.svg)](https://github.com/isoale/hackaMarcos/actions/workflows/ci.yml)

**Caudal** es payroll en streaming sobre Cardano. Un empleador deposita el sueldo
una vez y ese dinero "fluye" al trabajador segundo a segundo. El trabajador cobra
lo acumulado cuando quiere, sin esperar a fin de mes, y el empleador puede cortar
el stream en cualquier momento: lo ya ganado va al trabajador y el resto vuelve.

Pensado para freelancers y equipos remotos de LatAm que cobran en cripto o
stablecoins: sin intermediarios, sin retención de pagos, con reglas verificables
on-chain.

**Equipo (brigada):** [isoale](https://github.com/isoale) · [marcoszinga94](https://github.com/marcoszinga94)

## Cómo funciona

```
Empleador ──crear──▶ [ UTxO del stream + NFT único ] ──cobrar──▶ Trabajador
                          │                      ▲
                          └──── cancelar ────────┘  (lo ganado → trabajador,
                                                     el resto → empleador)
Admin ──(propone + aplica)──▶ Settings: { pausa, comisión }   ◀── leído por el contrato
```

- **Un validator** (`on-chain/validators/caudal.ak`) hace de política de minteo
  y de script de gasto. Cada stream lleva un **NFT único** derivado de un UTxO
  consumido, así que no se pueden falsificar ni duplicar streams.
- **Claim:** solo el destinatario. Cobra `acumulado − ya_retirado`, calculado
  con el límite inferior del rango de validez (redondeo hacia abajo; el último
  cobro es exacto). El UTxO se recrea en la misma dirección con el datum
  actualizado y el valor exacto.
- **Cancel:** solo el emisor. Paga lo acumulado al trabajador, quema el NFT y
  devuelve el resto.
- **Pausa:** solo frena la creación de streams nuevos. **Cobrar y cancelar
  funcionan siempre**, aunque el protocolo esté en pausa: el admin nunca puede
  retener sueldos ya ganados.
- **Gobernanza:** pausa y comisión viven en un **Settings** de la
  [contracts-library](https://github.com/input-output-hk/contracts-library) de
  IOG, que el contrato lee como input de referencia. Cada cambio se propone y se
  aplica después de un time-lock (24 h por defecto en redes públicas), así que
  todos ven el cambio antes de que entre en vigor. Hoy la autoridad es **una
  sola clave** (ver [Gobernanza](#gobernanza-hoy-y-próxima-etapa)). La comisión tiene un tope fijo en el script
  (`max_fee_bps`), así que ni el admin puede subirla por encima.
- **Modelo de negocio:** 0,30 % (30 bps) al crear el stream, a la tesorería,
  con un **mínimo de 1 ADA** por pago (una salida de Cardano no puede llevar
  menos). En pagos chicos el mínimo pesa más: en uno de 20 ADA la comisión es
  1 ADA, un 5 % efectivo; en uno de 100 ADA, 1 %; recién desde ~334 ADA se
  cobra el 0,30 %. La app muestra ese porcentaje efectivo antes de firmar. Más
  un plan SaaS para empresas (panel, reportes, nómina multi-empleado).

- **Pasaporte de ingresos:** el trabajador firma con su wallet una constancia
  de lo que ganó con Caudal y la descarga como archivo. Cualquiera (un
  propietario, una financiera) la verifica en `#/pasaporte`: la firma, que sea
  de este contrato y **cada cifra recalculada desde la cadena**. No mueve
  fondos ni publica nada; tiene modo privado (solo totales).
- **Nómina en planilla:** la empresa importa el equipo desde Excel (.xlsx),
  CSV o **pegando las celdas** copiadas de Excel o Google Sheets, y ve un
  resumen: cuántos tienen pago activo, cuántos no y cuánto cuesta el período.

La especificación completa, con invariantes y límites conocidos, está en
[`spec/caudal.md`](spec/caudal.md).

**Documentación:** [guía de uso](docs/guia.md) · [seguridad](docs/seguridad.md)
(qué puede y qué no la clave admin, invariantes, revisión interna) ·
[preguntas frecuentes](docs/faq.md) · [evidencia de pruebas](docs/test-evidence.md).

## Probarlo en tu PC (devnet local)

Requisitos: WSL/Linux o macOS con `just`, Node 22, Aiken y Yaci DevKit
(`npm i -g @bloxbean/yaci-devkit`).

```bash
# 1. Terminal A: levantar el devnet (dejarlo corriendo)
just devnet

# 2. Terminal B: billetera admin + lanzar el protocolo (una sola vez por devnet)
cp off-chain/.env.example off-chain/.env.local
just -f off-chain/Justfile new-wallet        # copiá las 24 palabras en MNEMONIC= de off-chain/.env.local
just -f off-chain/Justfile settings-init 0   # crea Settings (fee 30 bps, sin time-lock para la demo) y escribe deployments/devnet.json

# 3. Terminal B: la app web
just frontend                                # http://localhost:5173
```

En la app, en devnet:

1. Elegí **Trabajador** (se crea su billetera de prueba), después **Empleador**,
   y tocá **Fondear** para recibir ADA de prueba.
2. Creá un stream: **Trabajador demo** completa la dirección. Vas a ver el
   contador subir en vivo.
3. Pasá a **Trabajador**, fondealo y tocá **Cobrar**.
4. **Admin del protocolo:** pegá el MNEMONIC de `off-chain/.env.local` y probá
   **Pausar** (tarda ~3 min). Con el protocolo en pausa no se pueden abrir
   streams nuevos, pero Cobrar y Cancelar siguen funcionando.

Todo también se puede hacer por CLI:

```bash
just -f off-chain/Justfile stream-create <addr> <ada> <minutos>
just -f off-chain/Justfile stream-list
just -f off-chain/Justfile stream-claim <id>
just -f off-chain/Justfile stream-cancel <id>
just -f off-chain/Justfile pause        # también: unpause, set-fee <bps>
```

Si reiniciás el devnet, la cadena arranca de cero: corré `settings-init` de nuevo.

## Probarlo en Preprod: crear → cobrar → cancelar

Guion reproducible con dos cuentas de prueba, sin fondos reales y sin pegar
frases semilla en ninguna web:

1. **Wallets.** Instalá la extensión [Lace](https://www.lace.io/) o
   [Eternl](https://eternl.io/) en Chrome, Brave o Edge. Creá dos cuentas
   (*Empresa* y *Trabajador*) y pasá la red a **Preprod**.
2. **tADA.** Pedí ADA de prueba para la cuenta Empresa en el
   [faucet de Cardano](https://docs.cardano.org/cardano-testnets/tools/faucet)
   (Preprod). La cuenta Trabajador necesita unos 5 tADA para el costo de red al
   cobrar.
3. **Crear.** Abrí https://hackamarcos-frontend.vercel.app → «Abrir la app en
   Cardano Preprod» → conectá la cuenta Empresa → «+ Crear pago»: pegá la
   dirección del Trabajador, 20 ADA, 1 hora. Revisá la pantalla previa (red,
   monto, destinatario, comisión, depósito y costo de red) y firmá. En ~20 s
   aparece en «Pagos en curso».
4. **Cobrar.** Cambiá a la cuenta Trabajador en la wallet y recargá. Vas a ver
   el saldo subir cada segundo. «Cobrar» → revisá → firmá. El pago sigue con el
   resto.
5. **Cancelar.** Volvé a la cuenta Empresa → en el pago, «Cancelar pago» →
   revisá → firmá. El trabajador recibe lo ganado hasta ese momento y el resto
   más el depósito vuelve a la empresa.
6. **Verificar.** Cada paso tiene su transacción en
   [Cardanoscan Preprod](https://preprod.cardanoscan.io/address/addr_test1wql5n6a7rryrnu56qwca8yg7fxl4kawztec28ysm6se742sx2ghx7).

Sin wallet: https://hackamarcos-frontend.vercel.app/?demo hace el mismo
recorrido con billeteras demo, simulado en el navegador (sin blockchain).

### Prueba real en Preprod (12-dic-2026)

Un ciclo completo con el contrato que se entrega (con los arreglos R1–R4),
hecho con la CLI de este repo (`off-chain/`): empresa = billetera admin,
trabajador = otra billetera de prueba. Cada link abre la transacción en el
explorador:

| Paso | Qué pasó | Transacción |
| --- | --- | --- |
| Crear | La empresa abre un pago de 20 ADA por 15 minutos (+ comisión 1 ADA + depósito 3 ADA), firmado por ella | [`b0d2aa04…bb85ce`](https://preprod.cardanoscan.io/transaction/b0d2aa04105aa031623d5f760a84f96855d3b1a5917b1956610f3ab0b6bb85ce) |
| Cobrar | El trabajador retira 2,377777 ADA devengados; el pago sigue con el resto | [`ee252186…0089a7`](https://preprod.cardanoscan.io/transaction/ee2521865b6f92a6378b5944405767406709c036d9d8cbcc576adbdedc0089a7) |
| Cancelar | La empresa cancela: el trabajador recibe 3,2 ADA más ganados, el resto y el depósito vuelven y el NFT del pago se quema | [`3725531e…caf04c`](https://preprod.cardanoscan.io/transaction/3725531eb92504f943289c6b6006cce971bff3852cdaca406042502563caf04c) |

El ciclo anterior (11-dic) se hizo con la versión previa del contrato, en la
dirección `addr_test1wqn3nl…r0sump`, que ya no usa la app.

Para repetirlo desde la terminal (con `MNEMONIC` en `off-chain/.env.local`):

```bash
cd off-chain
npx tsx src/cli.ts stream create <direccion_trabajador> 20 15   # empresa
npx tsx src/cli.ts stream claim <id>                            # con la frase del trabajador
npx tsx src/cli.ts stream cancel <id>                           # empresa
```

## Build y tests

```bash
just build   # Aiken → blueprint, librería off-chain, bundle del frontend
just test    # 92 tests Aiken + 31 unit tests TS + e2e completo en un devnet efímero
cd frontend && npm test && npm run build && npm run e2e   # 11 unit + 3 de navegador (Playwright)
```

**Qué testeamos:** los tests son del validador propio de Caudal
(`on-chain/validators/caudal.ak`), no de la contracts-library. Settings viene
de la librería de IOG tal cual, sin modificar, y ya trae sus propios tests,
así que no los repetimos: lo que probamos es cómo Caudal lo **lee** (pausa,
comisión, tope `max_fee_bps`, valores mal formados). En total:

| Suite | Cantidad | Dónde |
| --- | --- | --- |
| Validador Caudal (Aiken): 19 `audit_*` y 8 `redteam_*` de las revisiones de seguridad, 8 `prop_*` de propiedades con fuzz, 5 `doublesat_*` | 92 | `on-chain/validators/caudal.ak` |
| Off-chain (armado de transacciones, historial, Settings, pasaporte de ingresos) | 31 unit + 1 e2e | `off-chain/src/*.test.ts` |
| Frontend (nómina, asistencia, invitaciones, pegado desde Excel) | 11 | `frontend/src/*.test.ts` |
| Navegador, en la demo simulada (Playwright): pegar el equipo, firmar y verificar un pasaporte, detectar uno adulterado | 3 | `frontend/e2e/*.spec.ts` |

El CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) corre todo en
cada push, incluido el e2e en un devnet Yaci **local** dentro del runner: no
usa preprod ni su faucet público, y cada paso espera a que su transacción esté
en un bloque antes del siguiente.

El e2e (`off-chain/src/stream.integration.test.ts`) levanta un devnet y recorre
el ciclo completo: lanzar Settings, crear un stream, un extraño intenta cobrar
(rechazado), el trabajador cobra, un stream corto se cobra entero después de
terminar (se cierra solo y devuelve el depósito), se pausa el protocolo (crear
se rechaza, cobrar sigue funcionando) y la cancelación paga al trabajador.

Los tests on-chain (`on-chain/validators/caudal.ak`) cubren, entre otros: cobro
por un tercero o por el emisor, cobrar más de lo acumulado o redondeando hacia
arriba, cobrar "el futuro" o con límite inferior infinito, continuación sin
output, con otro datum, con otra credencial de stake o con tokens basura, dos
streams en una misma transacción (doble satisfacción), UTxO falso sin NFT,
cancelación sin quemar el NFT o con fecha retroactiva, creación con comisión
impaga, depósito insuficiente, datum inválido o por encima del tope de
comisión, y todo el comportamiento de pausa. Los tests `audit_*` reproducen
cada hallazgo de una revisión de seguridad interna de diciembre de 2026 (no es
una auditoría formal externa): ningún robo de fondos encontrado; 1 hallazgo
medio y 5 bajos, todos corregidos. Una segunda pasada de red team (11-dic)
encontró 4 hallazgos bajos (R1–R4), corregidos con tests `redteam_*`: crear
exige la firma de quien paga, y las dos partes tienen que ser billeteras
normales. Los tests `prop_*` usan fuzzing para probar sobre miles de pagos
al azar que nunca se cobra más de lo devengado y que cobrado + pagado al
cancelar + reembolso siempre suma el total. Detalle en
[`spec/caudal.md`](spec/caudal.md) §8.

La salida real de todas las pruebas, con el devnet obligatorio, está en
[`docs/test-evidence.md`](docs/test-evidence.md).

## Costos medidos

Cada operación medida en el recorrido e2e sobre un devnet Yaci, que usa los
mismos parámetros de protocolo que Preprod. Las cifras salen del propio test
(`off-chain/src/stream.integration.test.ts` imprime la tabla al terminar):

| Operación | Fee (ADA) | Memoria | Pasos de CPU | Tamaño (bytes) |
| --- | ---: | ---: | ---: | ---: |
| Crear un pago (100 ADA) | 0,440819 | 410.657 | 145.052.985 | 5.605 |
| Cobrar (parcial) | 0,417573 | 214.276 | 81.101.919 | 5.439 |
| Cobro final (cierra el pago y quema el NFT) | 0,408072 | 191.934 | 65.466.297 | 5.278 |
| Cancelar (cierra el pago y quema el NFT) | 0,408050 | 191.649 | 65.383.372 | 5.278 |
| Pausar: proponer (Settings) | 0,313313 | 139.431 | 54.621.036 | 3.211 |
| Pausar: aplicar (Settings) | 0,310160 | 118.606 | 45.250.219 | 3.182 |

Contra los límites de una transacción de Cardano (14.000.000 de memoria,
10.000.000.000 de pasos de CPU, 16.384 bytes), crear un pago usa 2,9 % de la
memoria, 1,5 % de la CPU y 34 % del tamaño. Lo que más pesa es el tamaño: cada
transacción lleva el script completo (unos 4,7 KB). Publicarlo una vez como
*reference script* bajaría el fee de cada operación en alrededor de un tercio,
sin tocar el contrato; es la próxima optimización.

**Cuántos pagos entran en una transacción:** uno, a propósito. El contrato
exige un solo pago por transacción (I9) para que dos pagos nunca compartan un
mismo cobro o una misma salida (doble satisfacción). Por eso la nómina firma
una transacción por empleado. Los tests `doublesat_*` prueban que dos pagos
juntos se rechazan.

## Gobernanza: hoy y próxima etapa

**Hoy:** Settings tiene **una sola clave** de autorización (la del admin), con
un time-lock de 24 h entre proponer y aplicar.

| La clave admin **puede** | La clave admin **no puede** |
| --- | --- |
| Pausar la creación de streams nuevos (y reanudarla) | Mover, congelar ni retener los fondos de ningún stream |
| Cambiar la comisión de creación, hasta el tope `max_fee_bps` del script (1 %) | Subir la comisión por encima del 1 %, ni cambiar la de un stream ya creado |
| Proponer cambios que todos ven en la cadena 24 h antes de que se apliquen | Aplicar un cambio sin esperar el time-lock |
| | Impedir que el trabajador cobre o que la empresa cancele (no leen Settings) |

**Próxima etapa (no implementada, no la llamamos multifirma todavía):** una
autoridad `2 de 3`. La contracts-library ya acepta como autoridad una
credencial de script (patrón *withdraw-0*), así que el **código** del validador
de Caudal no cambia. Pero las autoridades son **parámetros** de Settings: cambiarlas
implica lanzar un Settings nuevo, y como el validador de streams está
parametrizado por la política de Settings, eso da **direcciones nuevas** (un
redespliegue). Los streams existentes seguirían en la dirección vieja hasta
cerrarse. Falta además registrar la credencial de script, armar las
transacciones con varias firmas y la UI para juntarlas.

## Privacidad

Caudal **no es una nómina confidencial**. La cadena es pública: montos, fechas,
direcciones del empleador y del trabajador, y la relación entre ellas se pueden
ver en cualquier explorador. La app solo ordena la vista (cada rol ve lo suyo),
pero eso no oculta nada en la cadena. Los nombres, puestos, la agenda de
contactos y las pruebas de identidad quedan en el `localStorage` de **tu**
navegador: no se publican ni viajan a ningún servidor, y se pierden si borrás
los datos del sitio. Ninguna frase semilla se guarda en el navegador.

El pasaporte de ingresos lo genera y lo comparte el propio trabajador: incluye
su dirección y, salvo en modo privado, el detalle de cada pago y las
direcciones de quienes le pagaron. Todo eso ya es público en la cadena; el
archivo solo lo junta y lo firma.

## Red y direcciones

La red activa está en [`.env`](.env) (`CARDANO_NETWORK=preprod`). Para preprod
no hace falta ninguna clave: la CLI y la web usan [Koios](https://koios.rest),
cuyo nivel público es gratuito y sin registro (Blockfrost dejó de aceptar
cuentas nuevas y apaga su API de preprod el 30-dic-2026). Opcionalmente,
`KOIOS_TOKEN` / `VITE_KOIOS_TOKEN` suben los límites, y `DEMETER_API_KEY` o
`BLOCKFROST_PROJECT_ID` (CLI) y `VITE_BLOCKFROST_PROJECT_ID` (web) siguen
funcionando si los tenés. La web publicada (Vercel, `Root Directory = frontend`)
usa preprod por defecto; con billeteras CIP-30: Lace, Eternl…

Ya está publicado en preprod (`deployments/preprod.json`), así que la web usa
la red real. Si ese archivo no existiera, la web publicada correría en
**modo DEMO simulado**: la misma app sobre un registro en memoria del
navegador (sin blockchain ni firmas reales; el contrato igual se evalúa
localmente). Se guarda en `localStorage` (solo UTxOs e historial, nunca
claves) y tiene un botón «Reiniciar demo». `VITE_DEMO=1` lo fuerza en local.
En el devnet local, la clave del admin la entrega el servidor de desarrollo de
Vite desde `off-chain/.env.local` (solo loopback): nunca se pega en la página.

Esta es la única tabla de la versión que se entrega. Coincide con
[`deployments/preprod.json`](deployments/preprod.json) y con lo que muestra la
web (portada y app leen la dirección y la comisión de la cadena):

| Preprod | Valor |
| --- | --- |
| Red | Cardano **Preprod** (testnet, `networkId` 0) |
| Stream script / policy id | `3f49ebbe18c839f29a03b1d3911e49bf5b75c25e70a3921bd433eaaa` |
| Stream address | [`addr_test1wql5n6a7rryrnu56qwca8yg7fxl4kawztec28ysm6se742sx2ghx7`](https://preprod.cardanoscan.io/address/addr_test1wql5n6a7rryrnu56qwca8yg7fxl4kawztec28ysm6se742sx2ghx7) |
| Settings policy id | `aa191e8da85e479a80cc132f78ded52a6c593689e7354bfe755aa5e7` |
| Settings address | `addr_test1wz4pj85d4p0y0x5qesfj77x7654xckfk38nn2jl7w4d2tece3pezk` |
| Comisión | 0,30 % (30 bps) al crear, **mínimo 1 ADA**; tope fijo en el contrato: 1 % (`max_fee_bps` = 100) |
| Depósito por pago | 3 ADA, vuelve a la empresa al cerrar |
| Tesorería | `addr_test1qqmd8adhywn64pxp274l4s7fknp9ad2q9a3m90rzzcmavpfkwnue2mczylvd97kwu2tgxe3ajxy04kw7ytjaclslyjqsyqmv9e` |
| Clave admin (Settings) | Una sola clave, `36d3f5b7…37d605`, con time-lock de 24 h. **No es una multifirma** |
| Launch de Settings (tx) | [`09c9655f…3cd76`](https://preprod.cardanoscan.io/transaction/09c9655f885b879d40ada68663d2aed772d77677aee777f14055b475d9e3cd76) |
| Pago de ejemplo de 30 días, siempre activo en la portada (tx) | [`02673730…be7ff3`](https://preprod.cardanoscan.io/transaction/02673730c79ded88b5f4564b52839cd7b5335614ed763fa48bd38a93a3be7ff3) |
| App desplegada | https://hackamarcos-frontend.vercel.app |

Settings no cambió: la versión corregida del contrato lee el mismo Settings y
paga a la misma tesorería; solo cambió la dirección de los pagos.

Los valores exactos quedan en `deployments/preprod.json` al correr
`settings-init` en preprod.

## Estructura

```
on-chain/    Aiken: validator caudal.ak + tests (generado por cardano-init)
off-chain/   TypeScript (MeshJS): librería, CLI y tests (generado por cardano-init)
devnet/      Yaci DevKit: devnet local y efímero para tests (generado por cardano-init)
frontend/    EXTRA · Vite + React: la app web (empresa, trabajador, admin, nómina)
spec/        EXTRA · especificación del protocolo e invariantes
docs/        EXTRA · guía de uso, seguridad, FAQ y evidencia de pruebas
deployments/ EXTRA · parámetros públicos del despliegue en preprod
.github/     EXTRA · CI (GitHub Actions)
```

**Nota para el jurado sobre las carpetas extra.** El proyecto arrancó con
`cardano-init` (on-chain, off-chain y devnet) y esas carpetas mantienen su
estructura y sus recetas `just`. Lo que está marcado como EXTRA lo agregamos
nosotros: `frontend/` es la app web publicada (importa la librería de
`off-chain/`, no duplica lógica del contrato), y `spec/`, `docs/`,
`deployments/` y `.github/` son documentación, datos públicos del despliegue y
CI. Ninguna carpeta extra contiene contratos: el único validador es
`on-chain/validators/caudal.ak`.

## Cómo trabajamos: dos líneas, una entrega

El equipo exploró dos versiones en paralelo desde el mismo punto de partida
(`cardano-init`, commit `682978b`), y las dos quedan en este repositorio con su
historial real:

| Rama | Qué es |
| --- | --- |
| **`main`** | **La entrega oficial y la única que se evalúa.** Contrato `caudal.ak`, comisión 0,30 % (mínimo 1 ADA), despliegue en Preprod y app publicada. Incluye lo mejor de la otra línea, unificado. |
| `marcos/caudal-app` | El historial completo de [caudal-app](https://github.com/marcoszinga94/caudal-app), la versión de [Marcos Zinga](https://github.com/marcoszinga94), tal cual. Queda como registro; no se mergea a `main` y no se usa. |

Después de revisar las dos con auditorías internas elegimos `main` como base
y trajimos de caudal-app lo que sumaba sin cambiar el contrato.

**Créditos.** El pasaporte de ingresos, la importación del equipo pegando desde
Excel con su resumen y la estructura de los tests de navegador vienen de
[caudal-app](https://github.com/marcoszinga94/caudal-app), de
[Marcos Zinga](https://github.com/marcoszinga94). Acá están reescritos sobre
este contrato, su historial y su comisión (0,30 %, mínimo 1 ADA); el contrato,
las direcciones y la comisión de caudal-app no se usan.

Proyecto generado con [cardano-init](https://github.com/input-output-hk/cardano-init).
La contracts-library está en beta y no está auditada; Caudal tampoco.
