import prisma from "../lib/prisma.js";
import logger from "./logger.js";
import { gyeDayRangeUtcFromDateOnly, todayGyeDateOnly } from "./timezone.js";

export type CierrePendiente = { fecha: string };

/**
 * Un punto tiene un cierre pendiente cuando quedó abierta una jornada de
 * operador de un día anterior y después de que empezó no se hizo ningún
 * cierre de caja: ese efectivo nunca se contó. Mientras exista, no se abre la
 * caja de hoy (decisión de negocio 2026-12-22).
 *
 * Si después de la jornada sí hubo un cierre (diario o parcial, de cualquier
 * día posterior), el efectivo ya se contó y la jornada solo quedó colgada: se
 * finaliza y no bloquea. Es la misma regla del trigger
 * enforce_staged_opening_before_close (migración 2026-12-22).
 */
export async function obtenerCierrePendiente(
  puntoAtencionId: string
): Promise<CierrePendiente | null> {
  const { gte: hoyInicio } = gyeDayRangeUtcFromDateOnly(todayGyeDateOnly());
  const jornadasViejas = {
    punto_atencion_id: puntoAtencionId,
    estado: { in: ["ACTIVO", "ALMUERZO"] as Array<"ACTIVO" | "ALMUERZO"> },
    fecha_salida: null,
    fecha_inicio: { lt: hoyInicio },
    usuario: { rol: { in: ["OPERADOR", "CONCESION"] as Array<"OPERADOR" | "CONCESION"> } },
  };

  const vieja = await prisma.jornada.findFirst({
    where: jornadasViejas,
    orderBy: { fecha_inicio: "asc" },
    select: { fecha_inicio: true },
  });
  if (!vieja) return null;

  // Último momento en que se contó el efectivo del punto
  const [cuadre, cierre] = await Promise.all([
    prisma.cuadreCaja.findFirst({
      where: {
        punto_atencion_id: puntoAtencionId,
        estado: { in: ["CERRADO", "PARCIAL"] },
        fecha_cierre: { not: null },
      },
      orderBy: { fecha_cierre: "desc" },
      select: { fecha_cierre: true },
    }),
    prisma.cierreDiario.findFirst({
      where: { punto_atencion_id: puntoAtencionId, estado: "CERRADO", fecha_cierre: { not: null } },
      orderBy: { fecha_cierre: "desc" },
      select: { fecha_cierre: true },
    }),
  ]);
  const tiempos = [cuadre?.fecha_cierre, cierre?.fecha_cierre]
    .filter((d): d is Date => d instanceof Date)
    .map((d) => d.getTime());
  const ultimoConteo = tiempos.length ? new Date(Math.max(...tiempos)) : null;

  // Jornadas que empezaron antes del último cierre: el efectivo ya se contó
  if (ultimoConteo && vieja.fecha_inicio < ultimoConteo) {
    try {
      const r = await prisma.jornada.updateMany({
        where: { ...jornadasViejas, fecha_inicio: { lt: ultimoConteo } },
        data: {
          estado: "COMPLETADO",
          fecha_salida: new Date(),
          observaciones: "Jornada finalizada: hubo un cierre de caja posterior a su inicio",
        },
      });
      if (r.count > 0) {
        logger.info("Jornadas colgadas finalizadas por cierre posterior", {
          puntoAtencionId,
          jornadas: r.count,
          ultimoConteo: ultimoConteo.toISOString(),
        });
      }
    } catch (error) {
      logger.error("No se pudieron finalizar jornadas ya cubiertas por un cierre", {
        puntoAtencionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Lo que quede sin cierre posterior es un día pendiente (el más reciente)
  const pendiente = await prisma.jornada.findFirst({
    where: {
      ...jornadasViejas,
      ...(ultimoConteo ? { fecha_inicio: { lt: hoyInicio, gte: ultimoConteo } } : {}),
    },
    orderBy: { fecha_inicio: "desc" },
    select: { fecha_inicio: true },
  });
  return pendiente ? { fecha: todayGyeDateOnly(pendiente.fecha_inicio) } : null;
}

export function mensajeCierrePendiente(fecha: string): string {
  const [y, m, d] = fecha.split("-");
  return `El día ${d}/${m}/${y} quedó sin cierre de caja en este punto. Realiza ese cierre pendiente antes de abrir la caja de hoy.`;
}
