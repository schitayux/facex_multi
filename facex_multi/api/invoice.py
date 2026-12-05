"""
facex_multi.api.invoice
----------------------
Thin wrapper sobre ERPNext Sales Invoice estándar.
NUNCA duplica lógica fiscal, de stock ni contable.
Toda la lógica real permanece en ERPNext core.
"""
from __future__ import annotations

import frappe
import json
import re
from collections import Counter
from frappe.utils import today, add_days, getdate, cint, flt


# ---------------------------------------------------------------------------
# Permisos
# ---------------------------------------------------------------------------

def has_efast_permission():
    roles = frappe.get_roles()
    allowed = {"Sales User", "Accounts User", "Sales Manager",
                "Accounts Manager", "System Manager"}
    return bool(allowed & set(roles))


def fix_abbr_in_naming_series(doc, method=None):
    """
    Resuelve .ABBR. en naming_series a la abreviatura real de la compañía.
    Solo aplica en Frappe v15; en v16+ esto es nativo y se omite.
    Se activa via doc_events Sales Invoice > before_insert.
    """
    if int(frappe.__version__.split(".")[0]) >= 16:
        return
    series = doc.naming_series or ""
    if ".ABBR." not in series or not doc.company:
        return
    abbr = frappe.db.get_value("Company", doc.company, "abbr") or ""
    if not abbr:
        return
    doc.naming_series = series.replace(".ABBR.", f".{abbr}.")


def _guia_transporte_signature(row) -> tuple:
    """Huella de una fila de bfel_guias_transportista, sin los campos que
    controla el sistema (liquidado/fecha_liquidacion), para detectar si el
    usuario editó la tabla manualmente."""
    return (
        row.get("transportista"),
        row.get("numero_guia"),
        row.get("piezas"),
        row.get("estado_entrega"),
        str(row.get("fecha_envio") or ""),
        row.get("destino"),
        row.get("monto_cod"),
        row.get("observaciones"),
    )


def enforce_update_stock(doc, method=None):
    """
    Sales Invoice > before_validate / before_submit: una factura con ítems de
    inventario NUNCA se graba/valida sin rebajar el inventario (update_stock=1),
    sin importar lo que mande el cliente (pantalla, API, duplicado, config de
    compañía). Se exceptúan las filas ya despachadas por Nota de Entrega
    (delivery_note/dn_detail) porque esa nota es la que rebaja el stock.
    """
    if method == "before_submit":
        if doc.update_stock or not _tiene_items_inventario_sin_despacho(doc):
            return
        frappe.throw(
            "No se puede validar la factura sin rebajar inventario (Actualizar Existencias).",
            title="Inventario",
        )

    if doc.update_stock or not _tiene_items_inventario_sin_despacho(doc):
        return
    doc.update_stock = 1


def _tiene_items_inventario_sin_despacho(doc):
    for row in doc.items:
        if not row.item_code or row.get("delivery_note") or row.get("dn_detail"):
            continue
        if frappe.get_cached_value("Item", row.item_code, "is_stock_item") or _bundle_con_inventario(row.item_code):
            return True
    return False


def anular_salidas_bundle(doc, method=None):
    """Sales Invoice > on_cancel: las facturas de puros Product Bundle que se
    validaron con Actualizar Existencias apagado (ver _bundle_con_inventario)
    se corrigieron con una Salida de Inventario manual que lleva el número de la
    factura en sus observaciones. ERPNext no la liga a la factura, así que al
    anular esta se anula también la salida: el kardex muestra el reverso con la
    fecha de la anulación (ver stock_reports._parear_anulaciones)."""
    if doc.update_stock:
        return
    for name in frappe.get_all(
        "Stock Entry",
        filters={"docstatus": 1, "purpose": "Material Issue",
                 "remarks": ["like", f"Descuento de inventario del Product Bundle de la factura {doc.name} (%"]},
        pluck="name",
    ):
        frappe.get_doc("Stock Entry", name).cancel()


def _bundle_con_inventario(item_code):
    """¿Es un Product Bundle activo con algún componente de inventario? El
    ítem padre del bundle no es de inventario, pero al vender ERPNext lo expande
    en Packed Items y rebaja los hijos, y eso solo ocurre con update_stock=1.
    Sin esto, una factura de puros bundles se validaba sin mover el stock."""
    return bool(frappe.db.sql(
        """
        SELECT 1 FROM `tabProduct Bundle` pb
        JOIN `tabProduct Bundle Item` pbi ON pbi.parent = pb.name
        JOIN `tabItem` i ON i.name = pbi.item_code
        WHERE pb.new_item_code = %s AND pb.disabled = 0 AND i.is_stock_item = 1
        LIMIT 1
        """,
        item_code,
    ))


def guard_guias_transporte_permission(doc, method=None):
    """
    Se activa via doc_events Sales Invoice > validate, como hook adicional
    e independiente — no modifica ni depende de la lógica FEL/Brainfel
    existente. Solo bloquea cambios a bfel_guias_transportista si el
    usuario no tiene puede_editar_guias_transporte en FacEx Settings.
    """
    from facex_multi.api.permissions import get_facex_can_edit_guias_transporte

    if "System Manager" in frappe.get_roles():
        return

    if get_facex_can_edit_guias_transporte(doc.company):
        return

    after_rows = [_guia_transporte_signature(r) for r in (doc.get("bfel_guias_transportista") or [])]

    if doc.is_new():
        if after_rows:
            frappe.throw(
                "No tiene permiso para agregar Guías de Transporte a esta factura.",
                frappe.PermissionError,
            )
        return

    before = doc.get_doc_before_save()
    before_rows = [
        _guia_transporte_signature(r) for r in ((before.get("bfel_guias_transportista") if before else []) or [])
    ]

    if before_rows != after_rows:
        frappe.throw(
            "No tiene permiso para editar las Guías de Transporte de esta factura.",
            frappe.PermissionError,
        )


# Marcas invisibles (bidi / zero-width / BOM) que arrastran las hojas de
# liquidación de los transportistas: Excel guarda los números de guía como
# "‭418335780-1‬" (U+202D … U+202C) y al pegarlos quedan dentro del valor. No
# se ven en pantalla, pero hacen que el número NUNCA case con la guía
# capturada en la factura, así que la liquidación no concilia nada.
_GUIA_INVISIBLES = dict.fromkeys(
    [0xFEFF, 0x2060]
    + list(range(0x200B, 0x2010))   # ZWSP, ZWNJ, ZWJ, LRM, RLM
    + list(range(0x202A, 0x202F))   # LRE, RLE, PDF, LRO, RLO
    + list(range(0x2066, 0x206A))   # LRI, RLI, FSI, PDI
)


def clean_numero_guia(value) -> str:
    """Limpia un No. de guía tal como se va a guardar: sin marcas invisibles y
    sin espacios sobrantes. Conserva el casing que escribió el usuario."""
    return " ".join((value or "").translate(_GUIA_INVISIBLES).split())


def _norm_numero_guia(value) -> str:
    """Igual que clean_numero_guia pero en mayúsculas — la forma con la que se
    comparan dos números de guía entre sí."""
    return clean_numero_guia(value).upper()


_GUIA_SEPARADORES = re.compile(r"[^A-Z0-9]")


def _clave_guia(value) -> str:
    """Clave «tolerante» de un No. de guía: solo letras y dígitos, en
    mayúsculas. «419566215-1», «419566215 1» y «4195662151» dan la misma clave
    — el empleado a veces quita el guión al teclear o pegar desde Excel. Solo
    se usa para ENCONTRAR la guía; lo que se guarda es el número tal como se
    capturó en la factura."""
    return _GUIA_SEPARADORES.sub("", _norm_numero_guia(value))


def validate_vendedor_obligatorio(doc, method=None):
    """Hook validate de Sales Invoice: con «Exigir Vendedor» activo en la
    compañía, una venta no se valida sin Socio de Ventas. Es la red final para
    todas las vías (FacEx Clásico, Screen, Live, Historial, Desk); los
    borradores/cotizaciones sí pueden quedar sin vendedor.

    No aplica a devoluciones (heredan el vendedor de la factura original) ni a
    la carga histórica de facturas (si_carga, flag facex_cierre_bypass).
    """
    if doc.docstatus != 1 or doc.is_return or doc.flags.get("facex_cierre_bypass"):
        return
    if (doc.sales_partner or "").strip():
        return
    from facex_multi.api.permissions import get_facex_company_config
    if not int(get_facex_company_config(doc.company).get("exige_vendedor") or 0):
        return
    frappe.throw(
        f"La factura <b>{frappe.utils.escape_html(doc.name or '')}</b> no tiene Vendedor. "
        "Seleccione el Socio de Ventas antes de validarla.",
        title="Vendedor obligatorio",
    )


def validate_guias_transporte_unicas(doc, method=None):
    """
    Se activa via doc_events Sales Invoice > validate: el mismo No. de guía no
    puede repetirse para un mismo transportista, ni dentro de la factura ni
    contra guías ya capturadas en otras facturas.

    No es cosmético: FacExLiquidacionTransportista.match_guias busca la guía
    por (numero_guia, transportista) y exige UN solo resultado — con el número
    duplicado la liquidación no hace match, la guía nunca se marca liquidada y
    la factura se queda sin su abono automático.
    """
    rows = doc.get("bfel_guias_transportista") or []
    if not rows:
        return

    vistas = {}
    for row in rows:
        limpio = clean_numero_guia(row.numero_guia)
        if limpio != (row.numero_guia or ""):
            row.numero_guia = limpio
        if not limpio or not row.transportista:
            continue
        key = (row.transportista, limpio.upper())
        previa = vistas.get(key)
        if previa:
            frappe.throw(
                f"El No. de guía <b>{frappe.utils.escape_html(limpio)}</b> de "
                f"<b>{frappe.utils.escape_html(row.transportista)}</b> está repetido en esta "
                f"factura (líneas {previa} y {row.idx}).",
                title="Guía duplicada",
            )
        vistas[key] = row.idx

    if not vistas:
        return

    conflictos = frappe.db.sql(
        """
        select g.numero_guia, g.transportista, g.parent
        from `tabFacEx Guia Transportista` g
        where g.parenttype = 'Sales Invoice'
          and g.parent != %(parent)s
          and g.transportista in %(transportistas)s
          and upper(trim(g.numero_guia)) in %(numeros)s
        """,
        {
            "parent": doc.name or "",
            "transportistas": tuple({t for t, _ in vistas}),
            "numeros": tuple({n for _, n in vistas}),
        },
        as_dict=True,
    )
    for c in conflictos:
        if (c.transportista, _norm_numero_guia(c.numero_guia)) in vistas:
            frappe.throw(
                f"El No. de guía <b>{frappe.utils.escape_html(c.numero_guia or '')}</b> de "
                f"<b>{frappe.utils.escape_html(c.transportista or '')}</b> ya está capturado en la "
                f"factura <b>{frappe.utils.escape_html(c.parent or '')}</b>.",
                title="Guía duplicada",
            )


def get_effective_company(company: str = None) -> str:
    """
    Resuelve la compañía efectiva. Prioridad:
    1. Parámetro company (si es válido).
    2. is_default en User Permission para el usuario actual (fuerza sin cache).
    3. Default de compañía del usuario en cache.
    4. Default global de compañía.
    """
    if company:
        company = company.strip()
        _assert_company_allowed(company)
        return company

    user_company = frappe.db.get_value(
        "User Permission", 
        {"user": frappe.session.user, "allow": "Company", "is_default": 1}, 
        "for_value"
    )
    if user_company:
        return user_company

    return (
        frappe.defaults.get_user_default("Company")
        or frappe.db.get_single_value("Global Defaults", "default_company")
        or ""
    )


def _assert_company_allowed(company: str) -> None:
    """La compañía llega del navegador: sin esta comprobación un usuario
    limitado a su compañía podía mandar otra, donde no tiene fila de FacEx
    Settings, y get_facex_permissions_for_company le devolvía acceso total.
    Solo aplica a usuarios con User Permission de Company (los demás siguen
    como antes); System Manager queda exento."""
    user = frappe.session.user
    # soporte_chappsa: un acceso de soporte aprobado para una compañía solo trabaja en ella,
    # aunque el usuario de soporte sea System Manager
    compania_soporte = getattr(frappe.local, "soporte_compania", None)
    if compania_soporte:
        if company != compania_soporte:
            frappe.throw(f"El acceso de soporte está limitado a la compañía '{compania_soporte}'.", frappe.PermissionError)
        return
    if user == "Administrator" or "System Manager" in frappe.get_roles():
        return
    cache = getattr(frappe.local, "facex_allowed_companies", None)
    if cache is None:
        cache = frappe.local.facex_allowed_companies = {}
    if user not in cache:
        cache[user] = set(frappe.get_all(
            "User Permission",
            filters={"user": user, "allow": "Company"},
            pluck="for_value",
        ))
    allowed = cache[user]
    if allowed and company not in allowed:
        frappe.throw(f"No tiene acceso a la compañía '{company}'.", frappe.PermissionError)


def get_company_abbr(company: str) -> str:
    """Retorna la abreviación de la compañía."""
    if not company:
        return ""
    return frappe.db.get_value("Company", company, "abbr") or ""


def filter_naming_series_for_company(series_list: list, company: str, establecimiento: str = None) -> list:
    """
    Filtra las series de numeración para que solo se muestren las compatibles
    con la compañía activa según la asociación en BFEL Document Map.
    Si se especifica establecimiento, también filtra por establecimiento.
    Despliega según el orden original en que se crearon en naming_series.
    """
    if not company:
        return series_list

    # 1. Obtener configuraciones BFEL activas de la compañía
    bfel_settings_list = frappe.get_all(
        "BFEL Settings",
        filters={"company": company, "enabled": 1},
        fields=["name"]
    )
    if not bfel_settings_list:
        return []

    settings_names = [s.name for s in bfel_settings_list]

    # 2. Obtener tipo de documentos (type_docdte) permitidos según BFEL Document Map
    map_filters = {
        "bfel_settings": ["in", settings_names],
        "enabled": 1,
        "erpnext_doctype": "Sales Invoice"
    }
    if establecimiento:
        map_filters["establecimiento"] = str(establecimiento)

    allowed_doc_maps = frappe.get_all(
        "BFEL Document Map",
        filters=map_filters,
        fields=["type_docdte"]
    )

    allowed_prefixes = {d.type_docdte.upper() for d in allowed_doc_maps if d.type_docdte}
    if not allowed_prefixes:
        return []

    # 3. Filtrar series_list manteniendo el orden original
    import re
    filtered = []
    for s in series_list:
        if not s:
            continue
        # Extraer el prefijo de la serie antes de cualquier delimitador (ej. de "FACT-.YYYY.-" extrae "FACT")
        parts = re.split(r'[-._/]', s)
        prefix = parts[0].strip().upper() if parts else ""
        if prefix in allowed_prefixes:
            filtered.append(s)

    return filtered



def create_custom_field_if_missing():
    """
    Crea el campo personalizado bfel_facex_multi en Sales Invoice si no existe.
    """
    if not frappe.db.exists("Custom Field", "Sales Invoice-bfel_facex_multi"):
        try:
            frappe.get_doc({
                "doctype": "Custom Field",
                "dt": "Sales Invoice",
                "fieldname": "bfel_facex_multi",
                "label": "Origen FacEx",
                "fieldtype": "Check",
                "insert_after": "naming_series",
                "default": "0",
                "read_only": 1,
                "no_copy": 1
            }).insert(ignore_permissions=True)
            frappe.db.commit()
        except Exception:
            frappe.log_error(frappe.get_traceback(), "FacEx Multi: create_custom_field_if_missing")


# Campos del módulo de pagos eFast. Los creó originalmente el patch
# v1_0.create_custom_fields; en algún sitio (p.ej. neko) el patch quedó
# registrado en Patch Log pero los campos NO existen — y `bench migrate` ya no
# lo vuelve a correr. Sin ellos truenan get_invoice_history, save_payments,
# get_invoice_payment_detail y analytics.get_customer_analytics. Este helper
# corre en cada `bench migrate` (after_migrate en hooks.py) y auto-repara.
_EFAST_PAYMENT_FIELDS = [
    {"fieldname": "custom_pagado", "label": "Pagado", "fieldtype": "Check",
     "default": "0", "insert_after": "outstanding_amount"},
    {"fieldname": "custom_efast_payments", "label": "Pagos eFast", "fieldtype": "Table",
     "options": "eFast Invoice Payment", "insert_after": "custom_pagado"},
]


def ensure_efast_payment_custom_fields():
    """Idempotente: recrea custom_pagado / custom_efast_payments en Sales Invoice
    si faltan (aunque el patch original figure aplicado)."""
    created = False
    for spec in _EFAST_PAYMENT_FIELDS:
        fname = spec["fieldname"]
        if frappe.db.exists("Custom Field", {"dt": "Sales Invoice", "fieldname": fname}):
            continue
        if spec["fieldtype"] == "Table" and not frappe.db.exists("DocType", spec.get("options")):
            frappe.log_error(
                f"FacEx Multi: no se puede crear {fname}: falta el DocType '{spec.get('options')}'",
                "ensure_efast_payment_custom_fields",
            )
            continue
        doc = frappe.new_doc("Custom Field")
        doc.dt = "Sales Invoice"
        for k, v in spec.items():
            setattr(doc, k, v)
        doc.module = "FacEx Multi"
        doc.insert(ignore_permissions=True)
        created = True
    if created:
        frappe.db.commit()
        frappe.clear_cache(doctype="Sales Invoice")


_PRICE_LIST_FIELDS = [
    {"fieldname": "custom_es_contra_entrega", "label": "Es Lista de Contra Entrega", "fieldtype": "Check",
     "default": "0", "insert_after": "selling",
     "description": "Las facturas emitidas con esta lista de precios se marcan automáticamente como Pago Contra Entrega (Cierre Diario, Historial)."},
]

_PAYMENT_TERMS_FIELDS = [
    {"fieldname": "custom_es_contra_entrega", "label": "Es Condición de Pago Contra Entrega", "fieldtype": "Check",
     "default": "0", "insert_after": "template_name",
     "description": "Las facturas emitidas con esta condición de pago (ej. \"Contra entrega (COD) (CP-COD)\") se marcan automáticamente como Pago Contra Entrega (Cierre Diario, Historial)."},
    {"fieldname": "custom_lista_precios_contra_entrega", "label": "Lista de Precios Contra Entrega (FacEx)", "fieldtype": "Link",
     "options": "Price List", "insert_after": "custom_es_contra_entrega",
     "depends_on": "eval:doc.custom_es_contra_entrega",
     "description": "Al elegir esta condición de pago en FacEx Clásico / FacEx Screen se cambia automáticamente a esta lista de precios (y al elegir la lista, a esta condición). Vacío = se usa la única lista marcada \"Es Lista de Contra Entrega\" habilitada para el usuario."},
]


def ensure_price_list_contra_entrega_field():
    """Idempotente: crea el check 'Es Lista de Contra Entrega' en Price List si falta."""
    created = False
    for spec in _PRICE_LIST_FIELDS:
        fname = spec["fieldname"]
        if frappe.db.exists("Custom Field", {"dt": "Price List", "fieldname": fname}):
            continue
        doc = frappe.new_doc("Custom Field")
        doc.dt = "Price List"
        for k, v in spec.items():
            setattr(doc, k, v)
        doc.module = "FacEx Multi"
        doc.insert(ignore_permissions=True)
        created = True
    if created:
        frappe.db.commit()
        frappe.clear_cache(doctype="Price List")


def ensure_payment_terms_contra_entrega_field():
    """Idempotente: crea el check 'Es Condición de Pago Contra Entrega' en
    Payment Terms Template si falta."""
    created = False
    for spec in _PAYMENT_TERMS_FIELDS:
        fname = spec["fieldname"]
        if frappe.db.exists("Custom Field", {"dt": "Payment Terms Template", "fieldname": fname}):
            continue
        doc = frappe.new_doc("Custom Field")
        doc.dt = "Payment Terms Template"
        for k, v in spec.items():
            setattr(doc, k, v)
        doc.module = "FacEx Multi"
        doc.insert(ignore_permissions=True)
        created = True
    if created:
        frappe.db.commit()
        frappe.clear_cache(doctype="Payment Terms Template")


def sync_contra_entrega_from_price_list(doc, method=None):
    """Hook Sales Invoice.validate — única fuente de bfel_pago_contra_entrega,
    detectado automáticamente por cualquiera de estas 3 señales (ya no se
    elige a mano como forma de pago, ver facex.js _payment_row_html y
    facex_screen.js _render_payment_view):
      1. Tiene al menos una Guía de Transporte asociada (bfel_guias_transportista) —
         si hay guía, es porque el transportista cobra al entregar.
      2. La lista de precios de la factura está marcada como "Es Lista de
         Contra Entrega" (Price List.custom_es_contra_entrega).
      3. La condición de pago de la factura está marcada como "Es Condición
         de Pago Contra Entrega" (Payment Terms Template.custom_es_contra_entrega,
         ej. "Contra entrega (COD) (CP-COD)").
    Solo se ACTIVA, nunca se desactiva — mismo criterio que save_payments más
    abajo — para no pisar un valor ya puesto por otro origen."""
    if not doc.meta.has_field("bfel_pago_contra_entrega") or doc.get("bfel_pago_contra_entrega"):
        return
    if doc.get("bfel_guias_transportista"):
        doc.bfel_pago_contra_entrega = 1
        return
    if doc.selling_price_list and cint(
        frappe.db.get_value("Price List", doc.selling_price_list, "custom_es_contra_entrega")
    ):
        doc.bfel_pago_contra_entrega = 1
        return
    if doc.get("payment_terms_template") and cint(
        frappe.db.get_value("Payment Terms Template", doc.payment_terms_template, "custom_es_contra_entrega")
    ):
        doc.bfel_pago_contra_entrega = 1


@frappe.whitelist()
def get_contra_entrega_links(company: str = None) -> dict:
    """Vínculo Condición de Pago ⇄ Lista de Precios Contra Entrega para que los
    pages sincronicen una al elegir la otra (ver facex.js / facex_screen.js
    `_cod_sync_*`). Todo sale de los checks `custom_es_contra_entrega`:
      terms  → condiciones de pago marcadas.
      lists  → listas marcadas, habilitadas, de venta y de la compañía (o sin
               compañía), acotadas a las listas seleccionables del usuario
               cuando tiene restricción.
      map    → {condición: lista} explícito (Payment Terms
               Template.custom_lista_precios_contra_entrega).
    El cliente resuelve: lista para T = map[T] o la única de `lists`;
    condición para L = la T con map[T] == L o la única de `terms`."""
    company = get_effective_company(company)
    out = {"terms": [], "lists": [], "map": {}}
    pt_meta = frappe.get_meta("Payment Terms Template")
    if pt_meta.has_field("custom_es_contra_entrega"):
        fields = ["name"] + (["custom_lista_precios_contra_entrega"] if pt_meta.has_field("custom_lista_precios_contra_entrega") else [])
        for t in frappe.get_all("Payment Terms Template", filters={"custom_es_contra_entrega": 1}, fields=fields, order_by="name"):
            out["terms"].append(t.name)
            if t.get("custom_lista_precios_contra_entrega"):
                out["map"][t.name] = t.custom_lista_precios_contra_entrega
    if frappe.get_meta("Price List").has_field("custom_es_contra_entrega"):
        from facex_multi.api.permissions import get_facex_allowed_price_lists
        allowed = get_facex_allowed_price_lists(company)
        filters = {"custom_es_contra_entrega": 1, "enabled": 1, "selling": 1}
        rows = frappe.get_all("Price List", filters=filters, fields=["name", "bfel_company"], order_by="name")
        for r in rows:
            if r.get("bfel_company") and company and r.bfel_company != company:
                continue
            if allowed is not None and r.name not in allowed:
                continue
            out["lists"].append(r.name)
    return out


# ---------------------------------------------------------------------------
# 1. Defaults para nueva factura
# ---------------------------------------------------------------------------

@frappe.whitelist()
def get_user_companies():
    """Retorna las compañías permitidas para el usuario actual según User Permission."""
    perms = frappe.get_all(
        "User Permission",
        filters={"user": frappe.session.user, "allow": "Company"},
        pluck="for_value"
    )
    if perms:
        return perms
    if "System Manager" in frappe.get_roles():
        return frappe.get_all("Company", filters={"is_group": 0}, pluck="name", order_by="name asc")
    return []


@frappe.whitelist()
def set_active_company(company: str):
    """Establece la compañía activa para el usuario actual como is_default en User Permission."""
    company = (company or "").strip()
    if not company:
        frappe.throw("Compañía inválida.")

    # Validar que el usuario tiene permiso para esta compañía (o es System Manager)
    allowed = get_user_companies()
    if company not in allowed and "System Manager" not in frappe.get_roles():
        frappe.throw(f"No tiene permiso para la compañía '{company}'.")

    # Quitar is_default de las compañías actuales
    existing = frappe.get_all(
        "User Permission",
        filters={"user": frappe.session.user, "allow": "Company"},
        fields=["name", "for_value", "is_default"]
    )
    for perm in existing:
        if perm.is_default or perm.for_value == company:
            doc = frappe.get_doc("User Permission", perm.name)
            doc.is_default = 1 if perm.for_value == company else 0
            doc.save(ignore_permissions=True)

    frappe.db.commit()
    return {"success": True, "company": company}


@frappe.whitelist()
def get_warehouses(company: str = None, operacion: str = None):
    """
    Retorna los almacenes activos de la compañía actual, acotados a las
    bodegas habilitadas del usuario en FacEx Settings (grid
    bodegas_habilitadas). Sin restricción configurada → todas las bodegas
    de la compañía (retrocompatible). Fuente central: la usan directo
    facex.js/facex_screen.js y, vía get_inventory_defaults(), FacEx
    Inventario — filtrar aquí propaga la restricción a todos esos selectores.

    `operacion` ("venta", "compra", "entrada", "salida", "transferencia")
    acota además a las bodegas que tienen marcada esa operación en el grid.
    Sin `operacion` se devuelve la capa de visibilidad completa, que es la que
    necesitan los reportes.
    """
    company = get_effective_company(company)
    filters = {"company": company, "is_group": 0, "disabled": 0}

    from facex_multi.api.permissions import get_facex_allowed_warehouses
    allowed = get_facex_allowed_warehouses(company, operacion)
    if allowed is not None:
        filters["name"] = ["in", allowed]

    return frappe.get_all(
        "Warehouse",
        filters=filters,
        fields=["name"],
        order_by="name asc",
        pluck="name"
    )


@frappe.whitelist()
def get_defaults(company: str = None):
    """
    Retorna valores por defecto para inicializar una nueva factura:
    naming_series, company, warehouse, cost_center, currency, taxes_and_charges.
    """
    create_custom_field_if_missing()
    
    # Resolver la compañía efectiva
    company = get_effective_company(company)

    # Obtener establecimientos de la compañía
    establishments = []
    try:
        bfel_settings_list = frappe.get_all(
            "BFEL Settings",
            filters={"company": company, "enabled": 1},
            fields=["name"]
        )
        if bfel_settings_list:
            settings_name = bfel_settings_list[0].name
            raw_est = frappe.get_all(
                "BFEL Establecimientos",
                filters={"parent": settings_name, "activo": 1},
                fields=["establecimiento_id", "nombre_establecimiento", "subnombre_establecimiento", "logo", "activo"],
                order_by="establecimiento_id asc"
            )
            for r in raw_est:
                establishments.append({
                    "establecimiento_id": r.establecimiento_id,
                    "nombre_establecimiento": r.nombre_establecimiento,
                    "subnombre_establecimiento": r.subnombre_establecimiento,
                    "logo": r.logo,
                    "activo": r.activo
                })
    except Exception:
        pass

    if not establishments:
        company_logo = frappe.db.get_value("Company", company, "company_logo") or ""
        establishments.append({
            "establecimiento_id": 1,
            "nombre_establecimiento": company,
            "subnombre_establecimiento": company,
            "logo": company_logo,
            "activo": 1
        })

    # Filtrar por el primer establecimiento activo por defecto
    default_est = establishments[0]["establecimiento_id"] if establishments else None
    # Series de Factura del usuario (FacEx Settings → Config. Compañía →
    # todas las compatibles); la por defecto va primero. Ver api/series.py.
    from facex_multi.api.series import get_series, TIPO_FACTURA
    naming_series = get_series(company, TIPO_FACTURA, default_est)

    from facex_multi.api.permissions import get_facex_allowed_warehouses
    allowed_warehouses = get_facex_allowed_warehouses(company, "venta")

    # Almacén por defecto — acotado a las bodegas del usuario habilitadas para venta
    default_warehouse = frappe.defaults.get_user_default("Warehouse") or ""
    if default_warehouse and allowed_warehouses is not None and default_warehouse not in allowed_warehouses:
        default_warehouse = ""
    if not default_warehouse:
        wh_filters = {"company": company, "is_group": 0, "disabled": 0}
        if allowed_warehouses is not None:
            wh_filters["name"] = ["in", allowed_warehouses]
        default_warehouse = frappe.db.get_value("Warehouse", wh_filters, "name") or ""

    # Centro de costo por defecto
    default_cost_center = (
        frappe.defaults.get_user_default("Cost Center")
        or frappe.db.get_value("Cost Center",
            {"company": company, "is_group": 0, "disabled": 0},
            "name")
        or ""
    )

    # Plantilla de impuestos por defecto
    default_taxes = (
        frappe.db.get_value("Sales Taxes and Charges Template",
            {"company": company, "is_default": 1},
            "name")
        or frappe.db.get_value("Sales Taxes and Charges Template",
            {"company": company, "disabled": 0},
            "name",
            order_by="creation asc")
        or ""
    )

    # Moneda con la que arranca una factura nueva: la por defecto de FacEx
    # Configuración de Compañía (multimoneda) o, sin configurar, la de la empresa.
    from facex_multi.api.moneda import get_currency_config
    currency = get_currency_config(company)["por_defecto"]

    # Selling Settings no tiene campo payment_terms en ERPNext v15
    default_payment_terms = ""

    from facex_multi.api.permissions import (
        get_facex_permissions_for_company, get_facex_company_config,
        get_facex_default_warehouse, get_facex_can_delete_held_sales,
        get_facex_can_cancel_invoices, get_facex_can_access_pos,
        get_facex_can_access_inventory_menu, get_facex_can_edit_guias_transporte,
        get_facex_can_administer_transportistas, get_facex_can_view_transporte_reportes,
        get_facex_can_upload_liquidaciones_transporte, get_facex_can_view_transporte_menu,
        get_facex_can_view_transporte_kpis, get_facex_default_sales_partner,
        get_facex_can_edit_price, get_facex_default_price_list,
        get_facex_allowed_price_lists, get_facex_can_view_costs,
        get_facex_can_view_familias, get_facex_can_maintain_familias,
        get_facex_can_view_item_groups, get_facex_can_maintain_item_groups,
        get_facex_can_view_seguridad, get_facex_can_reset_password,
        get_facex_default_bfel_status, get_facex_is_gerencia,
        get_facex_can_create_cierres, get_facex_can_download_xml,
        get_facex_can_change_password,
    )
    permissions = get_facex_permissions_for_company(company)
    permissions["puede_crear_cierres"] = int(get_facex_can_create_cierres(company))
    # Sitio sin migrar (bench compartido) → el módulo Cierre Diario no aparece
    permissions["cierre_diario_instalado"] = int(
        frappe.db.table_exists("FacEx Cierre Diario")
        and bool(get_facex_company_config(company).get("maneja_cierre_diario"))
    )
    permissions["puede_consultar_familias"] = int(get_facex_can_view_familias(company))
    permissions["puede_mantener_familias"] = int(get_facex_can_maintain_familias(company))
    permissions["puede_consultar_grupo_items"] = int(get_facex_can_view_item_groups(company))
    permissions["puede_mantener_grupo_items"] = int(get_facex_can_maintain_item_groups(company))
    permissions["puede_ver_facex_settings"] = int(get_facex_can_view_seguridad(company))
    permissions["puede_resetear_password"] = int(get_facex_can_reset_password(company))
    permissions["puede_cambiar_password"] = int(get_facex_can_change_password(company))
    permissions["puede_ver_costos"] = int(get_facex_can_view_costs(company))
    permissions["puede_editar_precio"] = int(get_facex_can_edit_price(company))
    from facex_multi.api.permissions import get_facex_can_edit_exchange_rate
    permissions["edita_tipo_cambio"] = int(get_facex_can_edit_exchange_rate(company))
    permissions["puede_eliminar_ventas_espera"] = int(get_facex_can_delete_held_sales(company))
    permissions["puede_anular_facturas"] = int(get_facex_can_cancel_invoices(company))
    permissions["permite_descargar_xml"] = int(get_facex_can_download_xml(company))
    permissions["puede_ver_pos"] = int(get_facex_can_access_pos(company))
    permissions["puede_ver_menu_inventario"] = int(get_facex_can_access_inventory_menu(company))
    permissions["puede_editar_guias_transporte"] = int(get_facex_can_edit_guias_transporte(company))
    permissions["puede_administrar_transportistas"] = int(get_facex_can_administer_transportistas(company))
    permissions["puede_ver_reportes_transporte"] = int(get_facex_can_view_transporte_reportes(company))
    permissions["puede_cargar_liquidaciones_transporte"] = int(get_facex_can_upload_liquidaciones_transporte(company))
    permissions["puede_ver_menu_transporte"] = int(get_facex_can_view_transporte_menu(company))
    permissions["puede_ver_kpis_transporte"] = int(get_facex_can_view_transporte_kpis(company))
    # Alcance de datos y permisos que antes dependían del Rol (Clasificación)
    # «Gerencia» (hoy informativo). es_gerencia se conserva como nombre para
    # Cierre Diario: significa «supervisa los cierres de todos».
    from facex_multi.api.permissions import (
        get_facex_can_see_all_report_warehouses, get_facex_can_supervise_cierres,
        get_facex_inventory_scope, get_facex_purchase_scope, get_facex_sales_scope,
    )
    permissions["es_gerencia"] = int(get_facex_can_supervise_cierres(company))
    permissions["alcance_ventas"] = get_facex_sales_scope(company)
    permissions["alcance_inventario"] = get_facex_inventory_scope(company)
    permissions["alcance_compras"] = get_facex_purchase_scope(company)
    permissions["reportes_todas_bodegas"] = int(get_facex_can_see_all_report_warehouses(company))
    company_config = get_facex_company_config(company)
    default_pos_warehouse = get_facex_default_warehouse(company)
    default_sales_partner = get_facex_default_sales_partner(company)

    from facex_multi.api.permissions import get_facex_user_sales_partner
    from facex_multi.api.whatsapp import get_wa_for_user, is_company_wa_on
    # El vendedor queda BLOQUEADO cuando el usuario está limitado a un socio
    # (socio_venta_por_defecto asignado) — no puede facturar a nombre de otro.
    fixed_sales_partner = get_facex_user_sales_partner(company)
    if fixed_sales_partner:
        default_sales_partner = fixed_sales_partner
    default_price_list = get_facex_default_price_list(company)
    allowed_price_lists = get_facex_allowed_price_lists(company)

    return {
        "company": company,
        "naming_series": naming_series,
        "establishments": establishments,
        "default_warehouse": default_warehouse,
        "default_cost_center": default_cost_center,
        "default_taxes_and_charges": default_taxes,
        "default_payment_terms_template": default_payment_terms,
        "currency": currency,
        "posting_date": today(),
        "due_date": today(),
        "bfel_status_options": ["01 Enviar", "00 No enviar"],
        "bfel_status_default": get_facex_default_bfel_status(company),
        "permissions": permissions,
        "company_config": company_config,
        # «Enviar por WhatsApp»: solo lo que este usuario puede enviar (ver api/whatsapp.py)
        "wa": get_wa_for_user(company),
        # ¿La compañía habilitó «Enviar por WhatsApp»? (si no, el POS conserva su botón de siempre)
        "wa_company": bool(is_company_wa_on(company)),
        "default_pos_warehouse": default_pos_warehouse,
        "default_sales_partner": default_sales_partner,
        "default_sales_partner_locked": bool(fixed_sales_partner),
        "default_price_list": default_price_list,
        "allowed_price_lists": allowed_price_lists,
        # UdM por defecto para ítems nuevos en Mantenimiento (Stock Settings)
        "default_stock_uom": frappe.db.get_single_value("Stock Settings", "stock_uom") or "Nos",
    }


@frappe.whitelist()
def get_invoice_history(company: str = None, from_date: str = None, to_date: str = None):
    """Lista de facturas emitidas (cualquier estado) en un rango de fechas.
    Por defecto: del primer día del mes actual a hoy."""
    if not has_efast_permission():
        frappe.throw("No tiene permisos para realizar esta acción.", frappe.PermissionError)

    company = get_effective_company(company)
    today_date = getdate(today())
    from_date = getdate(from_date) if from_date else today_date.replace(day=1)
    to_date = getdate(to_date) if to_date else today_date

    from facex_multi.api.permissions import get_facex_user_sales_partner
    _si_filters = {
        "company": company,
        "posting_date": ["between", [from_date, to_date]],
    }
    _sp = get_facex_user_sales_partner(company)
    if _sp:
        _si_filters["sales_partner"] = _sp

    # OJO: `get_all` ignora los hooks de permisos, así que el corte por inicio
    # de operación va explícito en los filtros (ver api.corte).
    from facex_multi.api.corte import invoice_corte_filters
    rows = frappe.get_all(
        "Sales Invoice",
        filters=_si_filters,
        or_filters=invoice_corte_filters(company) or None,
        fields=["name", "customer", "customer_name", "bfel_nombre", "posting_date", "grand_total", "currency", "docstatus", "bfel_status", "bfel_uuid", "custom_pagado"],
        order_by="posting_date desc, creation desc",
        limit_page_length=500,
    )
    from facex_multi.api.cliente_generico import apply_display
    apply_display(rows)

    if rows:
        guia_parents = frappe.get_all(
            "FacEx Guia Transportista",
            filters={"parenttype": "Sales Invoice", "parent": ["in", [r.name for r in rows]]},
            pluck="parent",
        )
        guia_map = Counter(guia_parents)
        for r in rows:
            r["guias_count"] = guia_map.get(r.name, 0)

    return rows


@frappe.whitelist()
def get_invoice_payment_detail(name: str):
    """Detalle de pago (custom_efast_payments) de una factura, para el icono
    de Pago del Historial en FacEx Screen."""
    if not has_efast_permission():
        frappe.throw("No tiene permisos para realizar esta acción.", frappe.PermissionError)

    name = (name or "").strip()
    if not name:
        frappe.throw("Factura no especificada.")

    invoice = frappe.db.get_value(
        "Sales Invoice", name,
        ["name", "grand_total", "outstanding_amount", "custom_pagado"],
        as_dict=True,
    )
    if not invoice:
        frappe.throw(f"Factura {name} no encontrada.")

    payments = frappe.get_all(
        "eFast Invoice Payment",
        filters={"parenttype": "Sales Invoice", "parent": name},
        fields=["payment_method", "payment_date", "reference", "amount"],
        order_by="idx asc",
    )

    # Saldo contra el total certificado en SAT (`grand_total`, sin el redondeo
    # de ERPNext) menos los pagos eFast. `outstanding_amount` no sirve aquí: no
    # baja mientras el Payment Entry siga en borrador y además está redondeado.
    invoice.saldo = max(flt(invoice.grand_total) - sum(flt(p.amount) for p in payments), 0.0)

    return {"invoice": invoice, "payments": payments}


@frappe.whitelist()
def get_held_sales(company: str = None):
    """Ventas suspendidas (borradores) desde FacEx Screen, pendientes de retomar.
    Trae sales_partner/owner además de los campos básicos para que la pantalla
    pueda filtrar por fecha/vendedor/usuario creador sin llamadas adicionales."""
    if not has_efast_permission():
        frappe.throw("No tiene permisos para realizar esta acción.", frappe.PermissionError)

    company = get_effective_company(company)

    from facex_multi.api.permissions import get_facex_user_sales_partner
    _held_filters = {
        "company": company,
        "docstatus": 0,
        "bfel_venta_suspendida": 1,
    }
    _sp = get_facex_user_sales_partner(company)
    if _sp:
        _held_filters["sales_partner"] = _sp

    # `get_all` ignora los hooks de permisos: el corte va en los filtros.
    from facex_multi.api.corte import invoice_corte_filters
    rows = frappe.get_all(
        "Sales Invoice",
        filters=_held_filters,
        or_filters=invoice_corte_filters(company) or None,
        fields=["name", "customer", "customer_name", "bfel_nombre", "posting_date", "grand_total", "sales_partner", "owner"],
        order_by="modified desc",
        limit_page_length=200,
    )
    from facex_multi.api.cliente_generico import apply_display
    apply_display(rows)
    owners = list({r["owner"] for r in rows if r.get("owner")})
    fullnames = {}
    if owners:
        for u in frappe.get_all("User", filters={"name": ["in", owners]}, fields=["name", "full_name"]):
            fullnames[u["name"]] = u["full_name"] or u["name"]
    for r in rows:
        r["owner_fullname"] = fullnames.get(r.get("owner"), r.get("owner") or "")
    return rows


@frappe.whitelist()
def delete_held_sale(name: str):
    """Elimina definitivamente una venta en espera (borrador suspendido desde
    FacEx Screen). Requiere el permiso dedicado (deny-by-default, ver
    permissions.get_facex_can_delete_held_sales) — es irreversible."""
    from facex_multi.api.permissions import get_facex_can_delete_held_sales

    name = (name or "").strip()
    doc = frappe.get_doc("Sales Invoice", name)

    if not get_facex_can_delete_held_sales(doc.company):
        frappe.throw("No tiene permisos para eliminar ventas en espera.", frappe.PermissionError)

    # Salvaguarda: solo se permite borrar por esta vía documentos que
    # realmente son borradores suspendidos de FacEx Screen — nunca facturas
    # validadas ni borradores de otro origen que coincidan por casualidad.
    if doc.docstatus != 0 or not doc.get("bfel_venta_suspendida"):
        frappe.throw("Este documento no es una venta en espera; no se puede eliminar por esta vía.")

    frappe.delete_doc("Sales Invoice", name, ignore_permissions=True)
    frappe.db.commit()
    return {"success": True}


@frappe.whitelist()
def delete_draft_invoice(name: str):
    """Elimina definitivamente una factura en Borrador desde FacEx Clásico.
    Reutiliza el permiso puede_eliminar_ventas_espera (deny-by-default, ver
    permissions.get_facex_can_delete_held_sales), evaluado contra la compañía
    de la factura. Solo docstatus=0: una factura validada se anula, no se borra."""
    from facex_multi.api.permissions import get_facex_can_delete_held_sales

    name = (name or "").strip()
    doc = frappe.get_doc("Sales Invoice", name)

    if not get_facex_can_delete_held_sales(doc.company):
        frappe.throw("No tiene permisos para eliminar facturas en borrador.", frappe.PermissionError)

    if doc.docstatus != 0:
        frappe.throw("Solo se pueden eliminar facturas en estado Borrador.")

    # Payment Entries que referencian el borrador: los borradores se eliminan
    # junto con la factura; uno ya validado bloquea (hay que cancelarlo antes).
    for pe_name in set(frappe.get_all(
        "Payment Entry Reference",
        filters={"reference_doctype": "Sales Invoice", "reference_name": name},
        pluck="parent",
    )):
        if frappe.db.get_value("Payment Entry", pe_name, "docstatus") == 0:
            frappe.delete_doc("Payment Entry", pe_name, ignore_permissions=True)
        else:
            frappe.throw(f"La factura tiene el pago {pe_name} validado; cancélelo antes de eliminarla.")

    frappe.delete_doc("Sales Invoice", name, ignore_permissions=True)
    frappe.db.commit()
    return {"success": True}


# ---------------------------------------------------------------------------
# Envíos Pendientes de Guía (Pago Contra Entrega sin guía capturada)
# ---------------------------------------------------------------------------
# Análogo a Ventas en Espera: permite "saltar" el llenado de la guía al
# cerrar una venta contra entrega y completarla después, sin reabrir el
# resto de la factura ya sometida/certificada.

@frappe.whitelist()
def get_pending_guias(company: str = None):
    """Facturas Contra Entrega ya sometidas que todavía no tienen ninguna
    guía capturada. bfel_guias_transportista es allow_on_submit=1, así que
    se pueden completar después vía save_guias_transporte."""
    if not has_efast_permission():
        frappe.throw("No tiene permisos para realizar esta acción.", frappe.PermissionError)

    company = get_effective_company(company)

    from facex_multi.api.permissions import get_facex_invoice_partner_sql, get_facex_sales_scope_sql
    sp_cond, sp_params = get_facex_invoice_partner_sql(company, alias="si")
    sp_filter = f"and {sp_cond}" if sp_cond else ""
    sc_cond, sc_params = get_facex_sales_scope_sql(company, "si")
    if sc_cond:
        sp_filter += f" and {sc_cond}"
        sp_params = {**sp_params, **sc_params}
    # Corte por inicio de operación (ver api.corte).
    from facex_multi.api.corte import invoice_corte_sql
    co_cond, co_params = invoice_corte_sql(company, alias="si")
    if co_cond:
        sp_filter += f" and {co_cond}"
        sp_params = {**sp_params, **co_params}

    from facex_multi.api.cliente_generico import display_name_sql
    return frappe.db.sql(
        f"""
        select si.name, {display_name_sql("si")} as customer_name, si.posting_date, si.grand_total
        from `tabSales Invoice` si
        where si.docstatus = 1
          and si.company = %(company)s
          and si.bfel_pago_contra_entrega = 1
          {sp_filter}
          and not exists (
            select 1 from `tabFacEx Guia Transportista` g
            where g.parent = si.name and g.parenttype = 'Sales Invoice'
          )
        order by si.modified desc
        limit 200
        """,
        {"company": company, **sp_params},
        as_dict=True,
    )


@frappe.whitelist()
def save_guias_transporte(invoice_name: str, guias_json: str):
    """Agrega guías de transporte a una factura Contra Entrega YA SOMETIDA,
    sin tocar el resto del documento. La tabla es allow_on_submit=1 y el
    guardado dispara el validate() normal de Sales Invoice, incluyendo el
    hook guard_guias_transporte_permission — el permiso se sigue
    respetando igual que al editar guías antes de someter."""
    guias = frappe.parse_json(guias_json) or []
    if not isinstance(guias, list) or not guias:
        frappe.throw("Debe incluir al menos una guía.")

    doc = frappe.get_doc("Sales Invoice", invoice_name)
    from facex_multi.api.permissions import assert_facex_invoice_in_sales_scope
    assert_facex_invoice_in_sales_scope(doc)

    if doc.docstatus != 1:
        frappe.throw("Esta factura no está sometida; use el flujo normal de guardado.")
    if not doc.get("bfel_pago_contra_entrega"):
        # Caso de reintento (ver _save_contra_entrega_then_submit en
        # facex_screen.js): la factura pudo quedar sometida con otro método
        # antes de que el cajero cambiara a Contra Entrega. bfel_pago_contra_entrega
        # también es allow_on_submit=1, así que se puede marcar aquí en vez de
        # bloquear y perder las guías capturadas.
        doc.bfel_pago_contra_entrega = 1

    for guia_row in guias:
        guia_row.pop("name", None)
        doc.append("bfel_guias_transportista", guia_row)

    doc.save()
    frappe.db.commit()
    return _safe_doc_dict(doc)


@frappe.whitelist()
def get_guias_transporte(company: str = None, estado_entrega: str = None, transportista: str = None, limit: int = 200):
    """Lista de guías de transporte YA capturadas (para la tarjeta "Guías" del
    hub de Transporte en FacEx Screen — a diferencia de get_pending_guias, que
    solo lista facturas SIN guía). Mismo permiso que gobierna captura/edición
    de guías."""
    from facex_multi.api.permissions import get_facex_can_edit_guias_transporte

    company = get_effective_company(company)
    if not get_facex_can_edit_guias_transporte(company):
        frappe.throw("No tiene permisos para ver/editar guías de transporte.", frappe.PermissionError)

    conditions = ["si.company = %(company)s", "si.docstatus = 1"]
    values = {"company": company, "limit": int(limit or 200)}

    from facex_multi.api.permissions import get_facex_invoice_partner_sql, get_facex_sales_scope_sql
    from facex_multi.api.corte import invoice_corte_sql
    for cond, params in (get_facex_invoice_partner_sql(company, alias="si"),
                         get_facex_sales_scope_sql(company, "si"),
                         invoice_corte_sql(company, alias="si")):
        if cond:
            conditions.append(cond)
            values.update(params)

    if estado_entrega:
        conditions.append("g.estado_entrega = %(estado_entrega)s")
        values["estado_entrega"] = estado_entrega
    if transportista:
        conditions.append("g.transportista = %(transportista)s")
        values["transportista"] = transportista

    where_clause = " and ".join(conditions)

    from facex_multi.api.cliente_generico import display_name_sql
    return frappe.db.sql(
        f"""
        select
            g.name as guia_name, g.parent as sales_invoice, g.numero_guia, g.transportista,
            g.estado_entrega, g.piezas, g.destino, g.monto_cod, g.fecha_envio,
            g.liquidado, {display_name_sql("si")} as customer_name
        from `tabFacEx Guia Transportista` g
        inner join `tabSales Invoice` si on si.name = g.parent
        where g.parenttype = 'Sales Invoice' and {where_clause}
        order by g.fecha_envio desc, g.modified desc
        limit %(limit)s
        """,
        values,
        as_dict=True,
    )


@frappe.whitelist()
def update_guia_estado(sales_invoice: str, guia_name: str, estado_entrega: str):
    """Cambia el estado de entrega de UNA guía ya capturada. Pasa por
    doc.save() del Sales Invoice (no frappe.client.set_value directo sobre el
    child doctype) para que guard_guias_transporte_permission — el hook de
    validate que compara la tabla completa antes/después — se siga
    disparando y respete puede_editar_guias_transporte; escribir el child
    table por fuera del ciclo de guardado del padre saltaría ese chequeo."""
    valid_estados = ["Pendiente", "Recolectado", "En tránsito", "Entregado", "Anulado"]
    if estado_entrega not in valid_estados:
        frappe.throw("Estado de entrega no válido.")

    doc = frappe.get_doc("Sales Invoice", sales_invoice)
    from facex_multi.api.permissions import assert_facex_invoice_in_sales_scope
    assert_facex_invoice_in_sales_scope(doc)
    row = next((r for r in doc.bfel_guias_transportista if r.name == guia_name), None)
    if not row:
        frappe.throw("No se encontró la guía indicada en esta factura.")

    row.estado_entrega = estado_entrega
    doc.save()
    frappe.db.commit()
    return {"name": row.name, "estado_entrega": row.estado_entrega}


@frappe.whitelist()
def get_transporte_kpis(company: str = None, days: int = 14):
    """KPIs para el panel de Transporte de FacEx Screen: guías por estado de
    entrega, envíos por día (últimos `days` días) y monto COD pendiente de
    liquidar. Gateado por puede_ver_kpis_transporte (System Manager bypass)."""
    from facex_multi.api.permissions import get_facex_can_view_transporte_kpis

    company = get_effective_company(company)
    if not get_facex_can_view_transporte_kpis(company):
        frappe.throw("No tiene permisos para ver los KPIs de transporte.", frappe.PermissionError)

    days = int(days or 14)

    from facex_multi.api.permissions import get_facex_invoice_partner_sql, get_facex_sales_scope_sql
    sp_cond, sp_params = get_facex_invoice_partner_sql(company, alias="si")
    sp_and = f"and {sp_cond}" if sp_cond else ""
    sc_cond, sc_params = get_facex_sales_scope_sql(company, "si")
    if sc_cond:
        sp_and += f" and {sc_cond}"
        sp_params = {**sp_params, **sc_params}
    # Corte por inicio de operación (ver api.corte).
    from facex_multi.api.corte import invoice_corte_sql
    co_cond, co_params = invoice_corte_sql(company, alias="si")
    if co_cond:
        sp_and += f" and {co_cond}"
        sp_params = {**sp_params, **co_params}

    por_estado = frappe.db.sql(
        f"""
        select g.estado_entrega as estado, count(g.name) as total
        from `tabFacEx Guia Transportista` g
        inner join `tabSales Invoice` si on si.name = g.parent
        where g.parenttype = 'Sales Invoice' and si.company = %(company)s and si.docstatus = 1 {sp_and}
        group by g.estado_entrega
        """,
        {"company": company, **sp_params},
        as_dict=True,
    )

    por_dia = frappe.db.sql(
        f"""
        select g.fecha_envio as fecha, count(g.name) as total
        from `tabFacEx Guia Transportista` g
        inner join `tabSales Invoice` si on si.name = g.parent
        where g.parenttype = 'Sales Invoice' and si.company = %(company)s and si.docstatus = 1 {sp_and}
            and g.fecha_envio is not null and g.fecha_envio >= %(from_date)s
        group by g.fecha_envio
        order by g.fecha_envio asc
        """,
        {"company": company, "from_date": add_days(today(), -(days - 1)), **sp_params},
        as_dict=True,
    )

    # Remanente por guía: si liquidado=0 nunca hubo match, pendiente es el
    # Monto COD completo. Si liquidado=1, monto_pendiente ya trae el
    # remanente real (Monto COD - Valor Comisión - Monto Liquidado de la
    # fila que hizo match, ver FacExLiquidacionTransportista.match_guias) —
    # salvo en guías que ya estaban liquidado=1 ANTES de que existiera esta
    # columna, donde monto_pendiente sigue NULL hasta que su liquidación se
    # vuelva a guardar; ahí se asume 0 (mismo criterio que el comportamiento
    # previo: liquidado=1 significaba "ya cubierto por completo").
    cod_pendiente = frappe.db.sql(
        f"""
        select coalesce(sum(case when g.liquidado = 0 then g.monto_cod else coalesce(g.monto_pendiente, 0) end), 0) as total,
            coalesce(sum(case when (case when g.liquidado = 0 then g.monto_cod else coalesce(g.monto_pendiente, 0) end) > 0.005 then 1 else 0 end), 0) as cantidad
        from `tabFacEx Guia Transportista` g
        inner join `tabSales Invoice` si on si.name = g.parent
        where g.parenttype = 'Sales Invoice' and si.company = %(company)s and si.docstatus = 1 {sp_and}
            and g.estado_entrega != 'Anulado'
        """,
        {"company": company, **sp_params},
        as_dict=True,
    )[0]

    return {
        "por_estado": por_estado,
        "por_dia": por_dia,
        "cod_pendiente": cod_pendiente,
        "days": days,
    }


def _cierre_bloqueo_de_pago(pe_posting_date, invoice_name) -> dict:
    """¿Un Cierre Diario CERRADO impide cancelar este abono? Misma regla que
    api.cierre.guard_payment_entry_cancel (se reutilizan sus helpers para no
    tener dos versiones de la verdad), pero informando en vez de tronar: así la
    pantalla puede avisar ANTES y decir qué cierre hay que reabrir. Un cierre
    en «Reabierto» no bloquea — es justo el caso que el usuario necesita."""
    from facex_multi.api import cierre as _cierre

    si = frappe.db.get_value(
        "Sales Invoice", invoice_name, ["company", "owner", "posting_date", "naming_series"], as_dict=True
    )
    if not si:
        return {}
    cerrados = _cierre._closed_dates(si.company, si.owner, si.naming_series)
    if not cerrados:
        return {}
    if not _cierre._row_frozen(pe_posting_date, si.posting_date, cerrados):
        return {}
    fecha = si.posting_date if getdate(si.posting_date) in cerrados else pe_posting_date
    return {
        "cierre": _cierre._closed_name(si.company, si.owner, fecha, si.naming_series),
        "fecha": str(getdate(fecha)),
        "usuario": si.owner,
        "sales_invoice": invoice_name,
    }


def _plan_anular_liquidacion(doc) -> dict:
    """Qué pasaría al anular esta liquidación, sin tocar nada todavía:
      abonos     — Payment Entry sometidos que se van a CANCELAR (devuelven el
                   saldo a la factura).
      borradores — pagos en borrador que quedaron colgando de las mismas
                   facturas con la referencia de estas guías (típicamente de un
                   match anterior): se sueltan para que la factura no siga
                   mostrando un pago que ya no existe en FacEx.
      bloqueos   — cierres CERRADOS que impiden la cancelación.
    """
    abonos, bloqueos = [], []
    facturas, guias_norm = set(), set()

    for row in doc.detalle:
        if row.sales_invoice:
            facturas.add(row.sales_invoice)
        if row.guia:
            guias_norm.add(_norm_numero_guia(row.guia))
        if not row.payment_entry:
            continue
        pe = frappe.db.get_value(
            "Payment Entry", row.payment_entry, ["name", "docstatus", "paid_amount", "posting_date"], as_dict=True
        )
        if not pe or pe.docstatus != 1:
            continue
        abonos.append({
            "payment_entry": pe.name,
            "monto": flt(pe.paid_amount),
            "guia": row.guia,
            "sales_invoice": row.sales_invoice,
        })
        bloqueo = _cierre_bloqueo_de_pago(pe.posting_date, row.sales_invoice)
        if bloqueo:
            bloqueo["payment_entry"] = pe.name
            bloqueos.append(bloqueo)

    borradores = []
    if facturas and guias_norm:
        for pe in frappe.db.sql(
            """
            select distinct pe.name, pe.paid_amount, pe.reference_no, ref.reference_name
            from `tabPayment Entry` pe
            inner join `tabPayment Entry Reference` ref on ref.parent = pe.name
            where pe.docstatus = 0
              and ref.reference_doctype = 'Sales Invoice'
              and ref.reference_name in %(facturas)s
            """,
            {"facturas": tuple(facturas)},
            as_dict=True,
        ):
            if _norm_numero_guia(pe.reference_no) in guias_norm:
                borradores.append({
                    "payment_entry": pe.name,
                    "monto": flt(pe.paid_amount),
                    "sales_invoice": pe.reference_name,
                })

    return {
        "liquidacion": doc.name,
        "transportista": doc.transportista,
        "fecha": str(doc.fecha or ""),
        "abonos": abonos,
        "borradores": borradores,
        "bloqueos": bloqueos,
        "facturas": sorted(facturas),
    }


def _assert_liquidacion_sin_bloqueos(plan) -> None:
    if not plan["bloqueos"]:
        return
    detalle = "<br>".join(
        f"• Factura <b>{frappe.utils.escape_html(b['sales_invoice'] or '')}</b> — cierre "
        f"<b>{frappe.utils.escape_html(b['cierre'])}</b> del {frappe.utils.escape_html(b['fecha'])} "
        f"de {frappe.utils.escape_html(b['usuario'])}"
        for b in plan["bloqueos"]
    )
    frappe.throw(
        "No se puede anular la liquidación: hay Cierres Diarios CERRADOS que congelan sus "
        f"pagos.<br><br>{detalle}<br><br>Un usuario de Gerencia debe reabrir esos cierres en "
        "FacEx (Cierre Diario → Reabrir) y volver a intentarlo. Un cierre en «Reabierto» no estorba.",
        title="Cierre Diario",
    )


def _assert_pago_facex_no_congelado(invoice_name, payment_date) -> None:
    """Un pago no se puede agregar a una factura si su fecha cae en un Cierre
    Diario ya cerrado — misma regla que cierre.guard_sales_invoice_update_after_submit
    aplica cuando el pago entra por la pestaña Pagos. Aquí se comprueba a mano
    porque la fila se escribe por db (sin pasar por el validate de la factura)."""
    from facex_multi.api import cierre as _cierre

    si = frappe.db.get_value(
        "Sales Invoice", invoice_name, ["company", "owner", "posting_date", "naming_series"], as_dict=True
    )
    if not si:
        return
    cerrados = _cierre._closed_dates(si.company, si.owner, si.naming_series)
    if cerrados and _cierre._row_frozen(payment_date, si.posting_date, cerrados):
        frappe.throw(
            f"El abono del {frappe.utils.escape_html(str(payment_date))} para la factura "
            f"<b>{frappe.utils.escape_html(invoice_name)}</b> cae en un Cierre Diario ya cerrado "
            f"de {frappe.utils.escape_html(si.owner)}. Gerencia debe reabrirlo antes de liquidar "
            "esa guía.",
            title="Cierre Diario",
        )


# Forma de pago con la que se registra en la factura el abono de una
# liquidación de transporte: el transportista DEPOSITA al banco, no entrega
# efectivo, así que en el Cierre Diario debe cuadrar como Transferencia
# (cierre._METHOD_FIELD → cobro_transferencia) y no inflar el efectivo
# recuperado. Ojo: la partida contable del Payment Entry sí puede caer en la
# cuenta de Efectivo mientras el Mode of Payment de transferencia no tenga
# cuenta configurada en la compañía (ver _resolve_mode_of_payment_account).
FORMA_PAGO_LIQUIDACION = "Transferencia"


def _sync_pago_facex(invoice_name, payment_date, reference, amount) -> str:
    """Deja en la factura la fila de «Pagos eFast» que representa el abono de la
    liquidación, idempotente (se identifica por la referencia = No. de guía).

    Sin esta fila el Cierre Diario NO ve el dinero: tanto el cuadre del día
    como Recuperación de Cartera leen solo `tabeFast Invoice Payment`, nunca los
    Payment Entry (ver cierre._recuperacion_cartera). Se escribe por db, no con
    doc.save(), para no re-disparar todo el validate de una factura ya sometida.
    Devuelve "creado", "actualizado" o "" si no hubo cambios."""
    ref_norm = _norm_numero_guia(reference)
    existentes = [
        r for r in frappe.get_all(
            "eFast Invoice Payment",
            filters={"parenttype": "Sales Invoice", "parent": invoice_name},
            fields=["name", "payment_method", "payment_date", "reference", "amount"],
        )
        if _norm_numero_guia(r.reference) == ref_norm
    ]

    accion = ""
    if existentes:
        fila = existentes[0]
        cambios = {}
        if fila.payment_method != FORMA_PAGO_LIQUIDACION:
            cambios["payment_method"] = FORMA_PAGO_LIQUIDACION
        if str(fila.payment_date or "") != str(payment_date or ""):
            cambios["payment_date"] = payment_date
        if abs(flt(fila.amount) - flt(amount)) > 0.005:
            cambios["amount"] = flt(amount)
        if cambios:
            _assert_pago_facex_no_congelado(invoice_name, payment_date)
            frappe.db.set_value("eFast Invoice Payment", fila.name, cambios, update_modified=False)
            accion = "actualizado"
    else:
        _assert_pago_facex_no_congelado(invoice_name, payment_date)
        idx = (frappe.db.sql(
            "select max(idx) from `tabeFast Invoice Payment` where parenttype = 'Sales Invoice' and parent = %s",
            invoice_name,
        )[0][0] or 0) + 1
        fila = frappe.get_doc({
            "doctype": "eFast Invoice Payment",
            "parenttype": "Sales Invoice",
            "parent": invoice_name,
            "parentfield": "custom_efast_payments",
            "idx": idx,
            "payment_method": FORMA_PAGO_LIQUIDACION,
            "payment_date": payment_date,
            "reference": clean_numero_guia(reference),
            "amount": flt(amount),
        })
        fila.insert(ignore_permissions=True)
        accion = "creado"

    # El check «Pagado» de FacEx solo se marca si la factura quedó sin saldo:
    # un abono parcial no la deja pagada.
    if flt(frappe.db.get_value("Sales Invoice", invoice_name, "outstanding_amount")) <= 0.005:
        frappe.db.set_value("Sales Invoice", invoice_name, "custom_pagado", 1, update_modified=False)
    return accion


def _desasignar_pago_facex(invoice_name, guias_norm) -> list:
    """Quita de la factura el pago que había puesto la liquidación: las filas de
    «Pagos eFast» cuya referencia es una de estas guías y, si con eso la factura
    se queda sin pagos, el check «Pagado». Se escribe por db porque la factura
    está sometida y esto solo deshace una asignación automática (el saldo real
    lo devuelve la cancelación del Payment Entry)."""
    quitadas = []
    filas = frappe.get_all(
        "eFast Invoice Payment",
        filters={"parenttype": "Sales Invoice", "parent": invoice_name},
        fields=["name", "reference", "amount", "payment_method"],
    )
    for fila in filas:
        if _norm_numero_guia(fila.reference) in guias_norm:
            frappe.db.delete("eFast Invoice Payment", {"name": fila.name})
            quitadas.append({"sales_invoice": invoice_name, "monto": flt(fila.amount),
                             "metodo": fila.payment_method})
    if not quitadas:
        return quitadas
    if not frappe.db.count("eFast Invoice Payment", {"parenttype": "Sales Invoice", "parent": invoice_name}):
        frappe.db.set_value("Sales Invoice", invoice_name, "custom_pagado", 0, update_modified=False)
    return quitadas


@frappe.whitelist()
def preview_liquidacion_delete(name: str) -> dict:
    """Solo lectura: qué se va a cancelar/soltar al anular la liquidación y qué
    cierres lo impiden. La pantalla lo muestra en el diálogo de confirmación
    para que nadie anule a ciegas."""
    from facex_multi.api.permissions import get_facex_can_upload_liquidaciones_transporte

    name = (name or "").strip()
    if not name:
        frappe.throw("Liquidación no especificada.")
    if not get_facex_can_upload_liquidaciones_transporte(get_effective_company()):
        frappe.throw(
            "No tiene permiso para eliminar Liquidaciones de Transportistas.",
            frappe.PermissionError,
        )
    return _plan_anular_liquidacion(frappe.get_doc("FacEx Liquidacion Transportista", name))


@frappe.whitelist()
def delete_liquidacion_transporte(name: str):
    """Anula (elimina) una Liquidación de Transportista completa — Mantenimiento
    de la pantalla «Liquidaciones de Transporte». Mismo permiso que gobierna
    cargarlas/editarlas: puede_cargar_liquidaciones_transporte.

    Qué hace, en orden:
      1. Verifica que ningún Cierre Diario CERRADO congele sus pagos. Si alguno
         lo hace, no toca nada y dice qué cierres reabrir; un cierre en
         «Reabierto» sí permite continuar. Se comprueba TODO antes de empezar
         para no quedarse a medias.
      2. CANCELA los abonos sometidos (el match los somete solo, así que es el
         caso normal). Cancelar revierte la partida contable y le devuelve el
         saldo a la factura; el Payment Entry cancelado queda como rastro.
      3. Suelta los pagos en BORRADOR que hubieran quedado colgando de esas
         facturas con la referencia de estas guías, y desasigna el pago dentro
         de la factura de FacEx (filas de «Pagos eFast» + check «Pagado»), para
         que la factura no siga mostrando un pago que ya no existe.
      4. Borra la liquidación. Su on_trash devuelve a «pendiente» cada guía que
         había quedado liquidada.
    """
    from facex_multi.api.permissions import get_facex_can_upload_liquidaciones_transporte

    name = (name or "").strip()
    if not name:
        frappe.throw("Liquidación no especificada.")

    if not get_facex_can_upload_liquidaciones_transporte(get_effective_company()):
        frappe.throw(
            "No tiene permiso para eliminar Liquidaciones de Transportistas.",
            frappe.PermissionError,
        )

    doc = frappe.get_doc("FacEx Liquidacion Transportista", name)
    plan = _plan_anular_liquidacion(doc)
    _assert_liquidacion_sin_bloqueos(plan)

    guias_norm = {_norm_numero_guia(r.guia) for r in doc.detalle if r.guia}

    cancelados = []
    for abono in plan["abonos"]:
        frappe.get_doc("Payment Entry", abono["payment_entry"]).cancel()
        cancelados.append(abono["payment_entry"])

    borradores = []
    for borrador in plan["borradores"]:
        frappe.delete_doc("Payment Entry", borrador["payment_entry"],
                          ignore_permissions=True, force=True)
        borradores.append(borrador["payment_entry"])

    desasignados = []
    for invoice_name in plan["facturas"]:
        desasignados.extend(_desasignar_pago_facex(invoice_name, guias_norm))

    frappe.delete_doc("FacEx Liquidacion Transportista", name, ignore_permissions=True)
    frappe.db.commit()
    return {
        "success": True,
        "pagos_revertidos": cancelados,
        "borradores_liberados": borradores,
        "pagos_desasignados": desasignados,
        "facturas": plan["facturas"],
    }


@frappe.whitelist()
def get_compatible_series(company: str, establecimiento: str = None) -> list:
    """
    Retorna las series de Factura que el usuario puede usar en la compañía y
    establecimiento especificados, la por defecto primero (api/series.py).
    """
    from facex_multi.api.series import get_series, TIPO_FACTURA
    return get_series(get_effective_company(company), TIPO_FACTURA, establecimiento)



def _get_naming_series(doctype: str) -> list:
    """
    Extrae naming series disponibles para un DocType.
    Prioridad: Property Setter > DocField > fallback.
    """
    try:
        # 1) Property Setter tiene máxima prioridad (personalización del usuario)
        prop = frappe.db.get_value(
            "Property Setter",
            {"doc_type": doctype, "field_name": "naming_series", "property": "options"},
            "value",
        )
        if prop:
            return [s.strip() for s in prop.split("\n") if s.strip()]

        # 2) DocField original
        options_str = frappe.db.get_value(
            "DocField",
            {"parent": doctype, "fieldname": "naming_series"},
            "options",
        ) or ""
        if options_str:
            return [s.strip() for s in options_str.split("\n") if s.strip()]

    except Exception:
        frappe.log_error(frappe.get_traceback(), "FacEx Multi: get_naming_series")

    return ["SINV-.YYYY.-"]


# ---------------------------------------------------------------------------
# 2. Stock por bodega (popover)
# ---------------------------------------------------------------------------

@frappe.whitelist()
def get_item_stock(item_code: str, company: str = None):
    """Stock actual por bodega para un ítem, usando tabBin (snapshot rápido).
    Acotado a las bodegas habilitadas del usuario, si aplica (vista de solo
    lectura: no debe exponer saldos de bodegas fuera de su alcance)."""
    company = get_effective_company(company)
    if not item_code:
        return []

    from facex_multi.api.permissions import get_facex_allowed_warehouses
    allowed = get_facex_allowed_warehouses(company)

    conditions = "AND b.warehouse IN %(allowed)s" if allowed is not None else ""
    return frappe.db.sql(
        f"""
        SELECT b.warehouse, b.actual_qty, b.projected_qty, i.stock_uom, i.is_stock_item
        FROM `tabBin` b
        JOIN `tabWarehouse` w ON w.name = b.warehouse
        JOIN `tabItem` i      ON i.name  = b.item_code
        WHERE b.item_code = %(item_code)s
          AND w.company   = %(company)s
          AND w.is_group  = 0
          AND w.disabled  = 0
          {conditions}
        ORDER BY b.actual_qty DESC
        """,
        {"item_code": item_code, "company": company, "allowed": allowed or [""]},
        as_dict=True,
    )


# ---------------------------------------------------------------------------
# 3. Detalles de item
# ---------------------------------------------------------------------------

@frappe.whitelist()
def get_item_details(item_code: str, company: str = "", customer: str = "",
                     warehouse: str = "", posting_date: str = "", price_list: str = ""):
    """
    Retorna datos básicos de un item para poblar una fila del grid.
    No duplica la lógica de pricing — el precio final lo calcula ERPNext en save().
    """
    if not item_code:
        return {}

    company = get_effective_company(company)
    item = frappe.get_cached_doc("Item", item_code)

    if item.meta.has_field("bfel_company") and item.bfel_company and item.bfel_company != company:
        frappe.throw(f"El producto '{item_code}' no pertenece a la compañía activa '{company}'.")

    # Buscar la lista de precios a usar. Prioridad:
    #   1. lista explícita enviada por el page (selector / selling_price_list)
    #   2. lista asignada en la ficha del cliente (SIEMPRE gana sobre la del usuario)
    #   3. lista por defecto del usuario en FacEx Settings (lista_precios_por_defecto)
    #   4. Selling Settings / Standard Selling / primera lista de venta activa
    plist = price_list
    if not plist and customer:
        plist = frappe.db.get_value("Customer", customer, "default_price_list")

    if not plist:
        from facex_multi.api.permissions import get_facex_default_price_list
        plist = get_facex_default_price_list(company)

    if not plist:
        plist = (
            frappe.defaults.get_user_default("selling_price_list")
            or frappe.db.get_single_value("Selling Settings", "selling_price_list")
        )
        if not plist:
            if frappe.db.exists("Price List", "Standard Selling"):
                plist = "Standard Selling"
            else:
                active_list = frappe.db.get_value("Price List", {"selling": 1, "enabled": 1, "bfel_company": company}, "name")
                if not active_list:
                    active_list = frappe.db.get_value("Price List", {"selling": 1, "enabled": 1}, "name")
                plist = active_list or ""

    # Precio estándar (si existe)
    rate = 0.0
    item_price = frappe.db.get_value(
        "Item Price",
        {
            "item_code": item_code,
            "price_list": plist,
            "selling": 1,
        },
        "price_list_rate",
        order_by="valid_from desc",
    )
    if item_price:
        rate = float(item_price)

    from facex_multi.api.permissions import get_facex_allowed_warehouses
    allowed_warehouses = get_facex_allowed_warehouses(company, "venta")

    # Almacén: parámetro > item_defaults filtrado por empresa > fallback empresa,
    # acotado a las bodegas del usuario habilitadas para venta.
    item_warehouse = warehouse or ""
    if not item_warehouse and item.item_defaults:
        _row = next((d for d in item.item_defaults if d.company == company),
                    item.item_defaults[0])
        item_warehouse = _row.get("default_warehouse") or ""
    if item_warehouse and allowed_warehouses is not None and item_warehouse not in allowed_warehouses:
        item_warehouse = ""
    if not item_warehouse and company:
        wh_filters = {"company": company, "is_group": 0, "disabled": 0}
        if allowed_warehouses is not None:
            wh_filters["name"] = ["in", allowed_warehouses]
        item_warehouse = frappe.db.get_value("Warehouse", wh_filters, "name") or ""

    # Centro de costo: selling_cost_center > buying_cost_center > fallback empresa
    item_cost_center = ""
    if item.item_defaults:
        _row = next((d for d in item.item_defaults if d.company == company),
                    item.item_defaults[0])
        item_cost_center = (
            _row.get("selling_cost_center") or _row.get("buying_cost_center") or ""
        )
    if not item_cost_center and company:
        item_cost_center = (
            frappe.db.get_value("Cost Center",
                {"company": company, "is_group": 0, "disabled": 0},
                "name", order_by="lft asc")
            or ""
        )

    # Exento de IVA según la ficha (familia GENERICO / indicador EXE / plantilla
    # al 0%): el page no debe estimar impuesto sobre la fila. ERPNext ya aplica
    # el Item Tax Template al guardar; esto solo evita que el pie local mienta.
    from facex_multi.api.exencion import is_item_tax_exempt
    tax_exempt = int(is_item_tax_exempt(item.name, company))

    return {
        "item_code": item.name,
        "item_name": item.item_name,
        "description": item.description or item.item_name,
        "uom": item.stock_uom,
        "stock_uom": item.stock_uom,
        "rate": rate,
        "warehouse": item_warehouse,
        "cost_center": item_cost_center,
        "is_stock_item": item.is_stock_item,
        "has_serial_no": int(item.has_serial_no or 0),
        "custom_tiene_adenda": int(getattr(item, "custom_tiene_adenda", 0) or 0),
        "item_group": item.item_group or "",
        "is_lista_materiales": int(getattr(item, "bfel_es_lista_materiales", 0) or 0),
        "modo_stock_lista": getattr(item, "bfel_modo_stock_lista", "") or "",
        "tax_exempt": tax_exempt,
        # Recargo Contra Entrega: piezas físicas de la UdM de venta (UOM.custom_piezas_fisicas)
        "piezas_fisicas": cint(frappe.db.get_value("UOM", item.stock_uom, "custom_piezas_fisicas"))
        if frappe.get_meta("UOM").has_field("custom_piezas_fisicas") else 0,
        "tipo_familia": getattr(item, "custom_facex_tipo_familia", "") or "",
    }


@frappe.whitelist()
def get_serial_nos_for_item(item_code: str, warehouse: str = "", company: str = None) -> list:
    """Retorna series disponibles (status=Active) para el item, restringidas SIEMPRE a
    almacenes ligados a la compañía activa — nunca globales entre compañías, ni
    siquiera cuando no se especifica una bodega puntual (caso: sin bodega por
    defecto configurada, se acota igual a todas las bodegas de la compañía)."""
    company = get_effective_company(company)

    conditions = ["s.item_code = %(item_code)s", "s.status = 'Active'", "w.company = %(company)s", "w.is_group = 0"]
    values = {"item_code": item_code, "company": company}
    if warehouse:
        conditions.append("s.warehouse = %(warehouse)s")
        values["warehouse"] = warehouse
    where_clause = " AND ".join(conditions)

    return frappe.db.sql(
        f"""
        SELECT s.name, s.warehouse
        FROM `tabSerial No` s
        JOIN `tabWarehouse` w ON w.name = s.warehouse
        WHERE {where_clause}
        ORDER BY s.name ASC
        LIMIT 500
        """,
        values,
        as_dict=True,
    )


def _build_descripcion2(item_dict: dict, correlativo: str) -> str:
    """
    Construye el campo descripcion_2 según el tipo de item:
    - Arma (serial_no presente): usa oficio + campos DIGECAM de arma
    - Munición/Accesorio (sin serial_no, tiene_adenda=1): usa autorizacion + campos munición
    - Sin adenda: solo descripción + correlativo
    """
    desc = (item_dict.get("description") or item_dict.get("item_name") or "").strip()
    tiene_adenda = int(item_dict.get("tiene_adenda") or 0)
    serial_no = (item_dict.get("serial_no") or "").strip()
    corr_str = f"Correlativo Interno: {correlativo}" if correlativo else ""

    parts = [desc]

    if tiene_adenda and serial_no:
        # Arma serializada
        if item_dict.get("color"):
            parts.append(f"Color: {item_dict['color']}")
        if item_dict.get("largo"):
            parts.append(f"Largo Del Cañon: {item_dict['largo']}")
        if item_dict.get("modelo"):
            parts.append(f"Modelo: {item_dict['modelo']}")
        if item_dict.get("tenencia_1"):
            parts.append(f"Tenencia 1: {item_dict['tenencia_1']}")
        if item_dict.get("tenencia_2"):
            parts.append(f"Tenencia 2: {item_dict['tenencia_2']}")
        if item_dict.get("codigo"):
            parts.append(f"Codigo Cliente: {item_dict['codigo']}")
        if item_dict.get("oficio"):
            parts.append(f"Oficio: {item_dict['oficio']}")
        if item_dict.get("expediente"):
            parts.append(f"Expediente: {item_dict['expediente']}")
        parts.append(f"Serie: {serial_no}")

    elif tiene_adenda:
        # Munición / accesorio con adenda (sin serie)
        if item_dict.get("licencia"):
            parts.append(f"Licencia: {item_dict['licencia']}")
        if item_dict.get("autorizacion"):
            parts.append(f"Autorización: {item_dict['autorizacion']}")
        if item_dict.get("lote"):
            parts.append(f"Lote: {item_dict['lote']}")
        tenencia = item_dict.get("custom_tenencia_municion") or ""
        if tenencia:
            parts.append(f"Tenencia: {tenencia}")
        codigo = item_dict.get("custom_codigo_cliente_municion") or ""
        if codigo:
            parts.append(f"Codigo Cliente: {codigo}")

    if corr_str:
        parts.append(corr_str)

    return " | ".join(parts)


# ---------------------------------------------------------------------------
# Fecha del documento en borradores rescatados
# ---------------------------------------------------------------------------

def _is_stale_posting_date(posting_date) -> bool:
    """La fecha de emisión quedó en el pasado (borrador de otro día)."""
    if not posting_date:
        return False
    return getdate(posting_date) < getdate(today())


def _redate_draft_to_today(target) -> str:
    """Re-fecha un borrador al día en que se graba/valida.

    Una factura que se dejó en borrador y se rescata otro día debe salir con la
    fecha de HOY: en ERPNext posting_date es a la vez la fecha del documento y la
    de contabilización, así que mover una sola fecha alinea impresión, asiento
    contable, kardex, Cierre Diario y certificación FEL. Con set_posting_time = 0
    ERPNext estampa posting_date/posting_time = ahora al validar
    (ver erpnext/utilities/transaction_base.validate_posting_time); lo dejamos
    escrito igual para que el vencimiento se calcule sobre la fecha correcta.

    El vencimiento se recorre los mismos días de crédito que tenía el borrador
    (30 días siguen siendo 30 desde hoy). Si hay plantilla de condiciones de pago,
    ERPNext reconstruye el cronograma desde la nueva posting_date y ese due_date
    manda — por eso se limpia payment_schedule.

    `target` es el dict del payload (save_draft) o el propio Document
    (submit_invoice). Devuelve la fecha anterior como texto, para dejar rastro.
    """
    is_doc = not isinstance(target, dict)

    anterior = getdate(target.get("posting_date"))
    hoy = getdate(today())
    due = target.get("due_date")
    nuevo_due = add_days(hoy, max((getdate(due) - anterior).days, 0)) if due else None

    valores = {
        "posting_date": hoy,
        "set_posting_time": 0,
        "payment_schedule": [],
        # Multimoneda: un tipo de cambio escrito a mano era para la fecha vieja;
        # al re-fechar vuelve a la referencia Banguat de hoy (api/moneda.py).
        "facex_tipo_cambio_manual": 0,
    }
    if nuevo_due:
        valores["due_date"] = nuevo_due

    for field, value in valores.items():
        if is_doc:
            setattr(target, field, value)
        else:
            target[field] = value

    return str(anterior)


# ---------------------------------------------------------------------------
# 3. Guardar borrador
# ---------------------------------------------------------------------------

@frappe.whitelist()
def save_draft(doc_json: str):
    """
    Crea o actualiza un Sales Invoice en estado borrador.
    Toda la lógica de impuestos y totales la ejecuta ERPNext en doc.save().
    Retorna el documento completo con totales calculados.
    """
    data = frappe.parse_json(doc_json)

    # bfel_establecimiento es Small Text pero el frontend puede enviarlo como int
    if data.get("bfel_establecimiento") is not None:
        data["bfel_establecimiento"] = str(data["bfel_establecimiento"])

    # Resolver y validar la compañía activa
    company = get_effective_company(data.get("company"))
    data["company"] = company

    # Permiso FacEx: guardar borrador de factura (retrocompatible — sin fila de
    # FacEx Settings o System Manager pasa). El nombre/estado decide el flag:
    # un documento nuevo o en borrador exige puede_guardar.
    from facex_multi.api.permissions import require_facex_permission
    require_facex_permission(company, "puede_guardar",
                             msg="No tiene permiso para guardar facturas en FacEx.")

    # Notas de Crédito / Débito: permiso propio, deny-by-default. Se evalúa
    # sobre el payload Y sobre el documento guardado — un documento nuevo se
    # arma con frappe.get_doc(data), así que is_return/is_debit_note podrían
    # venir en el payload aunque el front no los mande.
    from facex_multi.api.series import TIPO_FACTURA, TIPO_NC, TIPO_ND, tipo_de_factura, get_series
    _name = (data.get("name") or "").strip()
    _saved = (
        frappe.db.get_value("Sales Invoice", _name, ["is_return", "is_debit_note"], as_dict=True)
        if _name and _name != "new" else None
    ) or {}
    tipo_doc = tipo_de_factura({
        "is_return": data.get("is_return") or _saved.get("is_return"),
        "is_debit_note": data.get("is_debit_note") or _saved.get("is_debit_note"),
    })
    if tipo_doc != TIPO_FACTURA:
        from facex_multi.api.permissions import (
            get_facex_can_issue_credit_notes, get_facex_can_issue_debit_notes,
        )
        allowed = (get_facex_can_issue_credit_notes if tipo_doc == TIPO_NC
                   else get_facex_can_issue_debit_notes)(company)
        if not allowed:
            frappe.throw(f"No tiene permiso para emitir {tipo_doc} en FacEx.", frappe.PermissionError)

    # Validar naming series: debe estar entre las series de Factura del usuario
    # (NC/ND las valida el hook central series.enforce_sales_invoice_series).
    if data.get("naming_series") and tipo_doc == TIPO_FACTURA:
        compat_series = get_series(company, TIPO_FACTURA, data.get("bfel_establecimiento"))
        if data["naming_series"] not in compat_series:
            frappe.throw(f"La serie de facturación '{data['naming_series']}' no está habilitada para su usuario en la compañía '{company}' y el establecimiento '{data.get('bfel_establecimiento') or ''}'.")

    # Validar cliente
    customer = data.get("customer")
    cust_price_list = ""
    if customer:
        cust_row = frappe.db.get_value(
            "Customer", customer, ["bfel_company", "default_price_list", "default_sales_partner", "customer_name"],
            as_dict=True,
        ) or frappe._dict()
        if cust_row.bfel_company and cust_row.bfel_company != company:
            frappe.throw(f"El cliente '{customer}' pertenece a otra compañía y no puede utilizarse en esta factura.")
        cust_price_list = cust_row.default_price_list or ""

        # Segregación por socio de ventas: un usuario limitado a un socio solo
        # puede facturar a sus clientes (Consumidor Final exento).
        from facex_multi.api.permissions import get_facex_user_sales_partner
        user_sp = get_facex_user_sales_partner(company)
        if user_sp and cust_row.customer_name != "Consumidor Final" \
           and (cust_row.default_sales_partner or "") != user_sp:
            frappe.throw(f"El cliente '{customer}' está asignado a otro socio de ventas y no puede facturarse desde su usuario.")

    # Prioridad de la lista de precios al facturar:
    #   1. la que el page envía — es la que el usuario vio en el selector y con
    #      la que se cotizó el carrito, sea heredada del cliente o cambiada a
    #      mano. Cambiarla aquí facturaría a un precio distinto del mostrado.
    #   2. la ficha del cliente
    #   3. la lista por defecto del usuario en FacEx Settings
    # El valor llega del cliente, así que se valida contra las listas que el
    # usuario tiene habilitadas (el selector ya las filtra, pero el payload no).
    elegida = (data.get("selling_price_list") or "").strip()
    if elegida:
        from facex_multi.api.item import validate_price_list_company
        from facex_multi.api.permissions import get_facex_allowed_price_lists
        validate_price_list_company(elegida, company)
        allowed_pl = get_facex_allowed_price_lists(company)
        # La lista de la ficha del cliente se hereda aunque no esté entre las
        # habilitadas del usuario — el page la muestra como "(del cliente)" y no
        # es una elección suya. La restricción aplica a lo que elige a mano.
        if allowed_pl is not None and elegida != cust_price_list and elegida not in allowed_pl:
            frappe.throw(
                f"La Lista de Precios '{elegida}' no está habilitada para su usuario."
            )
    else:
        from facex_multi.api.permissions import get_facex_default_price_list
        heredada = cust_price_list or get_facex_default_price_list(company)
        if heredada:
            data["selling_price_list"] = heredada

    # Validar Socio de Ventas y mapear a campo vendedor si bfel_enlace_vendedor=1
    from facex_multi.api.permissions import get_facex_user_sales_partner
    fixed_sp = get_facex_user_sales_partner(company)
    if fixed_sp:
        # Vendedor bloqueado: se ignora lo que envíe el cliente.
        data["sales_partner"] = fixed_sp
    sales_partner = data.get("sales_partner")
    if sales_partner:
        from facex_multi.api.sales_partner import validate_sales_partner_company
        validate_sales_partner_company(sales_partner, company)
        enlace = frappe.db.get_value("Sales Partner", sales_partner, "bfel_enlace_vendedor")
        if enlace:
            data["vendedor"] = sales_partner

    # Validar productos
    if "items" in data:
        from facex_multi.api.permissions import get_facex_allowed_warehouses
        allowed_warehouses = get_facex_allowed_warehouses(company, "venta")
        for item_row in data["items"]:
            ic = item_row.get("item_code")
            if ic:
                item_comp = frappe.db.get_value("Item", ic, "bfel_company")
                if item_comp and item_comp != company:
                    frappe.throw(f"El producto '{ic}' pertenece a otra compañía y no puede utilizarse en esta factura.")
            wh = item_row.get("warehouse")
            if wh and allowed_warehouses is not None and wh not in allowed_warehouses:
                frappe.throw(f"La bodega '{wh}' no está habilitada para venta en su configuración.")


    # Pre-procesar items.
    #
    # Regla de precios (fix "no jala el precio" + permiso puede_editar_precio):
    #  - Sin puede_editar_precio  → NUNCA se respeta un rate manual: se quitan
    #    rate/price_list_rate de la fila y ERPNext los resuelve desde
    #    selling_price_list. (El descuento % sí se respeta.)
    #  - Con puede_editar_precio  → si el usuario puso un precio (> 0) se fija
    #    como price_list_rate; si mandó 0/nada, se deja que ERPNext lo resuelva
    #    de la lista (evita facturar en 0 cuando la fila se cargó sin lista).
    if "items" in data:
        from facex_multi.api.permissions import get_facex_can_edit_price
        from facex_multi.api.fraccion import resolve_row_conversion
        can_edit_price = get_facex_can_edit_price(company)
        for _i, item_row in enumerate(data["items"], start=1):
            # Entero/Fracción: la fila en la unidad de fracción (Media Docena)
            # se graba con el factor de la ficha → stock_qty = qty × 0.5 y
            # ERPNext cotiza la lista de la unidad base × factor.
            if item_row.get("item_code") and item_row.get("uom"):
                _cf = resolve_row_conversion(item_row["item_code"], item_row["uom"], company, f"Fila {_i} — ")
                if _cf:
                    item_row["conversion_factor"] = _cf
            disc_pct = float(item_row.get("discount_percentage") or 0)
            original_rate = float(item_row.get("rate") or 0)
            item_row["discount_percentage"] = disc_pct if disc_pct > 0 else 0.0

            if not can_edit_price or original_rate <= 0:
                # Dejar que ERPNext cotice desde la lista de precios.
                item_row.pop("rate", None)
                item_row.pop("price_list_rate", None)
                continue

            if disc_pct > 0:
                item_row["price_list_rate"] = original_rate
                # rate tiene que ser el precio descontado para ERPNext
                item_row["rate"] = original_rate - (original_rate * disc_pct / 100.0)
            else:
                item_row["price_list_rate"] = original_rate
                item_row["rate"] = original_rate

    # Flete como cargo del documento (ver facex_multi.api.recargo): la casilla
    # "Incluir Flete" ya no agrega una línea de producto. El monto se resuelve
    # aquí desde la lista de precios de la factura; un monto manual solo se
    # respeta con puede_editar_precio y deja rastro en el timeline.
    flete_comment = ""
    if frappe.get_meta("Sales Invoice").has_field("facex_incluir_flete"):
        from facex_multi.api.permissions import get_facex_can_edit_price
        from facex_multi.api.recargo import resolve_flete_for_payload
        flete_comment = resolve_flete_for_payload(
            data, company, data.get("selling_price_list") or cust_price_list or "",
            get_facex_can_edit_price(company),
        )
    else:
        for _k in ("facex_incluir_flete", "facex_flete_amount", "facex_flete_amount_original"):
            data.pop(_k, None)

    name = (data.get("name") or "").strip()
    is_new = not name or name == "new"

    # Fecha del documento al grabar (ver _redate_draft_to_today): un borrador que
    # se dejó pendiente y se rescata otro día se re-fecha al día en que se graba.
    # Un documento postfechado (emisión futura) sí conserva su fecha: para eso
    # ERPNext exige set_posting_time = 1 (rama siguiente).
    if not is_new and _is_stale_posting_date(data.get("posting_date")):
        _redate_draft_to_today(data)
    elif data.get("posting_date") and getdate(data["posting_date"]) != getdate(today()):
        # Documento con fecha de emisión distinta a hoy: ERPNext sobreescribe
        # posting_date con la fecha actual salvo que set_posting_time = 1
        # (ver erpnext/utilities/transaction_base.validate_posting_time).
        # Sin esto la posting_date real se pierde y las validaciones de vencimiento
        # (validate_due_date / validate_due_date_with_template) usan HOY como base,
        # lanzando "Due Date cannot be before Posting Date" o "Due Date cannot be
        # after ...".
        data["set_posting_time"] = 1

    if is_new:
        data.pop("name", None)
        data["doctype"] = "Sales Invoice"
        # Si selling_price_list viene vacío, eliminarlo para que ERPNext lo resuelva
        # vía update_if_missing (party_details). update_if_missing solo aplica cuando
        # el campo es None, no cuando es "" — de ahí los errores de lista de precios.
        if not data.get("selling_price_list"):
            data.pop("selling_price_list", None)
        # Bug fix: si no se envían filas de taxes pero hay plantilla, dejar que ERPNext
        # las compute desde taxes_and_charges (evita primera factura sin impuestos)
        if not data.get("taxes") and data.get("taxes_and_charges"):
            data.pop("taxes", None)
        doc = frappe.get_doc(data)
        # Fallback: si aun así sigue vacío, tomar la lista de Selling Settings
        if not doc.selling_price_list:
            doc.selling_price_list = (
                frappe.db.get_single_value("Selling Settings", "selling_price_list") or ""
            )
    else:
        # Verificar que el doc existe y está en borrador
        docstatus = frappe.db.get_value("Sales Invoice", name, "docstatus")
        if docstatus is None:
            frappe.throw(f"Factura {name} no existe.")
        if docstatus == 1:
            frappe.throw(
                "La factura ya fue validada (submitted). "
                "No se puede editar en este estado."
            )
        if docstatus == 2:
            frappe.throw("La factura está cancelada.")

        doc = frappe.get_doc("Sales Invoice", name)
        # Actualizar campos del encabezado
        for field in (
            "naming_series", "customer", "posting_date", "set_posting_time", "due_date",
            "payment_terms_template", "terms", "taxes_and_charges",
            "bfel_nit", "bfel_identificacion", "bfel_nombre", "bfel_status", "bfel_escenario_exento",
            "es_fiscal", "update_stock", "company", "bfel_facex_multi", "bfel_venta_suspendida",
            "selling_price_list", "sales_partner", "bfel_establecimiento", "vendedor",
            "bfel_pago_contra_entrega",
            "facex_incluir_flete", "facex_flete_amount", "facex_flete_amount_original",
            # Multimoneda: la moneda y el tipo de cambio los valida/fija el hook
            # before_validate (api/moneda.py) — Banguat salvo permiso.
            "currency", "conversion_rate", "facex_tipo_cambio_manual",
        ):
            # No pisar selling_price_list con vacío si el doc ya tiene uno
            if field == "selling_price_list" and not data.get(field) and doc.selling_price_list:
                continue
            if field in data:
                setattr(doc, field, data[field])

        # Reconstruir tabla de items desde el payload
        if "items" in data:
            doc.items = []
            for item_row in data["items"]:
                item_row.pop("name", None)  # forzar nueva row
                doc.append("items", item_row)

        # Bug fix: solo reemplazar taxes si se envían filas reales.
        # Si viene lista vacía pero hay plantilla, no borrar (deja a ERPNext gestionar).
        if "taxes" in data and isinstance(data.get("taxes"), list):
            if data["taxes"]:
                doc.taxes = []
                for tax_row in data["taxes"]:
                    tax_row.pop("name", None)
                    doc.append("taxes", tax_row)
            elif not data.get("taxes_and_charges"):
                # Plantilla fue eliminada explícitamente → limpiar taxes
                doc.taxes = []

        # Reconstruir tabla de guías de transporte desde el payload (FacEx Screen)
        if "bfel_guias_transportista" in data and isinstance(data.get("bfel_guias_transportista"), list):
            doc.bfel_guias_transportista = []
            for guia_row in data["bfel_guias_transportista"]:
                guia_row.pop("name", None)  # forzar nueva row
                doc.append("bfel_guias_transportista", guia_row)

    # Bug fix: force ERPNext to compute taxes from template if no taxes are provided
    if doc.get("taxes_and_charges") and not doc.get("taxes"):
        doc.append_taxes_from_master()

    # Sincronizar cronograma de pagos: siempre limpiar payment_schedule para que
    # ERPNext lo reconstruya en doc.save() con las fechas nuevas (posting_date/due_date
    # editados por el usuario), en vez de arrastrar filas viejas con due_date obsoletos
    # que pisan el due_date editado (ver accounts_controller.set_due_date()).
    doc.payment_schedule = []

    doc.flags.ignore_permissions = False
    prev_flete = None if is_new else frappe.db.get_value("Sales Invoice", doc.name, "facex_flete_amount")
    doc.save()
    if flete_comment and (is_new or abs(flt(prev_flete) - flt(doc.get("facex_flete_amount"))) > 0.005):
        # Rastro de auditoría: el flete es sensible a margen.
        doc.add_comment("Comment", flete_comment)
    frappe.db.commit()

    return _safe_doc_dict(doc)


# ---------------------------------------------------------------------------
# 4. Validar (submit)
# ---------------------------------------------------------------------------

def _guard_stock_before_submit(doc):
    """Bloquea la validación (submit) si algún ítem de inventario no tiene stock
    suficiente en su bodega. La "Cotización" (borrador) sí se puede grabar e
    imprimir sin stock — este chequeo solo aplica al validar. Corre siempre,
    sin importar update_stock/maneja_inventario: ese flag decide si la
    contabilidad/kardex se actualiza, no si se puede vender algo que no existe.
    """
    needed = {}
    for row in doc.items:
        if not row.warehouse or not row.item_code:
            continue
        if not frappe.get_cached_value("Item", row.item_code, "is_stock_item"):
            continue
        key = (row.item_code, row.warehouse)
        # En unidad base (Bin.actual_qty): 1 Media Docena = 0.5 Docena.
        needed[key] = needed.get(key, 0) + (
            flt(row.stock_qty) if row.get("stock_qty") else flt(row.qty) * (flt(row.conversion_factor) or 1)
        )

    if not needed:
        return

    faltantes = []
    for (item_code, warehouse), qty in needed.items():
        actual = flt(frappe.db.get_value("Bin", {"item_code": item_code, "warehouse": warehouse}, "actual_qty"))
        if actual < qty:
            item_name = frappe.get_cached_value("Item", item_code, "item_name") or item_code
            faltantes.append(
                f"<b>{frappe.utils.escape_html(item_code)}</b> ({frappe.utils.escape_html(item_name)}) en "
                f"<b>{frappe.utils.escape_html(warehouse)}</b>: solicitado {qty}, disponible {actual}"
            )

    if faltantes:
        frappe.throw(
            "No se puede validar: no hay stock suficiente para —<br>" + "<br>".join(faltantes),
            title="Stock insuficiente",
        )


@frappe.whitelist()
def submit_invoice(name: str):
    """
    Valida (submit) un Sales Invoice borrador.
    ERPNext ejecuta toda la lógica contable y de stock.
    Si concatena_descripcion2 está activo para la compañía, genera descripcion_2 en cada item.
    """
    name = (name or "").strip()
    doc = frappe.get_doc("Sales Invoice", name)

    from facex_multi.api.permissions import require_facex_permission
    require_facex_permission(doc.company, "puede_validar",
                             msg="No tiene permiso para validar (submit) facturas en FacEx.")

    if doc.docstatus != 0:
        frappe.throw("Solo se puede validar una factura en estado Borrador.")

    _guard_stock_before_submit(doc)

    # Borrador rescatado: se valida con la fecha de hoy. Se re-fecha aquí también
    # (no solo al grabar) porque se puede abrir un borrador viejo y darle Validar
    # sin tocar nada. Ver _redate_draft_to_today. doc.submit() persiste el cambio.
    fecha_anterior = None
    if _is_stale_posting_date(doc.posting_date):
        fecha_anterior = _redate_draft_to_today(doc)
    elif doc.posting_date and getdate(doc.posting_date) != getdate(today()) and not doc.set_posting_time:
        # Documento postfechado: conservar la fecha de emisión contable del
        # borrador (de lo contrario ERPNext la mueve a hoy y rompe el vencimiento).
        doc.set_posting_time = 1

    from facex_multi.api.permissions import get_facex_company_config
    cfg = get_facex_company_config(doc.company)
    if cfg.get("concatena_descripcion2"):
        correlativo = str(doc.get("custom_correlativo_interno") or "")
        if not correlativo and frappe.db.exists("DocType", "Correlativos de factura"):
            # Intentar leer desde Correlativos de factura si aún no se asignó
            corr_row = frappe.db.get_value(
                "Correlativos de factura", {"empresa": doc.company}, "correlativo"
            )
            correlativo = str(corr_row or "")
        changed = False
        for item in doc.items:
            nueva = _build_descripcion2(item.as_dict(), correlativo)
            if item.get("descripcion_2") != nueva:
                item.descripcion_2 = nueva
                changed = True
        if changed:
            doc.save(ignore_permissions=True)
            frappe.db.commit()

    doc.submit()
    if fecha_anterior:
        # Rastro de auditoría: la fecha del documento cambió al validarlo.
        doc.add_comment(
            "Comment",
            f"Borrador rescatado: fecha del documento actualizada de {fecha_anterior} "
            f"a {doc.posting_date} (día de validación).",
        )
    frappe.db.commit()

    return {
        "success": True,
        "name": doc.name,
        "status": doc.status,
        "posting_date": str(doc.posting_date),
        "fecha_anterior": fecha_anterior,
        "docstatus": doc.docstatus,
        "grand_total": doc.grand_total,
    }


# ---------------------------------------------------------------------------
# 4b. Anular (cancel)
# ---------------------------------------------------------------------------

def _cancel_linked_payment_entries(invoice_name: str):
    """Cancela (sin eliminar) los Payment Entry presentados que referencian
    esta factura — ERPNext no permite cancelar una Sales Invoice mientras
    tenga Payment Entries activos apuntándola. Sin el congelamiento del Cierre
    Diario: los cobros siguen contando en su día (el cierre lee los pagos de la
    factura, no los Payment Entry) y la anulación cae en el cierre de hoy."""
    for pe_name in frappe.get_all(
        "Payment Entry Reference",
        filters={"reference_doctype": "Sales Invoice", "reference_name": invoice_name},
        pluck="parent",
    ):
        pe = frappe.get_doc("Payment Entry", pe_name)
        if pe.docstatus == 1:
            pe.flags.facex_cierre_bypass = True
            pe.cancel()


# Aviso al usuario: la anulación no cambia el día de la factura (ver
# facex_multi.api.cierre, «Anulación»).
MSG_ANULACION_CIERRE = "Su anulación se reflejará como devolución en el cierre diario de hoy del usuario que emitió la factura."


@frappe.whitelist()
def cancel_invoice(name: str):
    """
    Cancela internamente un Sales Invoice a nivel de ERPNext (revierte
    contabilidad e inventario). Solo para facturas validadas (docstatus 1)
    que NO han sido certificadas en FEL — una factura certificada debe
    anularse primero ante la SAT vía cancel_certified_invoice_fel().
    Requiere permiso puede_anular_facturas (deny-by-default).
    """
    from facex_multi.api.permissions import get_facex_can_cancel_invoices
    from facex_multi.api.cierre import guard_sales_invoice_cancel

    name = (name or "").strip()
    doc = frappe.get_doc("Sales Invoice", name)

    if not get_facex_can_cancel_invoices(doc.company):
        frappe.throw("No tiene permiso para anular/cancelar documentos en FacEx Screen.")

    if doc.docstatus != 1:
        frappe.throw("Solo se puede anular una factura Validada.")
    if doc.bfel_uuid:
        frappe.throw("Esta factura ya fue certificada en FEL — debe anularse ante la SAT, no cancelarse localmente.")

    guard_sales_invoice_cancel(doc)
    _cancel_linked_payment_entries(doc.name)
    # Cancelar el Payment Entry actualiza la factura (saldo, modified): sin
    # recargar, doc.cancel() choca con "has been modified after you have opened it".
    doc.reload()
    doc.cancel()
    frappe.db.commit()

    return {
        "success": True,
        "name": doc.name,
        "docstatus": doc.docstatus,
        "message": MSG_ANULACION_CIERRE,
    }


@frappe.whitelist()
def mark_printed_without_cert(name: str):
    """
    Marca la factura como impresa sin certificar — una decisión definitiva
    tomada por el cajero en FacEx Screen ("Solo Imprimir sin certificar").
    A partir de aquí "Certificar FEL e Imprimir" ya no se ofrece para esta
    factura (mutuamente excluyente, y persistido para que Historial lo
    respete al recargarla).
    """
    name = (name or "").strip()
    doc = frappe.get_doc("Sales Invoice", name)

    from facex_multi.api.permissions import require_facex_permission
    require_facex_permission(doc.company, "puede_facturar",
                             msg="No tiene permiso para emitir facturas en FacEx.")

    if doc.bfel_uuid:
        frappe.throw("Esta factura ya fue certificada en FEL.")
    frappe.db.set_value("Sales Invoice", name, "bfel_impreso_sin_certificar", 1)
    frappe.db.commit()
    return {"success": True}


@frappe.whitelist()
def cancel_certified_invoice_fel(name: str, motivo_anulacion: str):
    """
    Anula una factura ya certificada en FEL: primero ante la SAT (delega
    100% a brainfel.api.certify_sales_invoice.cancel_sales_invoice_fel, el
    mismo mecanismo que usa el formulario clásico de Sales Invoice vía su
    hook before_cancel), y solo si eso tiene éxito cancela el documento en
    ERPNext (revierte contabilidad e inventario). Requiere permiso
    puede_anular_facturas (deny-by-default).
    """
    from facex_multi.api.permissions import get_facex_can_cancel_invoices
    from brainfel.api.certify_sales_invoice import cancel_sales_invoice_fel
    from facex_multi.api.cierre import guard_sales_invoice_cancel

    name = (name or "").strip()
    doc = frappe.get_doc("Sales Invoice", name)

    if not get_facex_can_cancel_invoices(doc.company):
        frappe.throw("No tiene permiso para anular/cancelar documentos en FacEx Screen.")
    if doc.docstatus != 1:
        frappe.throw("Solo se puede anular una factura Validada.")
    if not doc.bfel_uuid:
        frappe.throw("Esta factura no ha sido certificada en FEL — use la cancelación interna.")
    # Antes de tocar la SAT: si el cierre de hoy ya está Cerrado, la anulación
    # quedaría hecha en la SAT pero no en ERPNext.
    guard_sales_invoice_cancel(doc)

    cancel_sales_invoice_fel(name, motivo_anulacion)

    _cancel_linked_payment_entries(doc.name)
    # Recargar después de cancelar los pagos (ver cancel_invoice).
    doc.reload()
    doc.flags.ignore_validate_update_after_submit = True
    doc.cancel()
    frappe.db.commit()

    return {"success": True, "name": doc.name, "docstatus": doc.docstatus, "message": MSG_ANULACION_CIERRE}


# ---------------------------------------------------------------------------
# 5. Certificar FEL (delega 100% a brainfel)
# ---------------------------------------------------------------------------

@frappe.whitelist()
def certify_invoice(name: str):
    """
    Certifica la factura vía Digifact/Brainfel.
    Delega completamente a brainfel.api.certify_sales_invoice.
    Sin duplicar absolutamente ninguna lógica FEL aquí.
    """
    name = (name or "").strip()
    doc = frappe.get_doc("Sales Invoice", name)

    from facex_multi.api.permissions import require_facex_permission
    require_facex_permission(doc.company, "puede_certificar",
                             msg="No tiene permiso para certificar facturas en FEL desde FacEx.")

    # Validar que existe exactamente una configuración activa
    configs = frappe.get_all("BFEL Settings", filters={"company": doc.company, "enabled": 1}, fields=["name"])
    if not configs:
        frappe.throw(f"No se encontró ninguna configuración activa de BFEL Settings para la compañía '{doc.company}'.")
    if len(configs) > 1:
        frappe.throw(f"Riesgo de Configuración FEL: Se encontraron múltiples configuraciones de BFEL Settings activas para la compañía '{doc.company}' ({', '.join(c.name for c in configs)}). Por favor desactive las configuraciones duplicadas para evitar fugas de datos.")

    from brainfel.api.certify_sales_invoice import certify_sales_invoice
    return certify_sales_invoice(name)


# ---------------------------------------------------------------------------
# 6. Cargar factura existente
# ---------------------------------------------------------------------------

@frappe.whitelist()
def get_invoice(name: str):
    """
    Carga una Sales Invoice existente para visualizar/editar en FacEx Multi.
    """
    name = (name or "").strip()
    doc = frappe.get_doc("Sales Invoice", name)
    # El nombre llega del navegador: respeta compañía (User Permission) y
    # socio de ventas (sales_invoice_has_permission), igual que el escritorio.
    doc.check_permission("read")
    d = _safe_doc_dict(doc)
    d["_payment_entries"] = _payment_entries_summary(name, doc.docstatus)
    # Nombre a mostrar en vistas de lectura (cliente genérico → nombre de la factura).
    from facex_multi.api.cliente_generico import display_name
    d["_display_customer_name"] = display_name(doc.customer, doc.customer_name, doc.get("bfel_nombre"))
    return d


# ---------------------------------------------------------------------------
# 6b. Duplicar factura (Validada/Vigente o Cancelada) → nuevo borrador limpio
# ---------------------------------------------------------------------------

# Campos de encabezado que representan datos de negocio/insumo y sí se copian.
# Deliberadamente NO incluye ningún campo de respuesta del certificador FEL.
_DUPLICATE_HEADER_FIELDS = (
    "company", "customer", "naming_series", "currency", "conversion_rate",
    "selling_price_list", "price_list_currency", "plc_conversion_rate",
    "taxes_and_charges", "terms", "tc_name", "payment_terms_template",
    "sales_partner", "vendedor", "update_stock", "es_fiscal", "cost_center",
    "letter_head",
    # Datos FEL de *insumo* (identificación del cliente / configuración del
    # documento), distintos de los datos de *retorno* de la certificación.
    "bfel_establecimiento", "bfel_escenario_exento", "bfel_concepto", "bfel_moneda",
    "bfel_nit", "bfel_identificacion", "bfel_nombre", "bfel_tipo_id", "bfel_cui",
    "bfel_direccion",
    "bfel_es_exportacion", "bfel_incoterm", "bfel_nombre_consignatario",
    "bfel_direccion_consignatario", "bfel_codigo_consignatario",
    "bfel_codigo_exportador", "bfel_nombre_exportador", "bfel_otra_referencia",
)

# Campos de retorno/estado de certificación FEL: nunca se copian de la factura origen.
_FEL_RETURN_FIELDS_CLEAR_EMPTY = (
    "bfel_uuid", "bfel_docto_serie", "bfel_docto_no", "bfel_fechacertificacion",
    "bfel_mensaje", "bfel_request_id", "bfel_numero_acceso",
    "bfel_numero_anterior", "bfel_serie_anterior", "bfel_doc_vinculado",
)
_FEL_RETURN_FIELDS_CLEAR_ZERO = ("bfel_documento_anulado", "bfel_contingencia")

_DUPLICATE_ITEM_FIELDS = (
    "item_code", "item_name", "description", "qty", "uom", "conversion_factor",
    "rate", "price_list_rate", "discount_percentage", "discount_amount",
    "warehouse", "income_account", "expense_account", "cost_center",
    "item_tax_template", "descripcion_2", "bfel_multi_tipo", "bfel_comentario",
)

_DUPLICATE_TAX_FIELDS = (
    "charge_type", "account_head", "description", "rate",
    "included_in_print_rate", "cost_center",
)


@frappe.whitelist()
def duplicate_invoice(name: str):
    """
    Duplica una Sales Invoice ya Validada (vigente) o Cancelada, generando un
    nuevo borrador en memoria (no se inserta hasta que el usuario presione
    Guardar). Conserva cliente, items, impuestos y datos fiscales de insumo,
    pero NUNCA copia datos de retorno de la certificación FEL (uuid, serie,
    número, fecha, mensaje, request id, etc.) ni pagos ya aplicados
    (los Payment Entry no se enlazan a la factura nueva). El estado FEL de
    la copia siempre queda en "01 Enviar".
    """
    name = (name or "").strip()
    src = frappe.get_doc("Sales Invoice", name)
    src.check_permission("read")

    if src.docstatus == 0:
        frappe.throw(
            "Solo se pueden duplicar facturas Validadas (vigentes) o Canceladas. "
            "Un borrador ya se puede editar directamente."
        )

    data = {"doctype": "Sales Invoice", "name": "new", "docstatus": 0}
    for f in _DUPLICATE_HEADER_FIELDS:
        if src.meta.has_field(f):
            data[f] = src.get(f)

    data["posting_date"] = today()
    data["due_date"] = None
    data["bfel_facex_multi"] = 1

    # Limpiar explícitamente todo dato de retorno / estado de certificación FEL
    for f in _FEL_RETURN_FIELDS_CLEAR_EMPTY:
        data[f] = None
    for f in _FEL_RETURN_FIELDS_CLEAR_ZERO:
        data[f] = 0
    data["bfel_status"] = "01 Enviar"

    # Items: solo datos comerciales, sin ligas a stock/documentos de origen
    # (no se copian serial_no, batch_no, sales_order, delivery_note, etc.)
    data["items"] = [
        {f: item.get(f) for f in _DUPLICATE_ITEM_FIELDS}
        for item in src.items
    ]

    # Taxes: si hay plantilla, se recalculan solas en save_draft(); si no,
    # se copian las filas manuales para no perder impuestos ad-hoc.
    if not data.get("taxes_and_charges") and src.taxes:
        data["taxes"] = [
            {f: tax.get(f) for f in _DUPLICATE_TAX_FIELDS}
            for tax in src.taxes
        ]

    new_doc = frappe.get_doc(data)
    return _safe_doc_dict(new_doc)


# ---------------------------------------------------------------------------
# 6c. Corregir cliente al final de la venta (FacEx Screen)
# ---------------------------------------------------------------------------
# El cliente muchas veces se decide hasta el final de la venta, pero para
# entonces la factura ya está validada (docstatus=1) y ERPNext no permite
# editar el cliente de una factura validada. Se resuelve duplicándola con el
# cliente correcto (reutilizando duplicate_invoice tal cual, sin duplicar
# lógica), volviendo a validar y reaplicando el mismo desglose de pago.

def _cancel_and_delete_invoice(name: str) -> None:
    """Cancela y elimina una Sales Invoice + sus Payment Entries vinculados.
    Solo debe usarse sobre facturas que nunca se certificaron en FEL (nunca
    salieron del sistema hacia la SAT) — cancelar antes de eliminar deja un
    trail contable de reversión limpio, sin huérfanos."""
    for pe_name in frappe.get_all(
        "Payment Entry Reference",
        filters={"reference_doctype": "Sales Invoice", "reference_name": name},
        pluck="parent",
    ):
        pe = frappe.get_doc("Payment Entry", pe_name)
        if pe.docstatus == 1:
            pe.cancel()
        frappe.delete_doc("Payment Entry", pe_name, force=True, ignore_permissions=True)

    doc = frappe.get_doc("Sales Invoice", name)
    if doc.docstatus == 1:
        doc.cancel()
    frappe.delete_doc("Sales Invoice", name, force=True, ignore_permissions=True)
    frappe.db.commit()


@frappe.whitelist()
def rebill_with_new_customer(invoice_name: str, new_customer: str, payments_json: str = None):
    """
    Corrige el cliente de una venta ya validada duplicándola con el cliente
    correcto, validando la copia y reaplicando el mismo desglose de pago
    (si lo hubo — una venta al Crédito no manda payments_json).

    Los campos fiscales del cliente (bfel_nit, bfel_identificacion, etc.) no
    se copian a mano: certify_invoice los lee directo del Customer al
    certificar, así que basta con fijar el campo `customer`.

    Maneja la factura original según su estado de certificación FEL:
    - Si NO fue certificada: se cancela y se elimina (nunca llegó a la SAT).
    - Si YA fue certificada: se conserva intacta (documento fiscal real);
      la corrección queda como una factura adicional — anular la original
      requiere el proceso formal de Nota de Crédito, fuera de este alcance.
    """
    invoice_name = (invoice_name or "").strip()
    new_customer = (new_customer or "").strip()
    if not new_customer:
        frappe.throw("Debe indicar el cliente nuevo.")

    src = frappe.get_doc("Sales Invoice", invoice_name)
    if src.docstatus != 1:
        frappe.throw("Solo se puede corregir el cliente de una venta ya validada.")

    # Esta operación puede cancelar y ELIMINAR la factura original (si no fue
    # certificada) — es una anulación de hecho. Se exige puede_anular_facturas
    # además de los permisos de guardar/validar que aplican las llamadas internas.
    from facex_multi.api.permissions import get_facex_can_cancel_invoices
    if not get_facex_can_cancel_invoices(src.company):
        frappe.throw(
            "No tiene permiso para anular/reemplazar facturas en FacEx Screen.",
            frappe.PermissionError,
        )

    was_certified = bool(src.bfel_uuid) or src.bfel_status == "02 Procesada"

    new_data = duplicate_invoice(invoice_name)
    new_data["customer"] = new_customer
    new_data["name"] = "new"
    # El NIT/nombre de factura de la original (p. ej. los que el cajero escribió
    # para un Consumidor Final) no aplican al cliente nuevo: se toman de su ficha.
    if new_customer != src.customer:
        cust = frappe.db.get_value(
            "Customer", new_customer,
            ["customer_name", "tax_id", "bfel_id_receptor", "bfel_identificacion"], as_dict=True,
        ) or frappe._dict()
        new_data["bfel_nit"] = cust.bfel_id_receptor or cust.tax_id or "CF"
        new_data["bfel_identificacion"] = cust.bfel_identificacion or ""
        new_data["bfel_nombre"] = cust.customer_name or ""
        # La copia conserva el vendedor de la original; si esta no tenía, se
        # toma el Socio de Ventas por defecto del cliente nuevo.
        if not new_data.get("sales_partner"):
            sp = frappe.db.get_value("Customer", new_customer, "default_sales_partner")
            if sp:
                new_data["sales_partner"] = sp
    # duplicate_invoice deja due_date en None (due_date es obligatorio en save_draft)
    new_data["due_date"] = new_data.get("posting_date")
    # duplicate_invoice copia naming_series ya resuelto (p. ej. "FACT-.EMS.-.#####"
    # en vez de la plantilla "FACT-.ABBR.-.#####"), lo cual la validación de
    # save_draft rechaza como "no compatible" — se recalcula una serie
    # compatible real para la compañía/establecimiento en vez de arrastrarlo.
    compat_series = get_compatible_series(new_data.get("company"), new_data.get("bfel_establecimiento"))
    if compat_series:
        new_data["naming_series"] = compat_series[0]

    new_doc = save_draft(frappe.as_json(new_data))
    submit_invoice(new_doc["name"])
    if payments_json:
        save_payments(new_doc["name"], payments_json, "1")

    original_deleted = False
    if not was_certified:
        _cancel_and_delete_invoice(invoice_name)
        original_deleted = True

    return {
        "new_invoice": get_invoice(new_doc["name"]),
        "original_deleted": original_deleted,
        "original_was_certified": was_certified,
    }


# ---------------------------------------------------------------------------
# 7. Enviar email
# ---------------------------------------------------------------------------

@frappe.whitelist()
def send_invoice_email(name: str, recipients: str = "", print_format: str = ""):
    """
    Envía la factura por email usando el mecanismo estándar de ERPNext.
    """
    name = (name or "").strip()
    doc = frappe.get_doc("Sales Invoice", name)
    doc.check_permission("read")

    if not recipients:
        # Intentar obtener email del cliente
        recipients = frappe.db.get_value("Customer", doc.customer, "email_id") or ""

    if not recipients:
        frappe.throw("No se encontró dirección de email del cliente.")

    # Usar el mecanismo estándar de Frappe para enviar documento
    frappe.sendmail(
        recipients=recipients.split(","),
        subject=f"Factura {name}",
        message=f"Adjunto encontrará la factura {name}.",
        reference_doctype="Sales Invoice",
        reference_name=name,
    )
    return {"success": True, "sent_to": recipients}


# ---------------------------------------------------------------------------
# 8. Print formats disponibles
# ---------------------------------------------------------------------------

def _sync_custom_print_formats():
    """
    Sincroniza dinámicamente los formatos de impresión 'Cotización FacEx' y
    'Recibo de Pago FacEx' desde los archivos locales de plantilla html y css.
    """
    import os
    base_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    templates = {
        "Cotización FacEx": {
            "html": os.path.join(base_dir, "templates", "print_formats", "cotizacion_facex.html"),
            "css": os.path.join(base_dir, "templates", "print_formats", "cotizacion_facex.css"),
        },
        "Recibo de Pago FacEx": {
            "html": os.path.join(base_dir, "templates", "print_formats", "recibo_pago_facex.html"),
            "css": os.path.join(base_dir, "templates", "print_formats", "recibo_pago_facex.css"),
        },
        "FAC FEL": {
            "html": os.path.join(base_dir, "templates", "print_formats", "fac_fel.html"),
            "css": os.path.join(base_dir, "templates", "print_formats", "fac_fel.css"),
        },
        "FAC CERTIFI": {
            "html": os.path.join(base_dir, "templates", "print_formats", "fac_certifi.html"),
            "css": os.path.join(base_dir, "templates", "print_formats", "fac_certifi.css"),
        },
        "Recibo Ticket FacEx": {
            "html": os.path.join(base_dir, "templates", "print_formats", "recibo_ticket_facex.html"),
            "css": os.path.join(base_dir, "templates", "print_formats", "recibo_ticket_facex.css"),
        },
    }
    
    for name, paths in templates.items():
        try:
            if not os.path.exists(paths["html"]) or not os.path.exists(paths["css"]):
                continue
                
            with open(paths["html"], "r", encoding="utf-8") as f:
                html_content = f.read()
            with open(paths["css"], "r", encoding="utf-8") as f:
                css_content = f.read()
                
            if not frappe.db.exists("Print Format", name):
                frappe.get_doc({
                    "doctype": "Print Format",
                    "name": name,
                    "doc_type": "Sales Invoice",
                    "print_format_type": "Jinja",
                    "html": html_content,
                    "css": css_content,
                    "standard": "No",
                    "custom_format": 1
                }).insert(ignore_permissions=True)
                
            frappe.db.commit()
        except Exception:
            frappe.log_error(frappe.get_traceback(), f"FacEx Multi: sync print format {name}")


@frappe.whitelist()
def get_print_formats(company: str = None):
    """Retorna print formats disponibles para Sales Invoice."""
    # Sincronizar formatos personalizados antes de retornar la lista
    # _sync_custom_print_formats()
    
    company = get_effective_company(company)
    
    formats = frappe.db.get_all(
        "Print Format",
        filters=[
            ["doc_type", "=", "Sales Invoice"],
            ["disabled", "=", 0],
            ["bfel_company", "=", company]
        ],
        fields=["name"],
        order_by="name asc",
    )
    return [f["name"] for f in formats]


@frappe.whitelist()
def get_fel_verification_url(invoice_name: str):
    """
    Construye el URL público de verificación de la SAT Guatemala para una
    factura certificada en FEL — el mismo enlace que codifica el QR impreso
    en el documento oficial (fac_fel.html). Se reutiliza para compartir por
    WhatsApp sin exponer ningún archivo propio: apunta directo al validador
    público de la SAT, no a nuestro servidor.
    """
    invoice_name = (invoice_name or "").strip()
    doc = frappe.get_doc("Sales Invoice", invoice_name)
    doc.check_permission("read")
    if not doc.bfel_uuid:
        frappe.throw("La factura no ha sido certificada en FEL.")

    company_nit = frappe.db.get_value(
        "BFEL Settings", {"company": doc.company, "enabled": 1}, "company_nit"
    ) or ""
    emisor = company_nit.replace("-", "")
    receptor = (doc.bfel_nit or "CF").replace("-", "")
    monto = "%.2f" % doc.grand_total

    return (
        "https://felpub.c.sat.gob.gt/verificador-web/publico/vistas/verificacionDte.jsf"
        f"?tipo=autorizacion&numero={doc.bfel_uuid}&emisor={emisor}&receptor={receptor}&monto={monto}"
    )



# ---------------------------------------------------------------------------
# 9. Payment Entry helpers (FacEx → ERPNext nativo)
# ---------------------------------------------------------------------------

_FACEX_METHOD_MAP = {
    "Efectivo":           ["Efectivo", "Cash"],
    "Tarjeta de Crédito": ["Tarjetas de credito", "Tarjeta de Crédito", "Credit Card"],
    "Tarjeta de Credito": ["Tarjetas de credito", "Tarjeta de Crédito", "Credit Card"],
    "Transferencia":      ["Transferencia bancaria", "Transferencia", "Wire Transfer"],
    "Cheque":             ["Cheque", "Check"],
}
_FACEX_FALLBACK_CANDIDATES = ["Efectivo", "Cash"]


def _resolve_mode_of_payment_account(payment_method, company):
    """Prueba los nombres candidatos (español e inglés) del Mode of Payment
    hasta encontrar uno con cuenta configurada para la empresa dada."""
    candidates = _FACEX_METHOD_MAP.get(payment_method, []) + _FACEX_FALLBACK_CANDIDATES
    seen = set()
    for candidate in candidates:
        if candidate in seen:
            continue
        seen.add(candidate)
        account = frappe.db.get_value(
            "Mode of Payment Account",
            {"parent": candidate, "company": company},
            "default_account",
        )
        if account:
            return candidate, account
    return candidates[0] if candidates else "Efectivo", None


def _get_linked_payment_entries(invoice_name):
    pe_names = frappe.db.get_all(
        "Payment Entry Reference",
        filters={"reference_doctype": "Sales Invoice", "reference_name": invoice_name},
        pluck="parent",
    )
    result = []
    for pe_name in set(pe_names):
        pe = frappe.db.get_value(
            "Payment Entry",
            pe_name,
            ["name", "docstatus", "paid_amount", "posting_date", "mode_of_payment",
             # Multimoneda: lo que entró a caja/banco (moneda de esa cuenta) y lo
             # acreditado a esta factura (moneda de la cuenta por cobrar).
             "received_amount", "paid_to_account_currency"],
            as_dict=True,
        )
        if pe:
            pe["allocated_amount"] = flt(frappe.db.sql(
                """SELECT COALESCE(SUM(allocated_amount), 0) FROM `tabPayment Entry Reference`
                   WHERE parent = %s AND reference_doctype = 'Sales Invoice' AND reference_name = %s""",
                (pe_name, invoice_name),
            )[0][0])
            result.append(pe)
    return result


def _payment_entries_summary(invoice_name, docstatus=1):
    """Resumen de los Payment Entry ligados a la factura, en el formato que
    consume el page (get_invoice y save_payments devuelven lo mismo para que
    el cliente pueda refrescar la pestaña Pagos sin esperar una recarga)."""
    all_pes   = _get_linked_payment_entries(invoice_name) if docstatus == 1 else []
    submitted = [pe for pe in all_pes if pe.get("docstatus") == 1]
    draft     = [pe for pe in all_pes if pe.get("docstatus") == 0]
    return {
        "submitted":     submitted,
        "draft":         draft,
        "has_submitted": bool(submitted),
    }


def _delete_draft_payment_entries(invoice_name):
    for pe in _get_linked_payment_entries(invoice_name):
        if pe.get("docstatus") == 0:
            frappe.delete_doc("Payment Entry", pe["name"], ignore_permissions=True, force=True)


def _create_payment_entry(invoice_doc, payment_method, payment_date, reference, amount,
                          moneda_pago=None, monto_recibido=None, tipo_cambio=None, allocated=None):
    """Payment Entry en borrador de un cobro FacEx. `amount` va en la moneda de
    la factura. Multimoneda (ver api/moneda.py): `moneda_pago`/`monto_recibido`
    es lo que entró a caja, `tipo_cambio` el del día del pago y `allocated` lo
    que se acredita en la cuenta por cobrar (moneda de la compañía)."""
    company_cur = frappe.get_cached_value("Company", invoice_doc.company, "default_currency") or "GTQ"
    inv_cur = invoice_doc.currency or company_cur
    moneda_pago = moneda_pago or inv_cur
    if inv_cur != company_cur or moneda_pago != company_cur:
        return _create_payment_entry_moneda(
            invoice_doc, payment_method, payment_date, reference, amount,
            moneda_pago, flt(monto_recibido) or flt(amount), flt(tipo_cambio) or 1.0, allocated,
            company_cur,
        )
    mode, paid_to = _resolve_mode_of_payment_account(payment_method, invoice_doc.company)

    paid_from = frappe.db.get_value("Company", invoice_doc.company, "default_receivable_account")
    if not paid_from:
        frappe.throw(f"La empresa {invoice_doc.company} no tiene cuenta por cobrar configurada.")

    if not paid_to:
        frappe.throw(f"No se encontró cuenta de pago para '{payment_method}' en {invoice_doc.company}.")

    paid_from_currency = frappe.db.get_value("Account", paid_from, "account_currency") or "GTQ"
    paid_to_currency   = frappe.db.get_value("Account", paid_to,   "account_currency") or "GTQ"

    pe = frappe.new_doc("Payment Entry")
    # Serie de Recibo de Pago del usuario / compañía (api/series.py); sin
    # configuración queda la de ERPNext (primera opción del doctype).
    from facex_multi.api.series import get_default_series, TIPO_RECIBO
    recibo_series = get_default_series(invoice_doc.company, TIPO_RECIBO)
    if recibo_series:
        pe.naming_series = recibo_series
    pe.payment_type               = "Receive"
    pe.party_type                 = "Customer"
    pe.party                      = invoice_doc.customer
    pe.company                    = invoice_doc.company
    pe.posting_date               = payment_date or today()
    pe.mode_of_payment            = mode
    pe.paid_amount                = amount
    pe.received_amount            = amount
    pe.paid_from                  = paid_from
    pe.paid_to                    = paid_to
    pe.paid_from_account_currency = paid_from_currency
    pe.paid_to_account_currency   = paid_to_currency
    pe.source_exchange_rate       = 1
    pe.target_exchange_rate       = 1
    pe.remarks                    = f"FacEx | {invoice_doc.name}"
    # "Cheque/Reference No" está forzado a reqd=1 + unique=1 en este sitio
    # (Property Setter sobre Payment Entry), a diferencia del comportamiento
    # estándar de ERPNext (solo obligatorio para cuentas tipo Bank). Efectivo
    # y otros métodos sin referencia manual necesitan igual un valor único
    # por Payment Entry — mismo criterio que el flujo "Automático x FacEx" ya
    # usado en FacEx clásico, pero con sufijo único para no chocar con la
    # restricción unique=1 si hay más de un cobro en efectivo.
    pe.reference_no   = reference or f"{invoice_doc.name}-{frappe.generate_hash(length=8)}"
    pe.reference_date = payment_date or today()

    pe.append("references", {
        "reference_doctype":  "Sales Invoice",
        "reference_name":     invoice_doc.name,
        "allocated_amount":   amount,
        "total_amount":       invoice_doc.grand_total,
        "outstanding_amount": invoice_doc.outstanding_amount,
    })

    pe.insert(ignore_permissions=True)
    return pe.name


def _create_payment_entry_moneda(invoice_doc, payment_method, payment_date, reference, amount,
                                 moneda_pago, monto_recibido, tipo_cambio, allocated, company_cur):
    """Cobro con moneda extranjera de por medio (factura y/o pago).

    - Cuenta por cobrar (paid_from): la de la compañía, en su moneda.
    - Caja/banco (paid_to): la de la forma de pago si se pagó en la moneda de la
      compañía; si no, la de «Cuentas de cobro por moneda» de la compañía.
    - paid_amount: lo que entró a caja valuado al tipo del día del pago.
    - allocated: lo abonado al tipo de cambio de la factura.
    - La diferencia va como deducción a la cuenta de Ganancia/Pérdida en Cambio.
    """
    from facex_multi.api.moneda import cuenta_pago_moneda

    company = invoice_doc.company
    if moneda_pago == company_cur:
        mode, paid_to = _resolve_mode_of_payment_account(payment_method, company)
    else:
        mode = _resolve_mode_of_payment_account(payment_method, company)[0]
        paid_to = cuenta_pago_moneda(company, payment_method, moneda_pago)
        if not paid_to:
            frappe.throw(
                f"No hay cuenta de cobro en {moneda_pago} para «{payment_method}» en {company}. "
                "Configúrela en FacEx Configuración de Compañía → Cuentas de cobro por moneda.",
                title="Pago en moneda extranjera",
            )
    if not paid_to:
        frappe.throw(f"No se encontró cuenta de pago para '{payment_method}' en {company}.")

    paid_from = frappe.db.get_value("Company", company, "default_receivable_account")
    if not paid_from:
        frappe.throw(f"La empresa {company} no tiene cuenta por cobrar configurada.")
    paid_from_currency = frappe.db.get_value("Account", paid_from, "account_currency") or company_cur
    paid_to_currency = frappe.db.get_value("Account", paid_to, "account_currency") or company_cur
    if paid_from_currency != company_cur:
        frappe.throw(f"La cuenta por cobrar {paid_from} debe estar en {company_cur}.")
    if paid_to_currency != moneda_pago:
        frappe.throw(f"La cuenta {paid_to} está en {paid_to_currency} y el pago es en {moneda_pago}.")

    tc_pago = tipo_cambio if moneda_pago != company_cur else 1.0
    valor_caja = flt(monto_recibido * tc_pago, 2)
    if allocated is None:
        tc_fact = flt(invoice_doc.conversion_rate) or 1.0
        allocated = flt(flt(amount) * (tc_fact if invoice_doc.currency != company_cur else 1.0), 2)
    allocated = min(flt(allocated, 2), flt(invoice_doc.outstanding_amount, 2))

    pe = frappe.new_doc("Payment Entry")
    from facex_multi.api.series import get_default_series, TIPO_RECIBO
    recibo_series = get_default_series(company, TIPO_RECIBO)
    if recibo_series:
        pe.naming_series = recibo_series
    pe.payment_type               = "Receive"
    pe.party_type                 = "Customer"
    pe.party                      = invoice_doc.customer
    pe.company                    = company
    pe.posting_date               = payment_date or today()
    pe.mode_of_payment            = mode
    pe.paid_from                  = paid_from
    pe.paid_to                    = paid_to
    pe.paid_from_account_currency = paid_from_currency
    pe.paid_to_account_currency   = paid_to_currency
    pe.source_exchange_rate       = 1
    pe.target_exchange_rate       = tc_pago
    pe.paid_amount                = valor_caja
    pe.received_amount            = flt(monto_recibido, 2) if paid_to_currency != company_cur else valor_caja
    pe.remarks = (
        f"FacEx | {invoice_doc.name} | {moneda_pago} {flt(monto_recibido):,.2f}"
        + (f" @ {tc_pago:g}" if moneda_pago != company_cur else "")
        + (f" | factura {invoice_doc.currency} @ {flt(invoice_doc.conversion_rate):g}"
           if invoice_doc.currency != company_cur else "")
    )
    pe.reference_no   = reference or f"{invoice_doc.name}-{frappe.generate_hash(length=8)}"
    pe.reference_date = payment_date or today()
    pe.append("references", {
        "reference_doctype":  "Sales Invoice",
        "reference_name":     invoice_doc.name,
        "allocated_amount":   allocated,
        "total_amount":       flt(invoice_doc.base_grand_total) if invoice_doc.currency != company_cur
                              else flt(invoice_doc.grand_total),
        "outstanding_amount": flt(invoice_doc.outstanding_amount),
    })
    # Diferencial cambiario: lo acreditado (tipo de la factura) contra lo que
    # entró a caja (tipo del día). Positivo = pérdida, negativo = ganancia.
    dif = flt(allocated - valor_caja, 2)
    if abs(dif) >= 0.01:
        cuenta_dif = frappe.get_cached_value("Company", company, "exchange_gain_loss_account")
        if not cuenta_dif:
            frappe.throw(f"La compañía {company} no tiene cuenta de Ganancia/Pérdida en Cambio.")
        pe.append("deductions", {
            "account": cuenta_dif,
            "cost_center": frappe.get_cached_value("Company", company, "cost_center"),
            "amount": dif,
            "description": "Diferencial cambiario (FacEx)",
        })
    pe.insert(ignore_permissions=True)
    return pe.name


# ---------------------------------------------------------------------------
# 10. Guardar pagos eFast → Payment Entry borrador
# ---------------------------------------------------------------------------

def _validar_pagos_activo(company) -> bool:
    from facex_multi.api.permissions import get_facex_company_config
    return bool(frappe.utils.cint(get_facex_company_config(company).get("validar_pagos_automaticamente")))


def _validar_payment_entries(names) -> list:
    """Valida (submit) los Payment Entry en borrador recién creados. Un fallo no
    deshace el abono: el comprobante queda en borrador y se avisa."""
    validados = []
    for n in names:
        try:
            pe = frappe.get_doc("Payment Entry", n)
            if pe.docstatus == 0:
                pe.submit()
                validados.append(n)
        except Exception:
            frappe.log_error(frappe.get_traceback(), f"FacEx: no se pudo validar {n}")
            frappe.msgprint(
                f"El comprobante {n} quedó en borrador: no se pudo validar automáticamente. "
                "Revise el error en ERPNext.", indicator="orange",
            )
    if validados:
        frappe.db.commit()
    return validados


def _estado_pagos(name) -> dict:
    doc = frappe.get_doc("Sales Invoice", name)
    return {
        "success":               True,
        "custom_pagado":         int(doc.custom_pagado or 0),
        "custom_efast_payments": [r.as_dict() for r in (doc.get("custom_efast_payments") or [])],
        "outstanding_amount":    float(doc.outstanding_amount or 0),
        "_payment_entries":      _payment_entries_summary(name, doc.docstatus),
    }


@frappe.whitelist()
def anular_abono(invoice_name: str, payment_entry: str):
    """Borra un abono desde la pestaña Pagos: cancela su Payment Entry (o borra
    el borrador) y quita la fila de «Pagos eFast» correspondiente. Cancelar un
    comprobante validado exige «Validar pagos automáticamente» en la compañía y
    respeta el Cierre Diario (cierre.guard_payment_entry_cancel)."""
    from facex_multi.api.permissions import require_facex_permission
    name = (invoice_name or "").strip()
    company = frappe.db.get_value("Sales Invoice", name, "company")
    if not company:
        frappe.throw(f"Factura {name} no encontrada.")
    require_facex_permission(company, "puede_guardar", msg="No tiene permiso para modificar pagos en FacEx.")

    pe = frappe.get_doc("Payment Entry", payment_entry)
    refs = [r for r in pe.references]
    if not refs or any(r.reference_name != name for r in refs):
        frappe.throw(f"El comprobante {pe.name} no pertenece solo a la factura {name}; anúlelo desde ERPNext.")

    fecha, monto, ref_no = pe.posting_date, flt(pe.paid_amount), (pe.reference_no or "").strip()
    if pe.docstatus == 1:
        if not _validar_pagos_activo(company):
            frappe.throw("Para anular un pago validado desde FacEx active «Validar pagos automáticamente» en la configuración de la compañía, o anúlelo en ERPNext.")
        pe.cancel()
    elif pe.docstatus == 0:
        frappe.delete_doc("Payment Entry", pe.name, ignore_permissions=True, force=True)
    else:
        frappe.throw(f"El comprobante {pe.name} ya está cancelado.")

    _campos = ["name", "payment_date", "amount", "reference"]
    if frappe.get_meta("eFast Invoice Payment").has_field("payment_entry"):
        _campos += ["payment_entry", "monto_recibido"]
    filas = frappe.get_all(
        "eFast Invoice Payment",
        filters={"parenttype": "Sales Invoice", "parent": name},
        fields=_campos,
        order_by="idx desc",
    )
    # Multimoneda: la fila guarda su comprobante; las viejas se ubican por
    # fecha + monto (paid_amount = monto en la moneda de la compañía).
    cand = [f for f in filas if f.get("payment_entry") == pe.name]
    if not cand:
        cand = [f for f in filas if not f.get("payment_entry") and str(f.payment_date) == str(fecha)
                and abs(flt(f.amount) - monto) < 0.01]
    cand.sort(key=lambda f: (f.reference or "").strip() != ref_no)
    if cand:
        frappe.db.delete("eFast Invoice Payment", {"name": cand[0].name})
    if not frappe.db.count("eFast Invoice Payment", {"parenttype": "Sales Invoice", "parent": name}):
        frappe.db.set_value("Sales Invoice", name, "custom_pagado", 0, update_modified=False)
    frappe.db.commit()
    return _estado_pagos(name)


def _append_abonos(name, payments, submitted, all_pes):
    """Factura con Payment Entry ya validado: los pagos existentes no se tocan
    (se gestionan en ERPNext) y `payments` trae SOLO los abonos nuevos, que se
    agregan como fila eFast + Payment Entry en borrador. Cada abono respeta el
    Cierre Diario: su fecha no puede caer en un día cerrado del dueño/serie de
    la factura (ver cierre._row_frozen); una fecha posterior sí es válida."""
    doc = frappe.get_doc("Sales Invoice", name)
    if doc.docstatus != 1:
        frappe.throw(f"La factura {name} no está validada.")

    from facex_multi.api.moneda import (
        asignado_en_borradores, asignar_en_base, es_moneda_extranjera, preparar_pago,
        saldo_moneda_factura,
    )
    if any((row.get("payment_method") or "") == "Contra Entrega" for row in payments):
        frappe.throw("Un abono sobre una factura con pagos validados no puede ser Contra Entrega.")
    nuevos = []
    for row in payments:
        # Multimoneda: `amount` se recalcula en la moneda de la factura a partir
        # de lo recibido (moneda_pago / monto_recibido / tipo de cambio del día).
        n = preparar_pago(doc, row)
        if n["amount"] <= 0:
            continue
        nuevos.append(n)
    if not nuevos:
        frappe.throw("Ingrese al menos un abono con monto mayor a cero.")

    # Los borradores aún no bajan el saldo de la factura: se descuentan aquí
    # para no permitir abonar dos veces el mismo saldo.
    borradores = [pe["name"] for pe in all_pes if pe.get("docstatus") == 0]
    if es_moneda_extranjera(doc):
        disponible_base = flt(doc.outstanding_amount) - asignado_en_borradores(name, borradores)
        disponible = saldo_moneda_factura(doc, disponible_base)
    else:
        en_borrador = sum(float(pe.get("paid_amount") or 0) for pe in all_pes if pe.get("docstatus") == 0)
        disponible = disponible_base = float(doc.outstanding_amount or 0) - en_borrador
    if sum(n["amount"] for n in nuevos) > disponible + 0.01:
        frappe.throw(
            f"Los abonos ({doc.currency} {sum(n['amount'] for n in nuevos):,.2f}) superan el saldo disponible "
            f"de la factura {name} ({doc.currency} {max(disponible, 0):,.2f})."
        )

    for n in nuevos:
        _assert_pago_facex_no_congelado(name, n["payment_date"])

    asignaciones = asignar_en_base(doc, nuevos, disponible_base)
    created_pes = []
    for n, asign in zip(nuevos, asignaciones):
        fila = doc.append("custom_efast_payments", n)
        pe_name = _create_payment_entry(
            doc, n["payment_method"], n["payment_date"], n["reference"], n["amount"],
            n["moneda_pago"], n["monto_recibido"], n["tipo_cambio"], asign,
        )
        if fila.meta.has_field("payment_entry"):
            fila.payment_entry = pe_name
        created_pes.append(pe_name)
    doc.custom_pagado = 1
    doc.flags.ignore_validate_update_after_submit = True
    doc.save(ignore_permissions=False)
    frappe.db.commit()
    if _validar_pagos_activo(doc.company):
        _validar_payment_entries(created_pes)

    doc.reload()
    return {
        "success":               True,
        "total_paid":            sum(n["amount"] for n in nuevos),
        "pagado":                1,
        "payment_entries":       created_pes,
        "custom_pagado":         int(doc.custom_pagado or 0),
        "custom_efast_payments": [r.as_dict() for r in (doc.get("custom_efast_payments") or [])],
        "outstanding_amount":    float(doc.outstanding_amount or 0),
        "_payment_entries":      _payment_entries_summary(name, doc.docstatus),
    }


@frappe.whitelist()
def save_payments(invoice_name: str, payments_json: str, pagado: str = "0"):
    """
    Sincroniza los pagos de FacEx con Payment Entries en borrador de ERPNext.
    - Toggle ON: crea PE(s) en borrador por cada fila de pago.
    - Toggle OFF: elimina todos los PE en borrador vinculados.
    - Si ya existe un PE validado (docstatus=1): bloquea la operación.
    """
    import json as _json

    name       = (invoice_name or "").strip()
    payments   = _json.loads(payments_json) if isinstance(payments_json, str) else (payments_json or [])
    pagado_val = 1 if str(pagado) in ("1", "true", "True") else 0

    _si_company = frappe.db.get_value("Sales Invoice", name, "company")
    if _si_company:
        from facex_multi.api.permissions import require_facex_permission
        require_facex_permission(_si_company, "puede_guardar",
                                 msg="No tiene permiso para registrar pagos en FacEx.")

    # Bloquear si hay PEs ya validados
    all_pes   = _get_linked_payment_entries(name)
    submitted = [pe for pe in all_pes if pe.get("docstatus") == 1]
    if submitted:
        return _append_abonos(name, payments, submitted, all_pes)

    # Eliminar PEs borrador existentes y recrear
    _delete_draft_payment_entries(name)

    doc = frappe.get_doc("Sales Invoice", name)
    doc.custom_pagado         = pagado_val
    doc.custom_efast_payments = []

    created_pes = []
    has_contra_entrega = False
    if pagado_val:
        from facex_multi.api.moneda import (
            asignar_en_base, es_moneda_extranjera, preparar_pago, saldo_moneda_factura,
        )
        # Multimoneda: `amount` en la moneda de la factura, calculado de lo
        # recibido (moneda_pago / monto_recibido / tipo de cambio del día).
        filas = [preparar_pago(doc, row) for row in payments]
        filas = [f for f in filas if f["amount"] > 0]
        if es_moneda_extranjera(doc) and sum(f["amount"] for f in filas) > saldo_moneda_factura(doc) + 0.01:
            frappe.throw(
                f"Los pagos ({doc.currency} {sum(f['amount'] for f in filas):,.2f}) superan el saldo "
                f"de la factura ({doc.currency} {saldo_moneda_factura(doc):,.2f})."
            )
        con_pe = [f for f in filas if f["payment_method"] != "Contra Entrega"]
        asignaciones = dict(zip(
            [id(f) for f in con_pe], asignar_en_base(doc, con_pe, flt(doc.outstanding_amount))
        ))
        for f in filas:
            fila = doc.append("custom_efast_payments", f)
            # Contra Entrega: el transportista cobra al entregar, todavía no
            # entró dinero a ninguna cuenta — no genera Payment Entry (eso
            # sucede después, automático, cuando la liquidación hace match).
            if f["payment_method"] == "Contra Entrega":
                has_contra_entrega = True
                continue
            pe_name = _create_payment_entry(
                doc, f["payment_method"], f["payment_date"], f["reference"], f["amount"],
                f["moneda_pago"], f["monto_recibido"], f["tipo_cambio"], asignaciones[id(f)],
            )
            if fila.meta.has_field("payment_entry"):
                fila.payment_entry = pe_name
            created_pes.append(pe_name)

    # Solo se ACTIVA aquí; no se desactiva si esta fila no aparece, para no
    # pisar un bfel_pago_contra_entrega=1 que pueda venir de otro origen
    # (p.ej. la venta se marcó Contra Entrega desde facex_screen.js al
    # facturar, y aquí solo se está ajustando el desglose de pagos).
    if has_contra_entrega:
        doc.bfel_pago_contra_entrega = 1
    doc.flags.ignore_validate_update_after_submit = True
    doc.save(ignore_permissions=False)
    frappe.db.commit()
    if created_pes and _validar_pagos_activo(doc.company):
        _validar_payment_entries(created_pes)

    total_paid = sum(float(r.get("amount") or 0) for r in payments)
    # Estado ya persistido, tal como lo devolvería get_invoice: el page lo
    # aplica de inmediato a la pestaña Pagos / footer y luego recarga la
    # factura completa. Así las líneas se ven en el instante aunque la
    # recarga tarde o llegue fuera de orden.
    doc.reload()
    return {
        "success":               True,
        "total_paid":            total_paid,
        "pagado":                pagado_val,
        "payment_entries":       created_pes,
        "custom_pagado":         int(doc.custom_pagado or 0),
        "custom_efast_payments": [
            r.as_dict() for r in (doc.get("custom_efast_payments") or [])
        ],
        "outstanding_amount":    float(doc.outstanding_amount or 0),
        "_payment_entries":      _payment_entries_summary(name, doc.docstatus),
    }


# ---------------------------------------------------------------------------
# Helper interno
# ---------------------------------------------------------------------------

def _safe_doc_dict(doc) -> dict:
    """Convierte doc a dict serializable con campos clave garantizados."""
    d = doc.as_dict()
    # Asegurar que campos numéricos no sean None
    for field in ("total", "total_taxes_and_charges", "discount_amount",
                  "grand_total", "outstanding_amount"):
        if d.get(field) is None:
            d[field] = 0.0
    return d


# ---------------------------------------------------------------------------
# 10. API para Reportes del Tablero / Dashboard
# ---------------------------------------------------------------------------

@frappe.whitelist()
def get_dashboard_stats(start_date=None, end_date=None, customer=None, item_code=None, company=None):
    """
    Calcula métricas y reportes dinámicos para el Tablero FaEx.
    """
    if not has_efast_permission():
        frappe.throw("No tiene permisos para ver este tablero.", frappe.PermissionError)

    company = get_effective_company(company)
    from facex_multi.api.permissions import require_facex_permission
    require_facex_permission(company, "puede_ver_tablero", msg="No tiene permiso para ver el Tablero.")

    # 1. Construir filtros base para Sales Invoice (incluyendo canceladas 2)
    filters = {"docstatus": ["in", [0, 1, 2]], "company": company}
    if start_date and end_date:
        filters["posting_date"] = ["between", [start_date, end_date]]
    if customer:
        filters["customer"] = customer

    from facex_multi.api.permissions import get_facex_user_sales_partner
    _sp = get_facex_user_sales_partner(company)
    if _sp:
        filters["sales_partner"] = _sp

    # Cargar facturas
    # `get_all` ignora los hooks de permisos: el corte va en los filtros.
    from facex_multi.api.corte import invoice_corte_filters
    raw_invoices = frappe.db.get_all(
        "Sales Invoice",
        filters=filters,
        or_filters=invoice_corte_filters(company) or None,
        fields=["name", "customer", "customer_name", "bfel_nombre", "posting_date", "grand_total",
                "rounded_total", "disable_rounded_total", "currency", "conversion_rate",
                "bfel_status", "bfel_uuid", "docstatus", "bfel_documento_anulado"],
        order_by="posting_date desc, creation desc"
    )
    from facex_multi.api.cliente_generico import apply_display
    apply_display(raw_invoices)

    # Filtrar facturas: si está cancelada (docstatus=2), solo mostrar si tiene UUID o está anulada en FEL
    invoices = [
        inv for inv in raw_invoices
        if inv.docstatus != 2 or (inv.bfel_uuid or inv.bfel_documento_anulado == 1)
    ]

    # El recargo por entrega y el flete en modo PASARELA los paga el cliente por
    # el servicio de entrega y el transportista los descuenta en su liquidación:
    # no son ingreso de la empresa, así que el tablero los excluye de todos los
    # totales de venta y los informa aparte (ver facex_multi.api.recargo).
    from facex_multi.api.recargo import pasarela_por_factura
    from facex_multi.api.cierre import _inv_total
    pasarela = pasarela_por_factura([inv.name for inv in invoices])

    # Multimoneda: el tablero suma en la moneda de la compañía (× tipo de
    # cambio de la factura; 1 en quetzales).
    def _tc(inv):
        return float(inv.get("conversion_rate") or 0) or 1.0

    def _venta(inv):
        # El total que paga el cliente es el redondeado (mismo criterio que el
        # Cierre Diario y los informes); usar `grand_total` descuadra el tablero
        # contra Reportes por los centavos del redondeo.
        return flt((float(_inv_total(inv)) - float(pasarela.get(inv.name, 0.0))) * _tc(inv), 2)

    def _pasarela(rows):
        return sum(flt(float(pasarela.get(inv.name, 0.0)) * _tc(inv), 2) for inv in rows)

    # 2. Ventas del día (hoy) - Solo facturas vigentes y validadas (docstatus=1,
    # sin anular), no borradores (0) ni canceladas (2).
    today_date = getdate(today())
    today_invoices = [inv for inv in invoices if getdate(inv.posting_date) == today_date and inv.docstatus == 1 and inv.bfel_documento_anulado != 1]
    today_total = sum(_venta(inv) for inv in today_invoices)

    # 3. Ventas del mes (mes actual) - mismo criterio: solo vigentes y validadas.
    month_start_date = getdate(today()[:7] + "-01")
    month_invoices = [inv for inv in invoices if getdate(inv.posting_date) >= month_start_date and inv.docstatus == 1 and inv.bfel_documento_anulado != 1]
    month_total = sum(_venta(inv) for inv in month_invoices)

    # 3b. Ventas Borrador/Cotización - facturas aún no validadas (docstatus=0)
    # dentro del mismo rango de fechas/filtros ya aplicado arriba.
    draft_invoices = [inv for inv in invoices if inv.docstatus == 0]
    draft_total = sum(_venta(inv) for inv in draft_invoices)

    # 4. Detalle de items vendidos (excluyendo canceladas y anuladas)
    invoice_names = [inv.name for inv in invoices if inv.docstatus != 2 and inv.bfel_documento_anulado != 1]
    if invoice_names:
        item_filters = {
            "parent": ["in", invoice_names]
        }
        if item_code:
            item_filters["item_code"] = item_code

        # Query detallado de productos
        item_details = frappe.db.get_all(
            "Sales Invoice Item",
            filters=item_filters,
            fields=["item_code", "item_name", "qty", "stock_qty", "rate", "amount", "parent"]
        )
        _tc_por_factura = {inv.name: _tc(inv) for inv in invoices}
    else:
        item_details = []

    # Agrupar por item
    items_summary = {}
    for d in item_details:
        code = d.item_code
        if not code:
            continue
        if code not in items_summary:
            items_summary[code] = {
                "item_code": code,
                "item_name": d.item_name or code,
                "qty": 0.0,
                "amount": 0.0
            }
        # Unidad base: una Media Docena suma 0.5 (igual que antes, cuando se
        # registraba como 0.5 Docena).
        items_summary[code]["qty"] += float(d.stock_qty if d.stock_qty is not None else (d.qty or 0))
        items_summary[code]["amount"] += flt(float(d.amount or 0) * _tc_por_factura.get(d.parent, 1.0), 2)

    items_summary_list = sorted(items_summary.values(), key=lambda x: x["amount"], reverse=True)

    # 5. Conteo FEL
    fel_processed = sum(1 for inv in invoices if inv.bfel_status == "02 Procesada")
    fel_pending = len(invoices) - fel_processed

    # 6. Estadísticas específicas de cliente (si se seleccionó cliente)
    customer_stats = {}
    if customer:
        cust_invoices = [inv for inv in invoices if inv.customer == customer]
        total_sales = sum(_venta(inv) for inv in cust_invoices)
        
        # Obtener datos rápidos del límite de crédito y saldo pendiente
        cust_doc = frappe.get_cached_doc("Customer", customer)
        credit_limit = 0.0
        if cust_doc.credit_limits:
            credit_limit = float(cust_doc.credit_limits[0].credit_limit or 0)
            
        _ob_sp = get_facex_user_sales_partner(company)
        from facex_multi.api.corte import invoice_corte_sql
        _co_cond, _co_params = invoice_corte_sql(company)
        outstanding_balance_res = frappe.db.sql(
            f"""
            select sum(outstanding_amount)
            from `tabSales Invoice`
            where customer = %(cust)s and docstatus = 1 and company = %(co)s
              and (%(sp)s = '' or sales_partner = %(sp)s)
              and {_co_cond or "1=1"}
            """,
            {"cust": customer, "co": company, "sp": _ob_sp or "", **_co_params},
        )
        outstanding_balance = float((outstanding_balance_res and outstanding_balance_res[0][0]) or 0.0)


        customer_stats = {
            "total_sales": total_sales,
            "invoice_count": len(cust_invoices),
            "credit_limit": credit_limit,
            "outstanding_balance": float(outstanding_balance),
        }

    # Las filas de "Ventas Recientes" muestran la venta de cada documento, no el
    # total cobrado: `grand_total` se reemplaza por la venta neta y el cargo de
    # terceros viaja aparte para que el page lo pueda rotular.
    invoices_out = []
    for inv in invoices[:50]:
        row = dict(inv)
        row["total_cobrable"] = flt(float(_inv_total(inv)) * _tc(inv), 2)
        row["cargos_pasarela"] = flt(float(pasarela.get(inv.name, 0.0)) * _tc(inv), 2)
        row["grand_total"] = _venta(inv)
        row["grand_total_moneda"] = float(inv.grand_total or 0)
        invoices_out.append(row)

    return {
        "today_total": today_total,
        "today_count": len(today_invoices),
        "today_pasarela": _pasarela(today_invoices),
        "month_total": month_total,
        "month_count": len(month_invoices),
        "month_pasarela": _pasarela(month_invoices),
        "draft_total": draft_total,
        "draft_count": len(draft_invoices),
        "fel_processed": fel_processed,
        "fel_pending": fel_pending,
        "invoices": invoices_out,  # Limitar a las últimas 50 facturas en lista rápida
        "items_summary": items_summary_list[:30],  # Top 30 productos para mostrar top 15 en frontend
        "customer_stats": customer_stats
    }


@frappe.whitelist()
def run_permissions_setup():
    # Crea roles y DocPerms: solo un administrador del sistema.
    frappe.only_for("System Manager")
    role = "facex_multi"
    
    # 1. Asegurar que el rol 'facex_multi' exista en la base de datos
    if not frappe.db.exists("Role", role):
        try:
            frappe.get_doc({
                "doctype": "Role",
                "role_name": role,
                "desk_access": 1
            }).insert(ignore_permissions=True)
            frappe.db.commit()
        except Exception:
            pass

    # Doctypes to associate
    doctypes_all = [
        "Sales Invoice",
        "eFast Invoice Payment",
        "Item",
        "Customer",
        "Print Format",
        "Warehouse",
        "Sales Taxes and Charges Template",
        "Payment Terms Template",
        "Payment Term",
        "Terms and Conditions",
        "Customer Credit Limit"
    ]
    
    # Permissions dictionary
    perm_dict = {
        "read": 1, "write": 1, "create": 1, "delete": 1,
        "submit": 1, "cancel": 1, "amend": 1, "print": 1,
        "email": 1, "report": 1, "import": 1, "export": 1, "share": 1
    }
    
    for dt in doctypes_all:
        try:
            meta = frappe.get_meta(dt)
            applicable_perms = {}
            for k, v in perm_dict.items():
                if meta.istable and k in ["submit", "cancel", "amend"]:
                    continue
                applicable_perms[k] = v
            
            filters = {"parent": dt, "role": role, "permlevel": 0}
            name = frappe.db.get_value("Custom DocPerm", filters)
            if name:
                doc = frappe.get_doc("Custom DocPerm", name)
                for k, v in applicable_perms.items():
                    setattr(doc, k, v)
                doc.save(ignore_permissions=True)
            else:
                doc = frappe.get_doc({
                    "doctype": "Custom DocPerm",
                    "parent": dt,
                    "parenttype": "DocType",
                    "parentfield": "permissions",
                    "role": role,
                    "permlevel": 0,
                    **applicable_perms
                })
                doc.insert(ignore_permissions=True)
                
            frappe.clear_cache(doctype=dt)
        except Exception:
            pass
            
    try:
        page = frappe.get_doc("Page", "facex")
        if not any(r.role == role for r in page.roles):
            page.append("roles", {"role": role})
            page.save(ignore_permissions=True)
    except Exception:
        pass
        
    frappe.db.commit()
    return "Permissions successfully set for role facex_multi!"


@frappe.whitelist()
def preview_fel_pdf(invoice_name: str):
    """
    Descarga el PDF de la FEL desde el proveedor en el servidor y lo sirve como inline
    con el nombre del archivo establecido como el correlativo de la factura.
    """
    import requests

    doc = frappe.get_doc("Sales Invoice", invoice_name)
    doc.check_permission("read")
    if not doc.bfel_uuid:
        frappe.throw("La factura no ha sido certificada en FEL.")

    # Validar que existe exactamente una configuración activa
    configs = frappe.get_all("BFEL Settings", filters={"company": doc.company, "enabled": 1}, fields=["name"])
    if not configs:
        frappe.throw(f"No se encontró ninguna configuración activa de BFEL Settings para la compañía '{doc.company}'.")
    if len(configs) > 1:
        frappe.throw(f"Riesgo de Configuración FEL: Se encontraron múltiples configuraciones de BFEL Settings activas para la compañía '{doc.company}' ({', '.join(c.name for c in configs)}). Por favor desactive las configuraciones duplicadas para evitar fugas de datos.")

    # Obtener la URL del PDF desde la configuración de BFEL
    url_pdf = frappe.db.get_value(
        "BFEL Settings",
        {"company": doc.company, "enabled": 1},
        "url_pdf"
    )
    if not url_pdf:
        frappe.throw("No se encontró la configuración de URL de PDF en BFEL Settings.")

    full_url = f"{url_pdf}{doc.bfel_uuid}"
    
    try:
        response = requests.get(full_url, timeout=15)
        response.raise_for_status()
        pdf_data = response.content
    except Exception as e:
        frappe.log_error(frappe.get_traceback(), "FacEx Multi: preview_fel_pdf download error")
        frappe.throw(f"Error al descargar el PDF desde el proveedor FEL: {str(e)}")

    # Responder con el archivo PDF inline
    frappe.local.response.filename = f"{doc.name}.pdf"
    frappe.local.response.filecontent = pdf_data
    frappe.local.response.type = "pdf"
    frappe.local.response.display_content = "inline"


@frappe.whitelist()
def download_fel_xml(invoice_name: str):
    """
    Descarga el XML certificado de la factura — el DTE tal como quedó firmado y
    registrado ante la SAT, no uno regenerado.

    Requiere el permiso permite_descargar_xml (deny-by-default): el XML lleva el
    detalle completo del documento (cliente, NIT, líneas, precios).
    """
    from facex_multi.api.permissions import get_facex_can_download_xml
    from brainfel.services.fel_xml import get_certified_xml_for_download

    invoice_name = (invoice_name or "").strip()
    doc = frappe.get_doc("Sales Invoice", invoice_name)
    doc.check_permission("read")

    if not get_facex_can_download_xml(doc.company):
        frappe.throw("No tiene permiso para descargar el XML de documentos FEL.",
                     frappe.PermissionError)

    if not doc.bfel_uuid:
        frappe.throw("La factura no ha sido certificada en FEL — no existe XML certificado.")

    xml = get_certified_xml_for_download(
        "Sales Invoice", doc.name, doc.bfel_uuid, doc.company
    )
    if not xml:
        frappe.throw(
            "No se encontró el XML certificado de esta factura. "
            "Se puede descargar desde el portal del certificador con el UUID "
            f"{doc.bfel_uuid}."
        )

    frappe.local.response.filename = f"{doc.name}.xml"
    frappe.local.response.filecontent = xml.encode("utf-8")
    frappe.local.response.type = "download"




