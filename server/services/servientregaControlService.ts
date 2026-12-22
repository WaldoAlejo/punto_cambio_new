import { Prisma, PrismaClient } from "@prisma/client";

type Db = PrismaClient | Prisma.TransactionClient;

export interface ControlGuiasFiltro {
  inicio?: Date;
  fin?: Date;
  numero_guia?: string;
  punto_id?: string;
  estado?: string;
  solo_problemas?: boolean;
}

// El 2026-05-14 se limpiaron los movimientos: antes de esa fecha no hay libro que conciliar
export const INICIO_CONCILIACION = new Date("2026-05-15T05:00:00.000Z");

type ControlGuiaRow = {
  id: string;
  numero_guia: string;
  estado: string;
  proceso: string | null;
  created_at: Date;
  updated_at: Date;
  punto_atencion_id: string | null;
  punto_nombre: string | null;
  punto_ciudad: string | null;
  usuario_nombre: string | null;
  usuario_rol: string | null;
  agencia_nombre: string | null;
  valor_declarado: Prisma.Decimal | null;
  costo_envio: Prisma.Decimal | null;
  valor_seguro: Prisma.Decimal | null;
  saldo_anterior: Prisma.Decimal | null;
  saldo_nuevo: Prisma.Decimal | null;
  rem_nombre: string | null;
  rem_cedula: string | null;
  rem_telefono: string | null;
  des_nombre: string | null;
  des_cedula: string | null;
  des_ciudad: string | null;
  des_provincia: string | null;
  des_direccion: string | null;
  des_telefono: string | null;
  credito_usado: Prisma.Decimal | null;
  ingreso_registrado: Prisma.Decimal | null;
  credito_devuelto: Prisma.Decimal | null;
  devoluciones: number | null;
  fecha_reversion: Date | null;
  descripcion_reversion: string | null;
  punto_reversion: string | null;
  neto_caja: Prisma.Decimal | null;
  neto_bancos: Prisma.Decimal | null;
  revertido_caja: Prisma.Decimal | null;
  revertido_bancos: Prisma.Decimal | null;
  solicitudes: Array<{
    id: string;
    estado: string;
    motivo: string;
    solicitado_por: string | null;
    fecha_solicitud: string;
    respondido_por: string | null;
    fecha_respuesta: string | null;
    observaciones: string | null;
  }> | null;
};

const num = (v: Prisma.Decimal | number | null | undefined) => Math.round(Number(v ?? 0) * 100) / 100;


/** Control completo por guía Servientrega: datos, cuadre y anulación. Solo lectura. */
export async function obtenerControlGuias(db: Db, filtro: ControlGuiasFiltro) {
  const condiciones: Prisma.Sql[] = [];
  if (filtro.numero_guia) condiciones.push(Prisma.sql`g.numero_guia = ${filtro.numero_guia}`);
  // created_at es timestamp sin zona guardado en UTC: comparar en UTC sin depender del TimeZone de la sesión
  if (filtro.inicio) condiciones.push(Prisma.sql`g.created_at >= (${filtro.inicio.toISOString()}::timestamptz AT TIME ZONE 'UTC')`);
  if (filtro.fin) condiciones.push(Prisma.sql`g.created_at < (${filtro.fin.toISOString()}::timestamptz AT TIME ZONE 'UTC')`);
  if (filtro.punto_id) condiciones.push(Prisma.sql`g.punto_atencion_id = ${filtro.punto_id}`);
  if (filtro.estado && filtro.estado !== "TODAS") condiciones.push(Prisma.sql`g.estado = ${filtro.estado}`);
  if (condiciones.length === 0) throw new Error("Filtro vacío");
  const where = Prisma.join(condiciones, " AND ");

  const filas = await db.$queryRaw<ControlGuiaRow[]>(Prisma.sql`
    WITH g AS (
      SELECT g.id, g.numero_guia, g.estado, g.proceso, g.created_at, g.updated_at, g.punto_atencion_id,
        g.agencia_nombre, g.valor_declarado, g.costo_envio, g.valor_seguro, g.saldo_anterior, g.saldo_nuevo,
        p.nombre punto_nombre, p.ciudad punto_ciudad, u.nombre usuario_nombre, u.rol::text usuario_rol,
        r.nombre rem_nombre, r.cedula rem_cedula, r.telefono rem_telefono,
        d.nombre des_nombre, d.cedula des_cedula, d.ciudad des_ciudad, d.provincia des_provincia,
        d.direccion des_direccion, d.telefono des_telefono
      FROM "ServientregaGuia" g
      LEFT JOIN "PuntoAtencion" p ON p.id = g.punto_atencion_id
      LEFT JOIN "Usuario" u ON u.id = g.usuario_id
      LEFT JOIN "ServientregaRemitente" r ON r.id = g.remitente_id
      LEFT JOIN "ServientregaDestinatario" d ON d.id = g.destinatario_id
      WHERE ${where}
      ORDER BY g.created_at DESC
      LIMIT 5000
    ),
    se AS (
      SELECT m.numero_referencia,
        SUM(CASE WHEN m.descripcion LIKE 'Uso de crédito%' THEN ABS(m.monto) ELSE 0 END) credito_usado,
        SUM(CASE WHEN m.descripcion LIKE 'Ingreso por generación%' THEN ABS(m.monto) ELSE 0 END) ingreso_registrado,
        SUM(CASE WHEN m.descripcion LIKE 'Reversión por cancelación%' OR m.descripcion LIKE 'Devolución de crédito por anulación%' THEN ABS(m.monto)
                 WHEN m.descripcion LIKE 'Ajuste devolución duplicada%' THEN -ABS(m.monto) ELSE 0 END) credito_devuelto,
        SUM(CASE WHEN m.descripcion LIKE 'Reversión por cancelación%' OR m.descripcion LIKE 'Devolución de crédito por anulación%' THEN 1
                 WHEN m.descripcion LIKE 'Ajuste devolución duplicada%' THEN -1 ELSE 0 END)::int devoluciones,
        MIN(CASE WHEN m.descripcion LIKE 'Reversión por cancelación%' OR m.descripcion LIKE 'Devolución de crédito por anulación%' THEN m.fecha END) fecha_reversion,
        MAX(CASE WHEN m.descripcion LIKE 'Reversión por cancelación%' OR m.descripcion LIKE 'Devolución de crédito por anulación%' THEN m.descripcion END) descripcion_reversion,
        MAX(CASE WHEN m.descripcion LIKE 'Reversión por cancelación%' OR m.descripcion LIKE 'Devolución de crédito por anulación%' THEN pr.nombre END) punto_reversion
      FROM "ServicioExternoMovimiento" m
      JOIN g ON g.numero_guia = m.numero_referencia
      LEFT JOIN "PuntoAtencion" pr ON pr.id = m.punto_atencion_id
      WHERE m.servicio = 'SERVIENTREGA'
      GROUP BY 1
    ),
    ms AS (
      SELECT m.referencia_id,
        SUM(CASE WHEN m.descripcion LIKE '%(BANCOS)%' THEN 0 ELSE m.monto END) neto_caja,
        SUM(CASE WHEN m.descripcion LIKE '%(BANCOS)%' THEN m.monto ELSE 0 END) neto_bancos,
        SUM(CASE WHEN m.monto < 0 AND m.descripcion NOT LIKE '%(BANCOS)%' THEN -m.monto ELSE 0 END) revertido_caja,
        SUM(CASE WHEN m.monto < 0 AND m.descripcion LIKE '%(BANCOS)%' THEN -m.monto ELSE 0 END) revertido_bancos
      FROM "MovimientoSaldo" m
      JOIN g ON g.numero_guia = m.referencia_id
      WHERE m.tipo_referencia = 'SERVIENTREGA'
      GROUP BY 1
    ),
    sol AS (
      SELECT s.numero_guia, json_agg(json_build_object(
          'id', s.id, 'estado', s.estado, 'motivo', s.motivo_anulacion,
          'solicitado_por', s.solicitado_por_nombre, 'fecha_solicitud', to_char(s.fecha_solicitud, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'respondido_por', s.respondido_por_nombre, 'fecha_respuesta', to_char(s.fecha_respuesta, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'observaciones', s.observaciones_respuesta) ORDER BY s.fecha_solicitud) solicitudes
      FROM "ServientregaSolicitudAnulacion" s
      JOIN g ON g.numero_guia = s.numero_guia
      GROUP BY 1
    )
    SELECT g.*, se.credito_usado, se.ingreso_registrado, se.credito_devuelto, se.devoluciones,
      se.fecha_reversion, se.descripcion_reversion, se.punto_reversion,
      ms.neto_caja, ms.neto_bancos, ms.revertido_caja, ms.revertido_bancos, sol.solicitudes
    FROM g
    LEFT JOIN se ON se.numero_referencia = g.numero_guia
    LEFT JOIN ms ON ms.referencia_id = g.numero_guia
    LEFT JOIN sol ON sol.numero_guia = g.numero_guia
    ORDER BY g.created_at DESC
  `);

  const guias = filas.map((f) => {
    const costo = num(f.costo_envio);
    const creditoUsado = num(f.credito_usado);
    const creditoDevuelto = num(f.credito_devuelto);
    const devoluciones = Number(f.devoluciones ?? 0);
    const netoCaja = num(f.neto_caja);
    const netoBancos = num(f.neto_bancos);
    const netoPunto = num(netoCaja + netoBancos);
    const esConcesion = f.usuario_rol === "CONCESION";
    const anulada = f.estado === "ANULADA";
    const esperadoPunto = anulada || esConcesion ? 0 : costo;
    const conciliable = new Date(f.created_at) >= INICIO_CONCILIACION;
    const solicitudes = f.solicitudes ?? [];

    // ¿Quién anuló? 1) firma en la reversión (desde 22/12/2026), 2) solicitud aprobada
    let anuladoPor: string | null = null;
    let origen: string | null = null;
    let fechaAnulacion: string | null = f.fecha_reversion ? new Date(f.fecha_reversion).toISOString() : null;
    const firma = f.descripcion_reversion?.match(/ — anulada por (.+?)(?: \((.+)\))?$/);
    const aprobada = [...solicitudes].reverse().find((s) => s.estado === "APROBADA");
    if (firma) {
      anuladoPor = firma[1];
      origen = firma[2] ?? null;
    } else if (aprobada) {
      anuladoPor = aprobada.respondido_por;
      origen = /directa/i.test(aprobada.observaciones ?? "") ? "anulación directa" : "solicitud aprobada";
      fechaAnulacion = fechaAnulacion ?? aprobada.fecha_respuesta;
    } else if (anulada) {
      origen = "anulación directa (sin registro de usuario)";
    }
    if (anulada && !fechaAnulacion) fechaAnulacion = new Date(f.updated_at).toISOString();

    const problemas: string[] = [];
    const avisos: string[] = [];
    if (conciliable) {
      if (Math.abs(creditoUsado - costo) > 0.009) problemas.push("Crédito Servientrega usado distinto al costo");
      if (devoluciones > 1) problemas.push("Devolución duplicada");
      if (anulada && costo > 0 && devoluciones <= 0) problemas.push("Anulada sin devolver el crédito Servientrega");
      if (anulada && devoluciones > 0 && Math.abs(creditoDevuelto - creditoUsado) > 0.009) problemas.push("Monto devuelto distinto al usado");
      if (!anulada && devoluciones > 0) problemas.push("Guía activa con devolución");
      if (Math.abs(netoPunto - esperadoPunto) > 0.009) problemas.push("Saldo del punto descuadrado");
    } else {
      avisos.push("Anterior al 15/05/2026: sin movimientos para conciliar");
    }
    if (f.estado === "PENDIENTE_ANULACION") problemas.push("Anulación pendiente de resolver");
    if (!anulada && solicitudes.some((s) => s.estado === "APROBADA")) problemas.push("Solicitud aprobada pero la guía no está anulada");
    if (anulada && solicitudes.some((s) => s.estado === "PENDIENTE")) avisos.push("Tiene una solicitud pendiente aunque la guía ya está anulada");
    if (anulada && solicitudes.length > 0 && !aprobada && !firma) avisos.push("Solicitud rechazada, pero la guía se anuló después por otra vía");
    if (anulada && !anuladoPor) avisos.push("No quedó registrado quién anuló");

    return {
      id: f.id,
      numero_guia: f.numero_guia,
      estado: f.estado,
      proceso: f.proceso,
      fecha: f.created_at,
      punto: f.punto_nombre,
      punto_ciudad: f.punto_ciudad,
      usuario: f.usuario_nombre,
      rol: f.usuario_rol,
      agencia: f.agencia_nombre,
      valor_declarado: num(f.valor_declarado),
      costo_envio: costo,
      valor_seguro: num(f.valor_seguro),
      saldo_servientrega_antes: f.saldo_anterior == null ? null : num(f.saldo_anterior),
      saldo_servientrega_despues: f.saldo_nuevo == null ? null : num(f.saldo_nuevo),
      remitente: { nombre: f.rem_nombre, cedula: f.rem_cedula, telefono: f.rem_telefono },
      destinatario: {
        nombre: f.des_nombre,
        cedula: f.des_cedula,
        ciudad: f.des_ciudad,
        provincia: f.des_provincia,
        direccion: f.des_direccion,
        telefono: f.des_telefono,
      },
      cuadre: {
        credito_usado: creditoUsado,
        ingreso_registrado: num(f.ingreso_registrado),
        credito_devuelto: creditoDevuelto,
        devoluciones,
        neto_caja: netoCaja,
        neto_bancos: netoBancos,
        neto_punto: netoPunto,
        esperado_punto: esperadoPunto,
        conciliable,
        cuadra: problemas.length === 0,
      },
      anulacion: anulada || solicitudes.length > 0
        ? {
            anulada,
            fecha_anulacion: anulada ? fechaAnulacion : null,
            anulado_por: anuladoPor,
            origen,
            punto_reversion: f.punto_reversion ?? f.punto_nombre,
            valor_anulado: anulada ? costo : 0,
            credito_devuelto: creditoDevuelto,
            revertido_caja: num(f.revertido_caja),
            revertido_bancos: num(f.revertido_bancos),
            motivo: aprobada?.motivo ?? solicitudes[solicitudes.length - 1]?.motivo ?? null,
            solicitudes,
          }
        : null,
      problemas,
      avisos,
    };
  });

  const resultado = filtro.solo_problemas ? guias.filter((g) => g.problemas.length > 0) : guias;

  // Resumen por punto para cuadrar Servientrega
  const porPunto = new Map<string, {
    punto: string; guias: number; activas: number; anuladas: number; pendientes: number;
    costo_activas: number; costo_anuladas: number; credito_neto: number; neto_punto: number; con_problemas: number;
  }>();
  for (const g of guias) {
    const k = g.punto || "Sin punto";
    const r = porPunto.get(k) ?? { punto: k, guias: 0, activas: 0, anuladas: 0, pendientes: 0, costo_activas: 0, costo_anuladas: 0, credito_neto: 0, neto_punto: 0, con_problemas: 0 };
    r.guias++;
    if (g.estado === "ANULADA") { r.anuladas++; r.costo_anuladas += g.costo_envio; }
    else if (g.estado === "PENDIENTE_ANULACION") r.pendientes++;
    else { r.activas++; r.costo_activas += g.costo_envio; }
    r.credito_neto += g.cuadre.credito_usado - g.cuadre.credito_devuelto;
    r.neto_punto += g.cuadre.neto_punto;
    if (g.problemas.length) r.con_problemas++;
    porPunto.set(k, r);
  }
  const resumenPuntos = [...porPunto.values()]
    .map((r) => ({ ...r, costo_activas: num(r.costo_activas), costo_anuladas: num(r.costo_anuladas), credito_neto: num(r.credito_neto), neto_punto: num(r.neto_punto) }))
    .sort((a, b) => a.punto.localeCompare(b.punto));

  const total = resumenPuntos.reduce(
    (t, r) => ({
      guias: t.guias + r.guias,
      activas: t.activas + r.activas,
      anuladas: t.anuladas + r.anuladas,
      pendientes: t.pendientes + r.pendientes,
      costo_activas: num(t.costo_activas + r.costo_activas),
      costo_anuladas: num(t.costo_anuladas + r.costo_anuladas),
      credito_neto: num(t.credito_neto + r.credito_neto),
      neto_punto: num(t.neto_punto + r.neto_punto),
      con_problemas: t.con_problemas + r.con_problemas,
    }),
    { guias: 0, activas: 0, anuladas: 0, pendientes: 0, costo_activas: 0, costo_anuladas: 0, credito_neto: 0, neto_punto: 0, con_problemas: 0 }
  );


  return { limitado: filas.length >= 5000, resumen: total, resumen_puntos: resumenPuntos, guias: resultado };
}
