// server/routes/cierreParcial.ts
import express from "express";
import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma.js";
import { authenticateToken, requireRole } from "../middleware/auth.js";
import logger from "../utils/logger.js";
import { gyeDayRangeUtcFromDate, nowEcuador } from "../utils/timezone.js";

const router = express.Router();

type DetalleReq = {
  moneda_id: string;
  saldo_apertura: number;
  saldo_cierre: number;
  conteo_fisico: number;
  bancos_teorico?: number;
  conteo_bancos?: number;
  billetes: number;
  monedas: number; // alias frontend
  ingresos_periodo?: number;
  egresos_periodo?: number;
  movimientos_periodo?: number;
  observaciones_detalle?: string;
};

function asNumber(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// ---------- POST /cierre-parcial/parcial ----------
router.post("/parcial", authenticateToken, requireRole(["OPERADOR", "ADMIN", "SUPER_USUARIO"]), async (req, res) => {
  try {
    const {
      detalles = [],
      observaciones,
      allowMismatch = false,
    }: {
      detalles: DetalleReq[];
      observaciones?: string;
      allowMismatch?: boolean;
    } = req.body || {};

    const usuario = req.user as
      | { id: string; punto_atencion_id: string }
      | undefined;

    if (!usuario?.punto_atencion_id) {
      return res.status(401).json({
        success: false,
        error: "Usuario no autenticado o sin punto de atención asignado",
      });
    }

    const puntoAtencionId = usuario.punto_atencion_id;
    const { gte: hoyGte, lt: hoyLt } = gyeDayRangeUtcFromDate(new Date());

    // ═════════════════════════════════════════════════════════════════
    // BUSCAR CUADRE ABIERTO (hoy o anterior)
    // ═════════════════════════════════════════════════════════════════
    // Buscar cuadre ABIERTO del día actual únicamente
    const cabeceraAbierta = await prisma.cuadreCaja.findFirst({
      where: {
        punto_atencion_id: puntoAtencionId,
        fecha: { gte: hoyGte, lt: hoyLt },
        estado: "ABIERTO",
      },
      select: { id: true },
    });

    if (!cabeceraAbierta) {
      return res.status(400).json({
        success: false,
        error: "No existe un cuadre ABIERTO para hoy. Debe realizar la apertura de caja primero.",
      });
    }

    // Totales
    // Saldo teórico = saldo REAL del sistema; nunca el valor del navegador.
    for (const d of detalles) {
      const saldo = await prisma.saldo.findUnique({
        where: {
          punto_atencion_id_moneda_id: {
            punto_atencion_id: puntoAtencionId,
            moneda_id: d.moneda_id,
          },
        },
        select: { cantidad: true, bancos: true },
      });
      d.saldo_cierre = Number(saldo?.cantidad ?? 0);
      d.bancos_teorico = Number(saldo?.bancos ?? 0);
    }

    const totalIngresos = detalles.reduce(
      (s, d) => s + asNumber(d.ingresos_periodo),
      0
    );
    const totalEgresos = detalles.reduce(
      (s, d) => s + asNumber(d.egresos_periodo),
      0
    );
    const totalMovimientos = detalles.reduce(
      (s, d) => s + asNumber(d.movimientos_periodo),
      0
    );

    // Validación de tolerancia (opcional, se puede saltar con allowMismatch)
    if (detalles.length > 0 && !allowMismatch) {
      const monedas = await prisma.moneda.findMany({
        where: { activo: true },
        select: { id: true, codigo: true },
      });
      const codigoPorId = new Map(monedas.map((m) => [m.id, m.codigo]));

      const invalidas = detalles.filter((d) => {
        const codigo = codigoPorId.get(d.moneda_id);
        const tol = codigo === "USD" ? 1.0 : 0.01;
        const esperado = asNumber(d.saldo_cierre);
        const ingresado = asNumber(d.conteo_fisico);
        const diff = Math.abs(ingresado - esperado);
        return diff > tol + 1e-9;
      });

      if (invalidas.length > 0) {
        return res.status(400).json({
          success: false,
          error:
            "Las diferencias superan la tolerancia permitida. Si es correcto, habilita 'allowMismatch' para continuar.",
          detalles_invalidos: invalidas.map((d) => ({
            moneda_id: d.moneda_id,
            esperado: asNumber(d.saldo_cierre),
            ingresado: asNumber(d.conteo_fisico),
          })),
        });
      }

      // Validar que billetes + monedas_fisicas = conteo_fisico
      const breakdownInvalidos = detalles.filter((d) => {
        const conteoFisico = asNumber(d.conteo_fisico);
        const billetes = asNumber(d.billetes);
        const monedas_fisicas = asNumber(d.monedas);
        const suma = billetes + monedas_fisicas;
        const diff = Math.abs(suma - conteoFisico);
        return diff > 0.01; // Tolerancia para errores de redondeo
      });

      if (breakdownInvalidos.length > 0) {
        return res.status(400).json({
          success: false,
          error:
            "El desglose de billetes y monedas no coincide con el conteo físico total. Billetes + Monedas debe ser igual al conteo físico.",
          detalles_invalidos: breakdownInvalidos.map((d) => ({
            moneda_id: d.moneda_id,
            conteo_fisico: asNumber(d.conteo_fisico),
            billetes: asNumber(d.billetes),
            monedas_fisicas: asNumber(d.monedas),
            suma: asNumber(d.billetes) + asNumber(d.monedas),
          })),
        });
      }
    }

    const actualizado = await prisma.$transaction(async (tx) => {
      // 1. Actualiza cabecera a PARCIAL con totales y fecha_cierre
      const cabecera = await tx.cuadreCaja.update({
        where: { id: cabeceraAbierta.id },
        data: {
          estado: "PARCIAL",
          observaciones: observaciones || "Cierre parcial realizado",
          fecha_cierre: new Date(), // UTC - la UI muestra en zona horaria local
          total_cambios: totalMovimientos,
          total_ingresos: totalIngresos,
          total_egresos: totalEgresos,
          usuario_cierre_parcial: usuario.id,
        },
      });

      // 2. Reemplazar detalles
      await tx.detalleCuadreCaja.deleteMany({
        where: { cuadre_id: cabecera.id },
      });

      if (detalles.length > 0) {
        const payload = detalles.map((d) => {
          const saldo_apertura = asNumber(d.saldo_apertura);
          const saldo_cierre = asNumber(d.saldo_cierre);
          const conteo_fisico = asNumber(d.conteo_fisico);
          const bancos_teorico = asNumber(d.bancos_teorico);
          const conteo_bancos = asNumber(d.conteo_bancos);
          const billetes = asNumber(d.billetes);
          const monedas_fisicas = asNumber(d.monedas);
          const diferencia = Number((conteo_fisico - saldo_cierre).toFixed(2));
          const diferencia_bancos = Number(
            (conteo_bancos - bancos_teorico).toFixed(2)
          );

          return {
            cuadre_id: cabecera.id,
            moneda_id: d.moneda_id,
            saldo_apertura,
            saldo_cierre,
            conteo_fisico,
            bancos_teorico,
            conteo_bancos,
            diferencia_bancos,
            billetes,
            monedas_fisicas,
            diferencia,
            movimientos_periodo: asNumber(d.movimientos_periodo),
            observaciones_detalle: d.observaciones_detalle ?? null,
          };
        });

        await tx.detalleCuadreCaja.createMany({ data: payload });
      }

      // 3. Cerrar la jornada del operador actual para liberar el punto
      const jornadaActiva = await tx.jornada.findFirst({
        where: {
          usuario_id: usuario.id,
          punto_atencion_id: puntoAtencionId,
          estado: { in: ["ACTIVO", "ALMUERZO"] },
          fecha_inicio: { gte: hoyGte, lt: hoyLt },
        },
        orderBy: { fecha_inicio: "desc" },
      });

      if (jornadaActiva) {
        await tx.jornada.update({
          where: { id: jornadaActiva.id },
          data: {
            fecha_salida: new Date(),
            estado: "COMPLETADO",
          },
        });
      }

      // 4. Liberar el punto del usuario (para que otro operador pueda seleccionarlo)
      const usuarioActual = await tx.usuario.findUnique({
        where: { id: usuario.id },
        select: { punto_atencion_id: true },
      });

      let puntoLiberado = false;
      if (usuarioActual?.punto_atencion_id === puntoAtencionId) {
        await tx.usuario.update({
          where: { id: usuario.id },
          data: { punto_atencion_id: null },
        });
        puntoLiberado = true;
      }

      return {
        cabecera,
        jornadaFinalizada: !!jornadaActiva,
        puntoLiberado,
      };
    });

    return res.status(200).json({
      success: true,
      message: "Cierre parcial realizado correctamente",
      cuadre_id: actualizado.cabecera.id,
      jornada_finalizada: actualizado.jornadaFinalizada,
      punto_liberado: actualizado.puntoLiberado,
    });
  } catch (error) {
    logger.error("Error al realizar cierre parcial", {
      error: error instanceof Error ? error.message : "Unknown",
      stack: error instanceof Error ? error.stack : undefined,
    });
    return res.status(500).json({
      success: false,
      error: "Error interno del servidor",
    });
  }
});

// ---------- GET /cierre-parcial/pendientes ----------
router.get("/pendientes", authenticateToken, requireRole(["OPERADOR", "ADMIN", "SUPER_USUARIO", "ADMINISTRATIVO"]), async (req, res) => {
  try {
    const usuario = req.user as
      | { id: string; punto_atencion_id?: string }
      | undefined;

    if (!usuario) {
      return res
        .status(401)
        .json({ success: false, error: "Usuario no autenticado" });
    }

    const { gte: hoyGte, lt: hoyLt } = gyeDayRangeUtcFromDate(new Date());

    // Por seguridad, mostrar solo los parciales del punto del usuario.
    // TODO: Si hay roles ADMIN/SUPER, permitir filtrar por ?pointId para ver otros puntos.
    const where: Prisma.CuadreCajaWhereInput = {
      fecha: { gte: hoyGte, lt: hoyLt },
      estado: "PARCIAL",
    };
    if (usuario.punto_atencion_id) {
      where.punto_atencion_id = usuario.punto_atencion_id;
    }

    const cierresParciales = await prisma.cuadreCaja.findMany({
      where,
      include: {
        puntoAtencion: { select: { id: true, nombre: true } },
        usuario: { select: { id: true, nombre: true, username: true } },
        detalles: {
          include: {
            moneda: { select: { codigo: true, nombre: true, simbolo: true } },
          },
        },
      },
      orderBy: { fecha_cierre: "desc" },
    });

    return res.status(200).json({
      success: true,
      data: cierresParciales,
    });
  } catch (error) {
    logger.error("Error al obtener cierres parciales pendientes", {
      error: error instanceof Error ? error.message : "Unknown",
      stack: error instanceof Error ? error.stack : undefined,
    });
    return res.status(500).json({
      success: false,
      error: "Error interno del servidor",
    });
  }
});

export default router;
