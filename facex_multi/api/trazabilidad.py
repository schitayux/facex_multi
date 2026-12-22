# -*- coding: utf-8 -*-
"""Trazabilidad de Inventario (Gerencia) — 2026-12-01.

Informe de Reportes FacEx > Administración. Para una bodega (normalmente una
tienda) y un rango de fechas responde dos preguntas de gerencia:

  1. ¿El sistema es consistente? → «cuadres»: saldo vs kardex, traslados que
     netean a cero, enviado = recibido + devuelto en las recepciones, tránsito
     en cero, borradores, anulaciones, facturas que no movieron inventario,
     ingresos directos (conteos cargados como ingreso), venta desde tránsito y
     recepciones registradas demasiado rápido para haber contado.
  2. ¿Por dónde pasó cada código? → una fila por código con saldo inicial,
     recibido, enviado, ventas (entera / fracción), salidas, saldo del sistema
     al corte y, si se carga un conteo físico, la diferencia en unidades y en
     piezas. `get_ruta_producto` da la ruta completa de un código en toda la
     compañía desde su primer ingreso (Bodega Central → Tránsito → Tienda →
     Venta), con quién hizo cada paso.

Solo lectura: no crea, ajusta ni corrige ningún documento.

Corte de operación (api/corte.py), decidido por el usuario 2026-12-01: para
quien está sujeto al corte (gerencia) los informes arrancan en la «Fecha de
inicio de operación». Todo lo anterior (movimientos, facturas, borradores,
anulaciones, primer ingreso) se resume como SALDO INICIAL al día previo al
corte; no se lista ningún documento anterior. Las existencias no cambian:
saldo inicial + movimientos desde el corte = kardex. Soporte (sin corte) ve
toda la historia.

Anulaciones (igualado al Kardex de facex-inventario, decidido por el usuario
2026-12-02): un documento anulado OTRO día cuenta en su fecha y su anulación en
la fecha en que se anuló, con signo contrario y en la misma columna que el
original (una venta anulada resta ventas ese día; un traslado anulado resta
recibido/enviado). Anulado el mismo día netea y no aparece. Con corte, si el
original es anterior al inicio de operación, el par netea en el saldo inicial.
Así el saldo a una fecha es el mismo en la Trazabilidad y en el Kardex. Ver
`_sle_from`.

Salidas de corrección: las Material Issue cuyo comentario empieza con
«Descuento de inventario … factura X» rebajan lo que una factura de Product
Bundle no rebajó (validada sin Actualizar Existencias). Se cuentan como VENTA
de esa factura, no como salida. Su retorno al anularla («Retorno de
inventario por la anulación…») ya cuenta como devolución.
Permiso: reporte_trazabilidad (deny-by-default, ver permissions.py).
"""
from __future__ import annotations

import datetime
import json
import re
from collections import defaultdict

import frappe
from frappe.utils import add_days, cint, flt, getdate

from facex_multi.api.corte import corte_activo, get_corte, invoice_corte_sql
from facex_multi.api.invoice import get_effective_company

FLAG = "reporte_trazabilidad"
TRANSIT_TYPES = ("Tránsito", "Transit")
FAST_RECEIPT_MIN = 5          # recepción a ≤5 min del envío → probablemente sin contar
MAX_ITEMS = 5000
MAX_DOCS = 60
EPS = 1e-9

# Etapa de la cadena según el tipo de bodega.
STAGE_BY_TYPE = {
    "Almacenamiento": "Bodega Central",
    "Tránsito": "Tránsito",
    "Transit": "Tránsito",
    "Punto de venta": "Tienda",
    "Punto de venta redes": "Tienda (redes)",
    "Móvil": "Ruta",
    "No conforme": "Segunda / Dañados",
    "Calidad": "Segunda / Dañados",
    "Reserva": "Apartado",
}

DIRECT_RECEIPT_VOUCHERS = ("Purchase Receipt", "Purchase Invoice")
# Ingresos que el propio sistema crea al anular una factura de Product Bundle
# (ver api/invoice.py): devuelven mercadería, no son un conteo ni una compra.
ANULACION_PREFIX = "Retorno de inventario por la anulación"
SALE_VOUCHERS = ("Sales Invoice", "Delivery Note", "POS Invoice")


# ---------------------------------------------------------------------------
# Permisos y parámetros
# ---------------------------------------------------------------------------

def _guard(company: str) -> str:
    from facex_multi.api.reports import _require_report
    _require_report(company, FLAG)
    company = get_effective_company(company)
    if not company:
        frappe.throw("Seleccione una compañía para la trazabilidad de inventario.")
    return company


def _check_warehouse(company: str, warehouse: str) -> None:
    if frappe.db.get_value("Warehouse", warehouse, "company") != company:
        frappe.throw(f"La bodega «{warehouse}» no pertenece a {company}.")
    from facex_multi.api.reports import _resolve_warehouse_filter
    _resolve_warehouse_filter(company, [warehouse])   # lanza si no la tiene habilitada


def _parse_list(value) -> list:
    if not value:
        return []
    if isinstance(value, str):
        value = frappe.parse_json(value) if value.strip().startswith("[") else [value]
    return [v for v in value if v]


def _parse_conteo(conteo) -> dict:
    """{código: cantidad} del conteo físico (en la unidad de inventario)."""
    if not conteo:
        return {}
    if isinstance(conteo, str):
        conteo = frappe.parse_json(conteo)
    if isinstance(conteo, list):
        conteo = {r[0]: r[1] for r in conteo if r and r[0]}
    out = {}
    for code, qty in (conteo or {}).items():
        code = (code or "").strip()
        if code:
            out[code] = flt(qty)
    return out


_CORRECCION_RE = re.compile(r"^Descuento de inventario\b.*?\bfactura (\S+)", re.I)


def _factura_correccion(s) -> str | None:
    """Factura que corrige una salida de corrección, o None."""
    if s.get("voucher_type") != "Stock Entry" or s.get("purpose") != "Material Issue":
        return None
    m = _CORRECCION_RE.match(s.get("remarks") or "")
    return m.group(1) if m else None


def _corte_inv(company: str):
    """Fecha de inicio de operación si el usuario de la sesión está sujeto al
    corte; None si no hay corte o es un usuario sin restricción."""
    return get_corte(company)["fecha"] if corte_activo(company) else None


def _inicio(company: str, start):
    """(inicio efectivo, corte): el inicio nunca es anterior al corte."""
    corte = _corte_inv(company)
    if corte and start < corte:
        start = corte
    return start, corte


def _check_periodo(start, end, corte) -> None:
    if start > end:
        if corte and end < corte:
            frappe.throw(f"El período termina antes de la fecha de inicio de operación "
                         f"({corte.strftime('%d-%m-%Y')}). Lo anterior se ve como saldo inicial.")
        frappe.throw("La fecha de inicio no puede ser mayor que la fecha de corte.")


def _corte_meta(corte) -> dict:
    return {"corte_inventario": str(corte) if corte else "",
            "saldo_inicial_al": str(add_days(corte, -1)) if corte else ""}


_SLE_COLS = ("name", "company", "item_code", "warehouse", "posting_date", "posting_time", "creation",
             "voucher_type", "voucher_no", "voucher_detail_no", "actual_qty", "qty_after_transaction",
             "owner", "is_cancelled")


def _anulaciones_separadas(company: str) -> dict:
    """{sle_name: fecha_anulación o None} de los asientos cancelados que el
    Kardex cuenta (anulado otro día): el original (None, queda en su fecha) y su
    reverso (fecha de la anulación). Mismo pareo que el Kardex
    (stock_reports._parear_anulaciones), con el corte del usuario."""
    from facex_multi.api.stock_reports import _parear_anulaciones

    corte = _corte_inv(company)
    if not hasattr(frappe.local, "facex_trz_anul"):
        frappe.local.facex_trz_anul = {}
    cache = frappe.local.facex_trz_anul
    key = (company, str(corte))
    if key not in cache:
        canceladas = frappe.db.sql(
            """SELECT name AS sle_name, creation AS sle_creation, posting_date, voucher_type, voucher_no,
                      voucher_detail_no, item_code, warehouse
               FROM `tabStock Ledger Entry` WHERE is_cancelled = 1 AND company = %(c)s""",
            {"c": company}, as_dict=True)
        pares = _parear_anulaciones(canceladas, corte)
        cache[key] = {n: (i["fecha"] if i["reverso"] else None)
                      for n, i in pares.items() if i["separado"]}
    return cache[key]


def _sle_from(company: str) -> str:
    """Tabla de asientos «como los ve el Kardex»: los vigentes más los pares
    anulados otro día (original en su fecha, reverso en la fecha de anulación,
    ambos con is_cancelled = 0 y `es_reverso` marcado). qty_after_transaction de
    las filas agregadas va NULL (ERPNext lo recalculó sin ellas). Las consultas
    siguen filtrando `is_cancelled = 0`."""
    sep = _anulaciones_separadas(company)
    base = ", ".join(_SLE_COLS)
    if not sep:
        return f"(SELECT {base}, 0 AS es_reverso FROM `tabStock Ledger Entry` WHERE is_cancelled = 0)"
    esc = frappe.db.escape
    names = ", ".join(esc(n) for n in sep)
    rev = {n: f for n, f in sep.items() if f}
    if rev:
        fecha = "CASE name " + " ".join(f"WHEN {esc(n)} THEN {esc(str(f))}" for n, f in rev.items()) + " ELSE posting_date END"
        hora = f"CASE WHEN name IN ({', '.join(esc(n) for n in rev)}) THEN TIME(creation) ELSE posting_time END"
        es_rev = f"(name IN ({', '.join(esc(n) for n in rev)}))"
    else:
        fecha, hora, es_rev = "posting_date", "posting_time", "0"
    extra = []
    for c in _SLE_COLS:
        extra.append({"posting_date": f"{fecha} AS posting_date", "posting_time": f"{hora} AS posting_time",
                      "qty_after_transaction": "NULL AS qty_after_transaction",
                      "is_cancelled": "0 AS is_cancelled"}.get(c, c))
    return (f"(SELECT {base}, 0 AS es_reverso FROM `tabStock Ledger Entry` WHERE is_cancelled = 0 "
            f"UNION ALL SELECT {', '.join(extra)}, {es_rev} AS es_reverso "
            f"FROM `tabStock Ledger Entry` WHERE name IN ({names}))")


def _stage(wh_type: str, name: str) -> str:
    if wh_type in STAGE_BY_TYPE:
        return STAGE_BY_TYPE[wh_type]
    if name and "central" in name.lower():
        return "Bodega Central"
    return wh_type or "Otra"


def _ts(d, t) -> str:
    """posting_date + posting_time comparables como texto."""
    t = t if isinstance(t, datetime.timedelta) else datetime.timedelta(0)
    secs = int(t.total_seconds())
    return f"{d} {secs // 3600:02d}:{(secs % 3600) // 60:02d}:{secs % 60:02d}"


def _in_clause(values, prefix: str, params: dict) -> str:
    keys = []
    for i, v in enumerate(values):
        k = f"{prefix}{i}"
        params[k] = v
        keys.append(f"%({k})s")
    return ", ".join(keys) or "''"


def _parse_excluir(excluir) -> list:
    """Términos a excluir: lista JSON o texto separado por comas / saltos de línea."""
    if not excluir:
        return []
    if isinstance(excluir, str):
        try:
            excluir = json.loads(excluir) if excluir.strip().startswith("[") else re.split(r"[,\n;]+", excluir)
        except ValueError:
            excluir = re.split(r"[,\n;]+", excluir)
    out = []
    for t in excluir or []:
        t = str(t or "").strip()
        if t and t not in out:
            out.append(t)
    return out[:200]


def _item_filter_sql(item_code=None, item_group=None, item_name=None, col="sle.item_code", excluir=None):
    """Condición sobre la columna de código: código exacto, grupo (con
    subgrupos), nombre/descripción que contenga el texto y términos a excluir
    (cada uno quita el código igual o los que lo contengan en nombre/descripción)."""
    cond, params = "", {}
    if item_code:
        cond += f" AND {col} = %(f_item)s"
        params["f_item"] = item_code
    if item_group:
        lft_rgt = frappe.db.get_value("Item Group", item_group, ["lft", "rgt"])
        if lft_rgt:
            cond += (f" AND {col} IN (SELECT i.name FROM `tabItem` i JOIN `tabItem Group` g"
                     " ON g.name = i.item_group WHERE g.lft >= %(f_lft)s AND g.rgt <= %(f_rgt)s)")
            params["f_lft"], params["f_rgt"] = lft_rgt
    item_name = (item_name or "").strip()
    if item_name:
        cond += (f" AND {col} IN (SELECT i.name FROM `tabItem` i WHERE i.item_name LIKE %(f_name)s"
                 " OR i.description LIKE %(f_name)s OR i.name LIKE %(f_name)s)")
        params["f_name"] = f"%{item_name}%"
    terms = _parse_excluir(excluir)
    if terms:
        ors = []
        for i, t in enumerate(terms):
            params[f"fx_c{i}"], params[f"fx_l{i}"] = t, f"%{t}%"
            ors.append(f"i.name = %(fx_c{i})s OR i.item_name LIKE %(fx_l{i})s OR i.description LIKE %(fx_l{i})s")
        cond += f" AND {col} NOT IN (SELECT i.name FROM `tabItem` i WHERE {' OR '.join(ors)})"
    return cond, params


# ---------------------------------------------------------------------------
# Conteos físicos guardados (archivos del sitio, private/facex_conteos/*.json)
# Provisional: los carga soporte a mano hasta que exista el reajuste en FacEx.
# ---------------------------------------------------------------------------

CONTEOS_DIR = "facex_conteos"


def _conteos_path() -> str:
    import os
    return os.path.join(frappe.get_site_path("private"), CONTEOS_DIR)


def _leer_conteos() -> list:
    import json
    import os
    path = _conteos_path()
    if not os.path.isdir(path):
        return []
    out = []
    for fn in sorted(os.listdir(path)):
        if not fn.endswith(".json"):
            continue
        try:
            with open(os.path.join(path, fn), encoding="utf-8") as fh:
                d = json.load(fh)
        except Exception:
            continue
        d.setdefault("id", fn[:-5])
        out.append(d)
    return out


@frappe.whitelist()
def listar_conteos(company: str = None) -> list:
    company = _guard(company)
    return [{"id": d["id"], "nombre": d.get("nombre") or d["id"], "warehouse": d.get("warehouse") or "",
             "fecha": d.get("fecha") or "", "nota": d.get("nota") or "", "codigos": len(d.get("conteo") or {})}
            for d in _leer_conteos() if d.get("company") == company]


def _load_conteo_guardado(company: str, conteo_id: str) -> dict:
    for d in _leer_conteos():
        if d.get("id") == conteo_id and d.get("company") == company:
            return d
    frappe.throw("No se encontró el conteo físico seleccionado.")


# ---------------------------------------------------------------------------
# Bodegas de tránsito asociadas a la bodega
# ---------------------------------------------------------------------------

def _transit_warehouses(company: str, warehouse: str) -> list:
    """Tránsitos por los que llega mercadería a la bodega (los que le envían
    por traslado) más los que figuran en sus recepciones."""
    rows = frappe.db.sql(
        """
        SELECT DISTINCT d.s_warehouse
        FROM `tabStock Entry Detail` d
        JOIN `tabStock Entry` se ON se.name = d.parent
        JOIN `tabWarehouse` w ON w.name = d.s_warehouse
        WHERE se.docstatus = 1 AND se.company = %(company)s
          AND d.t_warehouse = %(wh)s AND w.warehouse_type IN %(types)s
        """,
        {"company": company, "wh": warehouse, "types": TRANSIT_TYPES},
    )
    out = {r[0] for r in rows if r[0]}
    if frappe.db.table_exists("FacEx Recepcion Traslado"):
        rows = frappe.db.sql(
            """
            SELECT DISTINCT r.almacen_transito
            FROM `tabFacEx Recepcion Traslado` r
            JOIN `tabStock Entry Detail` d ON d.parent = r.recepcion_stock_entry
            WHERE r.company = %(company)s AND d.t_warehouse = %(wh)s
            """,
            {"company": company, "wh": warehouse},
        )
        out |= {r[0] for r in rows if r[0]}
    return sorted(out)


# ---------------------------------------------------------------------------
# Informe principal
# ---------------------------------------------------------------------------

@frappe.whitelist()
def get_trazabilidad_inventario(company: str = None, warehouse=None, start_date: str = None,
                                end_date: str = None, item_code: str = None, item_group: str = None,
                                conteo=None, item_name: str = None, conteo_guardado: str = None,
                                excluir=None) -> dict:
    company = _guard(company)
    conteo_info = None
    if conteo_guardado:
        conteo_info = _load_conteo_guardado(company, conteo_guardado)
        conteo = conteo_info["conteo"]
    whs = _parse_list(warehouse)
    if len(whs) != 1:
        frappe.throw("Seleccione una (y solo una) bodega para la trazabilidad.")
    wh = whs[0]
    _check_warehouse(company, wh)

    end = getdate(end_date or frappe.utils.today())
    start = getdate(start_date) if start_date else end.replace(day=1)
    start, corte = _inicio(company, start)
    _check_periodo(start, end, corte)
    conteo_map = _parse_conteo(conteo)
    if conteo_info and conteo_info.get("warehouse") and conteo_info["warehouse"] != wh:
        frappe.throw(f"El conteo «{conteo_info['nombre']}» es de la bodega {conteo_info['warehouse']}.")
    transits = _transit_warehouses(company, wh)

    # --- Universo de códigos --------------------------------------------------
    params = {"wh": wh, "end": end, "start": start}
    icond, iparams = _item_filter_sql(item_code, item_group, item_name, "sle.item_code", excluir)
    params.update(iparams)

    unknown_codes = []
    if conteo_map:
        codes = sorted(conteo_map)
        existing = set(frappe.get_all("Item", filters={"name": ["in", codes]}, pluck="name"))
        unknown_codes = [c for c in codes if c not in existing]
        codes = [c for c in codes if c in existing]
        if icond and codes:
            p2 = dict(iparams)
            in_c = _in_clause(codes, "k", p2)
            keep = {r[0] for r in frappe.db.sql(
                f"SELECT sle.item_code FROM `tabItem` x JOIN (SELECT name AS item_code FROM `tabItem` "
                f"WHERE name IN ({in_c})) sle ON sle.item_code = x.name WHERE 1=1 {icond}", p2)}
            codes = [c for c in codes if c in keep]
    else:
        codes = [r[0] for r in frappe.db.sql(
            f"""
            SELECT sle.item_code
            FROM {_sle_from(company)} sle
            WHERE sle.is_cancelled = 0 AND sle.warehouse = %(wh)s AND sle.posting_date <= %(end)s {icond}
            GROUP BY sle.item_code
            HAVING ABS(SUM(sle.actual_qty)) > 1e-9 OR SUM(sle.posting_date >= %(start)s) > 0
            ORDER BY sle.item_code
            LIMIT {MAX_ITEMS + 1}
            """,
            params,
        )]
    truncated = len(codes) > MAX_ITEMS
    codes = codes[:MAX_ITEMS]

    rows, item_flags, trace_docs = _build_rows(company, wh, transits, codes, start, end, conteo_map, corte=corte)
    cuadres = _build_cuadres(company, wh, transits, set(codes), start, end, item_flags, trace_docs, corte=corte)

    tot = defaultdict(float)
    for r in rows:
        for k in ("saldo_inicial", "recibido", "enviado", "ingreso_directo", "ventas_entera", "ventas_fraccion",
                  "devoluciones", "salidas", "reajustes", "otros", "saldo_sistema"):
            tot[k] += r[k]
        if r["conteo"] is not None:
            tot["conteo"] += r["conteo"]
            tot["diferencia"] += r["diferencia"]
            tot["diferencia_piezas"] += r["diferencia_piezas"]
            if r["diferencia"] < -EPS:
                tot["faltante"] += r["diferencia"]
                tot["faltante_piezas"] += r["diferencia_piezas"]
                tot["codigos_faltante"] += 1
            elif r["diferencia"] > EPS:
                tot["sobrante"] += r["diferencia"]
                tot["sobrante_piezas"] += r["diferencia_piezas"]
                tot["codigos_sobrante"] += 1

    return {
        "company": company,
        "warehouse": wh,
        "transits": transits,
        "start_date": str(start),
        "end_date": str(end),
        "con_conteo": bool(conteo_map),
        "conteo_nombre": (conteo_info or {}).get("nombre") or "",
        "conteo_nota": (conteo_info or {}).get("nota") or "",
        "unknown_codes": unknown_codes,
        "truncated": truncated,
        "rows": rows,
        "summary": {
            "codigos": len(rows),
            "codigos_con_alerta": sum(1 for r in rows if r["alertas"]),
            "cuadres_ok": sum(1 for c in cuadres if c["ok"]),
            "cuadres_total": len(cuadres),
            **{k: round(v, 6) for k, v in tot.items()},
        },
        "cuadres": cuadres,
        **_corte_meta(corte),
    }


def _build_rows(company, wh, transits, codes, start, end, conteo_map, track: list = None, corte=None):
    if not codes:
        return [], {}, {}
    params = {"end": end, "wh": wh}
    in_codes = _in_clause(codes, "c", params)
    scope = [wh] + transits
    in_scope = _in_clause(scope, "w", params)

    items = {r.name: r for r in frappe.db.sql(
        f"""SELECT i.name, i.item_name, i.stock_uom, IFNULL(u.custom_piezas_fisicas, 0) AS piezas
            FROM `tabItem` i LEFT JOIN `tabUOM` u ON u.name = i.stock_uom
            WHERE i.name IN ({in_codes})""" if frappe.get_meta("UOM").has_field("custom_piezas_fisicas") else
        f"""SELECT i.name, i.item_name, i.stock_uom, 0 AS piezas FROM `tabItem` i WHERE i.name IN ({in_codes})""",
        params, as_dict=True)}

    # Kardex de la bodega + sus tránsitos hasta el corte.
    sles = frappe.db.sql(
        f"""
        SELECT sle.item_code, sle.warehouse, sle.posting_date, sle.posting_time, sle.creation,
               sle.voucher_type, sle.voucher_no, sle.voucher_detail_no, sle.actual_qty,
               sle.qty_after_transaction, se.stock_entry_type, se.purpose, LEFT(IFNULL(se.remarks, ''), 120) AS remarks,
               COALESCE(se.owner, sle.owner) AS owner, sle.es_reverso
        FROM {_sle_from(company)} sle
        LEFT JOIN `tabStock Entry` se ON se.name = sle.voucher_no AND sle.voucher_type = 'Stock Entry'
        WHERE sle.is_cancelled = 0 AND sle.item_code IN ({in_codes}) AND sle.warehouse IN ({in_scope})
          AND sle.posting_date <= %(end)s
        ORDER BY sle.posting_date, sle.posting_time, sle.creation
        """,
        params, as_dict=True,
    )

    # Unidad vendida por línea (entera vs fracción).
    sale_details = [s.voucher_detail_no for s in sles if s.voucher_type in SALE_VOUCHERS and s.warehouse == wh]
    frac = set()
    if sale_details:
        p2 = {}
        in_det = _in_clause(sale_details, "d", p2)
        for dt in ("Sales Invoice Item", "Delivery Note Item", "POS Invoice Item"):
            if not frappe.db.table_exists(dt):
                continue
            frac |= {r[0] for r in frappe.db.sql(
                f"SELECT name FROM `tab{dt}` WHERE name IN ({in_det}) AND conversion_factor < 1", p2)}

    # Origen de cada traslado recibido (para la columna «Recibido de»).
    origin_by_detail = {}
    transfer_details = [s.voucher_detail_no for s in sles if s.purpose == "Material Transfer"]
    if transfer_details:
        p3 = {}
        in_td = _in_clause(transfer_details, "t", p3)
        origin_by_detail = {r[0]: (r[1], r[2]) for r in frappe.db.sql(
            f"SELECT name, s_warehouse, t_warehouse FROM `tabStock Entry Detail` WHERE name IN ({in_td})", p3)}

    first_in = _first_receipts(company, codes, corte)
    corte_s = str(corte) if corte else ""
    agg = {c: defaultdict(float) for c in codes}
    last_bal = {}
    ajuste_bal = defaultdict(float)                   # filas anuladas otro día (ERPNext no las tiene en qty_after)
    docs_recibidos = defaultdict(list)
    flags = defaultdict(list)
    trace = defaultdict(lambda: defaultdict(set))   # cuadre → item → docs
    combined = defaultdict(float)                     # saldo bodega + tránsitos (para doble conteo)
    same_day = {}                                     # item → (fecha, qty de ingresos directos ese día)
    start_s = str(start)

    for s in sles:
        c, q = s.item_code, flt(s.actual_qty)
        # Reverso de un documento anulado otro día: se clasifica como el
        # original (qk = su cantidad) y resta en esa misma columna.
        rev = bool(cint(s.es_reverso))
        qk = -q if rev else q
        in_range = str(s.posting_date) >= start_s
        is_anulacion = (s.remarks or "").startswith(ANULACION_PREFIX)
        is_direct = not rev and not is_anulacion and (
            s.voucher_type in DIRECT_RECEIPT_VOUCHERS
            or (s.voucher_type == "Stock Entry" and s.purpose == "Material Receipt"))
        if is_direct and q > 0:
            # Un conteo puede cargarse en varios documentos el mismo día
            # (enteras y medias): lo ingresado ese mismo día no es «previo».
            d, ya = same_day.get(c, (None, 0.0))
            ya = ya if d == s.posting_date else 0.0
            previo = combined[c] - ya
            # Con corte, un ingreso anterior al inicio de operación es parte
            # del saldo inicial: no se señala ni se lista.
            if previo > EPS and str(s.posting_date) >= corte_s \
                    and s.voucher_no not in trace["doble_conteo"].get(c, ()):
                flags[c].append(f"{s.voucher_no}: ingreso directo con {previo:g} ya en existencia (posible doble conteo)")
                trace["doble_conteo"][c].add(s.voucher_no)
            same_day[c] = (s.posting_date, ya + q)
        combined[c] += q

        if s.warehouse != wh:
            continue
        if s.qty_after_transaction is None:
            ajuste_bal[c] += q
            last_bal[c] = last_bal.get(c, 0.0) + q
        else:
            last_bal[c] = flt(s.qty_after_transaction) + ajuste_bal[c]
        a = agg[c]
        if not in_range:
            a["saldo_inicial"] += q
            continue
        detalle = ""
        if s.voucher_type == "Stock Entry":
            corrige = _factura_correccion(s)
            if s.purpose == "Material Transfer":
                key = "recibido" if qk > 0 else "enviado"
                if q > 0 and not rev:
                    docs_recibidos[c].append(s.voucher_no)
            elif s.purpose == "Material Receipt":
                key = "devoluciones" if is_anulacion else "ingreso_directo"
            elif corrige:
                key = "ventas_entera"
                detalle = f"Corrección de la factura {corrige}"
            elif s.purpose == "Material Issue":
                key = "salidas"
            else:
                key = "otros"
        elif s.voucher_type in DIRECT_RECEIPT_VOUCHERS:
            key = "ingreso_directo"
        elif s.voucher_type in SALE_VOUCHERS:
            key = "devoluciones" if qk > 0 else ("ventas_fraccion" if s.voucher_detail_no in frac else "ventas_entera")
        elif s.voucher_type == "Stock Reconciliation":
            key = "reajustes"
        else:
            key = "otros"
        a[key] += q
        if rev:
            detalle = f"Anulación de {s.voucher_no}" + (f" ({detalle})" if detalle else "")
        if track is not None:
            peer = ""
            if s.purpose == "Material Transfer":
                src, dst = origin_by_detail.get(s.voucher_detail_no, ("", ""))
                peer = f"{src} → {dst}"
            track.append({"item": c, "node": wh, "field": key, "qty": q, "peer": None,
                          "doctype": s.voucher_type, "doc": s.voucher_no, "fecha": str(s.posting_date),
                          "warehouse": peer or s.warehouse, "usuario": s.owner or "", "detalle": detalle})

    # Saldo en tránsito al corte por código.
    transit_bal = defaultdict(float)
    for s in sles:
        if s.warehouse in transits:
            transit_bal[s.item_code] += flt(s.actual_qty)

    rows = []
    for c in codes:
        a = agg[c]
        it = items.get(c) or frappe._dict(item_name=c, stock_uom="", piezas=0)
        movs = sum(v for k, v in a.items() if k != "saldo_inicial")
        saldo = a["saldo_inicial"] + movs
        if c in last_bal and abs(last_bal[c] - saldo) > 1e-6:
            flags[c].append(f"el saldo acumulado ({saldo:g}) no coincide con el kardex ({last_bal[c]:g})")
            trace["kardex"][c].add(c)
        if abs(transit_bal[c]) > EPS:
            flags[c].append(f"{transit_bal[c]:g} en tránsito al corte")
        cont = conteo_map.get(c) if conteo_map else None
        dif = (cont - saldo) if cont is not None else None
        piezas = flt(it.piezas) or 1
        fi = first_in.get(c) or {}
        rows.append({
            "item_code": c,
            "item_name": it.item_name,
            "stock_uom": it.stock_uom,
            "piezas_por_unidad": piezas,
            "primer_ingreso_fecha": str(fi.get("posting_date") or ""),
            "primer_ingreso_doc": fi.get("voucher_no") or "",
            "primer_ingreso_tipo": fi.get("voucher_type") or "",
            "primer_ingreso_usuario": fi.get("owner") or "",
            "primer_ingreso_bodega": fi.get("warehouse") or "",
            "saldo_inicial": a["saldo_inicial"],
            "recibido": a["recibido"],
            "enviado": -a["enviado"],
            "ingreso_directo": a["ingreso_directo"],
            "ventas_entera": -a["ventas_entera"],
            "ventas_fraccion": -a["ventas_fraccion"],
            "devoluciones": a["devoluciones"],
            "salidas": -a["salidas"],
            "reajustes": a["reajustes"],
            "otros": a["otros"],
            "saldo_sistema": saldo,
            "saldo_transito": transit_bal[c],
            "conteo": cont,
            "diferencia": dif,
            "diferencia_piezas": (dif * piezas) if dif is not None else None,
            "traslados_recibidos": sorted(set(docs_recibidos[c])),
            "alertas": flags[c],
        })
    return rows, flags, trace


def _first_receipts(company, codes, corte=None) -> dict:
    """Primer ingreso de cada código a la compañía (compra, ingreso o reajuste;
    no traslados). Con corte, un primer ingreso anterior al inicio de
    operación se muestra como «Saldo inicial» al día previo, sin documento."""
    out = _first_receipts_sql(company, codes)
    if corte:
        al = add_days(corte, -1)
        for c, r in out.items():
            if getdate(r.posting_date) < corte:
                out[c] = frappe._dict(item_code=c, posting_date=al, voucher_type="Saldo inicial",
                                      voucher_no="", warehouse="", owner="")
    return out


def _first_receipts_sql(company, codes) -> dict:
    params = {"company": company}
    in_codes = _in_clause(codes, "f", params)
    rows = frappe.db.sql(
        f"""
        SELECT x.item_code, x.posting_date, x.voucher_type, x.voucher_no, x.warehouse, x.owner FROM (
            SELECT sle.item_code, sle.posting_date, sle.voucher_type, sle.voucher_no, sle.warehouse,
                   COALESCE(se.owner, sle.owner) AS owner,
                   ROW_NUMBER() OVER (PARTITION BY sle.item_code
                                      ORDER BY sle.posting_date, sle.posting_time, sle.creation) AS rn
            FROM `tabStock Ledger Entry` sle
            LEFT JOIN `tabStock Entry` se ON se.name = sle.voucher_no AND sle.voucher_type = 'Stock Entry'
            WHERE sle.is_cancelled = 0 AND sle.company = %(company)s AND sle.actual_qty > 0
              AND sle.item_code IN ({in_codes})
              AND (sle.voucher_type IN ('Purchase Receipt', 'Purchase Invoice', 'Stock Reconciliation')
                   OR (sle.voucher_type = 'Stock Entry' AND se.purpose <> 'Material Transfer'))
        ) x WHERE x.rn = 1
        """,
        params, as_dict=True,
    )
    return {r.item_code: r for r in rows}


# ---------------------------------------------------------------------------
# Cuadres de consistencia
# ---------------------------------------------------------------------------

def _doc(doctype, name, fecha=None, usuario=None, detalle=None, se=None):
    """se: traslado (Stock Entry) que abre FacEx Inventario para documentos sin
    pantalla propia en FacEx (p. ej. FacEx Recepcion Traslado)."""
    d = {"doctype": doctype, "name": name, "fecha": str(fecha or ""), "usuario": usuario or "",
         "detalle": detalle or ""}
    if se:
        d["stock_entry"] = se
    return d


def _cuadre(clave, titulo, ok, resumen, docs=None, explicacion=""):
    docs = docs or []
    return {"clave": clave, "titulo": titulo, "ok": bool(ok), "resumen": resumen,
            "explicacion": explicacion, "total_docs": len(docs), "docs": docs[:MAX_DOCS]}


def _build_cuadres(company, wh, transits, codes, start, end, item_flags, trace, corte=None):
    scope = [wh] + transits
    # «desde» = inicio de operación: nada anterior se lista (borradores incluidos).
    p = {"company": company, "wh": wh, "start": start, "end": end, "desde": corte or getdate("1900-01-01")}
    in_scope = _in_clause(scope, "s", p)
    in_tr = _in_clause(transits, "t", p) if transits else "''"
    corte_cond, corte_p = invoice_corte_sql(company, alias="si")
    p.update(corte_p)
    si_corte = f" AND {corte_cond}" if corte_cond else ""
    out = []

    # 1. Saldo actual (Bin) = suma del kardex, toda la bodega.
    mism = frappe.db.sql(
        """
        SELECT b.item_code, b.actual_qty, IFNULL(k.q, 0) AS kardex
        FROM `tabBin` b
        LEFT JOIN (SELECT item_code, SUM(actual_qty) q FROM `tabStock Ledger Entry`
                   WHERE is_cancelled = 0 AND warehouse = %(wh)s GROUP BY item_code) k ON k.item_code = b.item_code
        WHERE b.warehouse = %(wh)s AND ABS(b.actual_qty - IFNULL(k.q, 0)) > 1e-6
        """, p, as_dict=True)
    out.append(_cuadre(
        "bin_kardex", "Existencia actual = suma del kardex", not mism,
        "Todos los códigos de la bodega cuadran." if not mism else f"{len(mism)} código(s) no cuadran.",
        [_doc("Item", m.item_code, detalle=f"existencia {m.actual_qty:g} vs kardex {m.kardex:g}") for m in mism],
        "La existencia que ve el cajero debe ser exactamente la suma de todos los movimientos registrados."))

    # 2. Saldo acumulado por código = saldo del kardex al corte (filas del informe).
    bad = sorted(trace.get("kardex", {}).keys())
    out.append(_cuadre(
        "saldo_corte", "Saldo al corte reconstruido = kardex", not bad,
        "El saldo de cada código se reconstruye exacto movimiento por movimiento." if not bad
        else f"{len(bad)} código(s) con saldo distinto al kardex.",
        [_doc("Item", c) for c in bad]))

    # 3. Negativos al cierre de algún día del período.
    neg = frappe.db.sql(
        """
        SELECT item_code, posting_date, MIN(qty_after_transaction) AS minimo FROM (
            SELECT item_code, posting_date, qty_after_transaction,
                   ROW_NUMBER() OVER (PARTITION BY item_code, posting_date
                                      ORDER BY posting_time DESC, creation DESC) rn
            FROM `tabStock Ledger Entry`
            WHERE is_cancelled = 0 AND warehouse = %(wh)s AND posting_date BETWEEN %(start)s AND %(end)s
        ) x WHERE rn = 1 AND qty_after_transaction < -1e-9
        GROUP BY item_code, posting_date ORDER BY posting_date
        """, p, as_dict=True)
    out.append(_cuadre(
        "negativos", "Sin existencias negativas al cierre de cada día", not neg,
        "Ningún código cerró un día en negativo." if not neg else f"{len(neg)} cierre(s) diarios en negativo.",
        [_doc("Item", n.item_code, n.posting_date, detalle=f"cerró en {n.minimo:g}") for n in neg]))

    # 4. Cada traslado que toca la bodega netea a cero.
    tr = frappe.db.sql(
        f"""
        SELECT sle.voucher_no, MIN(sle.posting_date) AS fecha, SUM(sle.actual_qty) AS neto, MIN(se.owner) AS owner
        FROM `tabStock Ledger Entry` sle JOIN `tabStock Entry` se ON se.name = sle.voucher_no
        WHERE sle.is_cancelled = 0 AND se.purpose = 'Material Transfer'
          AND sle.posting_date BETWEEN %(start)s AND %(end)s
          AND sle.voucher_no IN (SELECT DISTINCT voucher_no FROM `tabStock Ledger Entry`
                                 WHERE is_cancelled = 0 AND warehouse IN ({in_scope})
                                   AND posting_date BETWEEN %(start)s AND %(end)s)
        GROUP BY sle.voucher_no HAVING ABS(SUM(sle.actual_qty)) > 1e-6
        """, p, as_dict=True)
    out.append(_cuadre(
        "traslados_netean", "Cada traslado sale de una bodega y entra completo a otra", not tr,
        "Todos los traslados del período netean a cero." if not tr else f"{len(tr)} traslado(s) no netean.",
        [_doc("Stock Entry", t.voucher_no, t.fecha, t.owner, f"neto {t.neto:g}") for t in tr]))

    # 5. Recepciones: enviado = recibido + devuelto; pendientes; recepciones rápidas.
    if transits and frappe.db.table_exists("FacEx Recepcion Traslado"):
        rec = frappe.db.sql(
            f"""
            SELECT r.name, r.stock_entry_origen, r.recepcion_stock_entry, r.usuario, r.estado,
                   so.owner AS envia, so.posting_date AS fecha, so.creation AS c_envio, rs.creation AS c_recibe,
                   SUM(i.qty_enviada) env, SUM(i.qty_recibida) rec, SUM(i.qty_devuelta) dev,
                   SUM(i.qty_pendiente_recepcion) pend, SUM(i.qty_pendiente_devolucion) pdev
            FROM `tabFacEx Recepcion Traslado` r
            JOIN `tabFacEx Recepcion Traslado Item` i ON i.parent = r.name
            LEFT JOIN `tabStock Entry` so ON so.name = r.stock_entry_origen
            LEFT JOIN `tabStock Entry` rs ON rs.name = r.recepcion_stock_entry
            WHERE r.company = %(company)s AND r.almacen_transito IN ({in_tr})
              AND IFNULL(so.posting_date, r.fecha_origen) BETWEEN %(start)s AND %(end)s
            GROUP BY r.name
            ORDER BY fecha
            """, p, as_dict=True)
        descuadre = [r for r in rec if abs(flt(r.env) - flt(r.rec) - flt(r.dev) - flt(r.pend) - flt(r.pdev)) > 1e-6]
        out.append(_cuadre(
            "recepciones", "Enviado = recibido + devuelto en cada recepción", not descuadre,
            f"{len(rec)} recepción(es) del período cuadran." if not descuadre
            else f"{len(descuadre)} recepción(es) no cuadran.",
            [_doc("FacEx Recepcion Traslado", r.name, r.fecha, r.usuario,
                  f"enviado {flt(r.env):g}, recibido {flt(r.rec):g}, devuelto {flt(r.dev):g}", r.stock_entry_origen)
             for r in descuadre]))
        pend = [r for r in rec if flt(r.pend) > EPS or flt(r.pdev) > EPS]
        out.append(_cuadre(
            "recepciones_pendientes", "Sin traslados pendientes de recibir o devolver", not pend,
            "No hay traslados pendientes." if not pend else f"{len(pend)} traslado(s) pendientes.",
            [_doc("FacEx Recepcion Traslado", r.name, r.fecha, r.envia,
                  f"pendiente recibir {flt(r.pend):g}, pendiente devolver {flt(r.pdev):g}", r.stock_entry_origen)
             for r in pend]))
        fast = []
        for r in rec:
            if r.c_envio and r.c_recibe and flt(r.rec) > 0:
                mins = (r.c_recibe - r.c_envio).total_seconds() / 60.0
                if mins <= FAST_RECEIPT_MIN:
                    fast.append(_doc("FacEx Recepcion Traslado", r.name, r.fecha, r.usuario,
                                     f"{flt(r.rec):g} recibidas {mins:.0f} min después del envío de {r.envia}",
                                     r.stock_entry_origen))
        out.append(_cuadre(
            "recepciones_rapidas", f"Recepciones con tiempo para contar (más de {FAST_RECEIPT_MIN} min)", not fast,
            "Todas las recepciones se registraron con tiempo razonable." if not fast
            else f"{len(fast)} recepción(es) registradas casi al mismo tiempo que el envío.", fast,
            "Una recepción registrada minutos después del envío probablemente se aceptó sin contar: "
            "una falta de la bodega de origen pasa como existencia de la tienda."))

    # 6. Saldo en tránsito al corte.
    if transits:
        tb = frappe.db.sql(
            f"""
            SELECT warehouse, item_code, SUM(actual_qty) q FROM {_sle_from(company)} x
            WHERE is_cancelled = 0 AND warehouse IN ({in_tr}) AND posting_date <= %(end)s
            GROUP BY warehouse, item_code HAVING ABS(SUM(actual_qty)) > 1e-9
            """, p, as_dict=True)
        out.append(_cuadre(
            "transito", "Tránsito en cero al corte", not tb,
            "No quedó mercadería en tránsito hacia la bodega." if not tb
            else f"{len(tb)} código(s) con saldo en tránsito.",
            [_doc("Item", t.item_code, detalle=f"{t.q:g} en {t.warehouse}") for t in tb]))

    # 7. Borradores que tocan la bodega o sus tránsitos (no mueven inventario).
    drafts = frappe.db.sql(
        f"""
        SELECT se.name, se.posting_date, se.owner, se.stock_entry_type, COUNT(*) lineas, SUM(d.transfer_qty) qty,
               LEFT(IFNULL(se.remarks, ''), 80) AS remarks
        FROM `tabStock Entry` se JOIN `tabStock Entry Detail` d ON d.parent = se.name
        WHERE se.docstatus = 0 AND se.company = %(company)s AND se.posting_date BETWEEN %(desde)s AND %(end)s
          AND (d.s_warehouse IN ({in_scope}) OR d.t_warehouse IN ({in_scope}))
        GROUP BY se.name ORDER BY se.posting_date
        """, p, as_dict=True)
    sdrafts = frappe.db.sql(
        f"""
        SELECT si.name, si.posting_date, si.owner, SUM(i.stock_qty) qty
        FROM `tabSales Invoice` si JOIN `tabSales Invoice Item` i ON i.parent = si.name
        WHERE si.docstatus = 0 AND si.company = %(company)s AND i.warehouse = %(wh)s
          AND si.posting_date BETWEEN %(desde)s AND %(end)s {si_corte}
        GROUP BY si.name ORDER BY si.posting_date
        """, p, as_dict=True)
    dd = ([_doc("Stock Entry", d.name, d.posting_date, d.owner,
                f"{d.stock_entry_type}: {flt(d.qty):g} en {d.lineas} línea(s). {d.remarks}".strip()) for d in drafts]
          + [_doc("Sales Invoice", d.name, d.posting_date, d.owner, f"factura en borrador: {flt(d.qty):g}")
             for d in sdrafts])
    out.append(_cuadre(
        "borradores", "Sin documentos en borrador", not dd,
        "No hay borradores pendientes." if not dd else f"{len(dd)} documento(s) en borrador.", dd,
        "Un borrador no mueve inventario: si la mercadería ya se movió físicamente, el sistema queda distinto "
        "al físico hasta que se valide o se elimine."))

    # 8. Anulaciones del período.
    canc = frappe.db.sql(
        f"""
        SELECT DISTINCT se.name, se.posting_date, se.modified_by, se.stock_entry_type
        FROM `tabStock Entry` se JOIN `tabStock Entry Detail` d ON d.parent = se.name
        WHERE se.docstatus = 2 AND se.company = %(company)s AND se.posting_date BETWEEN %(start)s AND %(end)s
          AND (d.s_warehouse IN ({in_scope}) OR d.t_warehouse IN ({in_scope}))
        """, p, as_dict=True)
    scanc = frappe.db.sql(
        f"""
        SELECT DISTINCT si.name, si.posting_date, si.modified_by
        FROM `tabSales Invoice` si JOIN `tabSales Invoice Item` i ON i.parent = si.name
        WHERE si.docstatus = 2 AND si.company = %(company)s AND i.warehouse = %(wh)s
          AND si.posting_date BETWEEN %(start)s AND %(end)s {si_corte}
        """, p, as_dict=True)
    cd = ([_doc("Stock Entry", c.name, c.posting_date, c.modified_by, f"{c.stock_entry_type} anulado") for c in canc]
          + [_doc("Sales Invoice", c.name, c.posting_date, c.modified_by, "factura anulada") for c in scanc])
    out.append(_cuadre(
        "anulaciones", "Anulaciones del período", not cd,
        "No hubo anulaciones." if not cd else f"{len(cd)} documento(s) anulados: verificar que la mercadería volvió.", cd,
        "Al anular, el sistema regresa la mercadería a la bodega. Si físicamente no regresó, aparece como faltante."))

    # 9. Facturas validadas que no movieron inventario.
    nost = frappe.db.sql(
        f"""
        SELECT si.name, si.posting_date, si.owner, SUM(i.stock_qty) qty
        FROM `tabSales Invoice` si JOIN `tabSales Invoice Item` i ON i.parent = si.name
        JOIN `tabItem` it ON it.name = i.item_code AND it.is_stock_item = 1
        WHERE si.docstatus = 1 AND si.update_stock = 0 AND si.company = %(company)s AND i.warehouse = %(wh)s
          AND si.posting_date BETWEEN %(start)s AND %(end)s
          AND IFNULL(i.delivery_note, '') = ''
          AND NOT EXISTS (SELECT 1 FROM `tabDelivery Note Item` dn WHERE dn.si_detail = i.name AND dn.docstatus = 1)
          {si_corte}
        GROUP BY si.name
        """, p, as_dict=True)
    out.append(_cuadre(
        "sin_mover", "Toda factura descontó su mercadería", not nost,
        "Todas las facturas movieron inventario." if not nost
        else f"{len(nost)} factura(s) validadas sin descontar inventario.",
        [_doc("Sales Invoice", n.name, n.posting_date, n.owner, f"{flt(n.qty):g} sin descontar") for n in nost],
        "La mercadería salió con el cliente pero el sistema la sigue mostrando en existencia."))

    # 10. Ingresos directos a la tienda o a su tránsito (no por traslado).
    ing = frappe.db.sql(
        f"""
        SELECT se.name, se.posting_date, se.owner, SUM(d.transfer_qty) qty, LEFT(IFNULL(se.remarks, ''), 80) remarks
        FROM `tabStock Entry` se JOIN `tabStock Entry Detail` d ON d.parent = se.name
        WHERE se.docstatus = 1 AND se.company = %(company)s AND se.purpose = 'Material Receipt'
          AND d.t_warehouse IN ({in_scope}) AND se.posting_date BETWEEN %(start)s AND %(end)s
          AND IFNULL(se.remarks, '') NOT LIKE %(anul)s
        GROUP BY se.name ORDER BY se.posting_date
        """, {**p, "anul": ANULACION_PREFIX + "%"}, as_dict=True)
    out.append(_cuadre(
        "ingresos_directos", "La mercadería entra por traslado, no por ingreso directo", not ing,
        "Toda la mercadería llegó por traslado." if not ing else f"{len(ing)} ingreso(s) directos a la bodega o su tránsito.",
        [_doc("Stock Entry", i.name, i.posting_date, i.owner, f"{flt(i.qty):g}. {i.remarks}".strip()) for i in ing],
        "Lo normal es que la tienda reciba desde Bodega Central. Un ingreso directo (por ejemplo un conteo cargado "
        "como ingreso) se suma a lo que ya había."))

    # 11. Ingresos directos con existencia previa (posible doble conteo), códigos del informe.
    dbl = trace.get("doble_conteo", {})
    dd2 = [_doc("Item", c, detalle="; ".join(x for x in item_flags.get(c, []) if "doble" in x)) for c in sorted(dbl)]
    out.append(_cuadre(
        "doble_conteo", "Ningún conteo se sumó a existencia previa", not dd2,
        "Ningún ingreso directo encontró existencia previa." if not dd2
        else f"{len(dd2)} código(s) con posible doble conteo.", dd2,
        "Si un conteo físico se carga como ingreso cuando el sistema ya tenía existencia, esa existencia se cuenta "
        "dos veces. Los conteos deben cargarse con Reajuste de Inventario."))

    # 12. Venta desde tránsito.
    if transits:
        vt = frappe.db.sql(
            f"""
            SELECT si.name, si.posting_date, si.owner, i.warehouse, SUM(i.stock_qty) qty
            FROM `tabSales Invoice` si JOIN `tabSales Invoice Item` i ON i.parent = si.name
            WHERE si.docstatus = 1 AND si.company = %(company)s AND i.warehouse IN ({in_tr})
              AND si.posting_date BETWEEN %(start)s AND %(end)s {si_corte}
            GROUP BY si.name, i.warehouse
            """, p, as_dict=True)
        out.append(_cuadre(
            "venta_transito", "Nada se vende desde tránsito", not vt,
            "No hubo ventas desde tránsito." if not vt else f"{len(vt)} factura(s) vendieron desde tránsito.",
            [_doc("Sales Invoice", v.name, v.posting_date, v.owner, f"{flt(v.qty):g} desde {v.warehouse}") for v in vt]))

    return out


# ---------------------------------------------------------------------------
# Ruta de un código (desde su primer ingreso)
# ---------------------------------------------------------------------------

@frappe.whitelist()
def get_ruta_producto(item_code: str, company: str = None, end_date: str = None) -> dict:
    company = _guard(company)
    if not item_code or not frappe.db.exists("Item", item_code):
        frappe.throw("Código no encontrado.")
    end = getdate(end_date or frappe.utils.today())
    p = {"item": item_code, "company": company, "end": end}

    whs = {r.name: r for r in frappe.get_all(
        "Warehouse", filters={"company": company}, fields=["name", "warehouse_type"])}

    sles = frappe.db.sql(
        f"""
        SELECT sle.name, sle.posting_date, sle.posting_time, sle.creation, sle.warehouse, sle.voucher_type,
               sle.voucher_no, sle.voucher_detail_no, sle.actual_qty, sle.qty_after_transaction,
               COALESCE(se.owner, si.owner, sle.owner) AS owner, se.purpose, se.stock_entry_type,
               LEFT(IFNULL(se.remarks, ''), 90) AS remarks, si.customer_name,
               si.owner AS si_owner, IFNULL(si.custom_es_saldo_inicial, 0) AS si_saldo_inicial, sle.es_reverso
        FROM {_sle_from(company)} sle
        LEFT JOIN `tabStock Entry` se ON se.name = sle.voucher_no AND sle.voucher_type = 'Stock Entry'
        LEFT JOIN `tabSales Invoice` si ON si.name = sle.voucher_no AND sle.voucher_type = 'Sales Invoice'
        WHERE sle.is_cancelled = 0 AND sle.item_code = %(item)s AND sle.company = %(company)s
          AND sle.posting_date <= %(end)s
        ORDER BY sle.posting_date, sle.posting_time, sle.creation
        """, p, as_dict=True)

    # Quién recibió cada traslado desde tránsito (FacEx Recepcion Traslado).
    recibe = {}
    if frappe.db.table_exists("FacEx Recepcion Traslado"):
        for r in frappe.get_all("FacEx Recepcion Traslado", filters={"company": company},
                                fields=["name", "recepcion_stock_entry", "usuario"]):
            if r.recepcion_stock_entry:
                recibe[r.recepcion_stock_entry] = (r.name, r.usuario)

    unit = frappe.db.get_value("Item", item_code, ["item_name", "stock_uom"], as_dict=True)
    corte = get_corte(company)
    corte_fecha = corte["fecha"] if corte["fecha"] and frappe.session.user not in corte["sin_restriccion"] else None

    def _oculta(s) -> bool:
        """Factura anterior al corte que este usuario no puede consultar."""
        return bool(corte_fecha and s.voucher_type == "Sales Invoice" and getdate(s.posting_date) < corte_fecha
                    and not int(s.si_saldo_inicial or 0) and s.si_owner not in corte["visibles"])

    saldo_wh = defaultdict(float)
    pasos = []
    pending_transfer = {}   # voucher_detail_no → paso (para unir salida+entrada del mismo traslado)

    # Con corte: lo anterior al inicio de operación se resume en un paso
    # «Saldo inicial» por bodega, al día previo; no se lista ningún documento.
    corte_inv = _corte_inv(company)
    if corte_inv:
        al = str(add_days(corte_inv, -1))
        previos = [s for s in sles if getdate(s.posting_date) < corte_inv]
        sles = [s for s in sles if getdate(s.posting_date) >= corte_inv]
        for s in previos:
            saldo_wh[s.warehouse] += flt(s.actual_qty)
        for w, q in sorted(saldo_wh.items()):
            if abs(q) > EPS:
                pasos.append({
                    "fecha": al, "hora": "", "tipo": "Saldo inicial", "doctype": "", "doc": "",
                    "desde": "", "hacia": w, "etapa": _stage((whs.get(w) or {}).get("warehouse_type"), w),
                    "cantidad": q, "usuario": "",
                    "detalle": f"Existencia al {getdate(al).strftime('%d-%m-%Y')}, antes del inicio de operación",
                    "saldo_origen": None, "saldo_destino": q,
                })

    for s in sles:
        q = flt(s.actual_qty)
        rev = bool(cint(s.es_reverso))
        qk = -q if rev else q
        saldo_wh[s.warehouse] += q
        wt = (whs.get(s.warehouse) or {}).get("warehouse_type")
        etapa = _stage(wt, s.warehouse)
        if s.voucher_type == "Stock Entry" and s.purpose == "Material Transfer":
            key = (s.voucher_no, s.voucher_detail_no, rev)
            paso = pending_transfer.get(key)
            if not paso:
                paso = {
                    "fecha": str(s.posting_date), "hora": _ts(s.posting_date, s.posting_time)[11:16],
                    "tipo": "Anulación de traslado" if rev else "Traslado", "doctype": "Stock Entry", "doc": s.voucher_no,
                    "desde": "", "hacia": "", "etapa": "", "cantidad": abs(q), "usuario": s.owner,
                    "detalle": s.remarks, "saldo_origen": None, "saldo_destino": None,
                }
                pending_transfer[key] = paso
                pasos.append(paso)
            if q < 0:
                paso["desde"], paso["saldo_origen"] = s.warehouse, saldo_wh[s.warehouse]
            else:
                paso["hacia"], paso["saldo_destino"], paso["etapa"] = s.warehouse, saldo_wh[s.warehouse], etapa
                if s.voucher_no in recibe and not rev:
                    paso["tipo"] = "Recepción"
                    paso["recepcion"], paso["recibe"] = recibe[s.voucher_no]
            continue
        if s.voucher_type in SALE_VOUCHERS:
            tipo = "Devolución de cliente" if qk > 0 else "Venta"
        elif s.voucher_type in DIRECT_RECEIPT_VOUCHERS:
            tipo = "Compra"
        elif s.voucher_type == "Stock Reconciliation":
            tipo = "Reajuste de inventario"
        elif s.purpose == "Material Receipt":
            tipo = "Devolución por anulación" if (s.remarks or "").startswith(ANULACION_PREFIX) else "Ingreso"
        elif _factura_correccion(s):
            tipo = "Venta"
        elif s.purpose == "Material Issue":
            tipo = "Salida"
        else:
            tipo = s.stock_entry_type or s.voucher_type
        if rev:
            tipo = f"Anulación ({tipo.lower()})"
        oculta = _oculta(s)
        corrige = _factura_correccion(s)
        pasos.append({
            "fecha": str(s.posting_date), "hora": _ts(s.posting_date, s.posting_time)[11:16],
            "tipo": tipo, "doctype": s.voucher_type, "doc": "" if oculta else s.voucher_no,
            "desde": s.warehouse if q < 0 else "", "hacia": s.warehouse if q > 0 else "",
            "etapa": etapa, "cantidad": abs(q), "usuario": s.owner,
            "detalle": "Factura anterior a la fecha de inicio de operación" if oculta
                       else (f"Corrección de la factura {corrige}: rebaja lo que la factura no descontó" if corrige
                             else (s.customer_name or s.remarks or "")),
            "saldo_origen": saldo_wh[s.warehouse] if q < 0 else None,
            "saldo_destino": saldo_wh[s.warehouse] if q > 0 else None,
        })

    # Documentos del código que no movieron inventario (borradores y anulados).
    corte_cond, corte_p = invoice_corte_sql(company, alias="si")
    p.update(corte_p)
    p["desde"] = corte_inv or getdate("1900-01-01")
    si_corte = f" AND {corte_cond}" if corte_cond else ""
    sin_mov = frappe.db.sql(
        f"""
        SELECT 'Stock Entry' AS doctype, se.name, se.posting_date, se.docstatus, se.owner, se.modified_by,
               se.stock_entry_type AS tipo, d.s_warehouse, d.t_warehouse, d.transfer_qty AS qty
        FROM `tabStock Entry` se JOIN `tabStock Entry Detail` d ON d.parent = se.name
        WHERE se.docstatus IN (0, 2) AND se.company = %(company)s AND d.item_code = %(item)s
          AND se.posting_date BETWEEN %(desde)s AND %(end)s
        UNION ALL
        SELECT 'Sales Invoice', si.name, si.posting_date, si.docstatus, si.owner, si.modified_by,
               'Factura', i.warehouse, NULL, i.stock_qty
        FROM `tabSales Invoice` si JOIN `tabSales Invoice Item` i ON i.parent = si.name
        WHERE si.docstatus IN (0, 2) AND si.company = %(company)s AND i.item_code = %(item)s
          AND si.posting_date BETWEEN %(desde)s AND %(end)s {si_corte}
        ORDER BY posting_date
        """, p, as_dict=True)

    # Anulados otro día ya están en la ruta (documento y anulación).
    en_ruta = {s.voucher_no for s in sles if cint(s.es_reverso)}
    sin_mov = [r for r in sin_mov if not (r.docstatus == 2 and r.name in en_ruta)]
    saldos = [{"warehouse": w, "etapa": _stage((whs.get(w) or {}).get("warehouse_type"), w), "qty": q}
              for w, q in sorted(saldo_wh.items()) if abs(q) > EPS]
    return {
        "item_code": item_code,
        "item_name": unit.item_name if unit else item_code,
        "stock_uom": unit.stock_uom if unit else "",
        "end_date": str(end),
        "pasos": pasos,
        "saldos": saldos,
        "sin_movimiento": [{
            "doctype": r.doctype, "name": r.name, "fecha": str(r.posting_date),
            "estado": "Borrador" if r.docstatus == 0 else "Anulado",
            "usuario": r.owner if r.docstatus == 0 else r.modified_by,
            "tipo": r.tipo, "desde": r.s_warehouse or "", "hacia": r.t_warehouse or "", "qty": flt(r.qty),
        } for r in sin_mov],
        **_corte_meta(corte_inv),
    }


# ---------------------------------------------------------------------------
# Trazabilidad General: flujo por etapa (Producción → Bodega Central →
# Tránsito → Tiendas/Rutas → Segunda), por código o por código y bodega.
# ---------------------------------------------------------------------------
#
# Cada bodega de tránsito se pliega en su «dueña»: la bodega a la que más
# mercadería entrega (TR-Z01 → Zona 1, TR-BC → Bodega Central). Así cada
# traslado se lee como un paso entre bodegas reales:
#   origen → tránsito de B     = «enviado» por el origen hacia B
#   tránsito de B → B          = «recibido» por B (origen según la recepción)
#   tránsito de B → otra       = «retornado» al origen (no se recibió)
#   origen → destino directo   = enviado y recibido a la vez
# Las transformaciones son los Stock Entry de Manufactura/Reempaque y, como
# en neko se hicieron a mano, las salidas/ingresos cuyo comentario habla de
# convertir/transformar/sueltas.


STAGES = ("Producción", "Bodega Central", "Tiendas y rutas", "Segunda / Dañados", "Otras")
_TRANSF_RE = re.compile(r"transform|tranform|convertir|sueltas|surtid", re.I)


def _stage_general(name: str, wh_type: str) -> str:
    n = (name or "").lower()
    if "producci" in n or "productos terminados" in n or "trabajo en proceso" in n:
        return "Producción"
    if wh_type in ("Almacenamiento", "Reserva") or "central" in n:
        return "Bodega Central"
    if wh_type in ("Punto de venta", "Punto de venta redes", "Móvil"):
        return "Tiendas y rutas"
    if wh_type in ("No conforme", "Calidad") or "segunda" in n or "dañad" in n:
        return "Segunda / Dañados"
    return "Otras"


def _transit_owners(company: str, whs: dict) -> dict:
    """{tránsito: bodega dueña} = destino real que más recibe desde ese tránsito."""
    transits = [w for w, r in whs.items() if r.warehouse_type in TRANSIT_TYPES]
    if not transits:
        return {}
    p = {"company": company}
    in_t = _in_clause(transits, "o", p)
    owners = {}
    for s_wh, t_wh, q in frappe.db.sql(
        f"""SELECT d.s_warehouse, d.t_warehouse, SUM(d.transfer_qty)
            FROM `tabStock Entry Detail` d JOIN `tabStock Entry` se ON se.name = d.parent
            WHERE se.docstatus = 1 AND se.company = %(company)s AND se.purpose = 'Material Transfer'
              AND d.s_warehouse IN ({in_t}) AND d.t_warehouse IS NOT NULL
            GROUP BY 1, 2""", p):
        if t_wh in transits:
            continue
        if flt(q) > owners.get(s_wh, (None, 0))[1]:
            owners[s_wh] = (t_wh, flt(q))
    return {t: o[0] for t, o in owners.items()}


@frappe.whitelist()
def get_trazabilidad_general(company: str = None, start_date: str = None, end_date: str = None,
                             item_code: str = None, item_group: str = None, item_name: str = None,
                             warehouse=None, vista: str = "codigo", _track: list = None,
                             _codes: list = None, excluir=None) -> dict:
    company = _guard(company)
    end = getdate(end_date or frappe.utils.today())
    start = getdate(start_date) if start_date else getdate("2000-01-01")
    start, corte = _inicio(company, start)
    _check_periodo(start, end, corte)
    vista = "bodega" if vista == "bodega" else "codigo"
    sel_whs = _parse_list(warehouse)
    for w in sel_whs:
        _check_warehouse(company, w)
    if not sel_whs:
        from facex_multi.api.reports import _resolve_warehouse_filter
        mode, allowed = _resolve_warehouse_filter(company, [])
        if mode == "in":
            sel_whs = [w for w in allowed if w]

    whs = {r.name: r for r in frappe.get_all(
        "Warehouse", filters={"company": company, "is_group": 0}, fields=["name", "warehouse_type"])}
    owners = _transit_owners(company, whs)
    is_transit = lambda w: (whs.get(w) or frappe._dict()).warehouse_type in TRANSIT_TYPES
    node_of = lambda w: owners.get(w, w) if is_transit(w) else w
    stage_of = lambda w: _stage_general(w, (whs.get(w) or frappe._dict()).warehouse_type)

    icond, p = _item_filter_sql(item_code, item_group, item_name, "sle.item_code", excluir)
    p.update({"company": company, "end": end})
    if _codes is not None:
        # Universo fijo de códigos (informe «Códigos Nuevos»).
        icond += f" AND sle.item_code IN ({_in_clause(_codes, 'cn', p)})"
    sles = frappe.db.sql(
        f"""
        SELECT sle.item_code, sle.warehouse, sle.posting_date, sle.voucher_type, sle.voucher_no,
               sle.voucher_detail_no, sle.actual_qty, se.purpose, LEFT(IFNULL(se.remarks, ''), 120) AS remarks,
               COALESCE(se.owner, sle.owner) AS owner, sle.es_reverso
        FROM {_sle_from(company)} sle
        LEFT JOIN `tabStock Entry` se ON se.name = sle.voucher_no AND sle.voucher_type = 'Stock Entry'
        WHERE sle.is_cancelled = 0 AND sle.company = %(company)s AND sle.posting_date <= %(end)s {icond}
        ORDER BY sle.posting_date, sle.posting_time, sle.creation
        """, p, as_dict=True)

    # Origen y destino de cada línea de traslado; origen real de cada recepción.
    det = {}
    tdet = [s.voucher_detail_no for s in sles if s.purpose == "Material Transfer"]
    for i in range(0, len(tdet), 5000):
        p2 = {}
        in_d = _in_clause(tdet[i:i + 5000], "d", p2)
        for name, s_wh, t_wh in frappe.db.sql(
                f"SELECT name, s_warehouse, t_warehouse FROM `tabStock Entry Detail` WHERE name IN ({in_d})", p2):
            det[name] = (s_wh, t_wh)
    rec_origin = {}
    if frappe.db.table_exists("FacEx Recepcion Traslado"):
        for r in frappe.get_all("FacEx Recepcion Traslado", filters={"company": company},
                                fields=["recepcion_stock_entry", "almacen_origen"]):
            if r.recepcion_stock_entry:
                rec_origin[r.recepcion_stock_entry] = r.almacen_origen

    M = defaultdict(lambda: defaultdict(float))        # (item, nodo) → métricas
    FROM = defaultdict(lambda: defaultdict(float))     # (item, nodo) → {origen: qty recibida}
    TO = defaultdict(lambda: defaultdict(float))       # (item, nodo) → {destino: qty enviada}
    start_s = str(start)
    seen_transfer = set()

    sg = 1   # −1 en el reverso de un documento anulado otro día

    def add(c, node, field, qty, s, peer=None, wh=None, detalle=""):
        """Suma una métrica y, si se pidió (_track), anota el documento. En un
        reverso resta en la misma columna que sumó el original."""
        qty = qty * sg
        if sg < 0:
            detalle = f"Anulación de {s.voucher_no}" + (f" ({detalle})" if detalle else "")
        M[(c, node)][field] += qty
        if _track is not None and qty:
            _track.append({"item": c, "node": node, "field": field, "qty": qty, "peer": peer,
                           "doctype": s.voucher_type, "doc": s.voucher_no, "fecha": str(s.posting_date),
                           "warehouse": wh or s.warehouse, "usuario": s.owner or "", "detalle": detalle})

    for s in sles:
        c, w, q = s.item_code, s.warehouse, flt(s.actual_qty)
        node = node_of(w)
        if str(s.posting_date) < start_s:
            M[(c, node)]["transito_ini" if is_transit(w) else "saldo_inicial"] += q
            continue
        # Reverso: se clasifica con la cantidad del original y add() invierte.
        sg = -1 if cint(s.es_reverso) else 1
        q = q * sg
        if s.voucher_type == "Stock Entry" and s.purpose == "Material Transfer":
            # Neto de traslados en la bodega + su tránsito: con todas las
            # bodegas da 0; con un filtro de bodegas es lo que entró menos lo
            # que salió de ellas por traslado.
            add(c, node, "traslado_neto", q, s)
            dk = (s.voucher_no, s.voucher_detail_no, sg)
            if dk in seen_transfer:
                continue
            seen_transfer.add(dk)
            src, dst = det.get(s.voucher_detail_no, (None, None))
            qty = abs(q)
            if not src or not dst:
                continue
            if not is_transit(src) and is_transit(dst):          # envío
                o = node_of(dst)
                add(c, src, "enviado", qty, s, peer=o, wh=f"{src} → {dst}")
                TO[(c, src)][o] += qty * sg
            elif is_transit(src) and not is_transit(dst):        # recepción o retorno
                if dst == node_of(src):
                    origen = rec_origin.get(s.voucher_no)
                    origen = node_of(origen) if origen in whs else (origen or "Ingreso directo a tránsito")
                    add(c, dst, "recibido", qty, s, peer=origen, wh=f"{src} → {dst}")
                    FROM[(c, dst)][origen] += qty * sg
                else:
                    add(c, dst, "retornado", qty, s, peer=node_of(src), wh=f"{src} → {dst}")
                    FROM[(c, dst)][f"Retorno sin recibir ({node_of(src)})"] += qty * sg
            elif not is_transit(src) and not is_transit(dst):    # directo
                add(c, src, "enviado", qty, s, peer=dst, wh=f"{src} → {dst}")
                TO[(c, src)][dst] += qty * sg
                add(c, dst, "recibido", qty, s, peer=src, wh=f"{src} → {dst}")
                FROM[(c, dst)][src] += qty * sg
            continue
        corrige = _factura_correccion(s)
        if is_transit(w):
            # Movimiento dentro de un tránsito (alta directa, venta o salida
            # desde tránsito): afecta al tránsito, no a la bodega dueña.
            if s.voucher_type in SALE_VOUCHERS:
                add(c, node, "vendido_transito", -q, s)
            elif corrige:
                add(c, node, "vendido_transito", -q, s, detalle=f"Corrección de la factura {corrige}")
            elif q > 0 and (s.voucher_type in DIRECT_RECEIPT_VOUCHERS or s.purpose == "Material Receipt"):
                add(c, node, "alta_transito", q, s)
            elif s.voucher_type == "Stock Entry" and s.purpose == "Material Issue":
                add(c, node, "salidas_transito", -q, s)
            else:
                add(c, node, "otros_transito", q, s)
            continue
        if corrige:
            # Salida de corrección = la venta que la factura no descontó.
            add(c, node, "vendido", abs(q), s, detalle=f"Corrección de la factura {corrige}")
            continue
        transf = (s.voucher_type == "Stock Entry" and (
            s.purpose in ("Manufacture", "Repack") or
            (s.purpose in ("Material Issue", "Material Receipt") and _TRANSF_RE.search(s.remarks or ""))))
        if transf:
            add(c, node, "transf_entrada" if q > 0 else "transf_salida", abs(q), s)
        elif s.voucher_type == "Stock Entry" and s.purpose == "Material Receipt":
            add(c, node, "devol_clientes" if (s.remarks or "").startswith(ANULACION_PREFIX) else "alta", q, s)
        elif s.voucher_type in DIRECT_RECEIPT_VOUCHERS:
            add(c, node, "alta", q, s)
        elif s.voucher_type == "Stock Entry" and s.purpose == "Material Issue":
            add(c, node, "salidas", -q, s)
        elif s.voucher_type in SALE_VOUCHERS:
            add(c, node, "vendido" if q < 0 else "devol_clientes", abs(q), s)
        elif s.voucher_type == "Stock Reconciliation":
            add(c, node, "reajustes", q, s)
        else:
            add(c, node, "otros", q, s)

    # Existencia al corte (bodega real y tránsito hacia ella).
    exist = defaultdict(float)
    for s in sles:
        exist[(s.item_code, s.warehouse)] += flt(s.actual_qty)
    for (c, w), q in exist.items():
        if abs(q) < EPS:
            continue
        M[(c, node_of(w))]["en_transito" if is_transit(w) else "existencia"] += q

    item_codes = sorted({c for c, _ in M})
    names = {}
    if item_codes:
        for i in range(0, len(item_codes), 5000):
            p3 = {}
            in_i = _in_clause(item_codes[i:i + 5000], "i", p3)
            for n, nm, uom in frappe.db.sql(
                    f"SELECT name, item_name, stock_uom FROM `tabItem` WHERE name IN ({in_i})", p3):
                names[n] = (nm, uom)

    FIELDS = ("saldo_inicial", "transito_ini", "traslado_neto", "alta", "alta_transito", "vendido_transito", "salidas_transito",
              "otros_transito", "transf_entrada", "transf_salida", "recibido", "retornado",
              "enviado", "vendido", "devol_clientes", "salidas", "reajustes", "otros", "en_transito", "existencia")

    def clean(m):
        return {f: round(m.get(f, 0.0), 6) for f in FIELDS}

    # Un tránsito se muestra junto con su bodega dueña: elegirlo equivale a elegirla.
    nodes_sel = {node_of(w) for w in sel_whs}
    if _track is not None:
        return {"nodes_sel": nodes_sel, "stage": {w: stage_of(w) for w in whs}, "is_transit": {
            w for w in whs if is_transit(w)}}
    if vista == "bodega":
        rows = []
        for (c, node), m in M.items():
            if is_transit(node) or (nodes_sel and node not in nodes_sel):
                continue
            r = clean(m)
            if not any(abs(v) > EPS for v in r.values()):
                continue
            nm, uom = names.get(c, (c, ""))
            r.update({
                "item_code": c, "item_name": nm, "stock_uom": uom, "warehouse": node, "etapa": stage_of(node),
                "recibido_de": sorted(((k, round(v, 6)) for k, v in FROM[(c, node)].items() if abs(v) > EPS),
                                      key=lambda x: -x[1]),
                "enviado_a": sorted(((k, round(v, 6)) for k, v in TO[(c, node)].items() if abs(v) > EPS),
                                    key=lambda x: -x[1]),
            })
            r["cuadre"] = round(r["saldo_inicial"] + r["alta"] + r["transf_entrada"] - r["transf_salida"]
                                + r["recibido"] + r["retornado"] - r["enviado"] - r["vendido"] + r["devol_clientes"]
                                - r["salidas"] + r["reajustes"] + r["otros"] - r["existencia"], 6)
            rows.append(r)
        rows.sort(key=lambda r: (r["item_code"], STAGES.index(r["etapa"]) if r["etapa"] in STAGES else 9,
                                 r["warehouse"]))
        return {"vista": vista, "company": company, "start_date": str(start), "end_date": str(end),
                "rows": rows[:MAX_ITEMS * 3], "truncated": len(rows) > MAX_ITEMS * 3,
                "transit_owners": owners, **_corte_meta(corte)}

    # Vista por código: etapas en columnas.
    by_item = defaultdict(lambda: {st: defaultdict(float) for st in STAGES})
    for (c, node), m in M.items():
        if is_transit(node):
            st = "Otras"        # tránsito sin dueña conocida
        else:
            st = stage_of(node)
        if nodes_sel and node not in nodes_sel:
            continue
        acc = by_item[c][st]
        for f in FIELDS:
            acc[f] += m.get(f, 0.0)
        # Devoluciones de tiendas a Bodega Central (envíos «hacia arriba»).
        if st == "Tiendas y rutas":
            for dest, q in TO[(c, node)].items():
                if stage_of(dest) in ("Bodega Central", "Producción"):
                    acc["devuelto_a_bc"] += q
        if st == "Bodega Central":
            for orig, q in FROM[(c, node)].items():
                o_st = stage_of(orig) if orig in whs else None
                if o_st == "Producción":
                    acc["recibido_produccion"] += q
                elif o_st == "Tiendas y rutas":
                    acc["recibido_devolucion"] += q
                else:
                    acc["recibido_otro"] += q
            for dest, q in TO[(c, node)].items():
                if stage_of(dest) == "Tiendas y rutas":
                    acc["enviado_tiendas"] += q

    rows = []
    for c in sorted(by_item):
        st = by_item[c]
        P, B, T, S = st["Producción"], st["Bodega Central"], st["Tiendas y rutas"], st["Segunda / Dañados"]
        O = st["Otras"]
        tot = defaultdict(float)
        for d in st.values():
            for f in FIELDS:
                tot[f] += d.get(f, 0.0)
        nm, uom = names.get(c, (c, ""))
        r = {
            "item_code": c, "item_name": nm, "stock_uom": uom,
            "p_alta": P["alta"] + P["alta_transito"], "p_transf_entrada": P["transf_entrada"],
            "p_transf_salida": P["transf_salida"], "p_enviado": P["enviado"], "p_existencia": P["existencia"],
            "bc_alta": B["alta"],
            "bc_recibido_produccion": B["recibido_produccion"], "bc_recibido_devolucion": B["recibido_devolucion"],
            "bc_recibido_otro": B["recibido_otro"] + B["retornado"], "bc_enviado_tiendas": B["enviado_tiendas"],
            "bc_enviado_otro": B["enviado"] - B["enviado_tiendas"], "bc_vendido": B["vendido"],
            "bc_transf": B["transf_entrada"] - B["transf_salida"], "bc_salidas": B["salidas"],
            "bc_existencia": B["existencia"],
            "transito": tot["en_transito"],
            "alta_transito": sum(d["alta_transito"] for k, d in st.items() if k != "Producción"),
            "vendido_transito": tot["vendido_transito"],
            "t_recibido": T["recibido"] + T["retornado"], "t_devuelto": T["devuelto_a_bc"],
            "t_vendido": T["vendido"] - T["devol_clientes"], "t_salidas": T["salidas"],
            "t_transf": T["transf_entrada"] - T["transf_salida"], "t_existencia": T["existencia"],
            "s_existencia": S["existencia"], "o_existencia": O["existencia"],
            "total_saldo_inicial": tot["saldo_inicial"] + tot["transito_ini"],
            "total_alta": tot["alta"] + tot["alta_transito"],
            "total_transf": tot["transf_entrada"] - tot["transf_salida"],
            "total_traslados": tot["traslado_neto"],
            "total_vendido": tot["vendido"] + tot["vendido_transito"] - tot["devol_clientes"],
            "total_salidas": tot["salidas"] + tot["salidas_transito"],
            "total_reajustes": tot["reajustes"] + tot["otros"] + tot["otros_transito"],
            "total_existencia": tot["existencia"] + tot["en_transito"],
        }
        r["cuadre"] = round(r["total_saldo_inicial"] + r["total_alta"] + r["total_transf"] + r["total_traslados"]
                            - r["total_vendido"]
                            - r["total_salidas"] + r["total_reajustes"] - r["total_existencia"], 6)
        if not any(abs(v) > EPS for k, v in r.items() if isinstance(v, float)):
            continue
        rows.append({k: (round(v, 6) if isinstance(v, float) else v) for k, v in r.items()})
    truncated = len(rows) > MAX_ITEMS
    return {"vista": vista, "company": company, "start_date": str(start), "end_date": str(end),
            "rows": rows[:MAX_ITEMS], "truncated": truncated, "transit_owners": owners, **_corte_meta(corte)}


# ---------------------------------------------------------------------------
# Documentos detrás de una cantidad (tooltip al pasar el cursor)
# ---------------------------------------------------------------------------
# Se calculan con la misma clasificación que el informe (add/_build_rows con
# rastreo), solo para el código de la celda, así nunca se contradicen.

_CORTE_LABEL = "Factura anterior a la fecha de inicio de operación"


def _peer_stage(peer, stage):
    if not peer:
        return None
    # Igual que el informe: un origen que no es bodega (p. ej. «Ingreso directo
    # a tránsito») no tiene etapa y cae en «Otros recibidos».
    return stage.get(peer)


# Columnas de la vista por código: (etapas de la bodega, métricas, filtro por etapa del otro extremo)
_FLOW_CODE_COLS = {
    "p_alta": ({"Producción"}, {"alta", "alta_transito"}, None),
    "p_transf_entrada": ({"Producción"}, {"transf_entrada"}, None),
    "p_transf_salida": ({"Producción"}, {"transf_salida"}, None),
    "p_enviado": ({"Producción"}, {"enviado"}, None),
    "bc_recibido_produccion": ({"Bodega Central"}, {"recibido"}, {"Producción"}),
    "bc_recibido_devolucion": ({"Bodega Central"}, {"recibido"}, {"Tiendas y rutas"}),
    "bc_recibido_otro": ({"Bodega Central"}, {"recibido", "retornado"}, "otro"),
    "bc_enviado_tiendas": ({"Bodega Central"}, {"enviado"}, {"Tiendas y rutas"}),
    "bc_enviado_otro": ({"Bodega Central"}, {"enviado"}, "no_tiendas"),
    "bc_vendido": ({"Bodega Central"}, {"vendido"}, None),
    "bc_transf": ({"Bodega Central"}, {"transf_entrada", "transf_salida"}, None),
    "bc_salidas": ({"Bodega Central"}, {"salidas"}, None),
    "alta_transito": ("no_produccion", {"alta_transito"}, None),
    "vendido_transito": (None, {"vendido_transito"}, None),
    "t_recibido": ({"Tiendas y rutas"}, {"recibido", "retornado"}, None),
    "t_devuelto": ({"Tiendas y rutas"}, {"enviado"}, {"Bodega Central", "Producción"}),
    "t_vendido": ({"Tiendas y rutas"}, {"vendido", "devol_clientes"}, None),
    "t_salidas": ({"Tiendas y rutas"}, {"salidas"}, None),
    "t_transf": ({"Tiendas y rutas"}, {"transf_entrada", "transf_salida"}, None),
    "total_alta": (None, {"alta", "alta_transito"}, None),
    "total_transf": (None, {"transf_entrada", "transf_salida"}, None),
    "total_traslados": (None, {"traslado_neto"}, None),
    "total_vendido": (None, {"vendido", "vendido_transito", "devol_clientes"}, None),
    "total_salidas": (None, {"salidas", "salidas_transito"}, None),
    "total_reajustes": (None, {"reajustes", "otros", "otros_transito"}, None),
}
# Columnas de la vista por bodega y del informe de una bodega: métricas directas.
_FLOW_WH_COLS = {
    "alta": {"alta"}, "transf_entrada": {"transf_entrada"}, "transf_salida": {"transf_salida"},
    "recibido": {"recibido"}, "retornado": {"retornado"}, "enviado": {"enviado"}, "vendido": {"vendido"},
    "devol_clientes": {"devol_clientes"}, "salidas": {"salidas"}, "reajustes_otros": {"reajustes", "otros"},
    "alta_transito": {"alta_transito"},
}
_TRACE_COLS = {
    "recibido": {"recibido"}, "enviado": {"enviado"}, "ingreso_directo": {"ingreso_directo"},
    "ventas_entera": {"ventas_entera"}, "ventas_fraccion": {"ventas_fraccion"}, "devoluciones": {"devoluciones"},
    "salidas": {"salidas"}, "reajustes_otros": {"reajustes", "otros"},
}

_TIPO_DOC = {"Stock Entry": "Movimiento", "Sales Invoice": "Factura", "Delivery Note": "Nota de entrega",
             "Purchase Receipt": "Recepción de compra", "Purchase Invoice": "Factura de compra",
             "Stock Reconciliation": "Conciliación de inventario", "POS Invoice": "Factura POS"}


def _aplicar_corte_docs(company: str, entries: list) -> None:
    corte = get_corte(company)
    if not corte["fecha"] or frappe.session.user in corte["sin_restriccion"]:
        return
    names = list({e["doc"] for e in entries if e["doctype"] == "Sales Invoice"})
    if not names:
        return
    info = {r.name: r for r in frappe.get_all(
        "Sales Invoice", filters={"name": ["in", names]},
        fields=["name", "posting_date", "owner", "custom_es_saldo_inicial"])}
    for e in entries:
        r = info.get(e["doc"]) if e["doctype"] == "Sales Invoice" else None
        if r and getdate(r.posting_date) < corte["fecha"] and not int(r.custom_es_saldo_inicial or 0) \
                and r.owner not in corte["visibles"]:
            e["doc"], e["detalle"] = "", _CORTE_LABEL


@frappe.whitelist()
def get_documentos_celda(report: str, item_code: str, campo: str, company: str = None, start_date: str = None,
                         end_date: str = None, warehouse=None, vista: str = "codigo", node: str = None) -> dict:
    company = _guard(company)
    if not item_code or not frappe.db.exists("Item", item_code):
        frappe.throw("Código no encontrado.")
    track = []
    if report == "inventory_trace":
        whs = _parse_list(warehouse)
        if len(whs) != 1:
            frappe.throw("Seleccione una bodega.")
        _check_warehouse(company, whs[0])
        fields = _TRACE_COLS.get(campo)
        if not fields:
            frappe.throw("Columna sin documentos.")
        end = getdate(end_date or frappe.utils.today())
        start = getdate(start_date) if start_date else end.replace(day=1)
        start, corte = _inicio(company, start)
        _build_rows(company, whs[0], _transit_warehouses(company, whs[0]), [item_code], start, end, {},
                    track=track, corte=corte)
        entries = [e for e in track if e["field"] in fields]
    elif report in ("inventory_flow", "inventory_new"):
        info = get_trazabilidad_general(company=company, start_date=start_date, end_date=end_date,
                                        item_code=item_code, warehouse=warehouse, vista=vista, _track=track)
        stage, sel = info["stage"], info["nodes_sel"]
        if vista == "bodega":
            fields = _FLOW_WH_COLS.get(campo)
            if not fields or not node:
                frappe.throw("Columna sin documentos.")
            entries = [e for e in track if e["node"] == node and e["field"] in fields]
        else:
            spec = _FLOW_CODE_COLS.get(campo)
            if not spec:
                frappe.throw("Columna sin documentos.")
            stages, fields, peers = spec
            entries = []
            for e in track:
                if e["field"] not in fields or (sel and e["node"] not in sel):
                    continue
                st = "Otras" if e["node"] in info["is_transit"] else stage.get(e["node"], "Otras")
                if stages == "no_produccion":
                    if st == "Producción":
                        continue
                elif stages and st not in stages:
                    continue
                ps = _peer_stage(e["peer"], stage)
                if peers == "otro":
                    if e["field"] == "recibido" and ps in ("Producción", "Tiendas y rutas"):
                        continue
                elif peers == "no_tiendas":
                    if ps == "Tiendas y rutas":
                        continue
                elif peers and ps not in peers:
                    continue
                entries.append(e)
    else:
        frappe.throw("Informe no válido.")

    _aplicar_corte_docs(company, entries)
    # Signo igual al de la celda: columnas netas restan la parte de salida.
    neto = campo in ("bc_transf", "t_transf", "total_transf", "t_vendido", "total_vendido")
    for e in entries:
        if (neto and e["field"] in ("transf_salida", "devol_clientes")) or \
                (report == "inventory_trace" and e["field"] in ("enviado", "ventas_entera", "ventas_fraccion", "salidas")):
            e["qty"] = -flt(e["qty"])
    # Un documento puede tener varias líneas del mismo código: se agrupan.
    # En traslados netos se agrupa por documento (las dos puntas dentro del
    # filtro se compensan y el documento no se muestra).
    grouped = {}
    for e in entries:
        if e["field"] == "traslado_neto":
            e["warehouse"] = ""
        k = (e["doctype"], e["doc"] or f"__oculto_{e['fecha']}", e["warehouse"], e["field"])
        g = grouped.setdefault(k, {"doctype": e["doctype"], "tipo": _TIPO_DOC.get(e["doctype"], e["doctype"]),
                                   "doc": e["doc"], "fecha": e["fecha"], "warehouse": e["warehouse"],
                                   "usuario": e["usuario"] if e["doc"] else "", "detalle": e.get("detalle", ""),
                                   "qty": 0.0})
        g["qty"] += flt(e["qty"])
    docs = sorted((d for d in grouped.values() if abs(d["qty"]) > EPS), key=lambda d: (d["fecha"], d["doc"]))
    if campo == "total_traslados" and docs:
        det = {}
        names = list({d["doc"] for d in docs if d["doctype"] == "Stock Entry"})
        if names:
            for parent, s_wh, t_wh in frappe.db.sql(
                    """SELECT parent, s_warehouse, t_warehouse FROM `tabStock Entry Detail`
                       WHERE parent IN %(n)s AND item_code = %(i)s""", {"n": names, "i": item_code}):
                det.setdefault(parent, f"{s_wh} → {t_wh}")
        for d in docs:
            d["warehouse"] = det.get(d["doc"], "")
    return {"item_code": item_code, "campo": campo, "total": round(sum(d["qty"] for d in docs), 6),
            "count": len(docs), "docs": docs[:200]}


# ---------------------------------------------------------------------------
# Códigos Nuevos: los que nacieron (primer movimiento de inventario en la
# compañía) dentro del rango, sin historia anterior que reconstruir.
# ---------------------------------------------------------------------------

def _codigos_nacidos(company: str, start, end, item_code=None, item_group=None, item_name=None,
                     excluir=None) -> dict:
    icond, p = _item_filter_sql(item_code, item_group, item_name, "x.item_code", excluir)
    p.update({"company": company, "start": start, "end": end})
    rows = frappe.db.sql(
        f"""
        SELECT x.item_code, x.posting_date, x.voucher_type, x.voucher_no, x.warehouse, x.owner, x.actual_qty,
               it.creation AS item_creado, it.owner AS item_creado_por
        FROM (
            SELECT sle.item_code, sle.posting_date, sle.voucher_type, sle.voucher_no, sle.warehouse, sle.actual_qty,
                   COALESCE(se.owner, sle.owner) AS owner,
                   ROW_NUMBER() OVER (PARTITION BY sle.item_code
                                      ORDER BY sle.posting_date, sle.posting_time, sle.creation) AS rn
            FROM `tabStock Ledger Entry` sle
            LEFT JOIN `tabStock Entry` se ON se.name = sle.voucher_no AND sle.voucher_type = 'Stock Entry'
            WHERE sle.is_cancelled = 0 AND sle.company = %(company)s
        ) x
        JOIN `tabItem` it ON it.name = x.item_code
        WHERE x.rn = 1 AND x.posting_date BETWEEN %(start)s AND %(end)s {icond}
        """, p, as_dict=True)
    return {r.item_code: r for r in rows}


@frappe.whitelist()
def get_codigos_nuevos(company: str = None, start_date: str = None, end_date: str = None,
                       item_code: str = None, item_group: str = None, item_name: str = None,
                       warehouse=None, vista: str = "codigo", conteo=None, conteo_guardado: str = None,
                       excluir=None) -> dict:
    company = _guard(company)
    end = getdate(end_date or frappe.utils.today())
    if not start_date:
        frappe.throw("Indique desde qué fecha se consideran códigos nuevos (Fecha Inicio).")
    # Conteo físico: el guardado trae su bodega y fecha; un CSV usa la bodega
    # filtrada (una sola) y la fecha de corte.
    conteo_info = None
    if conteo_guardado:
        conteo_info = _load_conteo_guardado(company, conteo_guardado)
    elif conteo:
        whs = _parse_list(warehouse)
        if len(whs) != 1:
            frappe.throw("Para comparar con un conteo cargado, seleccione la bodega contada (una sola).")
        conteo_info = {"nombre": "Conteo cargado (CSV)", "warehouse": whs[0], "fecha": str(end),
                       "conteo": _parse_conteo(conteo), "solo_diferencias": False}
    if conteo_info:
        _check_warehouse(company, conteo_info["warehouse"])
    start, corte = _inicio(company, getdate(start_date))
    _check_periodo(start, end, corte)
    nacidos = _codigos_nacidos(company, start, end, item_code, item_group, item_name, excluir)
    total_codigos = frappe.db.sql(
        """SELECT COUNT(DISTINCT item_code) FROM `tabStock Ledger Entry`
           WHERE is_cancelled = 0 AND company = %(c)s AND posting_date <= %(e)s""", {"c": company, "e": end})[0][0]
    if nacidos:
        # Saldo inicial = 0 por definición: se toma el flujo desde el nacimiento.
        res = get_trazabilidad_general(company=company, start_date=str(start), end_date=str(end),
                                       warehouse=warehouse, vista=vista, _codes=sorted(nacidos))
    else:
        res = {"vista": vista, "company": company, "start_date": str(start), "end_date": str(end),
               "rows": [], "truncated": False, "transit_owners": {}, **_corte_meta(corte)}
    for r in res["rows"]:
        n = nacidos.get(r["item_code"])
        if n:
            r.update({
                "nacio_fecha": str(n.posting_date), "nacio_doc": n.voucher_no, "nacio_doctype": n.voucher_type,
                "nacio_bodega": n.warehouse, "nacio_usuario": n.owner or "", "nacio_qty": flt(n.actual_qty),
                "item_creado": str(n.item_creado)[:10] if n.item_creado else "",
            })
    if vista != "bodega":
        res["rows"].sort(key=lambda r: (r.get("nacio_fecha") or "", r["item_code"]))
    res.update({"codigos_nuevos": len(nacidos), "codigos_total": int(total_codigos or 0),
                "por_mes": _por_mes(nacidos)})
    if conteo_info:
        _comparar_conteo(company, res, conteo_info, set(nacidos), vista)
    return res


def _comparar_conteo(company: str, res: dict, info: dict, codigos: set, vista: str) -> None:
    """Agrega a cada fila la comparativa kardex vs conteo físico de la bodega
    contada, con el saldo del kardex al cierre de la fecha del conteo."""
    wh, fecha = info["warehouse"], getdate(info["fecha"])
    conteo = _parse_conteo(info.get("conteo"))
    solo_dif = bool(info.get("solo_diferencias"))
    sistema = {}
    if codigos:
        p = {"wh": wh, "f": fecha}
        in_c = _in_clause(sorted(codigos), "kc", p)
        sistema = {c: flt(q) for c, q in frappe.db.sql(
            f"""SELECT item_code, SUM(actual_qty) FROM {_sle_from(company)} x
                WHERE is_cancelled = 0 AND warehouse = %(wh)s AND posting_date <= %(f)s
                  AND item_code IN ({in_c}) GROUP BY item_code""", p)}
        piezas = {c: flt(x) for c, x in frappe.db.sql(
            f"""SELECT i.name, IFNULL(u.custom_piezas_fisicas, 0) FROM `tabItem` i
                LEFT JOIN `tabUOM` u ON u.name = i.stock_uom WHERE i.name IN ({in_c})""", p)} \
            if frappe.get_meta("UOM").has_field("custom_piezas_fisicas") else {}
    tot = defaultdict(float)
    for r in res["rows"]:
        c = r["item_code"]
        if vista == "bodega" and r.get("warehouse") != wh:
            continue
        sis = round(sistema.get(c, 0.0), 6)
        if c in conteo:
            cnt, estado = conteo[c], "contado"
        elif solo_dif and abs(sis) > EPS:
            cnt, estado = sis, "no_reportado"
        elif abs(sis) > EPS:
            cnt, estado = None, "sin_conteo"
        else:
            continue
        dif = (cnt - sis) if cnt is not None else None
        pz = piezas.get(c) or 1
        r.update({"k_sistema": sis, "k_conteo": cnt, "k_diferencia": dif,
                  "k_piezas": dif * pz if dif is not None else None, "k_estado": estado})
        tot[estado] += 1
        if dif is not None and dif < -EPS:
            tot["faltante"] += dif; tot["faltante_piezas"] += dif * pz; tot["cod_faltante"] += 1
        elif dif is not None and dif > EPS:
            tot["sobrante"] += dif; tot["sobrante_piezas"] += dif * pz; tot["cod_sobrante"] += 1
        if cnt is not None:
            tot["sistema"] += sis; tot["conteo"] += cnt
    res["conteo"] = {
        "nombre": info.get("nombre") or "", "nota": info.get("nota") or "", "warehouse": wh, "fecha": str(fecha),
        "solo_diferencias": solo_dif, "en_conteo_total": len(conteo),
        "en_conteo_nuevos": len([c for c in conteo if c in codigos]),
        **{k: round(v, 6) for k, v in tot.items()},
    }


def _por_mes(nacidos: dict) -> list:
    meses = defaultdict(int)
    for n in nacidos.values():
        meses[str(n.posting_date)[:7]] += 1
    return sorted(meses.items())
