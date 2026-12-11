# Guía de uso

Caudal tiene dos formas de probarse:

| | Dónde | Qué necesitás |
| --- | --- | --- |
| **App real** | https://hackamarcos-frontend.vercel.app → «Abrir la app en Cardano Preprod» | Una wallet (Lace o Eternl) en **Preprod** con tADA de prueba |
| **Demo simulada** | https://hackamarcos-frontend.vercel.app/?demo | Nada. Corre en tu navegador, sin blockchain |

En las dos, tu identidad es tu wallet: no hay usuario ni contraseña, y la página
nunca te pide la frase semilla.

## 1. Preparar la wallet (solo la app real)

1. Instalá [Lace](https://www.lace.io/) o [Eternl](https://eternl.io/) en
   Chrome, Brave o Edge.
2. En la configuración de la wallet, pasá la red a **Preprod**.
3. Pedí tADA en el [faucet de Cardano](https://docs.cardano.org/cardano-testnets/tools/faucet).
   El ADA de Preprod no tiene valor.

## 2. Como empresa

- **Crear pago:** elegí el trabajador (o pegá su dirección), el monto y la
  duración. Antes de firmar ves una pantalla de revisión con la red, el
  destinatario, el monto, la comisión (0,3 %, mínimo 1 ADA), el depósito
  reembolsable (3 ADA) y el costo de red. Si el costo de red no se puede leer,
  la app no te deja firmar.
- **Nómina:** importá un Excel o CSV con tus empleados, categorías y tarifas
  por día, marcá la asistencia semanal (feriado, lluvia, enfermedad…) y pagá
  el período. El contrato abre **un pago por transacción**, así que la wallet
  pide una firma por empleado.
- **Invitar empleados:** cada empleado recibe un link, conecta su wallet y
  firma un mensaje que prueba que la dirección es suya. Vos pegás el código
  que te devuelve y la app verifica la firma antes de guardarla.
- **Cancelar:** el trabajador cobra en la misma transacción todo lo ganado
  hasta ese momento; a vos vuelve el resto más el depósito.

## 3. Como trabajador

- Conectá tu wallet: ves cada pago con el saldo subiendo segundo a segundo.
- **Cobrar** retira lo disponible. El pago sigue con el resto. Cobrar no paga
  comisión, solo el costo de red.
- Si la empresa cancela, lo ganado llega solo a tu wallet.

## 4. Como administrador

Solo quien tiene la clave admin ve este rol. Puede proponer una pausa de los
pagos nuevos o un cambio de comisión. Cada cambio queda anunciado en la cadena
y recién se puede aplicar 24 h después. Ver [seguridad.md](seguridad.md).

## 5. Datos privados

Los nombres, la nómina, la asistencia y la agenda de contactos se guardan
**solo en tu navegador** (`localStorage`). No van a la cadena ni a ningún
servidor. En la Nómina hay botones para **Exportar** y **Borrar**. No uses la
app en una computadora compartida.

Lo que sí es público: todo lo que está en la cadena (direcciones, montos,
fechas). Caudal no es una nómina confidencial.

## 6. Desde la terminal

El guion reproducible crear → cobrar → cancelar, con la CLI y con la web, está
en el [README](../README.md#probarlo-en-preprod-crear--cobrar--cancelar).
