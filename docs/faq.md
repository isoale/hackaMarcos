# Preguntas frecuentes

**¿Qué es Caudal?**
Pagos de sueldo en streaming sobre Cardano. La empresa deposita el sueldo una
vez en un contrato y se libera segundo a segundo. El trabajador cobra lo ganado
cuando quiere.

**¿Qué pasa si la empresa cancela?**
En la misma transacción el trabajador cobra todo lo ganado hasta ese momento, y
la empresa recupera el resto más el depósito. No puede fechar la cancelación
hacia atrás para pagar menos.

**¿Se puede cobrar dos veces lo mismo?**
No. El contrato guarda cuánto se retiró, ese número solo sube y cada
transacción toca un solo pago.

**¿Qué pasa si el protocolo se pausa?**
No se pueden abrir pagos nuevos. Los existentes siguen: el trabajador cobra y
la empresa puede cancelar. Ni el administrador puede congelar sueldos.

**¿Quién es el administrador y qué puede hacer?**
Una sola clave que puede pausar pagos nuevos y cambiar la comisión hasta el 1 %,
con 24 h de aviso. No puede tocar los fondos de ningún pago. Detalle en
[seguridad.md](seguridad.md#la-clave-de-administración).

**¿Cuánto cuesta?**
Una comisión de 0,3 % (mínimo 1 ADA) al abrir el pago, más el costo de red de
cada transacción. Por el mínimo, en pagos chicos pesa más: en uno de 20 ADA es
1 ADA (5 %), en uno de 100 ADA es 1 %, y desde unos 334 ADA es el 0,3 %. La app
lo muestra antes de firmar. Cobrar no paga comisión. La empresa deja 3 ADA de depósito
que vuelven al cerrar el pago.

**¿Necesito una cuenta?**
No. Tu identidad es tu wallet (Lace o Eternl en Preprod). Sin wallet, probá la
demo simulada: https://hackamarcos-frontend.vercel.app/?demo

**¿La página me pide la frase semilla?**
Nunca. Todas las firmas las hace tu wallet.

**¿Puedo pagar a muchos empleados a la vez?**
Sí, desde la Nómina: importás un Excel, marcás asistencia y pagás el período.
El contrato abre un pago por transacción, así que firmás una vez por empleado.

**¿Cómo consigo la dirección de cada empleado?**
Le mandás un link de invitación (copiar, WhatsApp o mail). El empleado conecta
su wallet y firma un mensaje; vos pegás el código que te devuelve y la app
verifica que la dirección es suya.

**¿Dónde quedan los nombres y la nómina?**
Solo en tu navegador. No van a la cadena ni a ningún servidor. Podés
exportarlos o borrarlos desde la Nómina.

**¿Los pagos son privados?**
No. Montos, fechas y direcciones están en una cadena pública y cualquiera los
ve en un explorador.

**¿Ya funciona en Cardano?**
Sí, en Preprod (red de prueba). La portada muestra un pago real fluyendo y el
README tiene los links a una apertura, un cobro y una cancelación reales.

**¿Sirve con tokens además de ADA?**
El contrato acepta un activo por pago: ADA o un token nativo.

**¿Está auditado?**
Tiene dos revisiones de seguridad internas (sin hallazgos de robo de fondos; 10
hallazgos menores, todos corregidos) y 92 pruebas del contrato, con fuzzing. No tiene todavía una
auditoría formal externa.
