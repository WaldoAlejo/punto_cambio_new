import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "sonner";
import { AlertTriangle, CheckCircle2, Download, RefreshCw, Search } from "lucide-react";
import { Loading } from "@/components/ui/loading";
import axiosInstance from "@/services/axiosInstance";
import { todayGyeDateOnly } from "@/utils/timezone";

interface Solicitud {
  id: string;
  estado: string;
  motivo: string;
  solicitado_por: string | null;
  fecha_solicitud: string;
  respondido_por: string | null;
  fecha_respuesta: string | null;
  observaciones: string | null;
}

interface GuiaControl {
  id: string;
  numero_guia: string;
  estado: string;
  proceso: string | null;
  fecha: string;
  punto: string | null;
  punto_ciudad: string | null;
  usuario: string | null;
  rol: string | null;
  agencia: string | null;
  valor_declarado: number;
  costo_envio: number;
  valor_seguro: number;
  saldo_servientrega_antes: number | null;
  saldo_servientrega_despues: number | null;
  remitente: { nombre: string | null; cedula: string | null; telefono: string | null };
  destinatario: {
    nombre: string | null;
    cedula: string | null;
    ciudad: string | null;
    provincia: string | null;
    direccion: string | null;
    telefono: string | null;
  };
  cuadre: {
    credito_usado: number;
    ingreso_registrado: number;
    credito_devuelto: number;
    devoluciones: number;
    neto_caja: number;
    neto_bancos: number;
    neto_punto: number;
    esperado_punto: number;
    conciliable: boolean;
    cuadra: boolean;
  };
  anulacion: {
    anulada: boolean;
    fecha_anulacion: string | null;
    anulado_por: string | null;
    origen: string | null;
    punto_reversion: string | null;
    valor_anulado: number;
    credito_devuelto: number;
    revertido_caja: number;
    revertido_bancos: number;
    motivo: string | null;
    solicitudes: Solicitud[];
  } | null;
  problemas: string[];
  avisos: string[];
}

interface ResumenPunto {
  punto: string;
  guias: number;
  activas: number;
  anuladas: number;
  pendientes: number;
  costo_activas: number;
  costo_anuladas: number;
  credito_neto: number;
  neto_punto: number;
  con_problemas: number;
}

interface Respuesta {
  success: boolean;
  limitado: boolean;
  resumen: Omit<ResumenPunto, "punto">;
  resumen_puntos: ResumenPunto[];
  guias: GuiaControl[];
}

interface PuntoOpcion {
  id: string;
  nombre: string;
}

const usd = (n: number | null | undefined) =>
  `$${Number(n ?? 0).toLocaleString("es-EC", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const fechaHora = (iso: string | null | undefined) =>
  iso
    ? new Date(iso).toLocaleString("es-EC", {
        timeZone: "America/Guayaquil",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";

const primerDiaMes = () => `${todayGyeDateOnly().slice(0, 8)}01`;

const estadoBadge = (estado: string) => {
  if (estado === "ANULADA") return <Badge variant="destructive">ANULADA</Badge>;
  if (estado === "PENDIENTE_ANULACION")
    return <Badge className="bg-amber-500 hover:bg-amber-500">PENDIENTE ANULACIÓN</Badge>;
  return <Badge className="bg-emerald-600 hover:bg-emerald-600">{estado}</Badge>;
};

const solicitudBadge = (estado: string) => {
  const color =
    estado === "APROBADA"
      ? "bg-emerald-600"
      : estado === "RECHAZADA"
        ? "bg-red-600"
        : "bg-amber-500";
  return <Badge className={`${color} hover:${color}`}>{estado}</Badge>;
};

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const ServientregaControlGuias = () => {
  const [desde, setDesde] = useState(primerDiaMes());
  const [hasta, setHasta] = useState(todayGyeDateOnly());
  const [puntoId, setPuntoId] = useState("");
  const [estado, setEstado] = useState("TODAS");
  const [numeroGuia, setNumeroGuia] = useState("");
  const [soloNovedades, setSoloNovedades] = useState(false);
  const [puntos, setPuntos] = useState<PuntoOpcion[]>([]);
  const [data, setData] = useState<Respuesta | null>(null);
  const [cargando, setCargando] = useState(false);
  const [detalle, setDetalle] = useState<GuiaControl | null>(null);
  const [filtroTexto, setFiltroTexto] = useState("");

  useEffect(() => {
    axiosInstance
      .get<{ success: boolean; puntos: PuntoOpcion[] }>("/puntos-atencion")
      .then((r) => {
        if (Array.isArray(r.data?.puntos)) {
          setPuntos([...r.data.puntos].sort((a, b) => a.nombre.localeCompare(b.nombre)));
        }
      })
      .catch(() => undefined);
  }, []);

  const consultar = useCallback(async () => {
    setCargando(true);
    try {
      const params: Record<string, string> = {};
      if (numeroGuia.trim()) {
        params.numero_guia = numeroGuia.trim();
      } else {
        params.desde = desde;
        params.hasta = hasta;
        if (puntoId) params.punto_id = puntoId;
        if (estado !== "TODAS") params.estado = estado;
      }
      const r = await axiosInstance.get<Respuesta>("/servientrega/informes/control-guias", { params });
      setData(r.data);
      if (r.data.limitado) toast.warning("Se muestran las 5.000 guías más recientes. Reduce el rango de fechas.");
    } catch (err) {
      const e = err as { response?: { data?: { error?: string } }; message?: string };
      toast.error(e.response?.data?.error || e.message || "No se pudo cargar el control de guías");
    } finally {
      setCargando(false);
    }
  }, [desde, hasta, puntoId, estado, numeroGuia]);

  useEffect(() => {
    consultar();
    // Solo la primera carga; luego el usuario pulsa "Consultar"
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const guiasVisibles = useMemo(() => {
    const t = filtroTexto.trim().toLowerCase();
    return (data?.guias ?? []).filter((g) => {
      if (soloNovedades && g.problemas.length === 0 && g.avisos.filter((a) => !a.startsWith("Anterior")).length === 0) return false;
      if (!t) return true;
      return [g.numero_guia, g.punto, g.usuario, g.destinatario.nombre, g.destinatario.ciudad, g.remitente.nombre, g.anulacion?.anulado_por]
        .some((v) => v?.toLowerCase().includes(t));
    });
  }, [data, soloNovedades, filtroTexto]);

  const exportarCsv = () => {
    if (!guiasVisibles.length) return;
    const cab = [
      "Guía", "Fecha", "Punto", "Usuario", "Rol", "Estado", "Remitente", "Cédula remitente",
      "Destinatario", "Cédula destinatario", "Ciudad destino", "Valor declarado", "Costo envío", "Valor seguro",
      "Crédito Servientrega usado", "Crédito devuelto", "Neto caja punto", "Neto bancos punto", "Esperado en punto",
      "Fecha anulación", "Anulado por", "Vía de anulación", "Punto reversión", "Motivo anulación",
      "Revertido caja", "Revertido bancos", "Solicitudes", "Cuadra", "Problemas", "Avisos",
    ];
    const filas = guiasVisibles.map((g) => [
      g.numero_guia, fechaHora(g.fecha), g.punto, g.usuario, g.rol, g.estado, g.remitente.nombre, g.remitente.cedula,
      g.destinatario.nombre, g.destinatario.cedula, g.destinatario.ciudad, g.valor_declarado, g.costo_envio, g.valor_seguro,
      g.cuadre.credito_usado, g.cuadre.credito_devuelto, g.cuadre.neto_caja, g.cuadre.neto_bancos, g.cuadre.esperado_punto,
      g.anulacion?.anulada ? fechaHora(g.anulacion.fecha_anulacion) : "", g.anulacion?.anulado_por ?? "", g.anulacion?.origen ?? "",
      g.anulacion?.anulada ? g.anulacion.punto_reversion : "", g.anulacion?.motivo ?? "",
      g.anulacion?.revertido_caja ?? "", g.anulacion?.revertido_bancos ?? "",
      (g.anulacion?.solicitudes ?? [])
        .map((s) => `${fechaHora(s.fecha_solicitud)} ${s.solicitado_por}: ${s.motivo} -> ${s.estado} por ${s.respondido_por ?? "—"}${s.observaciones ? ` (${s.observaciones})` : ""}`)
        .join(" | "),
      g.cuadre.cuadra ? "SÍ" : "NO", g.problemas.join(" | "), g.avisos.join(" | "),
    ]);
    const csv = "\uFEFF" + [cab, ...filas].map((f) => f.map(csvCell).join(";")).join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = numeroGuia.trim() ? `control-guia-${numeroGuia.trim()}.csv` : `control-guias-servientrega_${desde}_${hasta}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const r = data?.resumen;

  return (
    <div className="space-y-4 p-4">
      <div>
        <h1 className="text-2xl font-bold">Control de guías Servientrega</h1>
        <p className="text-sm text-muted-foreground">
          Cada guía con sus datos, su cuadre contra el saldo Servientrega y la caja del punto, y toda la
          información de su anulación.
        </p>
      </div>

      <Card>
        <CardContent className="pt-6">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-6">
            <div>
              <Label>Desde</Label>
              <Input type="date" value={desde} onChange={(e) => setDesde(e.target.value)} disabled={!!numeroGuia.trim()} />
            </div>
            <div>
              <Label>Hasta</Label>
              <Input type="date" value={hasta} onChange={(e) => setHasta(e.target.value)} disabled={!!numeroGuia.trim()} />
            </div>
            <div>
              <Label>Punto</Label>
              <select
                className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                value={puntoId}
                onChange={(e) => setPuntoId(e.target.value)}
                disabled={!!numeroGuia.trim()}
              >
                <option value="">Todos</option>
                {puntos.map((p) => (
                  <option key={p.id} value={p.id}>{p.nombre}</option>
                ))}
              </select>
            </div>
            <div>
              <Label>Estado</Label>
              <select
                className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                value={estado}
                onChange={(e) => setEstado(e.target.value)}
                disabled={!!numeroGuia.trim()}
              >
                <option value="TODAS">Todas</option>
                <option value="ACTIVA">Activas</option>
                <option value="ANULADA">Anuladas</option>
                <option value="PENDIENTE_ANULACION">Pendientes de anulación</option>
              </select>
            </div>
            <div>
              <Label>N.º de guía (ignora fechas)</Label>
              <Input value={numeroGuia} onChange={(e) => setNumeroGuia(e.target.value)} placeholder="1001083687" />
            </div>
            <div className="flex items-end gap-2">
              <Button onClick={consultar} disabled={cargando} className="flex-1">
                <RefreshCw className={`mr-2 h-4 w-4 ${cargando ? "animate-spin" : ""}`} />
                Consultar
              </Button>
              <Button variant="outline" onClick={exportarCsv} disabled={!guiasVisibles.length} title="Exportar a CSV (Excel)">
                <Download className="h-4 w-4" />
              </Button>
            </div>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">Rango máximo: 2 meses. Las fechas son de Ecuador.</p>
        </CardContent>
      </Card>

      {cargando && !data && <Loading />}

      {r && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4 lg:grid-cols-7">
          <Card><CardContent className="pt-4"><p className="text-xs text-muted-foreground">Guías</p><p className="text-xl font-bold">{r.guias}</p></CardContent></Card>
          <Card><CardContent className="pt-4"><p className="text-xs text-muted-foreground">Activas</p><p className="text-xl font-bold">{r.activas}</p><p className="text-xs">{usd(r.costo_activas)}</p></CardContent></Card>
          <Card><CardContent className="pt-4"><p className="text-xs text-muted-foreground">Anuladas</p><p className="text-xl font-bold text-red-600">{r.anuladas}</p><p className="text-xs">{usd(r.costo_anuladas)}</p></CardContent></Card>
          <Card><CardContent className="pt-4"><p className="text-xs text-muted-foreground">Pend. anulación</p><p className="text-xl font-bold text-amber-600">{r.pendientes}</p></CardContent></Card>
          <Card><CardContent className="pt-4"><p className="text-xs text-muted-foreground">Crédito Servientrega neto</p><p className="text-xl font-bold">{usd(r.credito_neto)}</p><p className="text-xs">usado − devuelto</p></CardContent></Card>
          <Card><CardContent className="pt-4"><p className="text-xs text-muted-foreground">Neto en caja de puntos</p><p className="text-xl font-bold">{usd(r.neto_punto)}</p><p className="text-xs">franquicias no suman</p></CardContent></Card>
          <Card className={r.con_problemas ? "border-red-500" : "border-emerald-500"}>
            <CardContent className="pt-4">
              <p className="text-xs text-muted-foreground">Con problemas</p>
              <p className={`text-xl font-bold ${r.con_problemas ? "text-red-600" : "text-emerald-600"}`}>{r.con_problemas}</p>
            </CardContent>
          </Card>
        </div>
      )}

      {data && data.resumen_puntos.length > 1 && (
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-base">Resumen por punto</CardTitle></CardHeader>
          <CardContent className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-muted-foreground">
                  <th className="py-1 pr-2">Punto</th>
                  <th className="pr-2 text-right">Guías</th>
                  <th className="pr-2 text-right">Activas</th>
                  <th className="pr-2 text-right">Valor activas</th>
                  <th className="pr-2 text-right">Anuladas</th>
                  <th className="pr-2 text-right">Valor anulado</th>
                  <th className="pr-2 text-right">Pend.</th>
                  <th className="pr-2 text-right">Crédito neto</th>
                  <th className="pr-2 text-right">Neto caja punto</th>
                  <th className="text-right">Problemas</th>
                </tr>
              </thead>
              <tbody>
                {data.resumen_puntos.map((p) => (
                  <tr key={p.punto} className="border-b last:border-0">
                    <td className="py-1 pr-2">{p.punto}</td>
                    <td className="pr-2 text-right">{p.guias}</td>
                    <td className="pr-2 text-right">{p.activas}</td>
                    <td className="pr-2 text-right">{usd(p.costo_activas)}</td>
                    <td className="pr-2 text-right">{p.anuladas}</td>
                    <td className="pr-2 text-right">{usd(p.costo_anuladas)}</td>
                    <td className="pr-2 text-right">{p.pendientes}</td>
                    <td className="pr-2 text-right">{usd(p.credito_neto)}</td>
                    <td className="pr-2 text-right">{usd(p.neto_punto)}</td>
                    <td className={`text-right ${p.con_problemas ? "font-bold text-red-600" : ""}`}>{p.con_problemas}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
      )}

      {data && (
        <Card>
          <CardHeader className="pb-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle className="text-base">Guías ({guiasVisibles.length})</CardTitle>
              <div className="flex flex-wrap items-center gap-3">
                <div className="relative">
                  <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
                  <Input
                    className="h-9 w-64 pl-8"
                    placeholder="Buscar guía, punto, persona, ciudad…"
                    value={filtroTexto}
                    onChange={(e) => setFiltroTexto(e.target.value)}
                  />
                </div>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={soloNovedades} onChange={(e) => setSoloNovedades(e.target.checked)} />
                  Solo con problemas o avisos
                </label>
              </div>
            </div>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-muted-foreground">
                  <th className="py-2 pr-2">Guía</th>
                  <th className="pr-2">Fecha</th>
                  <th className="pr-2">Punto / usuario</th>
                  <th className="pr-2">Destinatario</th>
                  <th className="pr-2 text-right">Costo</th>
                  <th className="pr-2">Estado</th>
                  <th className="pr-2">Anulación</th>
                  <th>Cuadre</th>
                </tr>
              </thead>
              <tbody>
                {guiasVisibles.slice(0, 1000).map((g) => (
                  <tr
                    key={g.id}
                    className="cursor-pointer border-b align-top hover:bg-muted/50"
                    onClick={() => setDetalle(g)}
                  >
                    <td className="py-2 pr-2 font-mono">{g.numero_guia}</td>
                    <td className="pr-2 whitespace-nowrap">{fechaHora(g.fecha)}</td>
                    <td className="pr-2">
                      <div>{g.punto ?? "—"}</div>
                      <div className="text-xs text-muted-foreground">{g.usuario ?? "—"}{g.rol === "CONCESION" ? " · franquicia" : ""}</div>
                    </td>
                    <td className="pr-2">
                      <div>{g.destinatario.nombre ?? "—"}</div>
                      <div className="text-xs text-muted-foreground">{g.destinatario.ciudad ?? ""}</div>
                    </td>
                    <td className="pr-2 text-right">{usd(g.costo_envio)}</td>
                    <td className="pr-2">{estadoBadge(g.estado)}</td>
                    <td className="pr-2 text-xs">
                      {g.anulacion?.anulada ? (
                        <>
                          <div>{fechaHora(g.anulacion.fecha_anulacion)}</div>
                          <div className="font-medium">{g.anulacion.anulado_por ?? "Sin registro"}</div>
                          <div className="text-muted-foreground">{g.anulacion.origen}</div>
                        </>
                      ) : g.anulacion?.solicitudes.length ? (
                        <span className="text-muted-foreground">{g.anulacion.solicitudes.length} solicitud(es)</span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      {g.problemas.length ? (
                        <span className="flex items-center gap-1 text-red-600"><AlertTriangle className="h-4 w-4" />{g.problemas.length}</span>
                      ) : g.avisos.some((a) => !a.startsWith("Anterior")) ? (
                        <span className="flex items-center gap-1 text-amber-600"><AlertTriangle className="h-4 w-4" />aviso</span>
                      ) : (
                        <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {guiasVisibles.length > 1000 && (
              <p className="mt-2 text-xs text-muted-foreground">
                Se muestran 1.000 filas en pantalla; el CSV incluye las {guiasVisibles.length}.
              </p>
            )}
            {guiasVisibles.length === 0 && <p className="py-6 text-center text-muted-foreground">Sin guías para este filtro.</p>}
          </CardContent>
        </Card>
      )}

      <Dialog open={!!detalle} onOpenChange={(o) => !o && setDetalle(null)}>
        <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
          {detalle && (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-3">
                  Guía {detalle.numero_guia} {estadoBadge(detalle.estado)}
                </DialogTitle>
              </DialogHeader>

              {(detalle.problemas.length > 0 || detalle.avisos.length > 0) && (
                <div className="space-y-1 rounded-md border border-amber-400 bg-amber-50 p-3 text-sm">
                  {detalle.problemas.map((p) => (
                    <div key={p} className="font-medium text-red-700">⚠ {p}</div>
                  ))}
                  {detalle.avisos.map((a) => (
                    <div key={a} className="text-amber-800">• {a}</div>
                  ))}
                </div>
              )}

              <section className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm">
                <h3 className="col-span-2 mt-2 font-semibold">Guía</h3>
                <span className="text-muted-foreground">Fecha</span><span>{fechaHora(detalle.fecha)}</span>
                <span className="text-muted-foreground">Punto</span><span>{detalle.punto ?? "—"} {detalle.punto_ciudad ? `(${detalle.punto_ciudad})` : ""}</span>
                <span className="text-muted-foreground">Generada por</span><span>{detalle.usuario ?? "—"} · {detalle.rol === "CONCESION" ? "franquicia" : detalle.rol}</span>
                <span className="text-muted-foreground">Agencia</span><span>{detalle.agencia ?? "—"}</span>
                <span className="text-muted-foreground">Valor declarado</span><span>{usd(detalle.valor_declarado)}</span>
                <span className="text-muted-foreground">Valor seguro</span><span>{usd(detalle.valor_seguro)}</span>
                <span className="text-muted-foreground">Costo de envío</span><span className="font-semibold">{usd(detalle.costo_envio)}</span>
                <span className="text-muted-foreground">Saldo Servientrega del punto</span>
                <span>{detalle.saldo_servientrega_antes === null ? "—" : `${usd(detalle.saldo_servientrega_antes)} → ${usd(detalle.saldo_servientrega_despues)}`}</span>

                <h3 className="col-span-2 mt-3 font-semibold">Remitente</h3>
                <span className="text-muted-foreground">Nombre</span><span>{detalle.remitente.nombre ?? "—"}</span>
                <span className="text-muted-foreground">Cédula / teléfono</span><span>{detalle.remitente.cedula ?? "—"} · {detalle.remitente.telefono ?? "—"}</span>

                <h3 className="col-span-2 mt-3 font-semibold">Destinatario</h3>
                <span className="text-muted-foreground">Nombre</span><span>{detalle.destinatario.nombre ?? "—"}</span>
                <span className="text-muted-foreground">Cédula / teléfono</span><span>{detalle.destinatario.cedula ?? "—"} · {detalle.destinatario.telefono ?? "—"}</span>
                <span className="text-muted-foreground">Destino</span>
                <span>{[detalle.destinatario.ciudad, detalle.destinatario.provincia].filter(Boolean).join(", ") || "—"}</span>
                <span className="text-muted-foreground">Dirección</span><span>{detalle.destinatario.direccion ?? "—"}</span>

                <h3 className="col-span-2 mt-3 font-semibold">Cuadre</h3>
                <span className="text-muted-foreground">Crédito Servientrega usado</span><span>{usd(detalle.cuadre.credito_usado)}</span>
                <span className="text-muted-foreground">Crédito devuelto por anulación</span>
                <span>{usd(detalle.cuadre.credito_devuelto)} {detalle.cuadre.devoluciones > 1 ? `(${detalle.cuadre.devoluciones} devoluciones)` : ""}</span>
                <span className="text-muted-foreground">Cobro registrado en el punto</span><span>{usd(detalle.cuadre.ingreso_registrado)}</span>
                <span className="text-muted-foreground">Neto en caja / bancos del punto</span>
                <span>{usd(detalle.cuadre.neto_caja)} / {usd(detalle.cuadre.neto_bancos)}</span>
                <span className="text-muted-foreground">Esperado en el punto</span><span>{usd(detalle.cuadre.esperado_punto)}</span>
                <span className="text-muted-foreground">Resultado</span>
                <span className={detalle.cuadre.cuadra ? "font-semibold text-emerald-700" : "font-semibold text-red-700"}>
                  {!detalle.cuadre.conciliable ? "Sin libro (anterior al 15/05/2026)" : detalle.cuadre.cuadra ? "Cuadra" : "No cuadra"}
                </span>
              </section>

              {detalle.anulacion && (
                <section className="mt-3 space-y-2 text-sm">
                  <h3 className="font-semibold">Anulación</h3>
                  {detalle.anulacion.anulada && (
                    <div className="grid grid-cols-2 gap-x-6 gap-y-1 rounded-md border p-3">
                      <span className="text-muted-foreground">Fecha de anulación</span><span>{fechaHora(detalle.anulacion.fecha_anulacion)}</span>
                      <span className="text-muted-foreground">Anulada por</span><span className="font-medium">{detalle.anulacion.anulado_por ?? "No quedó registrado"}</span>
                      <span className="text-muted-foreground">Vía</span><span>{detalle.anulacion.origen ?? "—"}</span>
                      <span className="text-muted-foreground">Punto donde se revirtió</span><span>{detalle.anulacion.punto_reversion ?? "—"}</span>
                      <span className="text-muted-foreground">Motivo</span><span>{detalle.anulacion.motivo ?? "—"}</span>
                      <span className="text-muted-foreground">Valor anulado (costo)</span><span className="font-semibold">{usd(detalle.anulacion.valor_anulado)}</span>
                      <span className="text-muted-foreground">Devuelto al saldo Servientrega</span><span>{usd(detalle.anulacion.credito_devuelto)}</span>
                      <span className="text-muted-foreground">Retirado de la caja del punto</span><span>{usd(detalle.anulacion.revertido_caja)}</span>
                      <span className="text-muted-foreground">Retirado de bancos del punto</span><span>{usd(detalle.anulacion.revertido_bancos)}</span>
                    </div>
                  )}
                  {detalle.anulacion.solicitudes.length > 0 && (
                    <>
                      <h4 className="font-medium">Solicitudes ({detalle.anulacion.solicitudes.length})</h4>
                      {detalle.anulacion.solicitudes.map((s) => (
                        <div key={s.id} className="rounded-md border p-3">
                          <div className="flex items-center justify-between">
                            <span>{fechaHora(s.fecha_solicitud)} · <b>{s.solicitado_por ?? "—"}</b></span>
                            {solicitudBadge(s.estado)}
                          </div>
                          <div className="mt-1">Motivo: {s.motivo}</div>
                          {s.respondido_por && (
                            <div className="mt-1 text-muted-foreground">
                              Respondió {s.respondido_por} el {fechaHora(s.fecha_respuesta)}
                              {s.observaciones?.trim() ? ` — ${s.observaciones.trim()}` : ""}
                            </div>
                          )}
                        </div>
                      ))}
                    </>
                  )}
                </section>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
};

export default ServientregaControlGuias;
