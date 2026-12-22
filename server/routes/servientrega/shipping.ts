import express from "express";
import {
  ServientregaAPIService,
  ServientregaCredentials,
} from "../../services/servientregaAPIService.js";
import {
  GuiaData,
  ServientregaDBService,
} from "../../services/servientregaDBService.js";
import prisma from "../../lib/prisma.js";
import logger from "../../utils/logger.js";
import { ServientregaValidationService } from "../../services/servientregaValidationService.js";
import { idempotency } from "../../middleware/idempotency.js";
import { authenticateToken, requireRole } from "../../middleware/auth.js";
import { registrarMovimientoSaldo, TipoMovimiento, TipoReferencia } from "../../services/movimientoSaldoService.js";

const router = express.Router();
const SERVIENTREGA_OPERATIONAL_ROLES = [
  "OPERADOR",
  "CONCESION",
  "ADMIN",
  "SUPER_USUARIO",
] as const;

/** ============================
 *  Tipos auxiliares
 *  ============================ */
interface AnularGuiaResponse {
  fetch?: {
    proceso?: string;
    guia?: string;
  };
  [key: string]: unknown;
}

interface GenerarGuiaResponse {
  fetch?: {
    proceso?: string;
    guia?: string;
    guia_pdf?: string;
    guia_64?: string;
  };
  [key: string]: unknown;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null;
}

/** Separa valores JSON de nivel superior concatenados ("{..}{..}" o "[..]{..}"). */
export function splitConcatenatedJson(raw: string): unknown[] {
  const result: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") {
      if (depth === 0) start = i;
      depth++;
    } else if ((ch === "}" || ch === "]") && depth > 0) {
      depth--;
      if (depth === 0 && start !== -1) {
        try {
          result.push(JSON.parse(raw.slice(start, i + 1)));
        } catch {
          /* fragmento inválido: se ignora */
        }
        start = -1;
      }
    }
  }
  return result;
}

function getSaldoServientregaEfectivo(
  saldo:
    | {
        cantidad?: unknown;
        billetes?: unknown;
        monedas_fisicas?: unknown;
        bancos?: unknown;
      }
    | null
    | undefined
): number {
  if (!saldo) return 0;

  const cantidad = Number(saldo.cantidad || 0);
  const billetes = Number(saldo.billetes || 0);
  const monedas = Number(saldo.monedas_fisicas || 0);
  const bancos = Number(saldo.bancos || 0);

  const efectivoDesglosado = billetes + monedas;
  const efectivoTotal = Math.max(0, cantidad - bancos);

  return Math.abs(efectivoDesglosado - efectivoTotal) > 0.01
    ? efectivoTotal
    : efectivoDesglosado;
}

/** ============================
 *  Helpers de entorno y logging
 *  ============================ */
function getCredentialsFromEnv(): ServientregaCredentials {
  const usuingreso = process.env.SERVIENTREGA_USER;
  const contrasenha = process.env.SERVIENTREGA_PASSWORD;
  if (!usuingreso || !contrasenha) {
    throw new Error(
      "Faltan SERVIENTREGA_USER y/o SERVIENTREGA_PASSWORD en el entorno (.env.production)."
    );
  }
  return { usuingreso, contrasenha };
}

function getApiUrl(): string {
  // Se permite fallback al endpoint oficial si no se definió en env
  return (
    process.env.SERVIENTREGA_URL ||
    "https://servientrega-ecuador.appsiscore.com/app/ws/aliados/servicore_ws_aliados.php"
  );
}

const maskCreds = (c: ServientregaCredentials) => ({
  usuingreso: c.usuingreso,
  contrasenha: "***",
});

/** ============================
 *  🛡️ Validación de Saldo para Generación de Guías
 *  ============================ */
async function validarSaldoGenerarGuia(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
): Promise<void> {
  try {
    const valorTotal = Number(req.body?.valor_total ?? 0);
    const metodoIngreso = (req.body?.metodo_ingreso || "EFECTIVO").toString().toUpperCase();
    const billetes = Number(req.body?.billetes || 0);
    const monedas = Number(req.body?.monedas_fisicas || 0);
    
    if (!isFinite(valorTotal) || valorTotal <= 0) {
      res.status(400).json({
        success: false,
        error: "El valor total de la guía debe ser mayor a 0",
      });
      return;
    }

    // 🎯 Para concesionarios y admins, permitir usar punto_atencion_id del body
    // Para operadores, usar su punto asignado
    let puntoId: string | undefined;
    const userRol = req.user?.rol || "";
    const puntoIdFromBody = req.body?.punto_atencion_id as string | undefined;
    
    if (["ADMIN", "SUPER_USUARIO", "CONCESION"].includes(userRol) && puntoIdFromBody) {
      puntoId = puntoIdFromBody;
    } else {
      puntoId = req.user?.punto_atencion_id || undefined;
    }
    
    if (!puntoId) {
      res.status(400).json({
        success: false,
        error: "Debes tener un punto de atención asignado para generar guías",
      });
      return;
    }

    // Obtener moneda USD
    const monedaUsd = await prisma.moneda.findUnique({
      where: { codigo: "USD" },
      select: { id: true },
    });

    if (!monedaUsd) {
      res.status(500).json({
        success: false,
        error: "Moneda USD no encontrada en el sistema",
      });
      return;
    }

    // 🎯 Obtener saldo de Servientrega (ServicioExternoSaldo), no el saldo general
    const saldoServicio = await prisma.servicioExternoSaldo.findUnique({
      where: {
        punto_atencion_id_servicio_moneda_id: {
          punto_atencion_id: puntoId,
          servicio: "SERVIENTREGA",
          moneda_id: monedaUsd.id,
        },
      },
    });

    // Validar contra el efectivo realmente disponible.
    // Si billetes/monedas quedó desincronizado, usar el total persistido menos bancos.
    const saldoDisponible = getSaldoServientregaEfectivo(saldoServicio);
    const tipoSaldo = "Servientrega (efectivo)";

    if (saldoDisponible < valorTotal) {
      res.status(400).json({
        success: false,
        error: `Saldo insuficiente`,
        detalles: {
          saldo_disponible: saldoDisponible,
          saldo_requerido: valorTotal,
          tipo_saldo: tipoSaldo,
          metodo_ingreso: metodoIngreso,
          mensaje: `El saldo disponible en ${tipoSaldo} ($${saldoDisponible.toFixed(2)}) es menor al valor de la guía ($${valorTotal.toFixed(2)})`,
        },
      });
      return;
    }

    // Pasar saldo a la request para uso posterior
    (req as any).saldoValidado = {
      saldoDisponible,
      saldoServicio: saldoServicio,
    };

    next();
  } catch (error) {
    logger.error("Error validando saldo para guía", { error });
    res.status(500).json({
      success: false,
      error: "Error interno al validar saldo",
    });
  }
}

/** ============================
 *  💰 Cálculo de Tarifas
 *  ============================ */
router.post("/tarifa", authenticateToken, requireRole([...SERVIENTREGA_OPERATIONAL_ROLES]), async (req, res) => {
  try {
    // 1) Forzar tipo nacional / internacional segun país
    const paisOri = (req.body.pais_ori || "").toString().toUpperCase();
    const paisDes = (req.body.pais_des || "").toString().toUpperCase();
    const isInternacional =
      (paisDes && paisDes !== "ECUADOR") || (paisOri && paisOri !== "ECUADOR");

    const bodyConTipo = {
      ...req.body,
      tipo: isInternacional
        ? "obtener_tarifa_internacional"
        : "obtener_tarifa_nacional",
    };

    // 2) Validación (valor_declarado es opcional en el servicio)
    const validationErrors =
      ServientregaValidationService.validateTarifaRequest(bodyConTipo);
    if (validationErrors.length > 0) {
      return res.status(400).json({
        error: "Errores de validación",
        errores: validationErrors,
      });
    }

    // 3) Sanitizar (pone strings y defaults compatibles con WS; valor_declarado→0 si falta)
    const sanitizedData =
      ServientregaValidationService.sanitizeTarifaRequest(bodyConTipo);

    // DEBUG: Log del payload que se va a enviar (solo en desarrollo)
    if (process.env.DEBUG_SERVIENTREGA === "1") {
      logger.debug("Payload original", { body: req.body });
      logger.debug("Payload sanitizado", { sanitizedData });
    }

    // 4) Preparar API Service con credenciales de env
    const credentials = getCredentialsFromEnv();

    const apiService = new ServientregaAPIService(credentials);
    apiService.apiUrl = getApiUrl();

    // 5) Llamar al WS
    const result = await apiService.calcularTarifa(sanitizedData);

    // 6) Parseo de errores embebidos (cuando WS devuelve un string con {"proceso":"..."})
    const servientregaErrors =
      ServientregaValidationService.parseServientregaErrors(result);
    if (servientregaErrors.length > 0) {
      return res.status(400).json({
        error: "Error en Servientrega",
        errores: servientregaErrors,
        respuesta_original: result,
      });
    }

    // 7) Respuesta OK (array con objeto o un objeto)
    if (!result || (Array.isArray(result) && result.length === 0)) {
      return res.status(400).json({
        error: "Respuesta vacía de Servientrega",
        respuesta_original: result,
        payload_enviado: sanitizedData,
      });
    }

    // 8) Ajustar costos de empaque si no se solicitó empaque
    let adjustedResult = result;
    const noEmpaqueRequested = !sanitizedData.empaque;

    if (noEmpaqueRequested && result) {
      logger.debug("Ajustando costos - No se solicitó empaque");

      // Si es un array, ajustar el primer elemento
      const dataToAdjust = Array.isArray(result) ? result[0] : result;

      if (dataToAdjust && typeof dataToAdjust === "object") {
        const valorEmpaque = parseFloat(dataToAdjust.valor_empaque || 0);
        const valorEmpaqueIva = parseFloat(dataToAdjust.valor_empaque_iva || 0);
        const totalEmpaque = parseFloat(dataToAdjust.total_empaque || 0);
        const gtotal = parseFloat(dataToAdjust.gtotal || 0);
        const totalTransacion = parseFloat(dataToAdjust.total_transacion || 0);

        logger.debug("Valores originales", {
          valor_empaque: valorEmpaque,
          valor_empaque_iva: valorEmpaqueIva,
          total_empaque: totalEmpaque,
          gtotal: gtotal,
          total_transacion: totalTransacion,
        });

        // Crear objeto ajustado
        const adjustedData = {
          ...dataToAdjust,
          valor_empaque: 0,
          valor_empaque_iva: 0,
          total_empaque: 0,
          gtotal: Math.max(0, gtotal - totalEmpaque),
          total_transacion: Math.max(0, totalTransacion - totalEmpaque),
        };

        logger.debug("Valores ajustados", {
          valor_empaque: adjustedData.valor_empaque,
          valor_empaque_iva: adjustedData.valor_empaque_iva,
          total_empaque: adjustedData.total_empaque,
          gtotal: adjustedData.gtotal,
          total_transacion: adjustedData.total_transacion,
        });

        adjustedResult = Array.isArray(result) ? [adjustedData] : adjustedData;
      }
    }

    return res.json(adjustedResult);
  } catch (error) {
    logger.error("Error al calcular tarifa", { error });
    return res.status(500).json({
      error: "Error al calcular tarifa",
      details: error instanceof Error ? error.message : "Error desconocido",
      timestamp: new Date().toISOString(),
    });
  }
});

/** ============================
 *  🚚 Generación de Guías
 *  ============================ */
router.post("/generar-guia",
  authenticateToken,
  requireRole([...SERVIENTREGA_OPERATIONAL_ROLES]),
  idempotency({ route: "/api/servientrega/generar-guia" }),
  validarSaldoGenerarGuia,
  async (req, res) => {
  try {
    const credentials = getCredentialsFromEnv();
    const apiService = new ServientregaAPIService(credentials);
    apiService.apiUrl = getApiUrl();

    // Si el frontend ya envía "tipo":"GeneracionGuia" y todos los campos exactos, usamos tal cual.
    const yaFormateado = String(req.body?.tipo || "") === "GeneracionGuia";

    // ✅ IMPORTANTE: Capturar punto_atencion_id y valor_total ANTES de procesar payloads
    // Esto asegura que se preserven independientemente del formato del request
    // Si no viene en el body, usar el del usuario autenticado (fallback de seguridad)
    const punto_atencion_id_captado = req.body?.punto_atencion_id || req.user?.punto_atencion_id || undefined;
    const costoEnvioPrecalculado = Number(req.body?.valor_total ?? 0) || 0;

    // Capturar desglose de pago (Efectivo/Banco/Mixto)
    const metodoIngreso = (req.body?.metodo_ingreso || "EFECTIVO").toString().toUpperCase();
    const billetesCaptados = Number(req.body?.billetes || 0);
    const monedasCaptadas = Number(req.body?.monedas_fisicas || 0);
    const bancosCaptados = Number(req.body?.bancos || 0);

    logger.debug("Captura inicial", {
      punto_atencion_id: punto_atencion_id_captado || "NO RECIBIDO",
      costoEnvioPrecalculado,
      metodoIngreso,
      billetesCaptados,
      monedasCaptadas,
      bancosCaptados,
      yaFormateado,
      req_body_keys: Object.keys(req.body || {}),
      valor_total_type: typeof req.body?.valor_total,
      valor_total_raw: req.body?.valor_total,
      req_user: req.user
        ? { id: req.user.id, punto_atencion_id: req.user.punto_atencion_id }
        : "NO AUTH",
    });

    // Validación de retiro en oficina (si llega ya formateado o no)
    const retiroOficinaValor = (req.body?.retiro_oficina ?? "").toString();
    const retiroEsSi =
      retiroOficinaValor.toUpperCase() === "SI" ||
      req.body?.retiro_oficina === true;
    if (retiroEsSi && !req.body?.nombre_agencia_retiro_oficina) {
      return res.status(400).json({
        error: "Validación",
        mensaje:
          "nombre_agencia_retiro_oficina es requerido cuando retiro_oficina = 'SI'",
      });
    }

    logger.debug("Costo de envío precalculado", { costoEnvioPrecalculado });

    // Construcción robusta del payload si NO viene formateado
    let payload: Record<string, unknown>;
    if (!yaFormateado) {
            // ...existing code...
      const {
          // ...existing code...
        remitente,
        destinatario,
        nombre_producto,
        contenido,
        retiro_oficina,
        nombre_agencia_retiro_oficina,
        pedido,
        factura,
        medidas,
      } = req.body || {};

      // Normalizar producto
      const productoUpper = String(nombre_producto || "").toUpperCase();
      const producto =
        productoUpper.includes("DOC") || productoUpper === "DOCUMENTO UNITARIO"
          ? "DOCUMENTO UNITARIO"
          : "MERCANCIA PREMIER";

      // Formato "CIUDAD-PROVINCIA" en mayúsculas
      const ciudadOrigen = `${String(
        remitente?.ciudad || ""
      ).toUpperCase()}-${String(remitente?.provincia || "").toUpperCase()}`;
      const ciudadDestino = `${String(
        destinatario?.ciudad || ""
      ).toUpperCase()}-${String(destinatario?.provincia || "").toUpperCase()}`;

      // Normalizaciones numéricas seguras
            // Validar identificación de remitente y destinatario (después de declarar las variables)
              // const { ServientregaValidationService } = require("../../services/servientregaValidationService.js");
            const idRemitente = String(remitente?.identificacion || remitente?.cedula || "");
            const idDestinatario = String(destinatario?.identificacion || destinatario?.cedula || "");
            if (!ServientregaValidationService.validarIdentificacionEcuatorianaOExtranjera(idRemitente)) {
              return res.status(400).json({
                error: "IDENTIFICACION_INVALIDA",
                message: `La identificación del remitente (${idRemitente}) no es válida. Debe ser cédula, RUC o pasaporte (nacional o extranjero).`
              });
            }
            if (!ServientregaValidationService.validarIdentificacionEcuatorianaOExtranjera(idDestinatario)) {
              return res.status(400).json({
                error: "IDENTIFICACION_INVALIDA",
                message: `La identificación del destinatario (${idDestinatario}) no es válida. Debe ser cédula, RUC o pasaporte (nacional o extranjero).`
              });
            }
      const vd = Number(medidas?.valor_declarado ?? 0) || 0; // 👈 default 0
      const va = Number(medidas?.valor_seguro ?? 0) || 0;
      const alto = Number(medidas?.alto ?? 0) || 0;
      const ancho = Number(medidas?.ancho ?? 0) || 0;
      const largo = Number(medidas?.largo ?? 0) || 0;
      const peso_fisico = Number(medidas?.peso ?? 0) || 0;
      const piezas =
        Number((medidas as { piezas?: unknown } | undefined)?.piezas ?? 1) || 1;

      // Cálculo de peso volumétrico (si hay dimensiones)
      const peso_volumentrico =
        alto > 0 && ancho > 0 && largo > 0 ? (alto * ancho * largo) / 5000 : 0;

      // Obtener punto de atención si está disponible (usar el que se capturó al inicio)
      type PuntoAtencionServientregaInfo = {
        nombre: string;
        servientrega_agencia_codigo: string | null;
        servientrega_agencia_nombre: string | null;
        servientrega_alianza: string | null;
        servientrega_oficina_alianza: string | null;
      };

      // 🔧 CORRECCIÓN CRÍTICA: alianza SIEMPRE es "PUNTO CAMBIO SAS" (fijo, nunca cambia)
      // alianza_oficina es el nombre específico de la agencia (varía por punto)
      const servientregaAlianza = "PUNTO CAMBIO SAS";
      let servientregaOficinaAlianza = "QUITO_PLAZA DEL VALLE_PC";
      let punto: PuntoAtencionServientregaInfo | null = null;

      if (punto_atencion_id_captado) {
        try {
          punto = await prisma.puntoAtencion.findUnique({
            where: { id: punto_atencion_id_captado },
            select: {
              nombre: true,
              servientrega_agencia_codigo: true,
              servientrega_agencia_nombre: true,
              servientrega_alianza: true,
              servientrega_oficina_alianza: true,
            },
          });
          // LOG DETALLADO: Mostrar el objeto punto recuperado
          logger.debug("Punto recuperado", { puntoId: punto_atencion_id_captado });
          // ⚠️ VALIDACIÓN CRÍTICA: Solo puntos con Servientrega configurado pueden generar guías
          if (!punto) {
            return res.status(404).json({
              error: "Punto de atención no encontrado",
              mensaje: `No se encontró el punto de atención con ID: ${punto_atencion_id_captado}`,
            });
          }
          // ⚠️ VALIDACIÓN ESTRICTA: Todos los campos de Servientrega son requeridos
          const camposFaltantes: string[] = [];
          if (!punto.servientrega_agencia_codigo) camposFaltantes.push("agencia_codigo");
          if (!punto.servientrega_agencia_nombre) camposFaltantes.push("agencia_nombre");
          if (!punto.servientrega_alianza) camposFaltantes.push("alianza");
          if (!punto.servientrega_oficina_alianza) camposFaltantes.push("oficina_alianza");

          if (camposFaltantes.length > 0) {
            return res.status(403).json({
              error: "Servientrega no habilitado",
              mensaje:
                `El punto "${punto.nombre}" no tiene configuración completa de Servientrega. ` +
                `Faltan los siguientes campos: ${camposFaltantes.join(", ")}.`,
              punto_nombre: punto.nombre,
              punto_id: punto_atencion_id_captado,
              campos_faltantes: camposFaltantes,
              solucion:
                "El administrador debe ir a Puntos de Atención y configurar todos los campos de Servientrega (agencia_codigo, agencia_nombre, alianza, oficina_alianza) para este punto.",
            });
          }

          // 🔧 CORRECCIÓN: alianza SIEMPRE es "PUNTO CAMBIO SAS" (no se cambia)
          // Solo alianza_oficina varía según el punto/agencia
          servientregaOficinaAlianza = punto.servientrega_oficina_alianza!;
          logger.info("Punto con Servientrega habilitado", {
            puntoId: punto_atencion_id_captado,
            puntoNombre: punto.nombre,
          });
        } catch (e) {
          logger.error("Error al validar punto de atención", { error: e });
          return res.status(500).json({
            error: "Error de validación",
            mensaje:
              "No se pudo validar la configuración de Servientrega para este punto",
            detalles: e instanceof Error ? e.message : String(e),
          });
        }
      }

      // 🔧 Construcción del payload en el ORDEN EXACTO que Servientrega requiere
      payload = {
        tipo: "GeneracionGuia",
        nombre_producto: producto,
        ciudad_origen: ciudadOrigen,
        cedula_remitente: String(
          remitente?.identificacion || remitente?.cedula || ""
        ),
        nombre_remitente: String(remitente?.nombre || ""),
        direccion_remitente: String(remitente?.direccion || ""),
        telefono_remitente: String(remitente?.telefono || ""),
        codigo_postal_remitente: String(remitente?.codigo_postal || ""),
        cedula_destinatario: String(
          destinatario?.identificacion || destinatario?.cedula || ""
        ),
        nombre_destinatario: String(destinatario?.nombre || ""),
        direccion_destinatario: String(destinatario?.direccion || ""),
        telefono_destinatario: String(destinatario?.telefono || ""),
        ciudad_destinatario: ciudadDestino,
        pais_destinatario: String(
          destinatario?.pais || "ECUADOR"
        ).toUpperCase(),
        codigo_postal_destinatario: String(destinatario?.codigo_postal || ""),
        // 👇 CONTENIDO: normalizar a mayúsculas (el API de Servientrega lo requiere)
        contenido: (
          contenido ||
          (producto === "DOCUMENTO UNITARIO" ? "DOCUMENTOS" : "MERCANCIA")
        ).toUpperCase(),
        retiro_oficina: retiro_oficina ? "SI" : "NO",
        ...(retiro_oficina && nombre_agencia_retiro_oficina
          ? {
              nombre_agencia_retiro_oficina: String(
                nombre_agencia_retiro_oficina
              ),
            }
          : {}),
        pedido: String(pedido || ""),
        factura: String(factura || ""),
        valor_declarado: vd,
        valor_asegurado: va,
        peso_fisico: Number(peso_fisico),
        peso_volumentrico: Number(peso_volumentrico),
        piezas: Number(piezas),
        alto: Number(alto),
        ancho: Number(ancho),
        largo: Number(largo),
        tipo_guia: "1",
        // 🔧 CORRECCIÓN: alianza SIEMPRE es "PUNTO CAMBIO SAS" (fijo)
        alianza: "PUNTO CAMBIO SAS",
        alianza_oficina: String(servientregaOficinaAlianza),
        ...(punto?.servientrega_agencia_nombre && punto.servientrega_agencia_nombre.trim() !== ""
          ? { nombre_agencia: punto.servientrega_agencia_nombre }
          : punto?.servientrega_oficina_alianza
          ? { nombre_agencia: punto.servientrega_oficina_alianza }
          : {}),
        ...(punto?.servientrega_agencia_codigo
          ? { agencia_codigo: punto.servientrega_agencia_codigo }
          : {}),
        mail_remite: String(remitente?.email || ""),
        usuingreso: String(credentials.usuingreso),
        contrasenha: String(credentials.contrasenha),
      };

      logger.info("Punto de atención configurado", {
        puntoAtencionId: punto_atencion_id_captado,
        agenciaCodigo: punto?.servientrega_agencia_codigo,
      });
    } else {
      // Ya viene formateado (tipo:"GeneracionGuia") → reorganizar en orden correcto
      const vd = Number(req.body?.valor_declarado ?? 0) || 0;
      const va = Number(req.body?.valor_asegurado ?? 0) || 0;

      // 🔧 Reorganizar en el ORDEN EXACTO que Servientrega requiere
      // ⚠️ IMPORTANTE: Preservar valor_total/gtotal del body para cálculo de saldo
      // ya que Servientrega puede no devolver estos campos en la respuesta
      payload = {
        tipo: req.body.tipo || "GeneracionGuia",
        nombre_producto: req.body.nombre_producto,
        ciudad_origen: req.body.ciudad_origen,
        cedula_remitente: String(req.body.cedula_remitente || ""),
        nombre_remitente: String(req.body.nombre_remitente || ""),
        direccion_remitente: String(req.body.direccion_remitente || ""),
        telefono_remitente: String(req.body.telefono_remitente || ""),
        codigo_postal_remitente: String(req.body.codigo_postal_remitente || ""),
        cedula_destinatario: String(req.body.cedula_destinatario || ""),
        nombre_destinatario: String(req.body.nombre_destinatario || ""),
        direccion_destinatario: String(req.body.direccion_destinatario || ""),
        telefono_destinatario: String(req.body.telefono_destinatario || ""),
        ciudad_destinatario: String(req.body.ciudad_destinatario || ""),
        pais_destinatario: String(
          req.body.pais_destinatario || "ECUADOR"
        ).toUpperCase(),
        codigo_postal_destinatario: String(
          req.body.codigo_postal_destinatario || ""
        ),
        // 👇 CONTENIDO: normalizar a mayúsculas con fallback
        contenido: (
          (req.body.contenido || "DOCUMENTO").toString().trim() || "DOCUMENTO"
        ).toUpperCase(),
        retiro_oficina: String(req.body.retiro_oficina || "NO"),
        ...(req.body.nombre_agencia_retiro_oficina
          ? {
              nombre_agencia_retiro_oficina: String(
                req.body.nombre_agencia_retiro_oficina
              ),
            }
          : {}),
        pedido: String(req.body.pedido || ""),
        factura: String(req.body.factura || ""),
        valor_declarado: vd,
        valor_asegurado: va,
        peso_fisico: Number(req.body.peso_fisico || 0),
        peso_volumentrico: Number(req.body.peso_volumentrico || 0),
        piezas: Number(req.body.piezas || 1),
        alto: Number(req.body.alto || 0),
        ancho: Number(req.body.ancho || 0),
        largo: Number(req.body.largo || 0),
        tipo_guia: String(req.body.tipo_guia || "1"),
        // 🔧 CORRECCIÓN: alianza SIEMPRE es "PUNTO CAMBIO SAS" (fijo, nunca del body)
        // alianza_oficina se determinará más abajo desde la BD del punto (no del body)
        alianza: "PUNTO CAMBIO SAS",
        alianza_oficina: "QUITO_PLAZA DEL VALLE_PC", // Valor temporal, se sobreescribe con BD
        mail_remite: String(req.body.mail_remite || ""),
        usuingreso: String(credentials.usuingreso),
        contrasenha: String(credentials.contrasenha),
        // 💰 PRESERVAR valor_total/gtotal del frontend para descuento de saldo
        // Servientrega no siempre devuelve el costo en la respuesta
        ...(req.body.valor_total ? { valor_total: Number(req.body.valor_total) } : {}),
        ...(req.body.gtotal ? { gtotal: Number(req.body.gtotal) } : {}),
        ...(req.body.total_transacion ? { total_transacion: Number(req.body.total_transacion) } : {}),
        ...(req.body.flete ? { flete: Number(req.body.flete) } : {}),
        ...(req.body.valor_empaque ? { valor_empaque: Number(req.body.valor_empaque) } : {}),
        ...(req.body.seguro ? { seguro: Number(req.body.seguro) } : {}),
        ...(req.body.tiva ? { tiva: Number(req.body.tiva) } : {}),
      };

      // Si el request viene formateado pero hay un punto_atencion asociado,
      // preferimos usar la agencia configurada en la BD para evitar envíos con valores por defecto.
      
      // 🚨 FORZAR valores correctos de alianza (ignorar completamente lo que venga del body o BD)
      payload.alianza = "PUNTO CAMBIO SAS";
      console.log("🚨 FORZANDO alianza = 'PUNTO CAMBIO SAS' (ignorando valor del body)");
      
      if (punto_atencion_id_captado) {
        try {
          const puntoInfo = await prisma.puntoAtencion.findUnique({
            where: { id: punto_atencion_id_captado },
            select: {
              nombre: true,
              servientrega_agencia_codigo: true,
              servientrega_agencia_nombre: true,
              servientrega_alianza: true,
              servientrega_oficina_alianza: true,
            },
          });
          console.log("📋 Info del punto desde BD:", {
            punto_id: punto_atencion_id_captado,
            punto_nombre: puntoInfo?.nombre,
            servientrega_agencia_nombre: puntoInfo?.servientrega_agencia_nombre,
            servientrega_alianza_BD: puntoInfo?.servientrega_alianza,
            servientrega_oficina_alianza_BD: puntoInfo?.servientrega_oficina_alianza,
          });
          
          if (puntoInfo) {
            // 🔧 CORRECCIÓN CRÍTICA: Usar valores hardcodeados correctos basados en la agencia
            // La BD tiene valores incorrectos que se reinician automáticamente
            // Por eso usamos un mapeo hardcodeado basado en servientrega_agencia_nombre
            
            const agenciaNombre = puntoInfo.servientrega_agencia_nombre || "";
            
            // Mapeo de agencias a valores correctos de alianza_oficina
            const mapeoAgencias: Record<string, string> = {
              "QUITO_CC EL BOSQUE_PC": "QUITO_CC EL BOSQUE_PC",
              "QUITO_PLAZA DEL VALLE_PC": "QUITO_PLAZA DEL VALLE_PC",
              "QUITO_AMAZONAS_PC": "QUITO_AMAZONAS_PC",
            };
            
            // Buscar el valor correcto basado en el nombre de la agencia
            let alianzaOficinaCorrecta = mapeoAgencias[agenciaNombre];
            
            // Si no está en el mapeo, usar el nombre de la agencia como fallback
            if (!alianzaOficinaCorrecta && agenciaNombre) {
              alianzaOficinaCorrecta = agenciaNombre;
            }
            
            // Si aún no hay valor, usar el valor de la BD como último recurso
            if (!alianzaOficinaCorrecta && puntoInfo.servientrega_oficina_alianza) {
              alianzaOficinaCorrecta = puntoInfo.servientrega_oficina_alianza;
            }
            
            // Si todo falla, usar valor por defecto
            if (!alianzaOficinaCorrecta) {
              alianzaOficinaCorrecta = "QUITO_PLAZA DEL VALLE_PC";
            }
            
            payload.alianza_oficina = alianzaOficinaCorrecta;
            
            console.log("✅ alianza_oficina asignada (hardcodeado):", {
              agencia_nombre: agenciaNombre,
              alianza_oficina: payload.alianza_oficina,
              fuente: mapeoAgencias[agenciaNombre] ? "mapeo_hardcodeado" : "fallback"
            });
            
            logger.debug("✅ alianza_oficina asignada", {
              punto_id: punto_atencion_id_captado,
              agencia_nombre: agenciaNombre,
              alianza_oficina: payload.alianza_oficina
            });
            
            if (puntoInfo.servientrega_agencia_nombre && puntoInfo.servientrega_agencia_nombre.trim() !== "") {
              payload = { ...payload, nombre_agencia: puntoInfo.servientrega_agencia_nombre };
            } else if (puntoInfo.servientrega_oficina_alianza) {
              payload = { ...payload, nombre_agencia: puntoInfo.servientrega_oficina_alianza };
            }
            if (puntoInfo.servientrega_agencia_codigo) {
              payload = { ...payload, agencia_codigo: puntoInfo.servientrega_agencia_codigo };
            }
            logger.debug("Se ajustó payload formateado con agencia del punto", {
              punto_atencion_id_captado,
              punto_nombre: puntoInfo.nombre,
              servientrega_alianza: puntoInfo.servientrega_alianza,
              servientrega_oficina_alianza: puntoInfo.servientrega_oficina_alianza,
              servientrega_agencia_nombre: puntoInfo.servientrega_agencia_nombre,
              servientrega_agencia_codigo: puntoInfo.servientrega_agencia_codigo,
              payload_alianza: payload.alianza,
              payload_alianza_oficina: payload.alianza_oficina,
            });
          }
        } catch (e) {
          logger.warn("No se pudo recuperar agencia del punto para payload formateado", { error: e });
        }
      }
    }

    // 🔍 LOG: Payload final reorganizado en orden correcto
    // ⚠️ SIEMPRE loguear campos críticos de alianza para diagnóstico
    logger.info("📤 Payload Servientrega - Campos de alianza", {
      alianza: payload.alianza,
      alianza_oficina: payload.alianza_oficina,
      nombre_agencia: (payload as Record<string, unknown>).nombre_agencia,
      agencia_codigo: (payload as Record<string, unknown>).agencia_codigo,
      punto_atencion_id: punto_atencion_id_captado,
    });
    
    // 🚨 LOG DE CONSOLA CRÍTICO: Mostrar payload completo para diagnóstico
    console.log("=".repeat(80));
    console.log("🚀 PAYLOAD ENVIADO A SERVIENTREGA");
    console.log("=".repeat(80));
    console.log("Tipo:", payload.tipo);
    console.log("Alianza:", payload.alianza);
    console.log("Alianza Oficina:", payload.alianza_oficina);
    console.log("Nombre Agencia:", (payload as Record<string, unknown>).nombre_agencia);
    console.log("Agencia Código:", (payload as Record<string, unknown>).agencia_codigo);
    console.log("-".repeat(80));
    console.log("Ciudad Origen:", payload.ciudad_origen);
    console.log("Ciudad Destinatario:", payload.ciudad_destinatario);
    console.log("País Destinatario:", payload.pais_destinatario);
    console.log("-".repeat(80));
    console.log("Remitente:", {
      cedula: payload.cedula_remitente,
      nombre: payload.nombre_remitente,
      direccion: payload.direccion_remitente,
    });
    console.log("Destinatario:", {
      cedula: payload.cedula_destinatario,
      nombre: payload.nombre_destinatario,
      direccion: payload.direccion_destinatario,
    });
    console.log("-".repeat(80));
    console.log("PAYLOAD COMPLETO (JSON):");
    console.log(JSON.stringify({ ...payload, contrasenha: "***" }, null, 2));
    console.log("=".repeat(80));
    
    if (process.env.DEBUG_SERVIENTREGA === "1") {
      logger.debug("Payload final completo enviado a Servientrega", { payload });
    }

    // 🔍 LOG: Mostrar credenciales enmascaradas
    logger.debug("Credenciales enmascaradas", {
      usuingreso: payload.usuingreso,
      contrasenha: "***",
    });

    // 🔍 LOG: Validación de campos críticos
    logger.debug("Validación de campos críticos", {
      tipo: payload.tipo,
      nombre_producto: payload.nombre_producto,
      ciudad_origen: payload.ciudad_origen,
      ciudad_destinatario: payload.ciudad_destinatario,
      pais_destinatario: payload.pais_destinatario,
      contenido: payload.contenido,
      cedula_remitente: payload.cedula_remitente ? "✓ (lleno)" : "✗ (vacío)",
      cedula_destinatario: payload.cedula_destinatario
        ? "✓ (lleno)"
        : "✗ (vacío)",
    });

    // Llamada al WS
    logger.info("Llamando a Servientrega API");
    const response = (await apiService.callAPI(payload)) as GenerarGuiaResponse;

    // 🚨 LOG DE CONSOLA CRÍTICO: Mostrar respuesta de Servientrega
    console.log("=".repeat(80));
    console.log("📥 RESPUESTA DE SERVIENTREGA");
    console.log("=".repeat(80));
    console.log("Tipo de respuesta:", typeof response);
    if (typeof response === 'object' && response !== null) {
      console.log("Respuesta (JSON):");
      console.log(JSON.stringify(response, null, 2));
      // Mostrar campos críticos de la respuesta
      const resp = response as Record<string, unknown>;
      console.log("-".repeat(80));
      console.log("Campos críticos:");
      console.log("  proceso:", resp.proceso);
      console.log("  guia:", resp.guia);
      console.log("  fetch:", resp.fetch);
      if (resp.fetch && typeof resp.fetch === 'object') {
        const fetch = resp.fetch as Record<string, unknown>;
        console.log("    fetch.proceso:", fetch.proceso);
        console.log("    fetch.guia:", fetch.guia);
      }
    } else {
      console.log("Respuesta (raw):", response);
    }
    console.log("=".repeat(80));

    // A veces el WS devuelve la tarifa al inicio y luego {"fetch":{...}} concatenado
    // Intento de "split & merge" cuando llega como string crudo
    let processed: unknown = response;
    if (typeof response === "string") {
      const raw = response as string;
      try {
        processed = JSON.parse(raw);
      } catch {
        // try split array + fetch
        const idx = raw.indexOf("}]");
        if (idx !== -1) {
          const first = raw.substring(0, idx + 2);
          const second = raw.substring(idx + 2);
          try {
            const tarifaArr = JSON.parse(first); // [{"flete":...}]
            const fetchObj = JSON.parse(second); // {"fetch":{...}}
            processed = { ...(tarifaArr?.[0] || {}), ...fetchObj };
          } catch {
            processed = raw;
          }
        }
        // Varios objetos concatenados: {"proceso":"Trayecto No Valido"}{"proceso":"Guia_Generada_Correctamente","guia":...}
        if (typeof processed === "string") {
          const partes = splitConcatenatedJson(raw);
          if (partes.length > 1) {
            const objetos = partes.filter(isRecord);
            const conGuia = objetos.find((o) => o.guia || (isRecord(o.fetch) && o.fetch.guia));
            processed = conGuia ?? Object.assign({}, ...objetos);
            logger.warn("Servientrega devolvió respuestas concatenadas", { partes: partes.length, conGuia: !!conGuia });
          }
        }
      }
    }

    const processedRoot: JsonRecord = isRecord(processed)
      ? processed
      : (Object.assign({}, processed) as JsonRecord);

    // Persistencia cuando hay guia/64
    // La respuesta puede venir como {fetch: {...}} o directamente con guia/guia_64
    const fetchData: JsonRecord = isRecord(processedRoot.fetch)
      ? (processedRoot.fetch as JsonRecord)
      : processedRoot;

    const guia =
      typeof fetchData.guia === "string" || typeof fetchData.guia === "number"
        ? String(fetchData.guia)
        : undefined;
    const base64 = typeof fetchData.guia_64 === "string" ? fetchData.guia_64 : undefined;
    const proceso =
      typeof fetchData.proceso === "string"
        ? fetchData.proceso
        : typeof processedRoot.proceso === "string"
          ? processedRoot.proceso
          : "N/A";

    // 📊 LOG: Extracción de guía y base64
    logger.debug("Extracción de guía y base64", {
      guia: guia ? `✓ ${String(guia)}` : "✗ (no encontrada)",
      base64: base64
        ? `✓ (${base64.length} caracteres)`
        : "✗ (no encontrado)",
      proceso,
    });

    // 💰 Calcular valor total de la guía (incluye flete, seguro, empaque, etc.)
    // IMPORTANTE: No incluir valor_declarado, solo el costo del envío
    // ⚠️ Declarar aquí (fuera del if) para usarlo en la respuesta normalizada
    let valorTotalGuia = 0;
    let guiaGuardada = false;
    let saldoDescontado = false;
    let ingresoRegistrado = false;

    if (guia && base64) {
      const db = new ServientregaDBService();

      logger.debug("Iniciando cálculo de valorTotalGuia");
      logger.debug("Fuentes disponibles", {
        costoEnvioPrecalculado,
        processed_total_transacion: processedRoot.total_transacion,
        processed_gtotal: processedRoot.gtotal,
        processed_flete: processedRoot.flete,
        payload_valor_total: payload?.valor_total,
        payload_gtotal: payload?.gtotal,
        payload_total_transacion: payload?.total_transacion,
        payload_flete: payload?.flete,
        payload_valor_empaque: payload?.valor_empaque,
        payload_seguro: payload?.seguro,
        payload_tiva: payload?.tiva,
      });

      // 🎯 PRIORIDAD 1: Usar el costo precalculado que viene del frontend (confiable)
      if (costoEnvioPrecalculado > 0) {
        valorTotalGuia = costoEnvioPrecalculado;
        logger.debug("Prioridad 1: Usando costo precalculado del frontend", { valorTotalGuia });
      }
      // PRIORIDAD 2: Intentar con total_transacion de respuesta de Servientrega
      else if (
        processedRoot.total_transacion &&
        Number(processedRoot.total_transacion as string | number) > 0
      ) {
        valorTotalGuia = Number(processedRoot.total_transacion as string | number);
        logger.debug("Prioridad 2: Usando total_transacion de Servientrega", { valorTotalGuia });
      }
      // PRIORIDAD 3: Usar gtotal de respuesta de Servientrega
      else if (processedRoot.gtotal && Number(processedRoot.gtotal as string | number) > 0) {
        valorTotalGuia = Number(processedRoot.gtotal as string | number);
        logger.debug("Prioridad 3: Usando gtotal de Servientrega", { valorTotalGuia });
      }
      // PRIORIDAD 4: Combinar componentes de la respuesta de Servientrega
      else if (processedRoot.flete && Number(processedRoot.flete as string | number) > 0) {
        valorTotalGuia = Number(processedRoot.flete as string | number) || 0;
        if (processedRoot.valor_asegurado) {
          valorTotalGuia += Number(processedRoot.valor_asegurado as string | number) || 0;
        }
        if (processedRoot.valor_empaque) {
          valorTotalGuia += Number(processedRoot.valor_empaque as string | number) || 0;
        }
        logger.debug("Prioridad 4: Sumando componentes de Servientrega", {
          flete: Number((processedRoot.flete as string | number) || 0),
          valor_asegurado: Number((processedRoot.valor_asegurado as string | number) || 0),
          valor_empaque: Number((processedRoot.valor_empaque as string | number) || 0),
          total: valorTotalGuia,
        });
      }
      // PRIORIDAD 5: Combinar componentes enviados desde el payload del frontend
      else if (payload?.flete || payload?.valor_empaque || payload?.seguro || payload?.tiva) {
        valorTotalGuia = 0;
        if (payload?.flete) valorTotalGuia += Number(payload.flete) || 0;
        if (payload?.valor_empaque) valorTotalGuia += Number(payload.valor_empaque) || 0;
        if (payload?.seguro) valorTotalGuia += Number(payload.seguro) || 0;
        if (payload?.tiva) valorTotalGuia += Number(payload.tiva) || 0;
        logger.debug("Prioridad 5: Sumando componentes del payload", {
          flete: payload?.flete,
          valor_empaque: payload?.valor_empaque,
          seguro: payload?.seguro,
          tiva: payload?.tiva,
          total: valorTotalGuia,
        });
      }
      // PRIORIDAD 6: Usar gtotal del payload
      else if (payload?.gtotal && Number(payload.gtotal) > 0) {
        valorTotalGuia = Number(payload.gtotal);
        logger.debug("Prioridad 6: Usando gtotal del payload", { valorTotalGuia });
      }
      // PRIORIDAD 7: Fallback al valor_total del payload
      else if (payload?.valor_total && Number(payload.valor_total) > 0) {
        valorTotalGuia = Number(payload.valor_total);
        logger.debug("Prioridad 7: Usando valor_total del payload", { valorTotalGuia });
      }

      // ⚠️ FALLBACK FINAL: Si aún es 0, registramos advertencia
      if (valorTotalGuia === 0) {
        logger.warn("valorTotalGuia calculado como 0 después de todas las prioridades");
        logger.warn("No se descontará saldo ni se registrará ingreso de servicio externo");
      }

      logger.debug("Desglose final de costos", {
        flete_servientrega: Number((processedRoot.flete as string | number) || 0),
        valor_asegurado_servientrega: Number(
          (processedRoot.valor_asegurado as string | number) || 0
        ),
        valor_empaque_servientrega: Number(
          (processedRoot.valor_empaque as string | number) || 0
        ),
        total_transacion_servientrega: Number(
          (processedRoot.total_transacion as string | number) || 0
        ),
        gtotal_servientrega: Number((processedRoot.gtotal as string | number) || 0),
        valorTotalGuia_FINAL: valorTotalGuia,
        valor_declarado: Number(req.body?.valor_declarado || 0), // ⚠️ NO se descuenta
      });

      // 💾 GUARDAR GUÍA SIEMPRE cuando se genera exitosamente
      // (funciona tanto para flujo formateado como no formateado)

      // IMPORTANTE: El frontend envía datos FLATTENED, no objetos anidados
      // Reconstituir remitente y destinatario desde los campos disponibles
        const remitente = {
          cedula: req.body?.cedula_remitente || "",
          nombre: req.body?.nombre_remitente || "",
          direccion: req.body?.direccion_remitente || "",
          telefono: req.body?.telefono_remitente || "",
          email: req.body?.mail_remite || "",
          codigo_postal: req.body?.codigo_postal_remitente || "",
          // Remitente NO incluye ciudad/provincia/pais (ver servientregaDBService.ts)
        };

        const destinatario = {
          cedula: req.body?.cedula_destinatario || "",
          nombre: req.body?.nombre_destinatario || "",
          direccion: req.body?.direccion_destinatario || "",
          telefono: req.body?.telefono_destinatario || "",
          email: req.body?.mail_destinatario || "",
          ciudad: req.body?.ciudad_destinatario?.split(",")[0] || "",
          provincia: req.body?.ciudad_destinatario?.split(",")[1] || "",
          pais: req.body?.pais_destinatario || "ECUADOR",
          codigo_postal: req.body?.codigo_postal_destinatario || "",
        };

        let remitente_id: string | undefined;
        let destinatario_id: string | undefined;

        logger.debug("Iniciando guardado de remitente/destinatario", {
          remitenteCedula: remitente?.cedula,
          destinatarioCedula: destinatario?.cedula,
        });

        // Guardar remitente y capturar su ID (fuera de la tx principal por seguridad)
        // Nota: si la tx principal falla, el remitente puede quedar huérfano,
        // pero es preferible a que un error de remitente aborte la generación de guía
        if (remitente?.cedula && remitente?.nombre) {
          try {
            logger.debug("Guardando remitente", { remitenteCedula: remitente.cedula });
            const remitenteGuardado = await db.guardarRemitente(remitente);
            remitente_id = remitenteGuardado?.id;
            logger.debug("Remitente guardado", { remitenteId: remitente_id });
          } catch (err) {
            logger.error("Error guardando remitente", { error: err });
          }
        } else {
          logger.warn("Remitente incompleto, saltando guardado", {
            cedula: remitente?.cedula,
          });
        }

        // Guardar destinatario y capturar su ID
        if (destinatario?.cedula && destinatario?.nombre) {
          try {
            logger.debug("Guardando destinatario", { destinatarioCedula: destinatario.cedula });
            const destinatarioGuardado = await db.guardarDestinatario(
              destinatario
            );
            destinatario_id = destinatarioGuardado?.id;
            logger.debug("Destinatario guardado", { destinatarioId: destinatario_id });
          } catch (err) {
            logger.error("Error guardando destinatario", { error: err });
          }
        } else {
          logger.warn("Destinatario incompleto, saltando guardado", {
            cedula: destinatario?.cedula,
          });
        }

        // 📌 SIEMPRE guardar la cabecera de guía con punto de atención, usuario, agencia y costo
        // ⚠️ IMPORTANTE: costo_envio = costo real de envío, NO incluye valor_declarado
        
        // Obtener agencia del punto de atención
        let agencia_codigo: string | undefined;
        let agencia_nombre: string | undefined;
        
        if (punto_atencion_id_captado) {
          const puntoAtencion = await prisma.puntoAtencion.findUnique({
            where: { id: punto_atencion_id_captado },
            select: {
              servientrega_agencia_codigo: true,
              servientrega_agencia_nombre: true,
            },
          });
          
          agencia_codigo = puntoAtencion?.servientrega_agencia_codigo || undefined;
          agencia_nombre = puntoAtencion?.servientrega_agencia_nombre || undefined;
          
          logger.debug("Agencia del punto de atención", {
            puntoAtencionId: punto_atencion_id_captado,
            agenciaCodigo: agencia_codigo,
          });
        }
        
        const rawProceso = (fetchData as Record<string, unknown> | undefined)
          ?.proceso;
        const procesoGuia =
          typeof rawProceso === "string" && rawProceso.trim()
            ? rawProceso
            : "Guia Generada";

        const guiaData: GuiaData = {
          numero_guia: guia,
          proceso: procesoGuia,
          base64_response: typeof base64 === "string" ? base64 : "",
          punto_atencion_id: punto_atencion_id_captado || undefined,
          usuario_id: req.user?.id || undefined, // 👈 IMPORTANTE: Guardar usuario_id para rastrabilidad
          costo_envio: valorTotalGuia > 0 ? Number(valorTotalGuia) : undefined,
          valor_declarado: Number(req.body?.valor_declarado || 0), // Informativo, NO se descuenta
          valor_seguro: Number(payload?.valor_asegurado || 0),     // Monto asegurado de la guía
          agencia_codigo: agencia_codigo,      // ✅ Código de agencia Servientrega del punto
          agencia_nombre: agencia_nombre,      // ✅ Nombre de agencia Servientrega del punto
        };

        // Solo incluir remitente_id y destinatario_id si tienen valor
        if (remitente_id) {
          guiaData.remitente_id = remitente_id;
          logger.debug("Agregado remitente_id a guiaData", { remitenteId: remitente_id });
        } else {
          logger.warn("No se agregó remitente_id (es undefined)");
        }

        if (destinatario_id) {
          guiaData.destinatario_id = destinatario_id;
          logger.debug("Agregado destinatario_id a guiaData", { destinatarioId: destinatario_id });
        } else {
          logger.warn("No se agregó destinatario_id (es undefined)");
        }

        logger.debug("guiaData final antes de guardar", {
          numeroGuia: guia,
          agenciaCodigo: agencia_codigo,
        });

        // 🔒 FLUJO DE PERSISTENCIA ATÓMICO: Guardar guía + descontar saldo + registrar ingreso
        // Se ejecuta todo dentro de una transacción Prisma. Si falla cualquier paso,
        // NADA se persiste, evitando inconsistencias (guía guardada sin saldo descontado,
        // o saldo descontado sin ingreso registrado).
        
        // Calcular desglose final ANTES de la transacción (no depende de BD)
        let billetesFinal = 0;
        let monedasFinal = 0;
        let bancosFinal = 0;
        if (metodoIngreso === "BANCO") {
          bancosFinal = valorTotalGuia;
        } else if (metodoIngreso === "MIXTO") {
          billetesFinal = billetesCaptados;
          monedasFinal = monedasCaptadas;
          bancosFinal = Math.max(0, valorTotalGuia - (billetesFinal + monedasFinal));
        } else {
          billetesFinal = billetesCaptados || valorTotalGuia;
          monedasFinal = monedasCaptadas;
        }
        const esConcesion = req.user?.rol === "CONCESION";

        try {
          const resultadoTx = await prisma.$transaction(async (tx) => {
            // 1️⃣ Guardar guía
            const guiaGuardadaTx = await db.guardarGuia(guiaData, tx);

            // 2️⃣ Descontar del saldo (solo si hay punto y valor > 0)
            let descuentoResult = null;
            if (punto_atencion_id_captado && valorTotalGuia > 0) {
              descuentoResult = await db.descontarSaldo(
                punto_atencion_id_captado,
                Number(valorTotalGuia),
                guia,
                tx
              );
            }

            // 2b️⃣ Guardar saldo anterior/nuevo en la guía para el informe
            if (guiaGuardadaTx?.id && descuentoResult) {
              await tx.servientregaGuia.update({
                where: { id: guiaGuardadaTx.id },
                data: {
                  saldo_anterior: descuentoResult.saldoAnterior,
                  saldo_nuevo: descuentoResult.nuevoSaldo,
                },
              });
            }

            // 3️⃣ Registrar ingreso en caja general (solo si se descontó saldo)
            let ingresoResult = null;
            if (descuentoResult && punto_atencion_id_captado && valorTotalGuia > 0) {
              ingresoResult = await db.registrarIngresoServicioExterno(
                punto_atencion_id_captado,
                Number(valorTotalGuia),
                guia,
                billetesFinal,
                monedasFinal,
                bancosFinal,
                !esConcesion,
                tx
              );
            }

            return { guiaGuardadaTx, descuentoResult, ingresoResult };
          }, {
            maxWait: 10000,
            timeout: 15000,
          });

          guiaGuardada = !!resultadoTx.guiaGuardadaTx;
          saldoDescontado = !!resultadoTx.descuentoResult;
          ingresoRegistrado = !!resultadoTx.ingresoResult;

          logger.info("✅ Transacción atómica completada", {
            numeroGuia: guia,
            guiaGuardada,
            saldoDescontado,
            ingresoRegistrado,
            esConcesion,
          });
        } catch (txError) {
          logger.error("❌ Transacción atómica fallida - NADA se persistió", {
            numeroGuia: guia,
            error: txError instanceof Error ? txError.message : String(txError),
          });
          // Propagar el error para que el usuario sepa que la operación falló
          // La guía puede haberse generado en Servientrega API, pero en nuestra BD no hay registro
          throw new Error(
            `La guía ${guia} se generó en Servientrega, pero hubo un error guardando los datos locales. ` +
            `Por favor verifique antes de reintentar. Error: ${txError instanceof Error ? txError.message : String(txError)}`
          );
        }
        

    } else {
      // Guía NO se generó
      logger.error("Guía no se generó correctamente", {
        guiaPresente: !!guia,
        base64Presente: !!base64,
        proceso,
        respuesta: typeof processed === "string" ? processed.slice(0, 500) : processedRoot,
      });
      const mensajeServientrega =
        proceso && proceso !== "N/A"
          ? proceso
          : typeof processed === "string" && processed.trim()
            ? processed.trim().slice(0, 300)
            : "Servientrega no devolvió número de guía";
      return res.status(422).json({
        error: "Servientrega no generó la guía",
        details: mensajeServientrega,
        respuesta_servientrega: processedRoot,
      });
    }

    // 🔧 Normalizar respuesta: siempre devolver guia/guia_64 a nivel raíz para que el frontend los encuentre
    // 💾 IMPORTANTE: Incluir valores finales calculados para que el frontend se actualice correctamente
    const normalizedResponse: any = {
      ...processedRoot,
      guia: guia || processedRoot.guia || fetchData.guia,
      guia_64: base64 || processedRoot.guia_64 || fetchData.guia_64,
      guia_pdf: processedRoot.guia_pdf || fetchData.guia_pdf,
      proceso: fetchData.proceso || processedRoot.proceso,
      // 💰 Valores finales de costos (IMPORTANTES para que el frontend se actualice)
      valorTotalGuia: valorTotalGuia || 0,
      costo_total: valorTotalGuia || 0,
      // Si viene en fetch, extraer todos los campos de fetch también
      ...(fetchData && typeof fetchData === "object" ? fetchData : {}),
    };
    
    // Incluir estado del flujo en modo debug
    if (process.env.DEBUG_SERVIENTREGA === "1") {
      normalizedResponse._debug_flujo = {
        guiaGuardada,
        saldoDescontado,
        ingresoRegistrado,
        valorTotalGuia,
      };
    }

    return res.json(normalizedResponse);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Error desconocido";
    const errorStack = error instanceof Error ? error.stack : "";
    logger.error("Error al generar guía", { 
      error: errorMessage,
      stack: errorStack,
      puntoAtencionId: req.body?.punto_atencion_id || req.user?.punto_atencion_id,
      valorTotal: req.body?.valor_total,
    });
    return res.status(500).json({
      error: "Error al generar guía",
      details: errorMessage,
      debug: process.env.NODE_ENV === "development" ? errorStack : undefined,
    });
  }
});

/** ============================
 *  ❌ Anulación de Guías
 *  ============================ */
router.post("/anular-guia",
  authenticateToken,
  requireRole(["ADMIN", "SUPER_USUARIO"]),
  idempotency({ route: "/api/servientrega/anular-guia" }),
  async (req, res) => {
  try {
    const { guia } = req.body;
    if (!guia) {
      return res.status(400).json({ error: "El número de guía es requerido" });
    }

    // 🛡️ Evitar doble anulación (doble clic o guía ya anulada)
    const guiaLocal = await prisma.servientregaGuia.findUnique({
      where: { numero_guia: String(guia) },
      select: { estado: true },
    });
    if (guiaLocal?.estado === "ANULADA") {
      return res.status(409).json({
        error: "La guía ya está anulada",
        details: `La guía ${guia} ya fue anulada; no se revierte el saldo nuevamente.`,
      });
    }

    const credentials = getCredentialsFromEnv();
    const apiService = new ServientregaAPIService(credentials);
    apiService.apiUrl = getApiUrl();

    // Payload EXACTO de la documentación:
    const payload = {
      tipo: "ActualizaEstadoGuia",
      guia,
      estado: "Anulada",
      usuingreso: credentials.usuingreso,
      contrasenha: credentials.contrasenha,
    };

    const response = (await apiService.callAPI(payload)) as AnularGuiaResponse;

    if (response?.fetch?.proceso === "Guia Actualizada") {
      try {
        const dbService = new ServientregaDBService();

        // 🔒 TRANSACCIÓN ATÓMICA E IDEMPOTENTE: anular guía + revertir saldos
        // + cerrar solicitudes pendientes de esa guía
        const resultado = await prisma.$transaction(
          async (tx) => {
            const r = await dbService.anularGuiaConReversion(String(guia), tx, {
              nombre: req.user?.nombre,
              origen: "anulación directa",
            });
            const respuesta = {
              estado: "APROBADA",
              respondido_por: req.user?.id || "SYSTEM",
              respondido_por_nombre: req.user?.nombre || "Sistema",
              observaciones_respuesta: "Anulación directa por administrador",
              fecha_respuesta: new Date(),
            };
            const cerradas = await tx.servientregaSolicitudAnulacion.updateMany({
              where: { numero_guia: String(guia), estado: { in: ["PENDIENTE", "PROCESANDO"] } },
              data: respuesta,
            });
            // 🧾 Sin solicitud abierta: dejar constancia de quién anuló, cuándo y por qué
            if (cerradas.count === 0 && r.resultado !== "YA_ANULADA" && r.resultado !== "NO_ENCONTRADA") {
              const guiaRow = await tx.servientregaGuia.findUnique({
                where: { numero_guia: String(guia) },
                select: { id: true },
              });
              if (guiaRow) {
                await tx.servientregaSolicitudAnulacion.create({
                  data: {
                    guia_id: guiaRow.id,
                    numero_guia: String(guia),
                    motivo_anulacion:
                      (typeof req.body?.motivo === "string" && req.body.motivo.trim()) ||
                      "Anulación directa por administrador",
                    solicitado_por: req.user?.id || "SYSTEM",
                    solicitado_por_nombre: req.user?.nombre || "Sistema",
                    ...respuesta,
                  },
                });
              }
            }
            return r;
          },
          { maxWait: 10000, timeout: 20000 }
        );
        logger.info("Anulación directa procesada", { guia, resultado });
      } catch (dbError) {
        logger.error("Guía anulada en Servientrega pero falló la reversión local", {
          guia,
          error: dbError instanceof Error ? dbError.message : String(dbError),
        });
        return res.status(500).json({
          error: "La guía se anuló en Servientrega, pero falló la reversión de saldos en el sistema",
          details: dbError instanceof Error ? dbError.message : String(dbError),
        });
      }
    }

    return res.json(response);
  } catch (error) {
    logger.error("Error al anular guía", { error });
    return res.status(500).json({
      error: "Error al anular guía",
      details: error instanceof Error ? error.message : "Error desconocido",
    });
  }
});

/** ============================
 *  📋 Consulta de Guías (BD)
 *  ============================ */
router.get("/guias", authenticateToken, requireRole(["OPERADOR", "CONCESION", "ADMIN", "SUPER_USUARIO", "ADMINISTRATIVO"]), async (req, res) => {
  try {
    const { desde, hasta } = req.query;
    const dbService = new ServientregaDBService();

    // 🔐 Obtener punto_atencion_id del usuario autenticado
    let punto_atencion_id = req.user?.punto_atencion_id;
    
    // 🎯 Determinar qué guías puede ver el usuario:
    // - OPERADOR/CONCESION: guías de su punto asignado
    // - ADMIN/SUPER_USUARIO: todas las guías
    const rol = req.user?.rol;
    const isAdmin = rol === "ADMIN" || rol === "SUPER_USUARIO";
    const filtraPorPunto = rol === "OPERADOR" || rol === "CONCESION";

    // 🏢 Obtener agencia Servientrega del punto de atención (si aplica)
    let agencia_codigo: string | undefined;

    if (punto_atencion_id) {
      const puntoAtencion = await prisma.puntoAtencion.findUnique({
        where: { id: punto_atencion_id },
        select: { servientrega_agencia_codigo: true },
      });
      agencia_codigo = puntoAtencion?.servientrega_agencia_codigo || undefined;
    }

    // Si es admin, eliminar filtros por punto/agencia para mostrar todas las guías
    if (isAdmin) {
      logger.info("Admin request - mostrando guías sin filtrar", {
        userId: req.user?.id,
        rol: req.user?.rol,
      });
      punto_atencion_id = undefined;
      agencia_codigo = undefined;
    } else if (!filtraPorPunto) {
      // Si no es admin ni operador/concesión (ej: ADMINISTRATIVO), puede ver todas
      punto_atencion_id = undefined;
      agencia_codigo = undefined;
    }
    // Si es OPERADOR o CONCESION, se mantiene punto_atencion_id para filtrar

    logger.debug("GET /guias - Filtro de búsqueda", {
      puntoAtencionId: punto_atencion_id,
      agenciaCodigo: agencia_codigo,
      desde,
      hasta,
      rol,
    });

    // ⚠️ IMPORTANTE: Filtrar por punto si aplica
    if (filtraPorPunto && !punto_atencion_id) {
      logger.warn("Usuario OPERADOR/CONCESION sin punto_atencion_id asignado");
      return res.json([]);
    }

    const guias = await dbService.obtenerGuias(
      (desde as string) || undefined,
      (hasta as string) || undefined,
      punto_atencion_id || undefined, // 👈 FILTRAR por punto de atención
      undefined, // No filtrar por usuario_id
      agencia_codigo // 👈 FILTRAR por agencia Servientrega
    );

    logger.debug("Guías recuperadas de BD", {
      cantidad: guias?.length || 0,
      desde,
      hasta,
      puntoAtencionId: punto_atencion_id,
    });

    // 🔧 Devolver array directamente, no envuelto en objeto
    return res.json(guias || []);
  } catch (error) {
    logger.error("Error al consultar guías", { error });
    return res.status(500).json({
      error: "Error al consultar guías",
      details: error instanceof Error ? error.message : "Error desconocido",
    });
  }
});

export { router as shippingRouter };
