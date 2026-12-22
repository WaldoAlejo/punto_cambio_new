import { Prisma, ServicioExterno, TipoViaTransferencia, TipoMovimiento as PrismaTipoMovimiento } from "@prisma/client";
import prisma from "../lib/prisma.js";
import { subDays } from "date-fns";
import { todayGyeDateOnly, gyeDayRangeUtcFromDateOnly } from "../utils/timezone.js";
import {
  registrarMovimientoSaldo,
  TipoMovimiento,
  TipoReferencia,
} from "./movimientoSaldoService.js";
import { calcularSaldoCajaDesdeMovimientos } from "./saldoCalculationService.js";

const log = (...args: unknown[]) => {
  console.warn(...args);
};

export interface RemitenteData {
  identificacion?: string;
  cedula?: string;
  nombre: string;
  direccion: string;
  telefono: string;
  email?: string;
  ciudad?: string;
  provincia?: string;
  codigo_postal?: string;
  pais?: string;
}

// Nota: codpais se mapea a pais en la base de datos (se ignora en sanitización)
export type DestinatarioData = RemitenteData;

export interface GuiaData {
  numero_guia: string;
  proceso: string;
  base64_response: string;
  remitente_id?: string;
  destinatario_id?: string;
  punto_atencion_id?: string;
  usuario_id?: string;
  costo_envio?: number;
  valor_declarado?: number;
  valor_seguro?: number;      // Monto asegurado de la guía (0 o ausente = sin seguro)
  agencia_codigo?: string;    // Código de agencia Servientrega del punto de atención
  agencia_nombre?: string;    // Nombre de agencia Servientrega del punto de atención
}

export interface SaldoData {
  punto_atencion_id: string;
  monto_total: number;
  monto_usado?: number;
  creado_por?: string;
}

/**
 * Función auxiliar para obtener el ID de la moneda USD
 * Servientrega siempre opera en dólares
 */
async function ensureUsdMonedaId(): Promise<string> {
  const existing = await prisma.moneda.findUnique({
    where: { codigo: "USD" },
    select: { id: true },
  });
  if (existing?.id) return existing.id;

  const created = await prisma.moneda.create({
    data: {
      nombre: "Dólar estadounidense",
      simbolo: "$",
      codigo: "USD",
      activo: true,
      orden_display: 0,
      comportamiento_compra: "MULTIPLICA",
      comportamiento_venta: "DIVIDE",
    },
    select: { id: true },
  });
  return created.id;
}

/**
 * Función auxiliar para obtener el ID del usuario SYSTEM
 * Se usa para registrar movimientos automáticos del sistema
 */
async function ensureSystemUserId(): Promise<string> {
  const existing = await prisma.usuario.findFirst({
    where: { correo: "system@puntocambio.com" },
    select: { id: true },
  });
  if (existing?.id) return existing.id;

  // Si no existe, crear usuario SYSTEM
  const created = await prisma.usuario.create({
    data: {
      username: "system",
      nombre: "Sistema",
      correo: "system@puntocambio.com",
      password: "SYSTEM_NO_LOGIN", // Password inválido para evitar login
      rol: "ADMIN",
      activo: true,
    },
    select: { id: true },
  });
  return created.id;
}

export class ServientregaDBService {
  private normalizeDesglosePago(montoTotal: number, billetes?: number, monedas?: number, bancos?: number) {
    const safe = (n: unknown) => {
      const num = typeof n === "number" ? n : Number(n);
      return Number.isFinite(num) ? num : 0;
    };

    const total = Math.max(0, safe(montoTotal));
    let bil = Math.max(0, safe(billetes));
    let mon = Math.max(0, safe(monedas));
    let ban = Math.max(0, safe(bancos));

    // Si no enviaron desglose, asumir efectivo (billetes)
    if (bil === 0 && mon === 0 && ban === 0 && total > 0) {
      bil = total;
    }

    // Normalizar: el total del desglose no debe exceder montoTotal.
    // Prioridad: respetar bancos, luego monedas, luego ajustar billetes.
    if (ban > total) ban = total;
    const restanteTrasBanco = Math.max(0, total - ban);

    if (mon > restanteTrasBanco) mon = restanteTrasBanco;
    const restanteTrasMonedas = Math.max(0, restanteTrasBanco - mon);

    if (bil > restanteTrasMonedas) bil = restanteTrasMonedas;

    const efectivo = bil + mon;
    const suma = efectivo + ban;
    // Si quedó por debajo (por datos incompletos), completar en billetes.
    if (suma + 1e-9 < total) {
      bil += total - suma;
    }

    return {
      billetes: bil,
      monedas: mon,
      bancos: ban,
      efectivo,
      total,
    };
  }

  // ===== REMITENTES =====
  async buscarRemitentes(cedula: string) {
    return prisma.servientregaRemitente.findMany({
      where: {
        cedula: {
          contains: cedula,
          mode: "insensitive",
        },
      },
      take: 10,
      orderBy: { nombre: "asc" },
    });
  }

  async guardarRemitente(data: RemitenteData, tx?: Prisma.TransactionClient) {
    const sanitizedData = this.sanitizeRemitenteData(data);
    const cedula = sanitizedData.cedula;
    const nombre = sanitizedData.nombre;
    const direccion = sanitizedData.direccion;

    if (!cedula || !nombre || !direccion) {
      throw new Error("Cedula, nombre y direccion son requeridos para guardar remitente");
    }

    const client = tx || prisma;
    const resultado = await client.servientregaRemitente.upsert({
      where: { 
        cedula_nombre_direccion: { cedula, nombre, direccion }
      },
      update: sanitizedData as Prisma.ServientregaRemitenteUncheckedUpdateInput,
      create: sanitizedData as Prisma.ServientregaRemitenteUncheckedCreateInput,
      select: {
        id: true,
        cedula: true,
        nombre: true,
      },
    });
    log("✅ [guardarRemitente] Resultado con ID:", resultado);
    return resultado;
  }

  async actualizarRemitente(cedula: string, data: Partial<RemitenteData>) {
    try {
      const filteredData = this.sanitizeRemitenteData(data);
      const cedulaTrimmed = cedula.trim();
      
      // Verificar si existe el remitente (búsqueda case-insensitive como en buscarRemitentes)
      const existente = await prisma.servientregaRemitente.findFirst({
        where: { 
          cedula: {
            equals: cedulaTrimmed,
            mode: 'insensitive'
          }
        },
      });
      
      if (!existente) {
        throw new Error(`Remitente con cédula ${cedulaTrimmed} no encontrado`);
      }
      
      // Usar update en lugar de updateMany para obtener el registro actualizado
      const actualizado = await prisma.servientregaRemitente.update({
        where: { id: existente.id },
        data: filteredData,
      });
      
      return actualizado;
    } catch (error) {
      console.error("Error en actualizarRemitente:", error);
      throw error;
    }
  }

  /**
   * Remitente: NO guardamos ciudad/provincia/pais intencionalmente,
   * porque el remitente SIEMPRE es el punto de atención.
   */
  private sanitizeRemitenteData(
    data: Partial<RemitenteData>
  ): Partial<Prisma.ServientregaRemitenteUncheckedCreateInput> {
    const sanitized: Partial<Prisma.ServientregaRemitenteUncheckedCreateInput> = {};

    if (data.cedula !== undefined) sanitized.cedula = data.cedula;
    if (data.nombre !== undefined) sanitized.nombre = data.nombre;
    if (data.direccion !== undefined) sanitized.direccion = data.direccion;
    if (data.telefono !== undefined) sanitized.telefono = data.telefono;
    if (data.codigo_postal !== undefined) sanitized.codigo_postal = data.codigo_postal;
    if (data.email !== undefined) sanitized.email = data.email;

    return sanitized;
  }

  // ===== DESTINATARIOS =====
  async buscarDestinatarios(cedula: string) {
    return prisma.servientregaDestinatario.findMany({
      where: {
        cedula: {
          contains: cedula,
          mode: "insensitive",
        },
      },
      take: 10,
      orderBy: { nombre: "asc" },
    });
  }

  async buscarDestinatariosPorNombre(nombre: string) {
    return prisma.servientregaDestinatario.findMany({
      where: {
        nombre: {
          contains: nombre,
          mode: "insensitive",
        },
      },
      take: 10,
      orderBy: { nombre: "asc" },
    });
  }

  async guardarDestinatario(data: DestinatarioData, tx?: Prisma.TransactionClient) {
    const sanitizedData = this.sanitizeDestinatarioData(data);
    const cedula = sanitizedData.cedula;
    const nombre = sanitizedData.nombre;
    const direccion = sanitizedData.direccion;

    if (!cedula || !nombre || !direccion) {
      throw new Error("Cedula, nombre y direccion son requeridos para guardar destinatario");
    }

    const client = tx || prisma;
    const resultado = await client.servientregaDestinatario.upsert({
      where: { 
        cedula_nombre_direccion: { cedula, nombre, direccion }
      },
      update: sanitizedData as Prisma.ServientregaDestinatarioUncheckedUpdateInput,
      create: sanitizedData as Prisma.ServientregaDestinatarioUncheckedCreateInput,
      select: {
        id: true,
        cedula: true,
        nombre: true,
      },
    });
    log("✅ [guardarDestinatario] Resultado con ID:", resultado);
    return resultado;
  }

  async actualizarDestinatario(
    cedula: string,
    data: Partial<DestinatarioData>
  ) {
    // Verificar si existe
    const existing = await prisma.servientregaDestinatario.findFirst({
      where: { cedula },
    });

    if (!existing) {
      throw new Error("Destinatario no encontrado");
    }

    const filteredData = this.sanitizeDestinatarioData(data);
    return prisma.servientregaDestinatario.updateMany({
      where: { cedula: cedula },
      data: filteredData,
    });
  }

  /**
   * Destinatario: ignoramos 'codpais' (numérico). Usar 'pais' (string).
   */
  private sanitizeDestinatarioData(
    data: Partial<DestinatarioData>
  ): Partial<Prisma.ServientregaDestinatarioUncheckedCreateInput> {
    const sanitized: Partial<Prisma.ServientregaDestinatarioUncheckedCreateInput> = {};

    if (data.cedula !== undefined) sanitized.cedula = data.cedula;
    if (data.nombre !== undefined) sanitized.nombre = data.nombre;
    if (data.direccion !== undefined) sanitized.direccion = data.direccion;
    if (data.ciudad !== undefined) sanitized.ciudad = data.ciudad;
    if (data.provincia !== undefined) sanitized.provincia = data.provincia;
    if (data.pais !== undefined) sanitized.pais = data.pais;
    if (data.telefono !== undefined) sanitized.telefono = data.telefono;
    if (data.email !== undefined) sanitized.email = data.email;
    if (data.codigo_postal !== undefined) sanitized.codigo_postal = data.codigo_postal;

    return sanitized;
  }

  // ===== GUÍAS =====
  async guardarGuia(data: GuiaData, tx?: Prisma.TransactionClient) {
    log("🔍 [guardarGuia] Iniciando guardado de guía:", {
      numero_guia: data.numero_guia,
      costo_envio: data.costo_envio,
      punto_atencion_id: data.punto_atencion_id,
      agencia_codigo: data.agencia_codigo,
      agencia_nombre: data.agencia_nombre,
    });

    const cleanData: Prisma.ServientregaGuiaUncheckedCreateInput = {
      numero_guia: data.numero_guia,
      proceso: data.proceso,
    };

    if (data.base64_response !== undefined && data.base64_response !== null && data.base64_response !== "") {
      cleanData.base64_response = data.base64_response;
    }
    if (data.remitente_id) cleanData.remitente_id = data.remitente_id;
    if (data.destinatario_id) cleanData.destinatario_id = data.destinatario_id;
    if (data.punto_atencion_id) cleanData.punto_atencion_id = data.punto_atencion_id;
    if (data.usuario_id) cleanData.usuario_id = data.usuario_id;
    if (typeof data.costo_envio === "number") cleanData.costo_envio = new Prisma.Decimal(data.costo_envio);
    if (typeof data.valor_declarado === "number") cleanData.valor_declarado = new Prisma.Decimal(data.valor_declarado);
    if (typeof data.valor_seguro === "number") cleanData.valor_seguro = new Prisma.Decimal(data.valor_seguro);

    // ✅ NUEVO: Guardar información de la agencia Servientrega
    if (data.agencia_codigo) cleanData.agencia_codigo = data.agencia_codigo;
    if (data.agencia_nombre) cleanData.agencia_nombre = data.agencia_nombre;

    log("🔍 [guardarGuia] Datos limpios antes de crear:", cleanData);

    const db = tx || prisma;
    try {
      const resultado = await db.servientregaGuia.create({
        data: cleanData,
      });
      log("✅ [guardarGuia] Guía guardada exitosamente:", {
        id: resultado.id,
        numero_guia: resultado.numero_guia,
        costo_envio: resultado.costo_envio,
        punto_atencion_id: resultado.punto_atencion_id,
      });
      return resultado;
    } catch (error) {
      console.error("❌ [guardarGuia] Error al guardar guía:", error);
      throw error;
    }
  }

  async anularGuia(numeroGuia: string, tx?: Prisma.TransactionClient) {
    const client = tx || prisma;
    return client.servientregaGuia.updateMany({
      where: { numero_guia: numeroGuia },
      data: {
        proceso: "Anulada",
        estado: "ANULADA",
      },
    });
  }

  async obtenerGuias(
    desde?: string,
    hasta?: string,
    punto_atencion_id?: string,
    usuario_id?: string,
    agencia_codigo?: string
  ) {
    // 🔧 Convertir fechas CORRECTAMENTE considerando que las guías se almacenan en UTC
    // El usuario proporciona fechas en formato local Ecuador (UTC-5)
    // Para buscar en la BD (UTC), necesitamos SUMAR 5 horas, no restar
    // Ejemplo: "2025-10-30" en Ecuador → "2025-10-30 00:00:00 Ecuador" = "2025-10-30 05:00:00 UTC"

    const desdeStr = desde || todayGyeDateOnly(subDays(new Date(), 30));
    const hastaStr = hasta || todayGyeDateOnly();
    const { gte: desdeDate } = gyeDayRangeUtcFromDateOnly(desdeStr);
    const { lt: hastaDate } = gyeDayRangeUtcFromDateOnly(hastaStr);

    log("📅 [obtenerGuias] CORRECCIÓN DE ZONA HORARIA APLICADA", {
      desde_original: desde,
      desde_convertido: desdeDate.toISOString(),
      hasta_original: hasta,
      hasta_convertido: hastaDate.toISOString(),
      punto_atencion_id,
      usuario_id,
      agencia_codigo,
      offset_aplicado_horas: 5,
      nota: "Se SUMA 5 horas para convertir Ecuador time (UTC-5) a UTC para búsqueda en BD",
    });

    // 🏢 IMPORTANTE: Filtrar por agencia si está disponible
    // Esto asegura que solo se vean guías de la agencia del punto de atención
    const WHERE_CLAUSE: Prisma.ServientregaGuiaWhereInput = {};
    
    if (agencia_codigo) {
      WHERE_CLAUSE.agencia_codigo = agencia_codigo;
      log("🏢 Filtrando por agencia:", agencia_codigo);
    } else if (punto_atencion_id && usuario_id) {
      WHERE_CLAUSE.punto_atencion_id = punto_atencion_id;
      WHERE_CLAUSE.usuario_id = usuario_id;
    } else if (punto_atencion_id) {
      WHERE_CLAUSE.punto_atencion_id = punto_atencion_id;
    } else if (usuario_id) {
      WHERE_CLAUSE.usuario_id = usuario_id;
    }

    log("🔍 [obtenerGuias] WHERE clause para búsqueda:", {
      ...WHERE_CLAUSE,
      created_at: {
        gte: desdeDate.toISOString(),
        lte: hastaDate.toISOString(),
      },
    });

    const guias = await prisma.servientregaGuia.findMany({
      where: {
        ...WHERE_CLAUSE,
        created_at: {
          gte: desdeDate,
          lte: hastaDate,
        },
      },
      include: {
        remitente: true,
        destinatario: true,
        usuario: {
          select: {
            id: true,
            nombre: true,
            username: true,
          },
        },
      },
      orderBy: { created_at: "desc" },
    });

    log("✅ [obtenerGuias] Resultado final:", {
      guias_encontradas: guias.length,
      desde: desde,
      hasta: hasta,
      punto_atencion_id,
      usuario_id,
      guias: guias.map((g) => ({
        numero_guia: g.numero_guia,
        created_at: g.created_at,
        usuario_id: g.usuario_id,
        punto_atencion_id: g.punto_atencion_id,
      })),
    });

    return guias;
  }

  // ===== SALDOS =====
  async obtenerSaldo(puntoAtencionId: string) {
    return prisma.servientregaSaldo.findUnique({
      where: { punto_atencion_id: puntoAtencionId },
    });
  }

  /**
   * Asignación de saldo: transacción + historial + upsert con increment.
   * Ahora también registra en MovimientoSaldo para trazabilidad completa.
   */
  async gestionarSaldo(data: SaldoData) {
    const { punto_atencion_id, monto_total, creado_por } = data;

    return prisma.$transaction(async (tx) => {
      // Obtener IDs necesarios (siempre desde prisma global porque no afectan tx)
      const usdId = await ensureUsdMonedaId();
      const systemUserId = await ensureSystemUserId();

      // Obtener saldo anterior (disponible = monto_total - monto_usado)
      const saldoExistente = await tx.servientregaSaldo.findUnique({
        where: { punto_atencion_id },
      });
      const montoTotalAnterior = saldoExistente?.monto_total
        ? Number(saldoExistente.monto_total)
        : 0;
      const montoUsadoAnterior = saldoExistente?.monto_usado
        ? Number(saldoExistente.monto_usado)
        : 0;
      const saldoDisponibleAnterior = montoTotalAnterior - montoUsadoAnterior;

      // Obtener información del punto de atención
      const puntoAtencion = await tx.puntoAtencion.findUnique({
        where: { id: punto_atencion_id },
        select: { nombre: true },
      });

      // Registrar en el historial cada asignación de saldo (crédito)
      await tx.servientregaHistorialSaldo.create({
        data: {
          punto_atencion_id,
          punto_atencion_nombre: puntoAtencion?.nombre || "Punto desconocido",
          monto_total: new Prisma.Decimal(monto_total),
          creado_por: creado_por || "SYSTEM",
        },
      });

      // Upsert del saldo con incremento
      const actualizado = await tx.servientregaSaldo.upsert({
        where: { punto_atencion_id },
        update: {
          monto_total: { increment: monto_total },
          updated_at: new Date(),
        },
        create: {
          punto_atencion_id,
          monto_total: new Prisma.Decimal(monto_total),
          monto_usado: new Prisma.Decimal(0),
          creado_por: creado_por || "SYSTEM",
        },
      });

      // Calcular nuevo saldo disponible
      const montoTotalNuevo = Number(actualizado.monto_total);
      const montoUsadoNuevo = Number(actualizado.monto_usado);
      const saldoDisponibleNuevo = montoTotalNuevo - montoUsadoNuevo;

      // Registrar en MovimientoSaldo para trazabilidad (dentro de la transacción)
      await registrarMovimientoSaldo(
        {
          puntoAtencionId: punto_atencion_id,
          monedaId: usdId,
          tipoMovimiento: TipoMovimiento.INGRESO,
          monto: monto_total, // Monto positivo, el servicio aplica el signo
          saldoAnterior: saldoDisponibleAnterior,
          saldoNuevo: saldoDisponibleNuevo,
          tipoReferencia: TipoReferencia.SERVIENTREGA,
          descripcion: `Asignación de saldo Servientrega por ${
            creado_por || "SYSTEM"
          }`,
          saldoBucket: "NINGUNO",
          usuarioId: systemUserId,
        },
        tx
      ); // ⚠️ Pasar el cliente de transacción para atomicidad

      return actualizado;
    });
  }

  /**
   * Descuento de saldo: Ahora usa ServicioExternoSaldo (igual que Western)
   * - Descuenta del saldo asignado de Servientrega (crédito digital)
   * - Registra movimiento en ServicioExternoMovimiento
   * Flujo: EGRESO de saldo Servientrega -> cliente paga -> INGRESO a caja
   */
  async descontarSaldo(puntoAtencionId: string, monto: number, numeroGuia?: string, tx?: Prisma.TransactionClient) {
    log("🔍 [descontarSaldo] Iniciando descuento (usando ServicioExternoSaldo):", {
      puntoAtencionId,
      monto,
      numeroGuia,
      usaTransaccionExterna: !!tx,
    });

    const ejecutar = async (transaction: Prisma.TransactionClient) => {
      // Obtener IDs necesarios
      const usdId = await ensureUsdMonedaId();
      const systemUserId = await ensureSystemUserId();

      // Buscar saldo en ServicioExternoSaldo (igual que Western)
      const saldoServicio = await transaction.servicioExternoSaldo.findUnique({
        where: {
          punto_atencion_id_servicio_moneda_id: {
            punto_atencion_id: puntoAtencionId,
            servicio: ServicioExterno.SERVIENTREGA,
            moneda_id: usdId,
          },
        },
      });

      if (!saldoServicio) {
        throw new Error("No hay saldo asignado para Servientrega en este punto de atención");
      }

      // 🔒 BLOQUEAR FILA con SELECT FOR UPDATE para evitar race conditions
      // entre requests paralelos que descuentan del mismo saldo
      await transaction.$queryRawUnsafe(
        `SELECT id FROM "ServicioExternoSaldo" WHERE id = $1 FOR UPDATE`,
        saldoServicio.id
      );

      // Releer datos frescos ahora que la fila está bloqueada
      const saldoServicioFresh = await transaction.servicioExternoSaldo.findUnique({
        where: { id: saldoServicio.id },
      });

      const saldoAnterior = Number(saldoServicioFresh?.cantidad || 0);
      const saldoBancos = Number(saldoServicioFresh?.bancos || 0);
      const saldoEfectivo = Math.max(0, saldoAnterior - saldoBancos);
      let billetesActuales = Number(saldoServicioFresh?.billetes || 0);
      let monedasActuales = Number(saldoServicioFresh?.monedas_fisicas || 0);

      // Si el desglose físico quedó desincronizado, usar todo el efectivo como billetes.
      if (Math.abs(billetesActuales + monedasActuales - saldoEfectivo) > 0.01) {
        billetesActuales = saldoEfectivo;
        monedasActuales = 0;
      }

      const nuevoSaldo = saldoAnterior - monto;

      if (saldoEfectivo < monto) {
        throw new Error(`Saldo insuficiente en Servientrega. Disponible en efectivo: $${saldoEfectivo.toFixed(2)}, Requerido: $${monto.toFixed(2)}`);
      }

      // Calcular nuevos valores de billetes y monedas
      // Primero restamos de billetes, luego de monedas si es necesario
      let montoRestante = monto;

      // Restar primero de billetes
      if (billetesActuales >= montoRestante) {
        billetesActuales -= montoRestante;
        montoRestante = 0;
      } else {
        montoRestante -= billetesActuales;
        billetesActuales = 0;
        // Restar el resto de monedas
        monedasActuales = Math.max(0, monedasActuales - montoRestante);
      }

      // Actualizar saldo del servicio (descontar) - incluyendo desglose
      const actualizado = await transaction.servicioExternoSaldo.update({
        where: { id: saldoServicio.id },
        data: {
          cantidad: nuevoSaldo,
          billetes: billetesActuales,
          monedas_fisicas: monedasActuales,
          updated_at: new Date(),
        },
      });

      // Registrar movimiento de EGRESO en ServicioExternoMovimiento
      // El EGRESO aquí significa: se usa el crédito digital (el cliente está pagando)
      await transaction.servicioExternoMovimiento.create({
        data: {
          punto_atencion_id: puntoAtencionId,
          servicio: ServicioExterno.SERVIENTREGA,
          tipo_movimiento: PrismaTipoMovimiento.EGRESO,
          moneda_id: usdId,
          monto: new Prisma.Decimal(monto),
          numero_referencia: numeroGuia || "N/A",
          descripcion: `Uso de crédito por generación de guía ${numeroGuia || ""}`,
          usuario_id: systemUserId,
          // Desglose explícito: cumple el CHECK servicioexternomovimiento_metodo_matches
          billetes: new Prisma.Decimal(monto),
          monedas_fisicas: new Prisma.Decimal(0),
          bancos: new Prisma.Decimal(0),
          metodo_ingreso: TipoViaTransferencia.EFECTIVO,
        },
      });

      // Registrar en historial legacy para compatibilidad
      const puntoAtencion = await transaction.puntoAtencion.findUnique({
        where: { id: puntoAtencionId },
        select: { nombre: true },
      });

      await transaction.servientregaHistorialSaldo.create({
        data: {
          punto_atencion_id: puntoAtencionId,
          punto_atencion_nombre: puntoAtencion?.nombre || "Punto desconocido",
          monto_total: new Prisma.Decimal(-monto),
          creado_por: "SYSTEM:DESCUENTO_GUIA",
        },
      });

      log("✅ [descontarSaldo] Saldo descontado de ServicioExternoSaldo:", {
        saldoAnterior,
        nuevoSaldo,
        montoDescontado: monto,
      });

      return {
        saldoAnterior,
        nuevoSaldo,
        montoDescontado: monto,
        servicio: "SERVIENTREGA",
      };
    };

    try {
      if (tx) {
        return await ejecutar(tx);
      }
      return await prisma.$transaction(async (transaction) => ejecutar(transaction));
    } catch (error) {
      console.error("❌ [descontarSaldo] Error en transacción:", error);
      throw error;
    }
  }

  /**
   * Devolver saldo al anular una guía el mismo día
   * Ahora usa ServicioExternoSaldo (igual que Western)
   */
  async devolverSaldo(puntoAtencionId: string, monto: number, numeroGuia?: string) {
    return prisma.$transaction(async (tx) => {
      const usdId = await ensureUsdMonedaId();
      const systemUserId = await ensureSystemUserId();

      // Buscar saldo en ServicioExternoSaldo
      const saldoServicio = await tx.servicioExternoSaldo.findUnique({
        where: {
          punto_atencion_id_servicio_moneda_id: {
            punto_atencion_id: puntoAtencionId,
            servicio: ServicioExterno.SERVIENTREGA,
            moneda_id: usdId,
          },
        },
      });

      if (!saldoServicio) {
        throw new Error("No hay saldo asignado para Servientrega");
      }

      const saldoAnterior = Number(saldoServicio.cantidad || 0);
      const nuevoSaldo = saldoAnterior + monto;

      // Calcular nuevos valores de billetes y monedas
      // La devolución se suma a billetes
      const billetesActuales = Number(saldoServicio.billetes || 0);
      const nuevosBilletes = billetesActuales + monto;

      // Actualizar saldo del servicio (devolver) - incluyendo desglose
      const actualizado = await tx.servicioExternoSaldo.update({
        where: { id: saldoServicio.id },
        data: {
          cantidad: nuevoSaldo,
          billetes: nuevosBilletes,
          updated_at: new Date(),
        },
      });

      // Registrar movimiento de INGRESO (devolución del crédito)
      await tx.servicioExternoMovimiento.create({
        data: {
          punto_atencion_id: puntoAtencionId,
          servicio: ServicioExterno.SERVIENTREGA,
          tipo_movimiento: PrismaTipoMovimiento.INGRESO,
          moneda_id: usdId,
          monto: new Prisma.Decimal(monto),
          numero_referencia: numeroGuia || "ANULACION",
          descripcion: `Devolución de crédito por anulación de guía ${numeroGuia || ""}`,
          usuario_id: systemUserId,
          metodo_ingreso: TipoViaTransferencia.EFECTIVO,
        },
      });

      // Registrar en historial legacy para compatibilidad
      const puntoAtencion = await tx.puntoAtencion.findUnique({
        where: { id: puntoAtencionId },
        select: { nombre: true },
      });

      await tx.servientregaHistorialSaldo.create({
        data: {
          punto_atencion_id: puntoAtencionId,
          punto_atencion_nombre: puntoAtencion?.nombre || "Punto desconocido",
          monto_total: new Prisma.Decimal(monto),
          creado_por: "SYSTEM:DEVOLUCION_ANULACION",
        },
      });

      log("✅ [devolverSaldo] Saldo devuelto a ServicioExternoSaldo:", {
        saldoAnterior,
        nuevoSaldo,
        montoDevuelto: monto,
      });

      return {
        saldoAnterior,
        nuevoSaldo,
        montoDevuelto: monto,
        servicio: "SERVIENTREGA",
      };
    });
  }

  async obtenerHistorialSaldos() {
    const historial = await prisma.servientregaHistorialSaldo.findMany({
      select: {
        id: true,
        monto_total: true,
        creado_por: true,
        creado_en: true,
        punto_atencion_id: true,
        punto_atencion_nombre: true,
        punto_atencion: {
          select: {
            id: true,
            nombre: true,
            ciudad: true,
            provincia: true,
          },
        },
      },
      orderBy: { creado_en: "desc" },
    });

    return historial.map((item) => ({
      ...item,
      punto_nombre: item.punto_atencion?.nombre || item.punto_atencion_nombre,
      punto_ubicacion: `${item.punto_atencion?.ciudad ?? ""}${
        item.punto_atencion?.ciudad ? ", " : ""
      }${item.punto_atencion?.provincia ?? ""}`,
    }));
  }

  // ===== SOLICITUDES DE SALDO =====
  async crearSolicitudSaldo(data: {
    punto_atencion_id: string;
    monto_solicitado: number;
    observaciones: string;
    creado_por: string;
  }) {
    // Obtener el nombre del punto de atención
    const puntoAtencion = await prisma.puntoAtencion.findUnique({
      where: { id: data.punto_atencion_id },
      select: { nombre: true },
    });

    return prisma.servientregaSolicitudSaldo.create({
      data: {
        punto_atencion_id: data.punto_atencion_id,
        punto_atencion_nombre: puntoAtencion?.nombre || "Punto desconocido",
        monto_requerido: new Prisma.Decimal(data.monto_solicitado),
        observaciones: data.observaciones,
        estado: "PENDIENTE",
      },
      include: {
        punto_atencion: {
          select: {
            nombre: true,
            ciudad: true,
            provincia: true,
          },
        },
      },
    });
  }

  async listarSolicitudesSaldo(filtros?: {
    estado?: string;
    punto_atencion_id?: string;
  }) {
    const where: Prisma.ServientregaSolicitudSaldoWhereInput = {};

    if (filtros?.estado) {
      where.estado = filtros.estado;
    }

    if (filtros?.punto_atencion_id) {
      where.punto_atencion_id = filtros.punto_atencion_id;
    }

    return prisma.servientregaSolicitudSaldo.findMany({
      where,
      include: {
        punto_atencion: {
          select: {
            nombre: true,
            ciudad: true,
            provincia: true,
          },
        },
      },
      orderBy: { creado_en: "desc" },
    });
  }

  async actualizarEstadoSolicitudSaldo(
    id: string,
    estado: string,
    aprobado_por?: string
  ) {
    return prisma.servientregaSolicitudSaldo.update({
      where: { id },
      data: {
        estado,
        aprobado_por,
        aprobado_en: new Date(),
      },
      include: {
        punto_atencion: {
          select: {
            nombre: true,
            ciudad: true,
            provincia: true,
          },
        },
      },
    });
  }

  // ===== PUNTOS DE ATENCIÓN =====
  async obtenerPuntosAtencion() {
    // Obtener puntos activos con agencia Servientrega no nula
    const puntos = await prisma.puntoAtencion.findMany({
      select: {
        id: true,
        nombre: true,
        direccion: true,
        ciudad: true,
        provincia: true,
        codigo_postal: true,
        telefono: true,
        activo: true,
        servientrega_agencia_codigo: true,
        servientrega_agencia_nombre: true,
      },
      where: {
        activo: true,
        servientrega_agencia_codigo: {
          not: null,
        },
      },
      orderBy: [{ provincia: "asc" }, { ciudad: "asc" }, { nombre: "asc" }],
    });

    // Filtrar manualmente agencias con sólo espacios
    const filtrados = puntos.filter(
      (p) =>
        p.servientrega_agencia_codigo &&
        p.servientrega_agencia_codigo.trim() !== ""
    );

    // Normalizar (trim) antes de devolver
    return filtrados.map((punto) => ({
      ...punto,
      servientrega_agencia_codigo:
        punto.servientrega_agencia_codigo?.trim() || null,
      servientrega_agencia_nombre:
        punto.servientrega_agencia_nombre?.trim() || null,
    }));
  }

  // ===== INFORMES Y ESTADÍSTICAS =====
  async obtenerGuiasConFiltros(filtros: {
    desde?: string;
    hasta?: string;
    estado?: string;
    punto_atencion_id?: string;
    usuario_id?: string;
    soloConSeguro?: boolean;
  }) {
    const where: Prisma.ServientregaGuiaWhereInput = {};

    log("🔍 [obtenerGuiasConFiltros] Filtros recibidos:", filtros);

    // Filtro por fechas usando utilidades de timezone del proyecto
    if (filtros.desde || filtros.hasta) {
      const createdAt: Prisma.DateTimeFilter = {};
      if (filtros.desde) {
        const { gte: desdeDate } = gyeDayRangeUtcFromDateOnly(filtros.desde);
        createdAt.gte = desdeDate;
        log("📅 Desde (inicio del día, con offset Ecuador):", desdeDate.toISOString());
      }
      if (filtros.hasta) {
        const { lt: hastaDate } = gyeDayRangeUtcFromDateOnly(filtros.hasta);
        createdAt.lte = hastaDate;
        log("📅 Hasta (final del día, con offset Ecuador):", hastaDate.toISOString());
      }

      if (createdAt.gte || createdAt.lte) {
        where.created_at = createdAt;
      }
    }

    // Filtro por estado (usar campo estado de la tabla, no proceso de Servientrega)
    if (filtros.estado && filtros.estado !== "TODOS") {
      where.estado = filtros.estado;
    }

    // Filtro por usuario (si se proporciona)
    if (filtros.usuario_id) {
      where.usuario_id = filtros.usuario_id;
    }

    // Filtro por punto de atención
    if (filtros.punto_atencion_id && filtros.punto_atencion_id !== "TODOS") {
      where.punto_atencion_id = filtros.punto_atencion_id;
    }

    // Filtro exclusivo: solo guías con seguro (valor_seguro > 0)
    if (filtros.soloConSeguro) {
      where.valor_seguro = { gt: 0 };
    }

    log("🔍 [obtenerGuiasConFiltros] WHERE clause:", JSON.stringify(where, null, 2));

    const guias = await prisma.servientregaGuia.findMany({
      where,
      select: {
        id: true,
        numero_guia: true,
        created_at: true,
        estado: true,
        punto_atencion_id: true,
        usuario_id: true,
        agencia_codigo: true,
        agencia_nombre: true,
        valor_declarado: true,
        valor_seguro: true,
        costo_envio: true,
        remitente: true,
        destinatario: true,
        usuario: {
          select: {
            id: true,
            nombre: true,
            username: true,
          },
        },
        punto_atencion: {
          select: {
            id: true,
            nombre: true,
            ciudad: true,
            provincia: true,
            servientrega_agencia_codigo: true,
            servientrega_agencia_nombre: true,
            servientrega_alianza: true,
            servientrega_oficina_alianza: true,
          },
        },
      },
      orderBy: { created_at: "desc" },
    });

    log(`✅ [obtenerGuiasConFiltros] Encontradas ${guias.length} guías`);
    return guias;
  }

  async obtenerEstadisticasGuias(filtros: {
    desde?: string;
    hasta?: string;
    estado?: string;
    punto_atencion_id?: string;
  }) {
    const where: Prisma.ServientregaGuiaWhereInput = {};

    // Filtro por fechas usando utilidades de timezone del proyecto
    if (filtros.desde || filtros.hasta) {
      const createdAt: Prisma.DateTimeFilter = {};
      if (filtros.desde) {
        const { gte: desdeDate } = gyeDayRangeUtcFromDateOnly(filtros.desde);
        createdAt.gte = desdeDate;
      }
      if (filtros.hasta) {
        const { lt: hastaDate } = gyeDayRangeUtcFromDateOnly(filtros.hasta);
        createdAt.lte = hastaDate;
      }

      if (createdAt.gte || createdAt.lte) {
        where.created_at = createdAt;
      }
    }

    // Filtro por estado (usar campo estado de la tabla, no proceso de Servientrega)
    if (filtros.estado && filtros.estado !== "TODOS") {
      where.estado = filtros.estado;
    }

    // Filtro por punto de atención
    if (filtros.punto_atencion_id && filtros.punto_atencion_id !== "TODOS") {
      where.punto_atencion_id = filtros.punto_atencion_id;
    }

    // Estadísticas generales
    const [
      totalGuias,
      guiasActivas,
      guiasAnuladas,
      guiasPendientes,
      totalesGenerales,
    ] =
      await Promise.all([
        prisma.servientregaGuia.count({ where }),
        prisma.servientregaGuia.count({
          where: { ...where, estado: "ACTIVA" },
        }),
        prisma.servientregaGuia.count({
          where: { ...where, estado: "ANULADA" },
        }),
        prisma.servientregaGuia.count({
          where: { ...where, estado: "PENDIENTE_ANULACION" },
        }),
        prisma.servientregaGuia.aggregate({
          where,
          _sum: {
            costo_envio: true,
          },
        }),
      ]);

    // Agrupar por punto de atención
    const guiasPorPunto = await prisma.servientregaGuia.groupBy({
      by: ["punto_atencion_id"],
      where,
      _count: {
        id: true,
      },
      _sum: {
        valor_declarado: true,
        costo_envio: true,
      },
    });

    // Enriquecer con información de puntos de atención
    const totalPorPunto = await Promise.all(
      guiasPorPunto.map(async (grupo) => {
        const punto = await prisma.puntoAtencion.findUnique({
          where: { id: grupo.punto_atencion_id || "" },
          select: { nombre: true },
        });

        const [activas, anuladas] = await Promise.all([
          prisma.servientregaGuia.count({
            where: {
              ...where,
              punto_atencion_id: grupo.punto_atencion_id,
              estado: "ACTIVA",
            },
          }),
          prisma.servientregaGuia.count({
            where: {
              ...where,
              punto_atencion_id: grupo.punto_atencion_id,
              estado: "ANULADA",
            },
          }),
        ]);

        return {
          punto_atencion_nombre: punto?.nombre || "Punto desconocido",
          total: grupo._count.id,
          activas,
          anuladas,
          valor_total: parseFloat(
            grupo._sum.valor_declarado?.toString() || "0"
          ),
          costo_total: parseFloat(grupo._sum.costo_envio?.toString() || "0"),
        };
      })
    );

    return {
      total_guias: totalGuias,
      guias_activas: guiasActivas,
      guias_anuladas: guiasAnuladas,
      guias_pendientes_anulacion: guiasPendientes,
      total_valor_cobrado: parseFloat(
        totalesGenerales._sum.costo_envio?.toString() || "0"
      ),
      total_por_punto: totalPorPunto,
    };
  }

  // ===== SOLICITUDES DE ANULACIÓN =====
  async obtenerSolicitudesAnulacion(filtros: {
    desde?: string;
    hasta?: string;
    estado?: string;
  }) {
    const where: Prisma.ServientregaSolicitudAnulacionWhereInput = {};

    if (filtros.desde || filtros.hasta) {
      const fechaSolicitud: Prisma.DateTimeFilter = {};
      if (filtros.desde) {
        const { gte: desdeDate } = gyeDayRangeUtcFromDateOnly(filtros.desde);
        fechaSolicitud.gte = desdeDate;
      }
      if (filtros.hasta) {
        const { lt: hastaDate } = gyeDayRangeUtcFromDateOnly(filtros.hasta);
        fechaSolicitud.lte = hastaDate;
      }

      if (fechaSolicitud.gte || fechaSolicitud.lte) {
        where.fecha_solicitud = fechaSolicitud;
      }
    }

    if (filtros.estado && filtros.estado !== "TODOS") {
      where.estado = filtros.estado;
    }

    return prisma.servientregaSolicitudAnulacion.findMany({
      where,
      orderBy: { fecha_solicitud: "desc" },
    });
  }

  async crearSolicitudAnulacion(data: {
    guia_id: string;
    numero_guia: string;
    motivo_anulacion: string;
    solicitado_por: string;
    solicitado_por_nombre: string;
  }) {
    return prisma.$transaction(async (tx) => {
      // 🔒 Marcar la guía como PENDIENTE_ANULACION solo si está ACTIVA (atómico).
      // Evita solicitudes duplicadas por doble clic o guías ya anuladas.
      const marcada = await tx.servientregaGuia.updateMany({
        where: { numero_guia: data.numero_guia, estado: "ACTIVA" },
        data: { estado: "PENDIENTE_ANULACION", updated_at: new Date() },
      });
      if (marcada.count === 0) {
        const err = new Error(
          `La guía ${data.numero_guia} no está ACTIVA (ya fue anulada o tiene una solicitud pendiente).`
        ) as Error & { status?: number };
        err.status = 409;
        throw err;
      }

      // Crear la solicitud de anulación
      const solicitud = await tx.servientregaSolicitudAnulacion.create({
        data: {
          guia_id: data.guia_id,
          numero_guia: data.numero_guia,
          motivo_anulacion: data.motivo_anulacion,
          estado: "PENDIENTE",
          solicitado_por: data.solicitado_por,
          solicitado_por_nombre: data.solicitado_por_nombre,
          fecha_solicitud: new Date(),
        },
      });

      return solicitud;
    });
  }

  async actualizarSolicitudAnulacion(
    id: string,
    data: {
      estado?: string;
      respondido_por?: string;
      respondido_por_nombre?: string;
      observaciones_respuesta?: string;
      fecha_respuesta?: Date;
    },
    tx?: Prisma.TransactionClient
  ) {
    const client = tx || prisma;
    return client.servientregaSolicitudAnulacion.update({
      where: { id },
      data,
    });
  }

  /**
   * Obtener una solicitud de anulación por ID
   */
  async obtenerSolicitudAnulacion(id: string) {
    return prisma.servientregaSolicitudAnulacion.findUnique({
      where: { id },
    });
  }

  /**
   * 📥 INGRESO de servicio externo: Cuando se genera una guía
   * - Crea MovimientoServicioExterno (INGRESO) para registro
   * - NO actualiza ServicioExternoSaldo (Servientrega usa ServientregaSaldo separado)
   * - Actualiza Saldo general USD (suma - entra efectivo al punto)
   * - Registra en MovimientoSaldo para auditoría
   * Todo en transacción
   * 
   * NOTA: El descuento del ServientregaSaldo se hace por separado en descontarSaldo()
   */
  async registrarIngresoServicioExterno(
    puntoAtencionId: string,
    monto: number,
    numeroGuia: string,
    billetes?: number,
    monedas?: number,
    bancos?: number,
    actualizarSaldoGeneral: boolean = true,
    tx?: Prisma.TransactionClient
  ) {
    const ejecutar = async (transaction: Prisma.TransactionClient) => {
      log("📥 [registrarIngresoServicioExterno] Iniciando:", {
        puntoAtencionId,
        monto,
        numeroGuia,
        billetes,
        monedas,
        bancos,
        usaTransaccionExterna: !!transaction,
      });

      // Obtener IDs necesarios
      const usdId = await ensureUsdMonedaId();
      const systemUserId = await ensureSystemUserId();

      const desglose = this.normalizeDesglosePago(monto, billetes, monedas, bancos);

      // Determinar método de ingreso para el movimiento
      let metodoIngreso: TipoViaTransferencia = TipoViaTransferencia.EFECTIVO;
      if (desglose.bancos > 0) {
        if (desglose.efectivo > 0) {
          metodoIngreso = TipoViaTransferencia.MIXTO;
        } else {
          metodoIngreso = TipoViaTransferencia.BANCO;
        }
      }

      // 1️⃣ Crear MovimientoServicioExterno (solo para registro/auditoría)
      log("📥 [registrarIngresoServicioExterno] Creando movimiento...");
      const movimiento = await transaction.servicioExternoMovimiento.create({
        data: {
          punto_atencion_id: puntoAtencionId,
          servicio: ServicioExterno.SERVIENTREGA,
          tipo_movimiento: "INGRESO",
          moneda_id: usdId,
          monto: new Prisma.Decimal(desglose.total),
          numero_referencia: numeroGuia,
          descripcion: `Ingreso por generación de guía Servientrega #${numeroGuia}`,
          usuario_id: systemUserId,
          billetes: new Prisma.Decimal(desglose.billetes),
          monedas_fisicas: new Prisma.Decimal(desglose.monedas),
          bancos: new Prisma.Decimal(desglose.bancos),
          metodo_ingreso: metodoIngreso,
        },
      });

      log("✅ [registrarIngresoServicioExterno] Movimiento creado:", movimiento.id);

      // 2️⃣ NO actualizamos ServicioExternoSaldo para SERVIENTREGA
      // porque usa ServientregaSaldo (descontado previamente en descontarSaldo)
      log("ℹ️ [registrarIngresoServicioExterno] Saltando actualización de ServicioExternoSaldo (Servientrega usa tabla separada)");

      const saldoServicioAnterior = new Prisma.Decimal(0);
      const saldoServicioNuevo = new Prisma.Decimal(0);

      // Inicializar variables para el return (scope fuera del if)
      let saldoCajaAnterior = new Prisma.Decimal(0);
      let saldoCajaNuevo = new Prisma.Decimal(0);

      // 3️⃣ Actualizar Saldo general USD SOLO si se solicita (no para concesiones)
      // Las concesiones solo manejan saldo de Servientrega, no saldo general
      if (actualizarSaldoGeneral) {
        log("💰 [registrarIngresoServicioExterno] Actualizando saldo general USD");
        
        // ⚠️ IMPORTANTE: Usar calcularSaldoCajaDesdeMovimientos para obtener el saldo de caja
        // esto garantiza consistencia con la UI y evita race conditions
        saldoCajaAnterior = new Prisma.Decimal(
          await calcularSaldoCajaDesdeMovimientos(puntoAtencionId, usdId, transaction)
        );
        
        // Obtener saldo de tabla solo para bancos (no hay tabla de movimientos para bancos aún)
        // y para el desglose de billetes/monedas
        const saldoActual = await transaction.saldo.findUnique({
          where: {
            punto_atencion_id_moneda_id: {
              punto_atencion_id: puntoAtencionId,
              moneda_id: usdId,
            },
          },
          select: {
            id: true,
            bancos: true,
            billetes: true,
            monedas_fisicas: true,
          },
        });

        const saldoBancosAnterior = saldoActual?.bancos ?? new Prisma.Decimal(0);

        saldoCajaNuevo = saldoCajaAnterior;
        let saldoBancosNuevo = saldoBancosAnterior;

        if (desglose.efectivo > 0) {
          saldoCajaNuevo = saldoCajaAnterior.add(new Prisma.Decimal(desglose.efectivo));
          await registrarMovimientoSaldo(
            {
              puntoAtencionId,
              monedaId: usdId,
              tipoMovimiento: TipoMovimiento.INGRESO,
              monto: desglose.efectivo,
              saldoAnterior: saldoCajaAnterior,
              saldoNuevo: saldoCajaNuevo,
              tipoReferencia: TipoReferencia.SERVIENTREGA,
              referenciaId: numeroGuia,
              descripcion: `Ingreso (CAJA) por guía Servientrega #${numeroGuia}`,
              saldoBucket: "CAJA",
              usuarioId: systemUserId,
            },
            transaction
          );

          await transaction.saldo.upsert({
            where: {
              punto_atencion_id_moneda_id: {
                punto_atencion_id: puntoAtencionId,
                moneda_id: usdId,
              },
            },
            update: {
              // ⚠️ IMPORTANTE: Actualizar cantidad con el nuevo saldo calculado
              cantidad: saldoCajaNuevo,
              billetes: new Prisma.Decimal((saldoActual?.billetes ?? new Prisma.Decimal(0)).toNumber()).add(
                new Prisma.Decimal(desglose.billetes)
              ),
              monedas_fisicas: new Prisma.Decimal((saldoActual?.monedas_fisicas ?? new Prisma.Decimal(0)).toNumber()).add(
                new Prisma.Decimal(desglose.monedas)
              ),
              updated_at: new Date(),
            },
            create: {
              punto_atencion_id: puntoAtencionId,
              moneda_id: usdId,
              cantidad: saldoCajaNuevo,
              bancos: saldoBancosAnterior,
              billetes: new Prisma.Decimal(desglose.billetes),
              monedas_fisicas: new Prisma.Decimal(desglose.monedas),
            },
          });
        }

        if (desglose.bancos > 0) {
          saldoBancosNuevo = saldoBancosAnterior.add(new Prisma.Decimal(desglose.bancos));
          await registrarMovimientoSaldo(
            {
              puntoAtencionId,
              monedaId: usdId,
              tipoMovimiento: TipoMovimiento.INGRESO,
              monto: desglose.bancos,
              saldoAnterior: saldoBancosAnterior,
              saldoNuevo: saldoBancosNuevo,
              tipoReferencia: TipoReferencia.SERVIENTREGA,
              referenciaId: numeroGuia,
              descripcion: `Ingreso (BANCOS) por guía Servientrega #${numeroGuia}`,
              saldoBucket: "BANCOS",
              usuarioId: systemUserId,
            },
            transaction
          );

          // ✅ ACTUALIZAR campo bancos en tabla Saldo (bugfix: antes solo se registraba movimiento pero no se actualizaba el saldo)
          await transaction.saldo.upsert({
            where: {
              punto_atencion_id_moneda_id: {
                punto_atencion_id: puntoAtencionId,
                moneda_id: usdId,
              },
            },
            update: {
              bancos: saldoBancosNuevo,
              updated_at: new Date(),
            },
            create: {
              punto_atencion_id: puntoAtencionId,
              moneda_id: usdId,
              cantidad: saldoCajaNuevo,
              bancos: saldoBancosNuevo,
              billetes: new Prisma.Decimal(0),
              monedas_fisicas: new Prisma.Decimal(0),
            },
          });
        }
      } else {
        log("ℹ️ [registrarIngresoServicioExterno] Saltando actualización de saldo general (concesión)");
      }
      log("✅ [registrarIngresoServicioExterno] Transacción completada");

      return {
        movimiento,
        saldoServicio: {
          anterior: Number(saldoServicioAnterior),
          nuevo: Number(saldoServicioNuevo),
        },
        saldoGeneral: {
          anterior: Number(saldoCajaAnterior),
          nuevo: Number(saldoCajaNuevo),
        },
      };
    };

    if (tx) {
      return await ejecutar(tx);
    }
    return await prisma.$transaction(async (transaction) => ejecutar(transaction));
  }

  /**
   * ❌ ANULACIÓN + REVERSIÓN ATÓMICA E IDEMPOTENTE de una guía.
   *
   * Revierte exactamente lo que hizo la generación de la guía:
   * - Saldo Servientrega (ServicioExternoSaldo): se devuelve lo que se descontó.
   * - Saldo general del punto (Saldo/MovimientoSaldo): se resta SOLO lo que realmente
   *   ingresó, leyendo el neto de MovimientoSaldo de la guía por bucket (CAJA/BANCOS).
   *   En concesiones/franquicias no hubo ingreso al saldo general → neto 0 → no se toca.
   *
   * Idempotencia: bloquea la fila de la guía (SELECT ... FOR UPDATE). Si ya está ANULADA
   * o ya existe una reversión registrada, no vuelve a mover dinero.
   */
  async anularGuiaConReversion(
    numeroGuia: string,
    tx?: Prisma.TransactionClient,
    actor?: { nombre?: string | null; origen?: string | null }
  ) {
    // Trazabilidad: quién anuló y por qué vía, visible en cada movimiento de la reversión
    const firma = actor?.nombre
      ? ` — anulada por ${actor.nombre}${actor.origen ? ` (${actor.origen})` : ""}`
      : "";
    const execute = async (innerTx: Prisma.TransactionClient) => {
      const filas = await innerTx.$queryRaw<
        Array<{ id: string; estado: string; punto_atencion_id: string | null; costo_envio: Prisma.Decimal | null }>
      >`SELECT id, estado, punto_atencion_id, costo_envio FROM "ServientregaGuia" WHERE numero_guia = ${numeroGuia} FOR UPDATE`;
      const guia = filas[0];

      if (!guia) {
        return { resultado: "NO_ENCONTRADA" as const };
      }
      if (guia.estado === "ANULADA") {
        log("⚠️ [anularGuiaConReversion] Guía ya anulada, no se revierte de nuevo:", numeroGuia);
        return { resultado: "YA_ANULADA" as const };
      }

      await innerTx.servientregaGuia.update({
        where: { id: guia.id },
        data: { proceso: "Anulada", estado: "ANULADA" },
      });

      const puntoAtencionId = guia.punto_atencion_id;
      if (!puntoAtencionId) {
        return { resultado: "ANULADA_SIN_SALDO" as const };
      }

      const reversionPrevia = await innerTx.servicioExternoMovimiento.findFirst({
        where: {
          numero_referencia: numeroGuia,
          servicio: ServicioExterno.SERVIENTREGA,
          descripcion: { startsWith: "Reversión por cancelación de guía" },
        },
        select: { id: true },
      });
      if (reversionPrevia) {
        log("⚠️ [anularGuiaConReversion] Ya existe reversión para la guía, se omite:", numeroGuia);
        return { resultado: "ANULADA_SIN_SALDO" as const };
      }

      const usdId = await ensureUsdMonedaId();
      const systemUserId = await ensureSystemUserId();

      // 1️⃣ Devolver al saldo Servientrega lo que se descontó al generar
      const descuentos = await innerTx.servicioExternoMovimiento.aggregate({
        where: {
          numero_referencia: numeroGuia,
          servicio: ServicioExterno.SERVIENTREGA,
          tipo_movimiento: PrismaTipoMovimiento.EGRESO,
          descripcion: { startsWith: "Uso de crédito" },
        },
        _sum: { monto: true },
      });
      const montoDescontado = Math.abs(Number(descuentos._sum.monto ?? 0)) || Number(guia.costo_envio ?? 0);

      let saldoServicioAnterior = 0;
      let saldoServicioNuevo = 0;
      if (montoDescontado > 0) {
        const saldoServicio = await innerTx.servicioExternoSaldo.findUnique({
          where: {
            punto_atencion_id_servicio_moneda_id: {
              punto_atencion_id: puntoAtencionId,
              servicio: ServicioExterno.SERVIENTREGA,
              moneda_id: usdId,
            },
          },
          select: { id: true },
        });
        if (saldoServicio) {
          await innerTx.$queryRaw`SELECT id FROM "ServicioExternoSaldo" WHERE id = ${saldoServicio.id} FOR UPDATE`;
          const fresh = await innerTx.servicioExternoSaldo.findUniqueOrThrow({ where: { id: saldoServicio.id } });
          saldoServicioAnterior = Number(fresh.cantidad);
          saldoServicioNuevo = saldoServicioAnterior + montoDescontado;
          // descontarSaldo() resta del efectivo (billetes primero) → se devuelve a billetes
          await innerTx.servicioExternoSaldo.update({
            where: { id: saldoServicio.id },
            data: {
              cantidad: { increment: new Prisma.Decimal(montoDescontado) },
              billetes: { increment: new Prisma.Decimal(montoDescontado) },
              updated_at: new Date(),
            },
          });
        } else {
          log("⚠️ [anularGuiaConReversion] No hay saldo Servientrega para devolver en el punto", puntoAtencionId);
        }
      }

      // 2️⃣ Revertir en el saldo general solo lo que realmente ingresó (neto por bucket)
      const movsGuia = await innerTx.movimientoSaldo.findMany({
        where: {
          punto_atencion_id: puntoAtencionId,
          moneda_id: usdId,
          tipo_referencia: TipoReferencia.SERVIENTREGA,
          referencia_id: numeroGuia,
        },
        select: { monto: true, descripcion: true },
      });
      let netoCaja = 0;
      let netoBancos = 0;
      for (const m of movsGuia) {
        const desc = (m.descripcion ?? "").toLowerCase();
        if (desc.includes("(bancos)")) netoBancos += Number(m.monto);
        else netoCaja += Number(m.monto);
      }
      netoCaja = Math.round(netoCaja * 100) / 100;
      netoBancos = Math.round(netoBancos * 100) / 100;

      // Desglose físico original (para ajustar billetes/monedas del Saldo)
      const ingresoOriginal = await innerTx.servicioExternoMovimiento.findFirst({
        where: {
          numero_referencia: numeroGuia,
          servicio: ServicioExterno.SERVIENTREGA,
          tipo_movimiento: PrismaTipoMovimiento.INGRESO,
        },
        orderBy: { fecha: "desc" },
        select: { billetes: true, monedas_fisicas: true },
      });

      let saldoCajaAnterior = 0;
      let saldoCajaNuevo = 0;
      if (netoCaja > 0) {
        saldoCajaAnterior = await calcularSaldoCajaDesdeMovimientos(puntoAtencionId, usdId, innerTx);
        saldoCajaNuevo = saldoCajaAnterior - netoCaja;
        await registrarMovimientoSaldo(
          {
            puntoAtencionId,
            monedaId: usdId,
            tipoMovimiento: TipoMovimiento.EGRESO,
            monto: netoCaja,
            saldoAnterior: saldoCajaAnterior,
            saldoNuevo: saldoCajaNuevo,
            tipoReferencia: TipoReferencia.SERVIENTREGA,
            referenciaId: numeroGuia,
            descripcion: `Reversión (CAJA) guía Servientrega #${numeroGuia}${firma}`,
            saldoBucket: "CAJA",
            usuarioId: systemUserId,
          },
          innerTx
        );

        const saldoActual = await innerTx.saldo.findUnique({
          where: { punto_atencion_id_moneda_id: { punto_atencion_id: puntoAtencionId, moneda_id: usdId } },
          select: { billetes: true, monedas_fisicas: true },
        });
        if (saldoActual) {
          const monedasActuales = Number(saldoActual.monedas_fisicas);
          const monedasRev = Math.max(
            0,
            Math.min(Number(ingresoOriginal?.monedas_fisicas ?? 0), netoCaja, monedasActuales)
          );
          const billetesRev = netoCaja - monedasRev;
          await innerTx.saldo.update({
            where: { punto_atencion_id_moneda_id: { punto_atencion_id: puntoAtencionId, moneda_id: usdId } },
            data: {
              billetes: new Prisma.Decimal(Math.max(0, Number(saldoActual.billetes) - billetesRev)),
              monedas_fisicas: new Prisma.Decimal(monedasActuales - monedasRev),
              updated_at: new Date(),
            },
          });
        }
      }

      if (netoBancos > 0) {
        const saldoActual = await innerTx.saldo.findUnique({
          where: { punto_atencion_id_moneda_id: { punto_atencion_id: puntoAtencionId, moneda_id: usdId } },
          select: { bancos: true },
        });
        const bancosAnterior = Number(saldoActual?.bancos ?? 0);
        await registrarMovimientoSaldo(
          {
            puntoAtencionId,
            monedaId: usdId,
            tipoMovimiento: TipoMovimiento.EGRESO,
            monto: netoBancos,
            saldoAnterior: bancosAnterior,
            saldoNuevo: bancosAnterior - netoBancos,
            tipoReferencia: TipoReferencia.SERVIENTREGA,
            referenciaId: numeroGuia,
            descripcion: `Reversión (BANCOS) guía Servientrega #${numeroGuia}${firma}`,
            saldoBucket: "BANCOS",
            usuarioId: systemUserId,
          },
          innerTx
        );
      }

      // 3️⃣ Movimiento de auditoría de la reversión (marca de idempotencia)
      const totalRevertidoGeneral = netoCaja + netoBancos;
      const montoMov = montoDescontado > 0 ? montoDescontado : totalRevertidoGeneral;
      if (montoMov > 0) {
        const efectivoMov = netoBancos > 0 ? Math.max(0, montoMov - netoBancos) : montoMov;
        const bancosMov = montoMov - efectivoMov;
        await innerTx.servicioExternoMovimiento.create({
          data: {
            punto_atencion_id: puntoAtencionId,
            servicio: ServicioExterno.SERVIENTREGA,
            tipo_movimiento: PrismaTipoMovimiento.EGRESO,
            moneda_id: usdId,
            monto: new Prisma.Decimal(montoMov),
            numero_referencia: numeroGuia,
            descripcion: `Reversión por cancelación de guía Servientrega #${numeroGuia}${firma}`,
            usuario_id: systemUserId,
            billetes: new Prisma.Decimal(efectivoMov),
            monedas_fisicas: new Prisma.Decimal(0),
            bancos: new Prisma.Decimal(bancosMov),
            metodo_ingreso:
              bancosMov > 0
                ? efectivoMov > 0
                  ? TipoViaTransferencia.MIXTO
                  : TipoViaTransferencia.BANCO
                : TipoViaTransferencia.EFECTIVO,
          },
        });
      }

      log("✅ [anularGuiaConReversion] Guía anulada y revertida:", {
        numeroGuia,
        montoDevueltoServientrega: montoDescontado,
        netoCaja,
        netoBancos,
      });

      return {
        resultado: "ANULADA" as const,
        saldoServicio: { anterior: saldoServicioAnterior, nuevo: saldoServicioNuevo },
        saldoGeneral: { anterior: saldoCajaAnterior, nuevo: saldoCajaNuevo, revertidoCaja: netoCaja, revertidoBancos: netoBancos },
      };
    };

    if (tx) return execute(tx);
    return prisma.$transaction(async (innerTx) => execute(innerTx), { maxWait: 10000, timeout: 20000 });
  }
}
