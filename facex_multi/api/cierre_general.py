# -*- coding: utf-8 -*-
"""Cierre Diario General (informe gerencial).

Consolida, por Tienda/Vendedor (= usuario que factura), lo que el Cierre Diario
calcula usuario por usuario. Se arma SIEMPRE con compute_snapshot en vivo, así
que funciona aunque el usuario todavía no haya presentado su cierre; el informe
avisa qué tiendas/días están en tiempo real. Los egresos (Gastos) sí salen del
documento de Cierre Diario, que es donde se anotan.

Tabla 1 — VENTAS DEL DÍA (venta, créditos y mercadería COD SIN flete ni recargo)
          + anexo «Pagos» (transferencia/depósito, efectivo, cheques/TC, gastos,
          líquido por recibir, transferencia + fletes previo depósito).
Tabla 2 — LIQUIDACIÓN DE CXC (cobros del día de facturas de días anteriores:
          clientes al crédito y clientes COD conciliados con la liquidación).
Tabla 3 — COBROS DE FLETES (previo depósito y COD por liquidación).

Fletes «previo depósito»: flete de las facturas pagadas completas el mismo día
de la venta, en la parte que se pagó por transferencia/depósito. Se resta de la
columna Transferencia/Depósito y se suma en la última columna, de modo que
«Transferencia/Depósito + fletes previo depósito» = lo realmente depositado.

Filtro por Serie de Factura (opcional, varias): solo cuentan las facturas,
cobros de cartera y devoluciones de esas series (compute_snapshot por serie,
sumado). Los gastos salen solo de los cierres presentados por esas series; los
de un cierre «Todas las series» no se reparten. Con o sin filtro, cada renglón
del detalle (ojo, Excel/PDF) lleva la serie de su factura y cada tienda trae su
resumen `por_serie`.

Se muestra dentro de la page del Cierre Diario (botón «Ir a Cierre Diario General»).
Permiso: reporte_cierre_general (deny-by-default). Como Ventas por Vendedor, NO
aplica el Alcance en Ventas: el permiso mismo implica ver a todas las tiendas.
"""
from __future__ import annotations

from collections import OrderedDict

import frappe
from frappe.utils import add_days, cint, flt, getdate, today

from facex_multi.api import cierre as _c

MAX_DIAS = 62
OTROS = "__otros__"
MAX_PARES = 600
EPS = 0.004


def _parse_multi(value) -> list:
    if isinstance(value, str):
        value = frappe.parse_json(value) if value.startswith("[") else ([value] if value else [])
    return [v for v in (value or []) if v]


def _estado_dia(cs: dict, series: set) -> str:
    """«cerrado» / «abierto» (hay cierre sin cerrar) / «sin_cierre»."""
    if not cs:
        return "sin_cierre"
    if _c._modo_dia(cs) == "todas":
        return "cerrado" if cs[_c.SERIE_TODAS]["estado"] == "Cerrado" else "abierto"
    need = series or set(cs.keys())
    return "cerrado" if all((cs.get(s) or {}).get("estado") == "Cerrado" for s in need) else "abierto"


def _pares(company, start, end, usuarios, filtro_series=None) -> tuple:
    """({(fecha, usuario)} con actividad en el rango, series que requieren cierre
    por par, pares con venta). Un cobro de cartera (CxC) también obliga a cierre.
    Con `filtro_series` solo cuenta la actividad de esas series."""
    corte_cond, corte_vals = _c._corte_si(company)
    user_cond = "AND si.owner IN %(usuarios)s" if usuarios else ""
    if filtro_series:
        user_cond += " AND si.naming_series IN %(fseries)s"
    base = {"company": company, "start": start, "end": end, "ce": _c.CONTRA_ENTREGA,
            "usuarios": tuple(usuarios or ()), "fseries": tuple(filtro_series or ()), **corte_vals}
    series = {}   # series que necesitan cierre (con venta o con cobros de cartera)
    calc = {}     # series con cualquier actividad del par (las que se calculan por serie)
    venta_series = {}  # usuario -> series en las que emitió facturas en el rango
    ventas = set()  # (fecha, usuario) con al menos una factura emitida
    pares = set()
    for r in frappe.db.sql(
        f"""
        SELECT DISTINCT si.owner, si.posting_date, si.naming_series
        FROM `tabSales Invoice` si
        WHERE si.company = %(company)s AND {_c._vigente_sql("si", "si.posting_date")}
          AND si.posting_date BETWEEN %(start)s AND %(end)s
          AND {corte_cond} {user_cond}
        """, base, as_dict=True,
    ):
        key = (getdate(r.posting_date), r.owner)
        pares.add(key)
        ventas.add(key)
        venta_series.setdefault(r.owner, set()).add(_c._norm_serie(r.naming_series))
        series.setdefault(key, set()).add(_c._norm_serie(r.naming_series))
        calc.setdefault(key, set()).add(_c._norm_serie(r.naming_series))
    if frappe.db.table_exists("eFast Invoice Payment"):
        for r in frappe.db.sql(
            f"""
            SELECT DISTINCT si.owner, p.payment_date, si.naming_series
            FROM `tabeFast Invoice Payment` p
            JOIN `tabSales Invoice` si ON si.name = p.parent
            WHERE si.company = %(company)s AND {_c._vigente_sql("si", "p.payment_date")}
              AND p.parenttype = 'Sales Invoice' AND p.payment_method != %(ce)s
              AND p.payment_date BETWEEN %(start)s AND %(end)s
              AND si.posting_date < p.payment_date
              AND {corte_cond} {user_cond}
            """, base, as_dict=True,
        ):
            key = (getdate(r.payment_date), r.owner)
            pares.add(key)
            series.setdefault(key, set()).add(_c._norm_serie(r.naming_series))
            calc.setdefault(key, set()).add(_c._norm_serie(r.naming_series))
    # Devoluciones: la factura de otro día anulada hoy obliga a cerrar el día de
    # su creador (ver cierre «Anulación»). No cambia las cifras de venta.
    fa, por = _c._anul_cols("si")
    for r in frappe.db.sql(
        f"""
        SELECT DISTINCT {por} AS usuario, {fa} AS fecha, si.naming_series
        FROM `tabSales Invoice` si
        WHERE si.company = %(company)s AND si.docstatus = 2
          AND {fa} BETWEEN %(start)s AND %(end)s AND si.posting_date < {fa}
          AND {corte_cond} {f"AND {por} IN %(usuarios)s" if usuarios else ""}
          {"AND si.naming_series IN %(fseries)s" if filtro_series else ""}
        """, base, as_dict=True,
    ):
        if not r.usuario:
            continue
        key = (getdate(r.fecha), r.usuario)
        pares.add(key)
        calc.setdefault(key, set()).add(_c._norm_serie(r.naming_series))
        if getdate(r.fecha) >= getdate(_c.ANULACION_DESDE):
            series.setdefault(key, set()).add(_c._norm_serie(r.naming_series))
    # Cierres con egresos aunque ese día no haya movimiento (con filtro, solo
    # los cierres presentados por esas series).
    for r in frappe.db.sql(
        f"""
        SELECT DISTINCT usuario, fecha, {_c._serie_sql("serie")} AS serie FROM `tabFacEx Cierre Diario`
        WHERE company = %(company)s AND fecha BETWEEN %(start)s AND %(end)s
        """ + ("AND usuario IN %(usuarios)s" if usuarios else "")
        + (f" AND {_c._serie_sql('serie')} IN %(fseries)s" if filtro_series else ""), base, as_dict=True,
    ):
        key = (getdate(r.fecha), r.usuario)
        pares.add(key)
        if r.serie != _c.SERIE_TODAS:
            calc.setdefault(key, set()).add(r.serie)
    return pares, series, ventas, calc, venta_series


def _blank(usuario, nombre) -> dict:
    return {
        "usuario": usuario, "nombre": nombre, "dias": 0, "dias_sin_cierre": [],
        "venta": 0.0, "creditos": 0.0, "cod": 0.0, "ofertas": 0.0, "total": 0.0,
        "transfer": 0.0, "efectivo": 0.0, "cheque_tc": 0.0, "gastos": 0.0,
        "liquido": 0.0, "transfer_fletes": 0.0,
        "cxc_credito": 0.0, "cxc_cod": 0.0, "cxc_total": 0.0,
        "fletes_pd_cant": 0, "fletes_pd_q": 0.0, "fletes_liq_cant": 0, "fletes_liq_q": 0.0,
        "fletes_total_cant": 0, "fletes_total_q": 0.0,
        "dev_cant": 0, "dev_contado": 0.0, "dev_credito": 0.0, "dev_cod": 0.0, "dev_total": 0.0,
        "detalle": {"facturas": [], "recuperaciones": [], "fletes": [], "devoluciones": []},
    }


_SUMAS = (
    "venta", "creditos", "cod", "ofertas", "total", "transfer", "efectivo", "cheque_tc", "gastos",
    "liquido", "transfer_fletes", "cxc_credito", "cxc_cod", "cxc_total",
    "fletes_pd_cant", "fletes_pd_q", "fletes_liq_cant", "fletes_liq_q",
    "fletes_total_cant", "fletes_total_q",
    "dev_cant", "dev_contado", "dev_credito", "dev_cod", "dev_total",
)


def _serie_de_facturas(nombres) -> dict:
    """{factura: naming_series} en una sola consulta."""
    nombres = list({n for n in nombres if n})
    if not nombres:
        return {}
    return dict(frappe.db.sql(
        "SELECT name, naming_series FROM `tabSales Invoice` WHERE name IN %(n)s", {"n": tuple(nombres)}))


def _merge_snaps(snaps: list) -> dict:
    """Suma los snapshots de varias series del mismo día/usuario (solo lo que
    usa _acumular)."""
    if len(snaps) == 1:
        return snaps[0]
    out = {"facturas": [], "devoluciones": [], "abonos_detalle": []}
    for k in ("cobro_transferencia", "cobro_efectivo", "cobro_cheque", "cobro_tarjeta"):
        out[k] = sum(flt(s.get(k)) for s in snaps)
    for s in snaps:
        for k in ("facturas", "devoluciones", "abonos_detalle"):
            out[k].extend(s.get(k) or [])
    return out


def _etiquetar_series(company: str, rows: list) -> None:
    """Pone serie/serie_label en cada renglón del detalle y arma `por_serie`
    (resumen de la tienda por serie: facturas, venta, créditos, COD, CxC,
    fletes y devoluciones)."""
    nombres = [x["factura"] for f in rows for lst in f["detalle"].values() for x in lst]
    serie_de = _serie_de_facturas(nombres)
    labels = {}

    def lab(serie):
        if serie not in labels:
            labels[serie] = _c._serie_label(serie, company) if serie else "(sin serie)"
        return labels[serie]

    for f in rows:
        res = OrderedDict()

        def acc(serie):
            return res.setdefault(serie, {
                "serie": serie, "label": lab(serie), "facturas": 0, "venta": 0.0, "creditos": 0.0,
                "cod": 0.0, "ofertas": 0.0, "cxc": 0.0, "fletes": 0.0, "devoluciones": 0.0})

        for lst in f["detalle"].values():
            for x in lst:
                x["serie"] = serie_de.get(x["factura"]) or ""
                x["serie_label"] = lab(x["serie"])
        for x in f["detalle"]["facturas"]:
            a = acc(x["serie"])
            a["facturas"] += 1
            a["venta"] += flt(x["venta"])
            a["creditos"] += flt(x["credito"])
            a["cod"] += flt(x["cod"])
            a["ofertas"] += flt(x["oferta"])
        for x in f["detalle"]["recuperaciones"]:
            acc(x["serie"])["cxc"] += flt(x["neto"])
        for x in f["detalle"]["fletes"]:
            acc(x["serie"])["fletes"] += flt(x["monto"])
        for x in f["detalle"]["devoluciones"]:
            acc(x["serie"])["devoluciones"] += flt(x["mercaderia"])
        for a in res.values():
            for k in ("venta", "creditos", "cod", "ofertas", "cxc", "fletes", "devoluciones"):
                a[k] = round(a[k], 2)
        # Solo las series en las que la tienda vendió; si es una sola no se
        # distingue (multi_serie = 0) y la pantalla no muestra la serie.
        f["por_serie"] = sorted((a for a in res.values() if a["facturas"]), key=lambda a: a["label"])
        f["multi_serie"] = int(len(f["por_serie"]) > 1)
        for lst in f["detalle"].values():
            lst.sort(key=lambda x: (x["fecha"], x["serie_label"], x["factura"]))


@frappe.whitelist()
def get_series_cierre_general(company: str = None) -> list:
    """Series de Factura con facturas en la compañía (para el filtro)."""
    from facex_multi.api.permissions import get_facex_permissions_for_company

    company = _c.get_effective_company(company)
    _c._assert_module_access(company)
    if not get_facex_permissions_for_company(company).get("reporte_cierre_general"):
        frappe.throw("No tiene permiso para ver el Cierre Diario General.", frappe.PermissionError)
    rows = frappe.db.sql(
        """
        SELECT naming_series, COUNT(*) AS n, MAX(posting_date) AS ultima FROM `tabSales Invoice`
        WHERE company = %(c)s AND docstatus IN (1, 2) AND IFNULL(naming_series, '') != ''
        GROUP BY naming_series
        """, {"c": company}, as_dict=True)
    out = [{"serie": r.naming_series, "label": _c._serie_label(r.naming_series, company),
            "facturas": r.n, "ultima": str(r.ultima or "")} for r in rows]
    # Las que se usan hoy en día arriba; las que ya no, al final.
    return sorted(out, key=lambda x: (x["ultima"] < str(add_days(today(), -60)), x["label"]))


@frappe.whitelist()
def get_cierre_general(start_date: str = None, end_date: str = None,
                       usuarios=None, company: str = None, series=None) -> dict:
    from facex_multi.api.corte import get_corte_fecha
    from facex_multi.api.permissions import get_facex_permissions_for_company

    company = _c.get_effective_company(company)
    _c._assert_module_access(company)
    # Permiso propio, deny-by-default (System Manager siempre lo tiene). El informe
    # vive dentro del Cierre Diario, no en Reportes, así que no depende de los
    # checks reporte_* de la puerta de Reportes.
    if not get_facex_permissions_for_company(company).get("reporte_cierre_general"):
        frappe.throw("No tiene permiso para ver el Cierre Diario General.", frappe.PermissionError)

    start = getdate(start_date or today())
    end = min(getdate(end_date or start), getdate(today()))
    if end < start:
        start, end = end, start
    if (end - start).days + 1 > MAX_DIAS:
        frappe.throw(f"El rango máximo es de {MAX_DIAS} días. Reduzca las fechas.")
    corte = get_corte_fecha(company)
    if corte and start < corte:
        start = corte
    if end < start:
        return _vacio(company, start, end)

    usuarios = _parse_multi(usuarios)
    filtro_series = [_c._norm_serie(s) for s in _parse_multi(series)]
    filtro_series = [s for s in filtro_series if s != _c.SERIE_TODAS]
    pares, series, ventas, calc, venta_series = _pares(company, start, end, usuarios, filtro_series)
    # Usuarios que vendieron en más de una serie: llevan un sub-renglón por serie.
    multi = {u for u, ss in venta_series.items() if len(ss) > 1}
    if len(pares) > MAX_PARES:
        frappe.throw("Demasiados días/tiendas para calcular de una vez. Reduzca el rango o filtre por usuario.")

    cierres = _c._cierres_por_dia(company, {"fecha": ["between", [start, end]]})
    egresos = {}
    egresos_s = {}  # (fecha, usuario, serie del cierre) -> egresos
    for r in frappe.db.sql(
        f"""
        SELECT usuario, fecha, {_c._serie_sql("serie")} AS serie, SUM(total_egresos) AS e
        FROM `tabFacEx Cierre Diario`
        WHERE company = %(c)s AND fecha BETWEEN %(s)s AND %(e)s
        """ + (f" AND {_c._serie_sql('serie')} IN %(fs)s" if filtro_series else "") + """
        GROUP BY usuario, fecha, 3
        """, {"c": company, "s": start, "e": end, "fs": tuple(filtro_series)}, as_dict=True,
    ):
        key = (getdate(r.fecha), r.usuario)
        egresos[key] = egresos.get(key, 0.0) + flt(r.e)
        egresos_s[key + (r.serie,)] = flt(r.e)

    nombres = {
        u.name: u.full_name or u.name for u in frappe.get_all(
            "User", filters={"name": ["in", list({u for _f, u in pares}) or [""]]},
            fields=["name", "full_name"])
    }

    filas = OrderedDict()
    for fecha, usuario in sorted(pares, key=lambda x: (nombres.get(x[1], x[1]).lower(), x[0])):
        fila = filas.setdefault(usuario, _blank(usuario, nombres.get(usuario, usuario)))
        snaps = OrderedDict()
        if filtro_series or usuario in multi:
            for s in sorted(calc.get((fecha, usuario)) or []):
                snaps[s] = _c.compute_snapshot(company, fecha, usuario, s)
            snap = _merge_snaps(list(snaps.values())) if snaps else {}
        else:
            snap = _c.compute_snapshot(company, fecha, usuario, _c.SERIE_TODAS)
        _acumular(fila, snap, fecha, egresos.get((fecha, usuario), 0.0))
        if usuario in multi:
            # Sub-renglón por serie con venta. Lo que no se puede asignar a una de
            # ellas (cobros de una serie sin venta en el rango, gastos de un cierre
            # «Todas las series») va a «Otros» para que los sub-renglones sumen el total.
            subs = fila.setdefault("_subs", {})
            for s, sn in snaps.items():
                k = s if s in venta_series[usuario] else OTROS
                sub = subs.setdefault(k, _blank(usuario, k))
                _acumular(sub, sn, fecha, egresos_s.get((fecha, usuario, s), 0.0))
            g_todas = egresos_s.get((fecha, usuario, _c.SERIE_TODAS), 0.0)
            if g_todas:
                _acumular(subs.setdefault(OTROS, _blank(usuario, OTROS)), {}, fecha, g_todas)
        # «Aún sin cierre» y «EN VIVO» aplican a días con venta (al menos una
        # factura emitida) o con cobros de CxC: ambos obligan a cerrar el día.
        if series.get((fecha, usuario)) and _estado_dia(
                cierres.get((str(fecha), usuario)) or {}, series[(fecha, usuario)]) != "cerrado":
            fila["dias_sin_cierre"].append(str(fecha))

    # Días sin venta por usuario (los que aparecen en el informe y los que se
    # eligieron en el filtro aunque no tengan movimiento).
    fechas = [add_days(start, i) for i in range((end - start).days + 1)]
    con_venta = ventas
    for u in usuarios:
        filas.setdefault(u, _blank(u, nombres.get(u) or frappe.db.get_value("User", u, "full_name") or u))
    sin_venta = []
    for usuario, f in filas.items():
        # Sábado y domingo no se reportan como «sin venta» (si hubo venta, el día
        # igual aparece en las tablas).
        dias = [str(d) for d in fechas if d.weekday() < 5 and (d, usuario) not in con_venta]
        f["dias_sin_venta"] = dias
        if dias:
            sin_venta.append({"usuario": usuario, "nombre": f["nombre"], "fechas": dias})

    rows = [f for f in filas.values() if f["dias"]]
    _etiquetar_series(company, rows)
    for f in rows:
        subs = f.pop("_subs", None) or {}
        f["sub"] = []
        for k in sorted(subs, key=lambda k: (k == OTROS, _c._serie_label(k, company))):
            sub = subs[k]
            sub.pop("detalle", None)
            _redondear(sub)
            sub["serie"] = "" if k == OTROS else k
            if k == OTROS:
                solo_gastos = all(abs(sub[x]) <= EPS for x in _SUMAS if x not in ("gastos", "liquido"))
                sub["nombre"] = ("Gastos de cierres «Todas las series»" if solo_gastos
                                 else "Otros (cobros de otras series / gastos sin serie)")
            else:
                sub["nombre"] = _c._serie_label(k, company)
            if k != OTROS or any(abs(sub[x]) > EPS for x in _SUMAS):
                f["sub"].append(sub)
    # Quién anuló cada devolución, con nombre.
    quienes = {d["anulado_por"] for f in rows for d in f["detalle"]["devoluciones"] if d["anulado_por"]}
    quien_nombre = {u.name: u.full_name or u.name for u in frappe.get_all(
        "User", filters={"name": ["in", list(quienes) or [""]]}, fields=["name", "full_name"])}
    for f in rows:
        f["detalle"]["devoluciones"].sort(key=lambda d: (d["fecha"], d["factura"]))
        for d in f["detalle"]["devoluciones"]:
            d["anulado_por_nombre"] = quien_nombre.get(d["anulado_por"]) or d["anulado_por"]
    tot = _blank("", "TOTAL")
    for f in rows:
        for k in _SUMAS:
            tot[k] += f[k]
        f["en_vivo"] = 1 if f["dias_sin_cierre"] else 0
        f["dias_sin_cierre"].sort()
        _redondear(f)
    _redondear(tot)
    tot.pop("detalle", None)

    return {
        "company": company,
        "start_date": str(start), "end_date": str(end),
        "es_rango": int(start != end),
        "rows": rows,
        "totales": tot,
        "mostrar_cheque_tc": int(any(abs(f["cheque_tc"]) > EPS for f in rows)),
        "sin_cierre": [
            {"usuario": f["usuario"], "nombre": f["nombre"], "fechas": f["dias_sin_cierre"]}
            for f in rows if f["dias_sin_cierre"]
        ],
        "sin_venta": sin_venta,
        "hay_devoluciones": int(any(f["dev_cant"] for f in rows)),
        "series": filtro_series,
        "series_labels": [_c._serie_label(s, company) for s in filtro_series],
        "hoy": today(),
    }


def _vacio(company, start, end) -> dict:
    tot = _blank("", "TOTAL")
    tot.pop("detalle")
    return {"company": company, "start_date": str(start), "end_date": str(end),
            "es_rango": int(start != end), "rows": [], "totales": tot,
            "mostrar_cheque_tc": 0, "sin_cierre": [], "sin_venta": [], "series": [],
            "series_labels": [], "hoy": today()}


def _redondear(f: dict) -> None:
    for k in _SUMAS:
        f[k] = round(f[k], 2) if not k.endswith("_cant") else int(f[k])


def _acumular(fila: dict, snap: dict, fecha, gastos: float) -> None:
    fila["dias"] += 1
    f_str = str(fecha)
    flete_pd_total = 0.0
    for f in snap.get("facturas") or []:
        gt = flt(f.get("grand_total"))
        cargos = abs(flt(f.get("flete")) + flt(f.get("recargo")))
        cargos = min(cargos, abs(gt))
        if gt < 0:
            cargos = -cargos
        ratio = (cargos / gt) if gt else 0.0
        venta = gt - cargos
        cred = flt(f.get("credito")) * (1 - ratio) if f.get("clasificacion") == "credito" else 0.0
        cod = flt(f.get("contra_entrega")) * (1 - ratio) if f.get("clasificacion") == "contra_entrega" else 0.0
        # Ofertas (líneas «OFERTA» del Cierre Diario): columna propia que se resta
        # de la venta como créditos y COD. Para no restar dos veces, el crédito y
        # el COD de la factura quedan solo con su parte que no es oferta.
        oferta = flt(f.get("oferta"))
        oferta = min(oferta, venta) if venta >= 0 else max(oferta, venta)
        if abs(venta) > EPS and abs(oferta) > EPS:
            resto = (venta - oferta) / venta
            cred *= resto
            cod *= resto
        else:
            oferta = 0.0

        flete_pd = 0.0
        pagado_dia = flt(f.get("pagado_dia"))
        if (flt(f.get("flete")) > EPS and gt > 0 and f.get("clasificacion") != "contra_entrega"
                and pagado_dia >= gt - 0.01 and pagado_dia > EPS):
            flete_pd = flt(f.get("flete")) * flt(f.get("transfer_dia")) / pagado_dia
        if flete_pd > EPS:
            flete_pd_total += flete_pd
            fila["fletes_pd_cant"] += 1
            fila["detalle"]["fletes"].append({
                "tipo": "PD", "fecha": f_str, "factura": f["sales_invoice"],
                "cliente": f.get("customer_name"), "monto": round(flete_pd, 2), "guia": "",
            })
        fila["venta"] += venta
        fila["creditos"] += cred
        fila["cod"] += cod
        fila["ofertas"] += oferta
        fila["detalle"]["facturas"].append({
            "fecha": f_str, "factura": f["sales_invoice"], "cliente": f.get("customer_name"),
            "total": round(gt, 2), "cargos": round(cargos, 2), "venta": round(venta, 2),
            "clasificacion": f.get("clasificacion"), "credito": round(cred, 2), "cod": round(cod, 2),
            "oferta": round(oferta, 2),
            "formas_pago": f.get("formas_pago"), "devolucion": cint(f.get("es_devolucion")),
        })

    # Devoluciones: facturas de otro día de este usuario anuladas este día. Solo
    # informativo (tabla 4): no cambian venta, créditos ni COD de las tablas 1-3.
    clase_dev = {"contado": "dev_contado", "credito": "dev_credito", "contra_entrega": "dev_cod"}
    for d in snap.get("devoluciones") or []:
        merc = flt(d.get("mercaderia"))
        fila["dev_cant"] += 1
        fila["dev_total"] += merc
        fila[clase_dev.get(d.get("clasificacion"), "dev_contado")] += merc
        fila["detalle"]["devoluciones"].append({
            "fecha": f_str, "factura": d["sales_invoice"], "cliente": d.get("customer_name"),
            "emision": d.get("posting_date"), "clasificacion": d.get("clasificacion"),
            "total": round(flt(d.get("grand_total")), 2),
            "cargos": round(flt(d.get("flete")) + flt(d.get("recargo")), 2),
            "mercaderia": round(merc, 2), "anulado_por": d.get("anulado_por") or "",
        })

    fila["fletes_pd_q"] += flete_pd_total
    transfer_real = flt(snap.get("cobro_transferencia"))
    fila["transfer"] += max(transfer_real - flete_pd_total, 0.0)
    fila["transfer_fletes"] += transfer_real
    fila["efectivo"] += flt(snap.get("cobro_efectivo"))
    fila["cheque_tc"] += flt(snap.get("cobro_cheque")) + flt(snap.get("cobro_tarjeta"))
    fila["gastos"] += gastos
    # Líquido por recibir = efectivo del día − gastos (el efectivo incluye también
    # lo cobrado de cartera anterior, igual que el depósito del Cierre Diario).
    fila["liquido"] += flt(snap.get("cobro_efectivo")) - gastos

    guias_liq = set()
    for r in snap.get("abonos_detalle") or []:
        tipo = r.get("tipo")
        if tipo not in ("credito", "cod"):
            continue
        amt = flt(r.get("amount"))
        flete = flt(r.get("flete_cobrado"))
        recargo = flt(r.get("recargo_cobrado"))
        neto = amt - flete - recargo
        if tipo == "credito":
            fila["cxc_credito"] += neto
        else:
            fila["cxc_cod"] += neto
            if flete > EPS:
                fila["fletes_liq_q"] += flete
                guias_liq.add(r["sales_invoice"])
                fila["detalle"]["fletes"].append({
                    "tipo": "LIQ", "fecha": f_str, "factura": r["sales_invoice"],
                    "cliente": r.get("customer_name"), "monto": round(flete, 2),
                    "guia": r.get("reference") or "",
                })
        fila["detalle"]["recuperaciones"].append({
            "fecha": f_str, "factura": r["sales_invoice"], "cliente": r.get("customer_name"),
            "tipo": tipo, "forma": r.get("forma"), "cobrado": round(amt, 2),
            "cargos": round(flete + recargo, 2), "neto": round(neto, 2),
            "emision": r.get("posting_date"), "guia": r.get("reference") or "",
        })
    fila["fletes_liq_cant"] += len(guias_liq)

    fila["total"] = fila["venta"] - fila["creditos"] - fila["cod"] - fila["ofertas"]
    fila["cxc_total"] = fila["cxc_credito"] + fila["cxc_cod"]
    fila["fletes_total_cant"] = fila["fletes_pd_cant"] + fila["fletes_liq_cant"]
    fila["fletes_total_q"] = fila["fletes_pd_q"] + fila["fletes_liq_q"]


# ---------------------------------------------------------------------------
# Exportación (Excel / PDF) — mismas cifras y mismo permiso que el informe.
# ---------------------------------------------------------------------------

def _tablas(data: dict) -> list:
    """[(título, encabezados, filas, columnas_de_texto, con_total)] de las tablas
    (la 4, de devoluciones, solo si hay)."""
    rows = []
    for r in data.get("rows") or []:
        rows.append(r)
        rows.extend(dict(x, nombre="    ↳ " + x["nombre"]) for x in r.get("sub") or [])
    rows.append(dict(data.get("totales") or {}, nombre="TOTAL"))
    cheque = bool(data.get("mostrar_cheque_tc"))
    h1 = ["Tienda / Vendedor", "Venta del día", "Créditos", "Mercadería COD", "Ofertas", "Total",
          "Transfer / Depo", "Efectivo"] + (["Cheques / TC"] if cheque else []) + \
         ["Gastos", "Líquido x Recibir", "Transfer/Depo + Fletes previo depo"]
    r1 = [[r["nombre"], r["venta"], r["creditos"], r["cod"], r["ofertas"], r["total"], r["transfer"], r["efectivo"]]
          + ([r["cheque_tc"]] if cheque else [])
          + [r["gastos"], r["liquido"], r["transfer_fletes"]] for r in rows]
    h2 = ["Tienda / Vendedor", "Clientes al Crédito", "Clientes COD x Liquidaciones", "Total"]
    r2 = [[r["nombre"], r["cxc_credito"], r["cxc_cod"], r["cxc_total"]] for r in rows]
    h3 = ["Tienda / Vendedor", "Cant. PD", "Fletes Previo Depo Q", "Cant. Liq",
          "Fletes COD x Liquidación Q", "Total Cant.", "Total Q"]
    r3 = [[r["nombre"], r["fletes_pd_cant"], r["fletes_pd_q"], r["fletes_liq_cant"],
           r["fletes_liq_q"], r["fletes_total_cant"], r["fletes_total_q"]] for r in rows]
    out = [
        ("VENTAS DEL DÍA (sin flete ni recargo) · ANEXO PAGOS", h1, r1, {0}, True),
        ("LIQUIDACIÓN DE CXC", h2, r2, {0}, True),
        ("COBROS DE FLETES DEL DÍA", h3, r3, {0}, True),
    ]
    if data.get("hay_devoluciones"):
        con = [r for r in rows if r.get("dev_cant") or r.get("nombre") == "TOTAL"]
        h4 = ["Tienda / Vendedor", "Cant. facturas", "Contado", "Crédito", "Contra Entrega", "Total mercadería"]
        r4 = [[r["nombre"], r["dev_cant"], r["dev_contado"], r["dev_credito"], r["dev_cod"], r["dev_total"]] for r in con]
        out.append(("DEVOLUCIONES (solo mercadería, anuladas en el período)", h4, r4, {0}, True))
        h5 = ["Tienda / Vendedor", "Serie", "Anulada el", "Factura", "Cliente", "Emitida", "Condición", "Total factura",
              "Flete / Recargo", "Mercadería", "Anulada por"]
        cond = {"contado": "Contado", "credito": "Crédito", "contra_entrega": "Contra Entrega"}
        r5 = [[r["nombre"], d.get("serie_label") or "", d["fecha"], d["factura"], d["cliente"] or "", d["emision"],
               cond.get(d["clasificacion"], ""), d["total"], d["cargos"], d["mercaderia"], d.get("anulado_por_nombre") or ""]
              for r in data.get("rows") or [] for d in r["detalle"]["devoluciones"]]
        out.append(("DEVOLUCIONES · DETALLE", h5, r5, {0, 1, 2, 3, 4, 5, 6, 10}, False))
    # Resumen por serie de cada tienda (siempre).
    h6 = ["Tienda / Vendedor", "Serie", "Cant. facturas", "Venta del día", "Créditos", "Mercadería COD",
          "Ofertas", "CxC cobrado", "Fletes", "Devoluciones"]
    r6 = [[r["nombre"], s["label"], s["facturas"], s["venta"], s["creditos"], s["cod"], s["ofertas"], s["cxc"], s["fletes"],
           s["devoluciones"]] for r in data.get("rows") or [] if r.get("multi_serie")
          for s in r.get("por_serie") or []]
    if r6:
        out.append(("RESUMEN POR SERIE DE FACTURA", h6, r6, {0, 1}, False))
    # Detalle de facturas con su serie (siempre).
    h7 = ["Tienda / Vendedor", "Serie", "Fecha", "Factura", "Cliente", "Condición", "Total factura",
          "Flete / Recargo", "Venta", "Crédito", "COD", "Oferta", "Formas de pago"]
    cond = {"contado": "Contado", "credito": "Crédito", "contra_entrega": "Contra Entrega"}
    r7 = [[r["nombre"], x.get("serie_label") or "", x["fecha"], x["factura"], x["cliente"] or "",
           cond.get(x["clasificacion"], ""), x["total"], x["cargos"], x["venta"], x["credito"], x["cod"],
           x.get("oferta") or 0, x.get("formas_pago") or ""] for r in data.get("rows") or [] for x in r["detalle"]["facturas"]]
    out.append(("DETALLE DE FACTURAS POR SERIE", h7, r7, {0, 1, 2, 3, 4, 5, 12}, False))
    return out


def _rango_txt(data: dict) -> str:
    a, b = getdate(data["start_date"]), getdate(data["end_date"])
    f = lambda d: d.strftime("%d/%m/%Y")  # noqa: E731
    txt = f"Del {f(a)} al {f(b)}" if a != b else f"Fecha: {f(a)}"
    if data.get("series_labels"):
        txt += " · Series: " + ", ".join(data["series_labels"])
    return txt


def _notas(data: dict) -> list:
    f = lambda d: getdate(d).strftime("%d/%m/%Y")  # noqa: E731
    out = []
    for titulo, key in (("Fechas aún sin cierre diario (datos en tiempo real)", "sin_cierre"),
                        ("Días sin venta para usuarios", "sin_venta")):
        items = [f"{x['nombre']}: {', '.join(f(d) for d in x['fechas'])}" for x in data.get(key) or []]
        out.append((titulo, items))
    return out


@frappe.whitelist()
def export_cierre_general(start_date: str = None, end_date: str = None, usuarios=None,
                          company: str = None, formato: str = "xlsx", series=None) -> None:
    data = get_cierre_general(start_date, end_date, usuarios, company, series)
    titulo = "Cierre Diario General"
    rango = _rango_txt(data)
    fname = f"cierre_general_{data['start_date']}_{data['end_date']}"
    tablas = _tablas(data)
    notas = _notas(data)

    if formato == "pdf":
        from frappe.utils.pdf import get_pdf
        esc = lambda v: frappe.utils.escape_html("" if v is None else str(v))  # noqa: E731
        Q = lambda v: f"Q {flt(v):,.2f}"  # noqa: E731
        blocks = ""
        # En el PDF va el resumen por serie; el detalle de facturas solo en Excel.
        for t, head, filas, txt, con_total in [x for x in tablas if not x[0].startswith("DETALLE DE FACTURAS")]:
            cnt_cols = {i for i, h in enumerate(head) if h.startswith("Cant.") or h == "Total Cant."}
            body = ""
            for k, row in enumerate(filas):
                last = con_total and k == len(filas) - 1
                tds = "".join(
                    f'<td class="{"" if i in txt else "num"}">{esc(c) if i in txt else (int(c) if i in cnt_cols else Q(c))}</td>'
                    for i, c in enumerate(row))
                body += f'<tr class="{"tot" if last else ""}">{tds}</tr>'
            blocks += (f'<div class="t">{esc(t)}</div><table><thead><tr>'
                       + "".join(f"<th>{esc(h)}</th>" for h in head) + f"</tr></thead><tbody>{body}</tbody></table>")
        notes_html = "".join(
            f'<div class="n"><b>{esc(t)}</b>: ' + (esc(" · ".join(items)) if items else "—") + "</div>"
            for t, items in notas)
        html = f"""
<div style="font-family:Helvetica,Arial,sans-serif;font-size:9px;color:#222;">
  <div style="border-bottom:2px solid #153375;padding-bottom:6px;margin-bottom:8px;">
    <div style="font-size:16px;font-weight:700;color:#153375;">{esc(titulo.upper())}</div>
    <div style="font-size:12px;font-weight:700;color:#1f6f54;">{esc(rango)}</div>
    <div style="font-size:9px;color:#666;">{esc(data["company"])} · Generado {esc(frappe.utils.now_datetime().strftime("%d/%m/%Y %H:%M"))}</div>
  </div>
  {notes_html}
  {blocks}
</div>
<style>
  .t {{ font-size:11px;font-weight:700;color:#153375;margin:12px 0 4px; }}
  .n {{ font-size:9px;margin:2px 0;color:#444; }}
  table {{ width:100%;border-collapse:collapse; }}
  th, td {{ border:1px solid #cdd5e0;padding:3px 5px;text-align:left; }}
  th {{ background:#eef2ff; }} td.num {{ text-align:right; }}
  tr.tot td {{ background:#eef2fb;font-weight:700; }}
</style>"""
        frappe.response["filename"] = f"{fname}.pdf"
        frappe.response["filecontent"] = get_pdf(html, options={"orientation": "Landscape"})
        frappe.response["type"] = "pdf"
        return

    from io import BytesIO
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter

    wb = Workbook()
    wb.remove(wb.active)
    hojas = {"VENTAS DEL DÍA": "Ventas del día", "LIQUIDACIÓN DE CXC": "Liquidación CXC",
             "COBROS DE FLETES": "Cobros de fletes", "DEVOLUCIONES (": "Devoluciones",
             "DEVOLUCIONES · DETALLE": "Devoluciones detalle", "RESUMEN POR SERIE": "Por serie",
             "DETALLE DE FACTURAS": "Facturas por serie"}
    for t, head, filas, txt, con_total in tablas:
        nombre = next(v for k, v in hojas.items() if t.startswith(k))
        ws = wb.create_sheet(nombre)
        ws.append([titulo.upper()])
        ws.append([rango + " · " + data["company"]])
        ws.append([t])
        ws.append([])
        ws.append(head)
        for c in ws[5]:
            c.font = Font(bold=True, color="FFFFFF")
            c.fill = PatternFill("solid", fgColor="153375")
            c.alignment = Alignment(wrap_text=True, horizontal="center", vertical="center")
        for row in filas:
            ws.append(row)
        for r_i in range(6, 6 + len(filas)):
            for c_i, h in enumerate(head, start=1):
                cell = ws.cell(row=r_i, column=c_i)
                if (c_i - 1) not in txt:
                    cell.number_format = "0" if (h.startswith("Cant.") or h == "Total Cant.") else '#,##0.00'
        if con_total:
            for cell in ws[5 + len(filas)]:
                cell.font = Font(bold=True)
                cell.fill = PatternFill("solid", fgColor="EEF2FB")
        ws["A1"].font = Font(bold=True, size=14, color="153375")
        ws["A2"].font = Font(bold=True, color="1F6F54")
        ws["A3"].font = Font(bold=True)
        ws.column_dimensions["A"].width = 30
        for i in range(2, len(head) + 1):
            ws.column_dimensions[get_column_letter(i)].width = 20
        ws.freeze_panes = "B6"
        if nombre == "Ventas del día":
            r = ws.max_row + 2
            for tit, items in notas:
                ws.cell(row=r, column=1, value=tit).font = Font(bold=True)
                r += 1
                for it in items or ["—"]:
                    ws.cell(row=r, column=1, value=it)
                    r += 1
                r += 1
    out = BytesIO()
    wb.save(out)
    frappe.response["filename"] = f"{fname}.xlsx"
    frappe.response["filecontent"] = out.getvalue()
    frappe.response["type"] = "binary"
