import prisma from "../lib/prisma.js";
import logger from "./logger.js";
import { gyeDayRangeUtcFromDateOnly, todayGyeDateOnly } from "./timezone.js";

export type CierrePendiente = { fecha: string };

/**
 * Un punto tiene un cierre pendiente cuando quedó abierta una jornada de
 * operador de un día anterior: ese día terminó sin cierre de caja. Mientras
 * exista, no se abre la caja de hoy (decisión de negocio 2026-12-22).
 *
 * Devuelve el día más reciente sin cierre. Si ese día ya tiene un cierre hecho
 * (la jornada solo quedó colgada), finaliza esas jornadas y sigue buscando.
 */
export async function obtenerCierrePendiente(
  puntoAtencionId: string
): Promise<CierrePendiente | null> {
  const { gte: hoyInicio } = gyeDayRangeUtcFromDateOnly(todayGyeDateOnly());

  for (let intento = 0; intento < 5; intento++) {
    const vieja = await prisma.jornada.findFirst({
      where: {
        punto_atencion_id: puntoAtencionId,
        estado: { in: ["ACTIVO", "ALMUERZO"] },
        fecha_salida: null,
        fecha_inicio: { lt: hoyInicio },
        usuario: { rol: { in: ["OPERADOR", "CONCESION"] } },
      },
      orderBy: { fecha_inicio: "desc" },
      select: { fecha_inicio: true },
    });
    if (!vieja) return null;

    const fecha = todayGyeDateOnly(vieja.fecha_inicio);
    const cerrado = await prisma.cierreDiario.findUnique({
      where: {
        fecha_punto_atencion_id: {
          fecha: new Date(`${fecha}T00:00:00.000Z`),
          punto_atencion_id: puntoAtencionId,
        },
      },
      select: { estado: true },
    });
    if (cerrado?.estado !== "CERRADO") return { fecha };

    // El día ya se cerró: las jornadas de ese día o anteriores solo quedaron
    // colgadas. Se finalizan para no bloquear el punto.
    const { lt: finDia } = gyeDayRangeUtcFromDateOnly(fecha);
    try {
      await prisma.jornada.updateMany({
        where: {
          punto_atencion_id: puntoAtencionId,
          estado: { in: ["ACTIVO", "ALMUERZO"] },
          fecha_salida: null,
          fecha_inicio: { lt: finDia },
        },
        data: {
          estado: "COMPLETADO",
          fecha_salida: new Date(),
          observaciones: `Jornada finalizada: el día ${fecha} ya tenía cierre de caja`,
        },
      });
    } catch (error) {
      logger.error("No se pudieron finalizar jornadas de un día ya cerrado", {
        puntoAtencionId,
        fecha,
        error: error instanceof Error ? error.message : String(error),
      });
      return { fecha };
    }
  }
  return null;
}

export function mensajeCierrePendiente(fecha: string): string {
  const [y, m, d] = fecha.split("-");
  return `El día ${d}/${m}/${y} quedó sin cierre de caja en este punto. Realiza ese cierre pendiente antes de abrir la caja de hoy.`;
}
