/**
 * ═══════════════════════════════════════════════════════════════════════════
 * SERVICIO DE CÁLCULO DE SALDOS
 * ═══════════════════════════════════════════════════════════════════════════
 * 
 * Centraliza el cálculo de saldos desde movimientos y validaciones.
 * Usado por: exchanges, transfers, servicios-externos
 */

import prisma from "../lib/prisma.js";
import { Prisma } from "@prisma/client";

/**
 * Saldo de CAJA (efectivo) del punto para una moneda.
 *
 * Fuente: Saldo.cantidad, que es el saldo que cada operación actualiza y el que
 * se verifica con el conteo físico de la apertura. Antes se recalculaba como
 * SaldoInicial.cantidad_inicial + movimientos posteriores a fecha_asignacion,
 * pero cantidad_inicial ACUMULA asignaciones (no es una foto del saldo): al
 * asignar saldo a un punto que ya tenía efectivo, se perdía ese efectivo y el
 * cálculo podía quedar negativo (AMAZONAS 3, 2026-12-22: -448 vs 410,05 reales).
 *
 * Bloquea la fila (FOR UPDATE) para serializar operaciones concurrentes cuando
 * se llama dentro de una transacción. El nombre se mantiene por compatibilidad.
 */
export async function calcularSaldoCajaDesdeMovimientos(
  puntoAtencionId: string,
  monedaId: string,
  tx: Prisma.TransactionClient | typeof prisma = prisma
): Promise<number> {
  const rows = await tx.$queryRaw<Array<{ cantidad: Prisma.Decimal | null }>>`
    SELECT cantidad FROM "Saldo"
    WHERE punto_atencion_id = ${puntoAtencionId} AND moneda_id = ${monedaId}
    FOR UPDATE`;
  return Number(rows[0]?.cantidad ?? 0);
}

/**
 * Obtiene el saldo actual desde la tabla Saldo (más rápido)
 * Incluye efectivo + bancos
 */
export async function obtenerSaldoActual(
  puntoAtencionId: string,
  monedaId: string,
  tx: Prisma.TransactionClient | typeof prisma = prisma
): Promise<number> {
  const saldo = await tx.saldo.findUnique({
    where: {
      punto_atencion_id_moneda_id: {
        punto_atencion_id: puntoAtencionId,
        moneda_id: monedaId,
      },
    },
  });

  if (!saldo) return 0;

  // Retornar la suma de cantidad (efectivo total) Y bancos
  const saldoEfectivo = Number(saldo.cantidad || 0);
  const saldoBancos = Number(saldo.bancos || 0);
  
  return saldoEfectivo + saldoBancos;
}

/**
 * Obtiene el desglose de saldo (billetes, monedas, bancos)
 */
export async function obtenerSaldoDesglose(
  puntoAtencionId: string,
  monedaId: string,
  tx: Prisma.TransactionClient | typeof prisma = prisma
): Promise<{
  total: number;
  billetes: number;
  monedas: number;
  bancos: number;
}> {
  const saldo = await tx.saldo.findUnique({
    where: {
      punto_atencion_id_moneda_id: {
        punto_atencion_id: puntoAtencionId,
        moneda_id: monedaId,
      },
    },
  });

  const billetes = Number(saldo?.billetes || 0);
  const monedas = Number(saldo?.monedas_fisicas || 0);
  const bancos = Number(saldo?.bancos || 0);
  const total = Number(saldo?.cantidad || 0) + bancos;

  return { total, billetes, monedas, bancos };
}

/**
 * Valida si hay saldo suficiente para una operación
 * Retorna objeto con resultado y detalles
 */
export async function validarSaldoSuficiente(
  puntoAtencionId: string,
  monedaId: string,
  montoRequerido: number,
  options: {
    usarMovimientos?: boolean;
    validarBancos?: boolean;
    montoBancos?: number;
    tx?: Prisma.TransactionClient | typeof prisma;
  } = {}
): Promise<{
  valido: boolean;
  saldoActual: number;
  deficit: number;
  detalles?: {
    billetes: number;
    monedas: number;
    bancos: number;
  };
}> {
  const { usarMovimientos = false, validarBancos = false, montoBancos = 0, tx = prisma } = options;
  
  let saldoActual: number;
  let detalles;

  if (usarMovimientos) {
    saldoActual = await calcularSaldoCajaDesdeMovimientos(puntoAtencionId, monedaId, tx);
  } else {
    const desglose = await obtenerSaldoDesglose(puntoAtencionId, monedaId, tx);
    saldoActual = desglose.total;
    detalles = desglose;
  }

  // Validar saldo de caja
  if (saldoActual < montoRequerido) {
    return {
      valido: false,
      saldoActual,
      deficit: montoRequerido - saldoActual,
      detalles,
    };
  }

  // Validar saldo de bancos si es necesario
  if (validarBancos && montoBancos > 0 && detalles) {
    if (detalles.bancos < montoBancos) {
      return {
        valido: false,
        saldoActual: detalles.bancos,
        deficit: montoBancos - detalles.bancos,
        detalles,
      };
    }
  }

  return {
    valido: true,
    saldoActual,
    deficit: 0,
    detalles,
  };
}

export default {
  calcularSaldoCajaDesdeMovimientos,
  obtenerSaldoActual,
  obtenerSaldoDesglose,
  validarSaldoSuficiente,
};
