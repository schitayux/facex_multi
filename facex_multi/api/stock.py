"""
facex_multi.api.stock
----------------------
Interfaz para el módulo de Inventario del page FacEx.
Thin wrapper sobre Stock Entry / Warehouse / Batch / Serial No estándar de ERPNext.
NUNCA duplica lógica de valuación, GL ni de Stock Ledger — eso vive en ERPNext core.
"""
from __future__ import annotations

import frappe
from frappe.utils import today, cint, flt, get_first_day, get_last_day

from facex_multi.api.costs import get_item_costs, normalize_basis, resolve_cost
from facex_multi.api.invoice import get_effective_company, get_user_companies, get_warehouses
from facex_multi.api.item import _variantes_layout_teclado
from facex_multi.api.permissions import (
    get_facex_allowed_warehouses,
    get_facex_can_administer_transportistas,
    get_facex_can_edit_guias_transporte,
    get_facex_can_maintain_familias,
    get_facex_can_maintain_item_costs,
    get_facex_can_maintain_warehouses,
    get_facex_can_view_item_groups,
    get_facex_can_maintain_item_groups,
    get_facex_can_receive_traslados,
    get_facex_can_view_familias,
    get_facex_requires_item_familia,
    get_facex_can_upload_liquidaciones_transporte,
    get_facex_can_view_costs,
    get_facex_see_only_own_movements,
    get_facex_can_view_transporte_kpis,
    get_facex_can_view_transporte_menu,
    get_facex_can_view_transporte_reportes,
    get_facex_default_cost_basis,
    get_facex_default_warehouse,
    get_facex_inventory_permissions,
    get_facex_transito_warehouse,
    get_facex_permissions_for_company,
    movement_gate,
)
from facex_multi.api.si_carga import _get_establishments


def _resolve_letter_head(company: str) -> str:
    """Membrete (con logo) a usar al imprimir movimientos de inventario:
    el de la compañía si lo tiene, si no el marcado por defecto. "" si no hay."""
    if not company:
        return frappe.db.get_value("Letter Head", {"is_default": 1, "disabled": 0}, "name") or ""
    return (
        frappe.db.get_value("Company", company, "default_letter_head")
        or frappe.db.get_value("Letter Head", {"is_default": 1, "disabled": 0}, "name")
        or ""
    )


def get_warehouses_meta(company: str):
    """Almacenes de la compañía con su sucursal (bfel_establecimiento) asignada,
    si la hay — acotado a las bodegas habilitadas del usuario en FacEx Settings."""
    from facex_multi.api.permissions import get_facex_allowed_warehouses
    filters = {"company": company, "is_group": 0, "disabled": 0}
    allowed = get_facex_allowed_warehouses(company)
    if allowed is not None:
        filters["name"] = ["in", allowed]
    return frappe.get_all(
        "Warehouse",
        filters=filters,
        fields=["name", "bfel_establecimiento", "parent_warehouse"],
        order_by="name asc",
    )


def get_warehouse_groups(company: str):
    """Almacenes-grupo de la compañía (name, parent_warehouse) para armar el
    árbol de bodegas en los filtros. Solo nombres; no da acceso a nada."""
    return frappe.get_all(
        "Warehouse",
        filters={"company": company, "is_group": 1},
        fields=["name", "parent_warehouse"],
        order_by="name asc",
    )


def _assert_warehouse_allowed(warehouse: str, company: str = None):
    """frappe.throw si `warehouse` no está entre las bodegas habilitadas del
    usuario (FacEx Settings). Sin restricción → no hace nada."""
    if not warehouse:
        return
    from facex_multi.api.permissions import get_facex_allowed_warehouses
    company = company or get_effective_company()
    allowed = get_facex_allowed_warehouses(company)
    if allowed is not None and warehouse not in allowed:
        frappe.throw(
            f"No tiene permiso para ver la bodega '{warehouse}'.", frappe.PermissionError
        )


def _assert_warehouse_operacion(warehouse: str, company: str, operacion: str):
    """frappe.throw si `warehouse` no tiene marcada `operacion` en el grid de
    Bodegas Habilitadas del usuario. Sin restricción → no hace nada."""
    from facex_multi.api.permissions import warehouse_allows
    if not warehouse_allows(warehouse, company, operacion):
        frappe.throw(
            f"La bodega '{warehouse}' no está habilitada para {operacion} en su configuración.",
            frappe.PermissionError,
        )


def get_warehouses_for_establecimiento(company: str, establecimiento_id: str):
    """Nombres de almacén que pertenecen a esa sucursal. '' o None -> sin asignar."""
    meta = get_warehouses_meta(company)
    if not establecimiento_id:
        return [m.name for m in meta if not m.bfel_establecimiento]
    return [m.name for m in meta if m.bfel_establecimiento == establecimiento_id]


@frappe.whitelist()
def get_establishments_for_company(company: str = None):
    """Sucursales (BFEL Establecimientos) activas de la compañía."""
    company = get_effective_company(company)
    return _get_establishments(company)


# Entradas, Salidas y Transferencias comparten toda la lógica de construcción/
# validación de Stock Entry — solo cambian estos parámetros.
# `op_source`/`op_target` son la operación que cada extremo exige en el grid de
# Bodegas Habilitadas del usuario (checks por bodega de FacEx Settings).
_MOVEMENT_CONFIG = {
    "in": {
        "purpose": "Material Receipt",
        "naming_series": "ING-.ABBR.-.####",
        "perm_field": "puede_hacer_entradas",
        "op_target": "entrada",
    },
    "out": {
        "purpose": "Material Issue",
        "naming_series": "SAL-.ABBR.-.####",
        "perm_field": "puede_hacer_salidas",
        "op_source": "salida",
    },
    "transfer": {
        "purpose": "Material Transfer",
        "naming_series": "TRA-.ABBR.-.####",
        "perm_field": "puede_hacer_transferencias",
        "op_source": "transferencia",
        "op_target": "transferencia",
    },
    # Transformación: no pasa por _create_stock_movement (mezcla filas de salida de
    # componentes + una fila de entrada del padre con is_finished_item), pero comparte
    # esta tabla para el listado/detalle de movimientos (ver _list_stock_movements).
    # Consume componentes y produce el padre, así que exige ambas operaciones.
    "transform": {
        "purpose": "Manufacture",
        "naming_series": "TRF-.ABBR.-.####",
        "perm_field": "puede_hacer_transformaciones",
        "extra_filter": "AND se.bfel_transformacion = 1",
        "op_source": "salida",
        "op_target": "entrada",
    },
}


def _check_item_company(item_code: str, company: str):
    """Misma regla que save_draft() en invoice.py: un ítem con bfel_company
    fijo no puede usarse fuera de esa compañía."""
    item_company = frappe.db.get_value("Item", item_code, "bfel_company")
    if item_company and item_company != company:
        frappe.throw(f"El producto '{item_code}' pertenece a otra compañía y no puede utilizarse aquí.")


def _resolve_batch(item_code: str, batch_id: str, mode: str) -> str:
    """
    mode='in' (Entradas): auto-crea el Batch si no existe — el usuario
    solo escribe un código de lote, no administra el maestro de Batch.
    mode='out'/'transfer': el lote YA debe existir; no se inventa stock
    de un lote que nunca entró.
    """
    batch_id = (batch_id or "").strip()
    if not batch_id:
        frappe.throw("Debe indicar un número de lote para este producto.")
    if frappe.db.exists("Batch", batch_id):
        return batch_id
    if mode != "in":
        frappe.throw(f"El lote '{batch_id}' no existe para este producto.")
    doc = frappe.get_doc({
        "doctype": "Batch",
        "batch_id": batch_id,
        "item": item_code,
    })
    doc.insert(ignore_permissions=True)
    return doc.name


def _get_default_expense_account(item_code: str, company: str) -> str:
    """
    Resuelve la cuenta contable por defecto para la línea de un movimiento,
    en el mismo orden que usa ERPNext nativamente:
    1. Default del ítem para esta compañía (Item Default).
    2. Default del grupo de ítems para esta compañía (Item Group Default).
    3. Cuenta de Ajuste de Existencias de la compañía (Company.stock_adjustment_account).
    """
    if not item_code or not company:
        return ""

    account = frappe.db.get_value(
        "Item Default",
        {"parent": item_code, "parenttype": "Item", "company": company},
        "expense_account",
    )
    if account:
        return account

    item_group = frappe.db.get_value("Item", item_code, "item_group")
    if item_group:
        account = frappe.db.get_value(
            "Item Default",
            {"parent": item_group, "parenttype": "Item Group", "company": company},
            "expense_account",
        )
        if account:
            return account

    return frappe.db.get_value("Company", company, "stock_adjustment_account") or ""


@frappe.whitelist()
def get_default_expense_account(item_code: str, company: str = None):
    """Cuenta contable sugerida para un ítem, usada para prellenar la columna
    'Cuenta Contable' del grid al agregar la fila."""
    company = get_effective_company(company)
    return _get_default_expense_account(item_code, company)


@frappe.whitelist()
def search_items_for_stock(txt: str = None, company: str = None):
    """Busca ítems para el módulo de Inventario, incluyendo flags de lote/serie.

    Prueba también variantes del texto que compensan el típico error de layout
    de teclado de los lectores de código de barras/QR (guion '-' <-> comilla "'"),
    para que un código escaneado como "CT'M'D2" encuentre igual "CT-M-D2".
    """
    company = get_effective_company(company)
    txt = (txt or "").strip()
    variantes = _variantes_layout_teclado(txt) if txt else [""]

    params = {"company": company, "txt": txt}
    like_clauses = []
    for i, variante in enumerate(variantes):
        params[f"q{i}"] = f"%{variante}%"
        like_clauses.append(f"name LIKE %(q{i})s OR item_name LIKE %(q{i})s")

    return frappe.db.sql(
        f"""
        SELECT name, item_code, item_name, stock_uom, has_batch_no, has_serial_no
        FROM `tabItem`
        WHERE disabled = 0
          AND is_stock_item = 1
          AND (
              bfel_company = %(company)s
              OR ((bfel_company IS NULL OR bfel_company = '') AND IFNULL(bfel_company_null, 0) = 0)
          )
          AND (%(txt)s = '' OR ({" OR ".join(like_clauses)}))
        ORDER BY item_name ASC
        LIMIT 50
        """,
        params,
        as_dict=True,
    )


@frappe.whitelist()
def validate_items_bulk(item_codes: str, company: str = None):
    """
    Valida en bloque una lista de códigos de producto — usado por 'Pegar datos'
    (Ctrl+V / botón) para resolver de una sola vez qué filas pegadas corresponden
    a productos reales de esta compañía, sin una consulta por fila.
    Retorna dict {item_code: {item_name, stock_uom, has_batch_no, has_serial_no}}.
    """
    company = get_effective_company(company)
    codes = frappe.parse_json(item_codes) or []
    if not codes:
        return {}
    rows = frappe.db.sql(
        """
        SELECT name, item_name, stock_uom, has_batch_no, has_serial_no
        FROM `tabItem`
        WHERE disabled = 0
          AND is_stock_item = 1
          AND name IN %(codes)s
          AND (
              bfel_company = %(company)s
              OR ((bfel_company IS NULL OR bfel_company = '') AND IFNULL(bfel_company_null, 0) = 0)
          )
        """,
        {"codes": tuple(codes), "company": company},
        as_dict=True,
    )
    return {r.name: r for r in rows}


def _build_stock_entry_items(
    rows: list, company: str, mode: str, default_source: str = None, default_target: str = None,
    cost_basis: str = None,
) -> list:
    """
    mode: 'in' (solo t_warehouse) / 'out' (solo s_warehouse) / 'transfer' (ambos).
    Valida cada fila y arma el dict listo para doc.append('items', ...).
    El bloqueo de stock negativo (out/transfer) lo hace ERPNext de forma nativa
    (Stock Settings > Allow Negative Stock) — no se reimplementa aquí.

    En Entradas ('in') el costo se asigna automáticamente: se exige que el ítem
    tenga Costo Estándar FacEx (Item.custom_costo_estandar) — sin él la entrada se
    rechaza. El valor se toma de la base `cost_basis` (o la base por defecto del
    usuario); un usuario con `puede_ver_costos` puede sobrescribirlo por fila.
    """
    allowed_warehouses = get_facex_allowed_warehouses(company)
    basis = normalize_basis(cost_basis or get_facex_default_cost_basis(company))
    can_view_costs = get_facex_can_view_costs(company)

    cfg = _MOVEMENT_CONFIG[mode]
    allowed_por_extremo = {
        "s_warehouse": get_facex_allowed_warehouses(company, cfg["op_source"]) if cfg.get("op_source") else None,
        "t_warehouse": get_facex_allowed_warehouses(company, cfg["op_target"]) if cfg.get("op_target") else None,
    }

    def _check_warehouse_allowed(i, item_code, warehouse, extremo):
        if not warehouse:
            return
        if allowed_warehouses is not None and warehouse not in allowed_warehouses:
            frappe.throw(f"Fila {i} ({item_code}): no tiene permiso para utilizar la bodega '{warehouse}'.")
        permitidas = allowed_por_extremo[extremo]
        if permitidas is not None and warehouse not in permitidas:
            operacion = cfg["op_source"] if extremo == "s_warehouse" else cfg["op_target"]
            frappe.throw(
                f"Fila {i} ({item_code}): la bodega '{warehouse}' no está habilitada "
                f"para {operacion} en su configuración."
            )

    built = []
    for i, row in enumerate(rows, start=1):
        item_code = (row.get("item_code") or "").strip()
        if not item_code:
            frappe.throw(f"Fila {i}: falta el producto.")
        if not frappe.db.exists("Item", item_code):
            frappe.throw(f"Fila {i}: el producto '{item_code}' no existe.")

        _check_item_company(item_code, company)

        qty = flt(row.get("qty"))
        if qty <= 0:
            frappe.throw(f"Fila {i} ({item_code}): la cantidad debe ser mayor a cero.")

        item_meta = frappe.db.get_value(
            "Item", item_code, ["stock_uom", "has_batch_no", "has_serial_no"], as_dict=True
        )

        uom = row.get("uom") or item_meta.stock_uom
        # Factor de la ficha del ítem (Media Docena = 0.5): transfer_qty / stock
        # en unidad base. Unidades que la ficha no tiene conservan el factor 1
        # de siempre; la unidad de fracción exige que el ítem la admita.
        from facex_multi.api.fraccion import resolve_row_conversion
        cf = resolve_row_conversion(item_code, uom, company, f"Fila {i} — ") or 1
        entry_row = {
            "item_code": item_code,
            "qty": qty,
            "uom": uom,
            "conversion_factor": cf,
        }

        # Costo: solo aplica en Entradas — en Salidas/Transferencias el valor
        # de lo que sale ya lo determina ERPNext (FIFO/Promedio), no se pide.
        if mode == "in":
            costs = get_item_costs([item_code], company, allowed_warehouses=allowed_warehouses)
            estandar = flt((costs.get(item_code) or {}).get("estandar"))
            if estandar <= 0:
                frappe.throw(
                    f"Fila {i} ({item_code}): el producto no tiene Costo Estándar FacEx "
                    f"asignado. Asígnelo en «Costos a Ítems» antes de registrar entradas."
                )
            manual = flt(row.get("rate"))
            if manual > 0 and can_view_costs:
                rate = manual
            else:
                rate = resolve_cost(item_code, company, basis, costs) or estandar
            entry_row["basic_rate"] = rate
            entry_row["allow_zero_valuation_rate"] = 0

        # Cuenta contable: aplica en Entradas y Salidas (no en Transferencias,
        # que es un movimiento interno entre almacenes de la misma compañía).
        if mode in ("in", "out"):
            entry_row["expense_account"] = row.get("expense_account") or _get_default_expense_account(item_code, company)

        if mode in ("out", "transfer"):
            s_warehouse = row.get("source_warehouse") or default_source
            if not s_warehouse:
                frappe.throw(f"Fila {i} ({item_code}): falta el almacén origen.")
            _check_warehouse_allowed(i, item_code, s_warehouse, "s_warehouse")
            entry_row["s_warehouse"] = s_warehouse

        if mode in ("in", "transfer"):
            t_warehouse = row.get("target_warehouse") or default_target
            if not t_warehouse:
                frappe.throw(f"Fila {i} ({item_code}): falta el almacén destino.")
            _check_warehouse_allowed(i, item_code, t_warehouse, "t_warehouse")
            entry_row["t_warehouse"] = t_warehouse

        if mode == "transfer" and entry_row.get("s_warehouse") == entry_row.get("t_warehouse"):
            frappe.throw(f"Fila {i} ({item_code}): el almacén origen y destino no pueden ser el mismo.")

        if item_meta.has_batch_no:
            entry_row["use_serial_batch_fields"] = 1
            entry_row["batch_no"] = _resolve_batch(item_code, row.get("batch_no"), mode)

        if item_meta.has_serial_no:
            raw = (row.get("serial_no") or "").strip()
            if not raw:
                frappe.throw(f"Fila {i} ({item_code}): este producto requiere número(s) de serie.")
            serials = [s.strip() for s in raw.replace(",", "\n").splitlines() if s.strip()]
            if len(serials) != cint(qty):
                frappe.throw(
                    f"Fila {i} ({item_code}): la cantidad ({cint(qty)}) no coincide "
                    f"con la cantidad de números de serie ingresados ({len(serials)})."
                )
            entry_row["use_serial_batch_fields"] = 1
            entry_row["serial_no"] = "\n".join(serials)

        built.append(entry_row)

    if not built:
        frappe.throw("Debe agregar al menos un producto.")

    return built


def _idempotent_replay(client_token: str):
    """Si este client_token ya generó un documento (doble clic, doble submit,
    reintento de red), retorna ese documento en vez de crear uno nuevo."""
    if not client_token:
        return None
    return frappe.cache().get_value(f"facex_inv_token:{client_token}")


def _remember_token(client_token: str, docname: str):
    if not client_token:
        return
    frappe.cache().set_value(f"facex_inv_token:{client_token}", docname, expires_in_sec=300)


def _create_stock_movement(mode: str, payload: str, client_token: str = None):
    cfg = _MOVEMENT_CONFIG[mode]

    replay = _idempotent_replay(client_token)
    if replay:
        return {"name": replay, "replay": True}

    data = frappe.parse_json(payload)

    company = get_effective_company(data.get("company"))
    if company not in (get_user_companies() or []):
        frappe.throw("No tiene permiso para operar sobre esta compañía.", frappe.PermissionError)

    perms = get_facex_inventory_permissions(company)
    gate = movement_gate(perms, mode)
    if not gate["can_access"]:
        frappe.throw("No tiene permiso para registrar este movimiento de inventario.", frappe.PermissionError)

    want_submit = bool(data.get("submit"))
    if want_submit and not gate["can_submit"]:
        frappe.throw("No tiene permiso para validar y confirmar este movimiento.", frappe.PermissionError)
    if not want_submit and not gate["can_draft"] and not gate["can_submit"]:
        frappe.throw("No tiene permiso para grabar este movimiento.", frappe.PermissionError)
    # "solo validar": no puede borrador -> el guardado somete siempre
    do_submit = want_submit or (not gate["can_draft"] and gate["can_submit"])

    source_warehouse = data.get("source_warehouse")
    target_warehouse = data.get("target_warehouse")

    # La cabecera termina en from_warehouse/to_warehouse del Stock Entry aunque
    # cada fila traiga su propia bodega, así que se valida aparte de las filas.
    if cfg.get("op_source"):
        _assert_warehouse_operacion(source_warehouse, company, cfg["op_source"])
    if cfg.get("op_target"):
        _assert_warehouse_operacion(target_warehouse, company, cfg["op_target"])

    if mode == "transfer" and source_warehouse and target_warehouse and source_warehouse == target_warehouse:
        frappe.throw("El almacén origen y destino no pueden ser el mismo.")

    items = _build_stock_entry_items(
        data.get("items") or [], company, mode,
        default_source=source_warehouse, default_target=target_warehouse,
        cost_basis=data.get("cost_basis"),
    )

    doc = _build_and_submit_stock_entry(
        mode, company, source_warehouse, target_warehouse, items,
        remarks=data.get("remarks"), posting_date=data.get("posting_date"),
        submit=do_submit,
    )

    _remember_token(client_token, doc.name)

    return {"name": doc.name, "docstatus": doc.docstatus}


def _build_and_submit_stock_entry(mode, company, source_warehouse, target_warehouse, items,
                                  remarks=None, posting_date=None, submit=True):
    """Arma un Stock Entry (con la serie/purpose de `mode`) y lo inserta;
    lo somete salvo que `submit=False` (grabar como borrador).
    `items` ya viene armado por _build_stock_entry_items. Reusado por el módulo de
    Recepción de Traslados, que siempre somete (submit=True por defecto)."""
    cfg = _MOVEMENT_CONFIG[mode]
    doc_fields = {
        "doctype": "Stock Entry",
        "naming_series": cfg["naming_series"],
        "stock_entry_type": cfg["purpose"],
        "purpose": cfg["purpose"],
        "company": company,
        "posting_date": posting_date or today(),
        "remarks": remarks,
        "items": items,
    }
    if mode in ("out", "transfer"):
        doc_fields["from_warehouse"] = source_warehouse
    if mode in ("in", "transfer"):
        doc_fields["to_warehouse"] = target_warehouse

    doc = frappe.get_doc(doc_fields)
    doc.flags.ignore_permissions = False
    doc.insert()
    if submit:
        doc.submit()
    frappe.db.commit()
    return doc


@frappe.whitelist()
def create_stock_entry_in(payload: str, client_token: str = None):
    """Crea y somete una Entrada de Inventario (Stock Entry, Material Receipt)."""
    return _create_stock_movement("in", payload, client_token)


@frappe.whitelist()
def create_stock_entry_out(payload: str, client_token: str = None):
    """Crea y somete una Salida de Inventario (Stock Entry, Material Issue).
    Si no hay existencia suficiente, ERPNext la rechaza de forma nativa
    (Stock Settings > Allow Negative Stock)."""
    return _create_stock_movement("out", payload, client_token)


@frappe.whitelist()
def create_stock_entry_transfer(payload: str, client_token: str = None):
    """Crea y somete una Transferencia de Inventario (Stock Entry, Material Transfer)
    entre dos almacenes de la MISMA compañía."""
    return _create_stock_movement("transfer", payload, client_token)


@frappe.whitelist()
def get_item_stock_summary(item_code: str, company: str = None):
    """Existencia y costo actual del ítem por almacén, para el flotante rápido del
    grid y la vista previa de componentes en Transformación. Si el usuario tiene
    bodegas_habilitadas restringidas, no debe ver saldos de bodegas fuera de su
    alcance (misma regla que _check_warehouse_allowed en el resto de este módulo)."""
    company = get_effective_company(company)
    allowed_warehouses = get_facex_allowed_warehouses(company)

    conditions = "b.item_code = %(item_code)s AND w.company = %(company)s"
    values = {"item_code": item_code, "company": company}
    if allowed_warehouses is not None:
        conditions += " AND b.warehouse IN %(allowed_warehouses)s"
        values["allowed_warehouses"] = allowed_warehouses

    rows = frappe.db.sql(
        f"""
        SELECT b.warehouse, b.actual_qty, b.valuation_rate
        FROM `tabBin` b
        INNER JOIN `tabWarehouse` w ON w.name = b.warehouse
        WHERE {conditions}
        ORDER BY b.actual_qty DESC
        """,
        values,
        as_dict=True,
    )
    if not get_facex_can_view_costs(company):
        for r in rows:
            r["valuation_rate"] = None
    return rows


@frappe.whitelist()
def get_valuation_rates(item_codes: str, warehouse: str = None):
    """
    Costo de valuación actual (Bin.valuation_rate) para varios ítems en un
    almacén — usado para el pie de totales de Salidas, donde el costo NO lo
    captura el usuario: lo trae el sistema.
    """
    codes = frappe.parse_json(item_codes) or []
    if not codes or not warehouse:
        return {}
    _assert_warehouse_allowed(warehouse)
    if not get_facex_can_view_costs(get_effective_company()):
        return {}
    rows = frappe.get_all(
        "Bin",
        filters={"item_code": ["in", codes], "warehouse": warehouse},
        fields=["item_code", "valuation_rate"],
    )
    return {r.item_code: r.valuation_rate for r in rows}


@frappe.whitelist()
def get_entry_cost_preview(item_codes: str, company: str = None, cost_basis: str = None):
    """Para el grid de Entradas: por ítem indica si tiene Costo Estándar FacEx
    (`has_estandar`, siempre presente, para bloquear/avisar aunque el usuario no
    pueda ver montos) y, solo si `puede_ver_costos`, las tres bases y el costo
    resuelto según la base indicada / por defecto del usuario."""
    company = get_effective_company(company)
    codes = frappe.parse_json(item_codes) or []
    if isinstance(codes, str):
        codes = [codes]
    codes = [c for c in codes if c]
    if not codes:
        return {}

    allowed = get_facex_allowed_warehouses(company)
    basis = normalize_basis(cost_basis or get_facex_default_cost_basis(company))
    can_view = get_facex_can_view_costs(company)
    costs = get_item_costs(codes, company, allowed_warehouses=allowed)

    out = {}
    for code in codes:
        c = costs.get(code) or {"estandar": 0.0, "ponderado": 0.0, "ultima_compra": 0.0}
        entry = {"has_estandar": flt(c.get("estandar")) > 0}
        if can_view:
            entry.update({
                "estandar": flt(c.get("estandar")),
                "ponderado": flt(c.get("ponderado")),
                "ultima_compra": flt(c.get("ultima_compra")),
                "resolved": flt(c.get(basis)) or flt(c.get("estandar")),
            })
        out[code] = entry
    return {"basis": basis, "can_view_costs": can_view, "items": out}


@frappe.whitelist()
def get_available_serials(item_code: str, warehouse: str):
    """Números de serie actualmente disponibles (Activos) de un ítem en un
    almacén — para el selector de series de Salidas/Transferencias."""
    if not warehouse:
        return []
    _assert_warehouse_allowed(warehouse)
    return frappe.get_all(
        "Serial No",
        filters={"item_code": item_code, "warehouse": warehouse, "status": "Active"},
        pluck="name",
        order_by="creation asc",
    )


# ---------------------------------------------------------------------------
# Transformación — Listas de Materiales en modo 'Padre'
# ---------------------------------------------------------------------------
# Convierte N unidades de componentes en N unidades del producto padre: una
# Salida de los componentes + una Entrada del padre, en un solo Stock Entry
# (purpose=Manufacture, sin BOM/Work Order — ERPNext lo permite siempre que
# fg_completed_qty coincida con la(s) fila(s) is_finished_item=1).

@frappe.whitelist()
def search_items_padre_transformables(txt: str = None, company: str = None):
    """Autocomplete de productos padre en modo 'Padre' (Lista de Materiales con
    stock propio) — los únicos que se pueden transformar."""
    company = get_effective_company(company)
    q = f"%{(txt or '').strip()}%"
    return frappe.db.sql(
        """
        SELECT name, item_code, item_name, stock_uom
        FROM `tabItem`
        WHERE disabled = 0
          AND bfel_es_lista_materiales = 1
          AND bfel_modo_stock_lista = 'Padre'
          AND (
              bfel_company = %(company)s
              OR ((bfel_company IS NULL OR bfel_company = '') AND IFNULL(bfel_company_null, 0) = 0)
          )
          AND (%(txt)s = '' OR name LIKE %(q)s OR item_name LIKE %(q)s)
        ORDER BY item_name ASC
        LIMIT 50
        """,
        {"q": q, "company": company, "txt": (txt or "").strip()},
        as_dict=True,
    )


@frappe.whitelist()
def get_lista_materiales_for_transform(item_code: str, company: str = None):
    """Componentes de un producto padre (modo 'Padre') listos para la pantalla de
    Transformación: cantidad por unidad, flags de lote/serie y saldo actual por
    almacén (para que la UI marque disponibilidad antes de guardar)."""
    company = get_effective_company(company)
    item = frappe.db.get_value(
        "Item", item_code,
        ["bfel_es_lista_materiales", "bfel_modo_stock_lista", "item_name"],
        as_dict=True,
    )
    if not item or not item.bfel_es_lista_materiales or item.bfel_modo_stock_lista != "Padre":
        frappe.throw(f"'{item_code}' no es una Lista de Materiales en modo 'Padre'.")

    _check_item_company(item_code, company)

    rows = frappe.get_all(
        "FacEx Lista Materiales Item",
        filters={"parent": item_code, "parenttype": "Item"},
        fields=["item_code", "qty"],
        order_by="idx asc",
    )
    for r in rows:
        meta = frappe.db.get_value(
            "Item", r.item_code,
            ["item_name", "stock_uom", "has_batch_no", "has_serial_no"],
            as_dict=True,
        ) or {}
        r.update(meta)
        r["stock"] = get_item_stock_summary(r.item_code, company)

    return {"item_name": item.item_name, "items": rows}


def _build_transform_items(
    item_padre: str, cantidad: float, componentes: list, target_warehouse: str, company: str
) -> list:
    """
    Arma las filas del Stock Entry de Transformación: una fila de salida por
    componente (cantidad recalculada server-side desde la Lista de Materiales
    vigente, nunca confiada del cliente) + una fila de entrada del padre con
    is_finished_item=1. No reutiliza _build_stock_entry_items porque ese helper
    asume un solo sentido (s u t) uniforme para todas las filas.
    """
    cantidad = flt(cantidad)
    if cantidad <= 0:
        frappe.throw("La cantidad a transformar debe ser mayor a cero.")
    if not target_warehouse:
        frappe.throw("Falta el almacén destino del producto padre.")

    item = frappe.db.get_value(
        "Item", item_padre,
        ["bfel_es_lista_materiales", "bfel_modo_stock_lista", "disabled", "stock_uom", "has_batch_no", "has_serial_no"],
        as_dict=True,
    )
    if not item or not item.bfel_es_lista_materiales or item.bfel_modo_stock_lista != "Padre":
        frappe.throw(f"'{item_padre}' no es una Lista de Materiales en modo 'Padre'.")
    if item.disabled:
        frappe.throw(f"El producto '{item_padre}' está deshabilitado.")
    if item.has_batch_no or item.has_serial_no:
        frappe.throw(
            f"'{item_padre}' maneja lote o número de serie propios; la Transformación "
            "todavía no soporta esa combinación para el producto padre."
        )

    _check_item_company(item_padre, company)

    from facex_multi.api.permissions import get_facex_allowed_warehouses
    allowed_warehouses = get_facex_allowed_warehouses(company)
    if allowed_warehouses is not None and target_warehouse not in allowed_warehouses:
        frappe.throw(f"No tiene permiso para utilizar la bodega '{target_warehouse}'.")
    # El padre se da de alta (entrada) y los componentes se descargan (salida).
    _assert_warehouse_operacion(target_warehouse, company, _MOVEMENT_CONFIG["transform"]["op_target"])
    allowed_salida = get_facex_allowed_warehouses(company, _MOVEMENT_CONFIG["transform"]["op_source"])

    bom_rows = frappe.get_all(
        "FacEx Lista Materiales Item",
        filters={"parent": item_padre, "parenttype": "Item"},
        fields=["item_code", "qty"],
        order_by="idx asc",
    )
    if not bom_rows:
        frappe.throw(f"'{item_padre}' no tiene componentes configurados.")

    componentes_by_code = {(c.get("item_code") or ""): c for c in (componentes or [])}

    built = []
    for bom_row in bom_rows:
        comp_input = componentes_by_code.get(bom_row.item_code)
        if not comp_input or not comp_input.get("source_warehouse"):
            frappe.throw(f"Falta el almacén origen del componente '{bom_row.item_code}'.")
        if allowed_warehouses is not None and comp_input["source_warehouse"] not in allowed_warehouses:
            frappe.throw(f"No tiene permiso para utilizar la bodega '{comp_input['source_warehouse']}'.")
        if allowed_salida is not None and comp_input["source_warehouse"] not in allowed_salida:
            frappe.throw(
                f"Componente '{bom_row.item_code}': la bodega '{comp_input['source_warehouse']}' "
                "no está habilitada para salida en su configuración."
            )

        _check_item_company(bom_row.item_code, company)

        qty = flt(bom_row.qty) * cantidad
        if qty <= 0:
            frappe.throw(f"Componente '{bom_row.item_code}': cantidad calculada inválida.")

        item_meta = frappe.db.get_value(
            "Item", bom_row.item_code, ["stock_uom", "has_batch_no", "has_serial_no"], as_dict=True
        )

        entry_row = {
            "item_code": bom_row.item_code,
            "qty": qty,
            "uom": item_meta.stock_uom,
            "conversion_factor": 1,
            "s_warehouse": comp_input["source_warehouse"],
            "is_finished_item": 0,
        }

        if item_meta.has_batch_no:
            entry_row["use_serial_batch_fields"] = 1
            entry_row["batch_no"] = _resolve_batch(bom_row.item_code, comp_input.get("batch_no"), "out")

        if item_meta.has_serial_no:
            raw = (comp_input.get("serial_no") or "").strip()
            if not raw:
                frappe.throw(f"Componente '{bom_row.item_code}': requiere número(s) de serie.")
            serials = [s.strip() for s in raw.replace(",", "\n").splitlines() if s.strip()]
            if len(serials) != cint(qty):
                frappe.throw(
                    f"Componente '{bom_row.item_code}': la cantidad ({cint(qty)}) no coincide "
                    f"con la cantidad de números de serie ingresados ({len(serials)})."
                )
            entry_row["use_serial_batch_fields"] = 1
            entry_row["serial_no"] = "\n".join(serials)

        built.append(entry_row)

    built.append({
        "item_code": item_padre,
        "qty": cantidad,
        "uom": item.stock_uom,
        "conversion_factor": 1,
        "t_warehouse": target_warehouse,
        "is_finished_item": 1,
    })

    return built


@frappe.whitelist()
def create_transformacion(payload: str, client_token: str = None):
    """Crea y somete la Transformación: un Stock Entry (purpose=Manufacture) que
    descarga los componentes de una Lista de Materiales (modo Padre) y carga el
    producto padre, en un solo movimiento."""
    replay = _idempotent_replay(client_token)
    if replay:
        return {"name": replay, "replay": True}

    data = frappe.parse_json(payload)

    company = get_effective_company(data.get("company"))
    if company not in (get_user_companies() or []):
        frappe.throw("No tiene permiso para operar sobre esta compañía.", frappe.PermissionError)

    perms = get_facex_inventory_permissions(company)
    if not perms.get("puede_hacer_transformaciones"):
        frappe.throw("No tiene permiso para registrar transformaciones de inventario.", frappe.PermissionError)

    item_padre = (data.get("item_padre") or "").strip()
    cantidad = flt(data.get("cantidad"))
    target_warehouse = data.get("target_warehouse")

    items = _build_transform_items(
        item_padre, cantidad, data.get("componentes") or [], target_warehouse, company
    )

    doc = frappe.get_doc({
        "doctype": "Stock Entry",
        "naming_series": "TRF-.ABBR.-.####",
        "stock_entry_type": "Manufacture",
        "purpose": "Manufacture",
        "company": company,
        "posting_date": data.get("posting_date") or today(),
        "remarks": data.get("remarks"),
        "fg_completed_qty": cantidad,
        "bfel_transformacion": 1,
        "items": items,
    })
    doc.flags.ignore_permissions = False
    doc.insert()
    doc.submit()
    frappe.db.commit()

    _remember_token(client_token, doc.name)

    return {"name": doc.name}


@frappe.whitelist()
def cancel_stock_entry(name: str):
    """Anula (cancel nativo de ERPNext) un movimiento de inventario ya sometido."""
    doc = frappe.get_doc("Stock Entry", name)

    if doc.company not in (get_user_companies() or []):
        frappe.throw("No tiene permiso para operar sobre esta compañía.", frappe.PermissionError)

    perms = get_facex_inventory_permissions(doc.company)
    if not perms.get("puede_cancelar_movimientos"):
        frappe.throw("No tiene permiso para anular movimientos de inventario.", frappe.PermissionError)

    doc.flags.ignore_permissions = False
    doc.cancel()
    frappe.db.commit()

    return {"name": doc.name, "docstatus": doc.docstatus}


# ---------------------------------------------------------------------------
# Borradores de movimiento: validar / editar / eliminar
# ---------------------------------------------------------------------------

_PURPOSE_TO_MODE = {
    "Material Receipt": "in",
    "Material Issue": "out",
    "Material Transfer": "transfer",
}


def _load_movement_doc(name: str, require_draft: bool = False):
    """Carga un Stock Entry de movimiento (Entrada/Salida/Transferencia) validando
    compañía y devolviendo también su `mode` y las compuertas del usuario."""
    doc = frappe.get_doc("Stock Entry", name)
    if doc.company not in (get_user_companies() or []):
        frappe.throw("No tiene permiso para operar sobre esta compañía.", frappe.PermissionError)
    mode = _PURPOSE_TO_MODE.get(doc.purpose)
    if not mode or (doc.purpose == "Manufacture"):
        frappe.throw("Este documento no es un movimiento de inventario editable desde aquí.")
    if require_draft and doc.docstatus != 0:
        frappe.throw("Este movimiento ya no es un borrador.")
    gate = movement_gate(get_facex_inventory_permissions(doc.company), mode)
    return doc, mode, gate


@frappe.whitelist()
def submit_stock_movement(name: str):
    """Valida y confirma (somete) un movimiento en borrador."""
    doc, mode, gate = _load_movement_doc(name, require_draft=True)
    if not gate["can_submit"]:
        frappe.throw("No tiene permiso para validar y confirmar este movimiento.", frappe.PermissionError)
    doc.flags.ignore_permissions = False
    doc.submit()
    frappe.db.commit()
    return {"name": doc.name, "docstatus": doc.docstatus}


@frappe.whitelist()
def delete_stock_movement_draft(name: str):
    """Elimina un movimiento en borrador."""
    doc, mode, gate = _load_movement_doc(name, require_draft=True)
    if not gate["can_draft"]:
        frappe.throw("No tiene permiso para eliminar borradores de este movimiento.", frappe.PermissionError)
    frappe.delete_doc("Stock Entry", name, ignore_permissions=False)
    frappe.db.commit()
    return {"success": True}


@frappe.whitelist()
def update_stock_movement_draft(name: str, payload: str):
    """Actualiza un movimiento en borrador (bodegas, comentario, fecha, ítems).
    Si el payload trae `submit` y el usuario puede validar, lo somete también."""
    doc, mode, gate = _load_movement_doc(name, require_draft=True)
    if not gate["can_draft"]:
        frappe.throw("No tiene permiso para editar borradores de este movimiento.", frappe.PermissionError)

    data = frappe.parse_json(payload)
    company = doc.company
    source_warehouse = data.get("source_warehouse")
    target_warehouse = data.get("target_warehouse")
    if mode == "transfer" and source_warehouse and target_warehouse and source_warehouse == target_warehouse:
        frappe.throw("El almacén origen y destino no pueden ser el mismo.")

    items = _build_stock_entry_items(
        data.get("items") or [], company, mode,
        default_source=source_warehouse, default_target=target_warehouse,
        cost_basis=data.get("cost_basis"),
    )

    doc.set("items", [])
    for it in items:
        doc.append("items", it)
    if data.get("posting_date"):
        doc.posting_date = data.get("posting_date")
        doc.set_posting_time = 1
    doc.remarks = data.get("remarks")
    if mode in ("out", "transfer"):
        doc.from_warehouse = source_warehouse
    if mode in ("in", "transfer"):
        doc.to_warehouse = target_warehouse

    doc.flags.ignore_permissions = False
    doc.save()

    if data.get("submit"):
        if not gate["can_submit"]:
            frappe.throw("No tiene permiso para validar y confirmar este movimiento.", frappe.PermissionError)
        doc.submit()

    frappe.db.commit()
    return {"name": doc.name, "docstatus": doc.docstatus}


@frappe.whitelist()
def get_inventory_defaults(company: str = None):
    """
    Datos base para inicializar la pantalla de Inventario:
    compañía efectiva, compañías permitidas, almacenes y permisos del
    usuario actual para esa compañía.
    """
    allowed_companies = get_user_companies()
    company = get_effective_company(company)

    if company and allowed_companies and company not in allowed_companies:
        company = allowed_companies[0]

    permissions = get_facex_inventory_permissions(company)
    general_perms = get_facex_permissions_for_company(company)
    # Costos: permiso de visibilidad + base por defecto para Entradas.
    permissions["puede_ver_costos"] = int(get_facex_can_view_costs(company))
    permissions["costo_entrada_por_defecto"] = get_facex_default_cost_basis(company)
    # Maestros de Inventario: Costos a Ítems / Almacenes (deny-by-default).
    permissions["mantiene_costos_items"] = int(get_facex_can_maintain_item_costs(company))
    permissions["mantiene_almacenes"] = int(get_facex_can_maintain_warehouses(company))
    # Familias de Precio: mantenimiento (ver/editar) + política de obligatoriedad.
    permissions["puede_consultar_familias"] = int(get_facex_can_view_familias(company))
    permissions["puede_mantener_familias"] = int(get_facex_can_maintain_familias(company))
    permissions["exige_familia_item"] = int(get_facex_requires_item_familia(company))
    # Grupo de Ítems: mantenimiento (ver/editar), igual criterio que Familias.
    permissions["puede_consultar_grupo_items"] = int(get_facex_can_view_item_groups(company))
    permissions["puede_mantener_grupo_items"] = int(get_facex_can_maintain_item_groups(company))
    # Maestro de Ítems: reusa los permisos generales de catálogo (Mantenimiento).
    permissions["crea_items"] = general_perms.get("crea_items", 0)
    permissions["modifica_items"] = general_perms.get("modifica_items", 0)
    permissions["bodegas_restringidas"] = int(get_facex_allowed_warehouses(company) is not None)
    # Recepción de Traslados: permiso + almacenes configurados del usuario.
    permissions["puede_recibir_traslados"] = int(get_facex_can_receive_traslados(company))
    permissions["transito_por_defecto"] = get_facex_transito_warehouse(company)
    permissions["bodega_por_defecto"] = get_facex_default_warehouse(company)
    # Compuertas Grabar Borrador / Validar y Confirmar por operación.
    permissions["movimientos"] = {m: movement_gate(permissions, m) for m in ("in", "out", "transfer")}
    # "Listas de Materiales" es un permiso general (Mantenimiento, default ON —
    # crea_items/modifica_items), no deny-by-default como el resto de Inventario;
    # se mezcla aquí para que la tarjeta en Inventario use la misma fuente de verdad
    # que el tab de Mantenimiento en FacEx Clásico.
    permissions["gestiona_listas_materiales"] = general_perms.get("gestiona_listas_materiales", 0)
    # Transporte (menú aéreo, mismo módulo compartido con FacEx clásico/Screen):
    # cada permiso tiene su propia función dedicada en permissions.py (no
    # forman parte de get_facex_permissions_for_company / _ALL_PERM_FIELDS).
    permissions["puede_ver_menu_transporte"] = int(get_facex_can_view_transporte_menu(company))
    permissions["puede_editar_guias_transporte"] = int(get_facex_can_edit_guias_transporte(company))
    permissions["puede_administrar_transportistas"] = int(get_facex_can_administer_transportistas(company))
    permissions["puede_ver_reportes_transporte"] = int(get_facex_can_view_transporte_reportes(company))
    permissions["puede_cargar_liquidaciones_transporte"] = int(get_facex_can_upload_liquidaciones_transporte(company))
    permissions["puede_ver_kpis_transporte"] = int(get_facex_can_view_transporte_kpis(company))
    warehouses = get_warehouses(company) if permissions.get("puede_ver_inventario") else []
    # `warehouses` es la capa de visibilidad (la que usan los reportes). Los
    # selectores de cada documento se arman desde este mapa, para que una bodega
    # que el usuario ve en Kardex pero no puede, p.ej., recibir entradas, no
    # aparezca como opción al registrar una Entrada.
    if permissions.get("puede_ver_inventario"):
        from facex_multi.api.permissions import BODEGA_OPERACIONES
        warehouses_por_operacion = {
            op: get_warehouses(company, op) for op in BODEGA_OPERACIONES
        }
    else:
        warehouses_por_operacion = {}
    establishments = _get_establishments(company) if permissions.get("puede_ver_inventario") else []
    warehouses_meta = get_warehouses_meta(company) if permissions.get("puede_ver_inventario") else []
    item_groups = _get_company_item_groups(company) if permissions.get("puede_ver_inventario") else []
    # Usuarios activos, para el filtro "Usuario Creador" (selección múltiple)
    # de los reportes de inventario — misma idea que `warehouses` arriba.
    # Excluye System Manager: ya tienen acceso total, no aportan como filtro
    # (mismo criterio que facex_multi.api.security._system_manager_users).
    if permissions.get("puede_ver_inventario"):
        from facex_multi.api.security import _system_manager_users
        report_users = frappe.get_all(
            "User",
            filters={"enabled": 1, "user_type": "System User", "name": ["not in", _system_manager_users()]},
            fields=["name", "full_name"], order_by="full_name asc",
        )
    else:
        report_users = []

    permissions["ver_solo_mis_movimientos"] = int(get_facex_see_only_own_movements(company))
    from facex_multi.api.permissions import get_facex_inventory_scope, get_facex_purchase_scope
    permissions["alcance_inventario"] = get_facex_inventory_scope(company)
    permissions["alcance_compras"] = get_facex_purchase_scope(company)
    from facex_multi.api.permissions import get_facex_can_change_password, get_facex_company_config
    permissions["puede_cambiar_password"] = int(get_facex_can_change_password(company))

    return {
        "company": company,
        "company_config": get_facex_company_config(company),
        "companies": allowed_companies,
        "warehouses": warehouses,
        "warehouses_por_operacion": warehouses_por_operacion,
        "warehouses_meta": warehouses_meta,
        "warehouse_groups": get_warehouse_groups(company) if permissions.get("puede_ver_inventario") else [],
        "establishments": establishments,
        "item_groups": item_groups,
        "report_users": report_users,
        "permissions": permissions,
        "movimiento_print_format": "Movimiento de Inventario FacEx",
        "letter_head": _resolve_letter_head(company),
    }


def _get_company_item_groups(company: str) -> list:
    """Grupos de artículo distintos de los ítems de la compañía (para filtros)."""
    rows = frappe.db.sql(
        """
        SELECT DISTINCT item_group
        FROM `tabItem`
        WHERE disabled = 0 AND item_group IS NOT NULL AND item_group != ''
          AND (
              bfel_company = %(company)s
              OR ((bfel_company IS NULL OR bfel_company = '') AND IFNULL(bfel_company_null, 0) = 0)
          )
        ORDER BY item_group ASC
        """,
        {"company": company},
        pluck=True,
    )
    return rows or []


def _list_stock_movements(mode: str, company: str = None, from_date: str = None, to_date: str = None, warehouses=None):
    cfg = _MOVEMENT_CONFIG[mode]

    company = get_effective_company(company)
    if company not in (get_user_companies() or []):
        frappe.throw("No tiene permiso para operar sobre esta compañía.", frappe.PermissionError)

    perms = get_facex_inventory_permissions(company)
    access = perms.get(cfg["perm_field"]) if mode == "transform" else movement_gate(perms, mode)["can_access"]
    if not access:
        frappe.throw("No tiene permiso para ver estos movimientos de inventario.", frappe.PermissionError)

    from_date = from_date or get_first_day(today())
    to_date = to_date or get_last_day(today())
    # Inicio de operación: lo anterior al corte es saldo inicial y no se lista.
    from facex_multi.api.corte import acotar_periodo, corte_meta
    from_date, corte = acotar_periodo(company, from_date, to_date)

    from facex_multi.api.permissions import get_facex_allowed_warehouses
    allowed = get_facex_allowed_warehouses(company)
    wh_filter = ""
    values = {"company": company, "purpose": cfg["purpose"], "from_date": from_date, "to_date": to_date}

    # «Movimientos del Mes»: usuario con ver_solo_mis_movimientos solo ve los
    # documentos que él mismo creó (no afecta Kardex ni reportes).
    owner_filter = ""
    if get_facex_see_only_own_movements(company):
        owner_filter = "AND se.owner = %(mov_owner)s"
        values["mov_owner"] = frappe.session.user
    if allowed is not None:
        # Solo movimientos que tocan alguna bodega habilitada del usuario
        # (en el detalle o en el encabezado del Stock Entry).
        wh_filter = """
          AND (
            se.from_warehouse IN %(allowed_wh)s
            OR se.to_warehouse IN %(allowed_wh)s
            OR EXISTS (SELECT 1 FROM `tabStock Entry Detail` sd
                       WHERE sd.parent = se.name
                         AND (sd.s_warehouse IN %(allowed_wh)s OR sd.t_warehouse IN %(allowed_wh)s))
          )"""
        values["allowed_wh"] = tuple(allowed) or ("",)

    # Filtro opcional por almacén (selección múltiple): el movimiento entra si
    # algún almacén elegido aparece en su encabezado o en sus líneas.
    if isinstance(warehouses, str):
        warehouses = frappe.parse_json(warehouses) if warehouses.strip().startswith("[") else [warehouses]
    warehouses = [w for w in (warehouses or []) if w]
    if warehouses:
        wh_filter += """
          AND (
            se.from_warehouse IN %(sel_wh)s
            OR se.to_warehouse IN %(sel_wh)s
            OR EXISTS (SELECT 1 FROM `tabStock Entry Detail` sw
                       WHERE sw.parent = se.name
                         AND (sw.s_warehouse IN %(sel_wh)s OR sw.t_warehouse IN %(sel_wh)s))
          )"""
        values["sel_wh"] = tuple(warehouses)

    rows = frappe.db.sql(
        f"""
        SELECT
            se.name, se.posting_date, se.from_warehouse, se.to_warehouse, se.docstatus,
            se.remarks, se.owner, se.creation,
            se.total_incoming_value, se.total_outgoing_value,
            u.full_name AS owner_name,
            (SELECT COUNT(*) FROM `tabStock Entry Detail` sed WHERE sed.parent = se.name) AS item_count
        FROM `tabStock Entry` se
        LEFT JOIN `tabUser` u ON u.name = se.owner
        WHERE se.company = %(company)s
          AND se.purpose = %(purpose)s
          {cfg.get("extra_filter", "")}
          AND se.posting_date BETWEEN %(from_date)s AND %(to_date)s
          {wh_filter}
          {owner_filter}
        ORDER BY se.posting_date DESC, se.creation DESC
        LIMIT 500
        """,
        values,
        as_dict=True,
    )

    for r in rows:
        r["owner_name"] = r.get("owner_name") or r.get("owner")

    # Traslados: en qué va del lado del receptor (tránsito / recibido / devolución).
    if mode == "transfer":
        from facex_multi.api.traslados import estado_recepcion_traslados
        estado_recepcion_traslados(company, rows)

    # Fuga de costos: el valor del movimiento sólo se entrega a quien tiene
    # puede_ver_costos (mismo criterio que los reportes de inventario).
    can_view_costs = get_facex_can_view_costs(company)
    if not can_view_costs:
        for r in rows:
            r["total_incoming_value"] = None
            r["total_outgoing_value"] = None

    return {
        "from_date": str(from_date), "to_date": str(to_date), "rows": rows,
        "can_view_costs": can_view_costs, **corte_meta(corte),
    }


@frappe.whitelist()
def list_stock_entries_in(company: str = None, from_date: str = None, to_date: str = None, warehouses=None):
    return _list_stock_movements("in", company, from_date, to_date, warehouses)


@frappe.whitelist()
def list_stock_entries_out(company: str = None, from_date: str = None, to_date: str = None, warehouses=None):
    return _list_stock_movements("out", company, from_date, to_date, warehouses)


@frappe.whitelist()
def list_stock_entries_transfer(company: str = None, from_date: str = None, to_date: str = None, warehouses=None):
    return _list_stock_movements("transfer", company, from_date, to_date, warehouses)


@frappe.whitelist()
def list_stock_entries_transform(company: str = None, from_date: str = None, to_date: str = None, warehouses=None):
    return _list_stock_movements("transform", company, from_date, to_date, warehouses)


def _stock_entry_changes(name: str, limit: int = 10, doctype: str = "Stock Entry"):
    """Historial de cambios (Version) de un movimiento: quién, cuándo y qué campos."""
    out = []
    for v in frappe.get_all(
        "Version",
        filters={"ref_doctype": doctype, "docname": name},
        fields=["owner", "creation", "data"],
        order_by="creation desc",
        limit=limit,
    ):
        try:
            data = frappe.parse_json(v.data) or {}
        except Exception:
            data = {}
        campos = [c[0] for c in (data.get("changed") or []) if c and c[0]]
        if not campos and not (data.get("added") or data.get("removed") or data.get("row_changed")):
            continue
        if not campos:
            campos = ["ítems"]
        out.append({
            "user": frappe.db.get_value("User", v.owner, "full_name") or v.owner,
            "when": str(v.creation),
            "fields": [frappe.unscrub(c) for c in campos],
        })
    return out


@frappe.whitelist()
def get_stock_entry_detail(name: str):
    """Detalle de un movimiento ya creado, para reabrirlo desde la pestaña de Movimientos."""
    doc = frappe.get_doc("Stock Entry", name)
    if doc.company not in (get_user_companies() or []):
        frappe.throw("No tiene permiso para operar sobre esta compañía.", frappe.PermissionError)
    from facex_multi.api.stock_reports import _assert_despues_del_corte
    _assert_despues_del_corte(doc.company, doc)

    from facex_multi.api.permissions import get_facex_allowed_warehouses
    allowed = get_facex_allowed_warehouses(doc.company)
    if allowed is not None:
        wh_touched = {doc.from_warehouse, doc.to_warehouse}
        for d in doc.items:
            wh_touched.update({d.s_warehouse, d.t_warehouse})
        if not ({w for w in wh_touched if w} & set(allowed)):
            frappe.throw(
                "Este movimiento no involucra ninguna de sus bodegas habilitadas.",
                frappe.PermissionError,
            )

    mode_by_purpose = {
        "Material Receipt": "in",
        "Material Issue": "out",
        "Material Transfer": "transfer",
    }
    if doc.purpose == "Manufacture" and doc.get("bfel_transformacion"):
        mode = "transform"
    else:
        mode = mode_by_purpose.get(doc.purpose, "other")

    # Fuga de costos: el costo unitario (basic_rate) sólo para puede_ver_costos.
    can_view_costs = get_facex_can_view_costs(doc.company)

    return {
        "name": doc.name,
        "mode": mode,
        "can_view_costs": can_view_costs,
        "print_format": "Movimiento de Inventario FacEx",
        "letter_head": _resolve_letter_head(doc.company),
        "owner": doc.owner,
        "owner_name": frappe.db.get_value("User", doc.owner, "full_name") or doc.owner,
        "creation": str(doc.creation),
        "modified": str(doc.modified),
        "modified_by_name": frappe.db.get_value("User", doc.modified_by, "full_name") or doc.modified_by,
        "changes": _stock_entry_changes(doc.name),
        "source_warehouse": doc.from_warehouse,
        "target_warehouse": doc.to_warehouse,
        "posting_date": str(doc.posting_date),
        "remarks": doc.remarks,
        "docstatus": doc.docstatus,
        "items": [
            {
                "item_code": d.item_code,
                "item_name": frappe.db.get_value("Item", d.item_code, "item_name"),
                "qty": d.qty,
                "uom": d.uom,
                "stock_uom": d.stock_uom,
                "conversion_factor": d.conversion_factor,
                "batch_no": d.batch_no,
                "serial_no": d.serial_no,
                "rate": d.basic_rate if can_view_costs else None,
                "expense_account": d.expense_account,
                "s_warehouse": d.s_warehouse,
                "t_warehouse": d.t_warehouse,
                "is_finished_item": d.is_finished_item,
                "has_batch_no": cint(frappe.db.get_value("Item", d.item_code, "has_batch_no")),
                "has_serial_no": cint(frappe.db.get_value("Item", d.item_code, "has_serial_no")),
            }
            for d in doc.items
        ],
    }
