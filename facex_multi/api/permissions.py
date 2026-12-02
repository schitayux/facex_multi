"""
facex_multi.api.permissions
----------------------------
Permisos por usuario+compañía para el page FacEx.
Sin registro en FacEx Settings → acceso total (retrocompatible).
System Manager → siempre acceso total.
"""
from __future__ import annotations
import frappe

_ALL_PERM_FIELDS = [
    "puede_ver_tablero", "puede_facturar",
    "puede_guardar", "puede_validar", "puede_certificar",
    "puede_compras", "puede_validar_compras", "puede_cancelar_compras",
    "oc_grabar_borrador", "oc_validar", "oc_cancelar",
    "entrada_compra_grabar_borrador", "entrada_compra_validar", "entrada_compra_cancelar",
    "factura_compra_grabar_borrador",
    "devolucion_compra_grabar_borrador", "devolucion_compra_validar", "devolucion_compra_cancelar",
    "nc_compra_grabar_borrador", "nc_compra_validar", "nc_compra_cancelar",
    "pago_proveedor_grabar_borrador", "pago_proveedor_validar", "pago_proveedor_cancelar",
    "crea_clientes", "modifica_clientes",
    "crea_proveedores", "modifica_proveedores",
    "crea_items", "modifica_items", "actualiza_precios",
    "gestiona_listas_materiales", "asignacion_precios",
    "reporte_ventas_fecha", "reporte_ventas_producto",
    "reporte_facturas_canceladas", "reporte_estados_cuenta",
    "reporte_antiguedad_saldos", "reporte_cotizaciones",
    "reporte_recibos_pagos", "reporte_crecimiento_ventas",
    "reporte_imprimir_recibo", "reporte_analisis_utilidad",
    "reporte_auditoria_sistema", "reporte_ventas_vendedor", "reporte_cierre_general",
    "reporte_trazabilidad",
    "comisionador", "analitica",
    "reporte_compras_antiguedad", "reporte_compras_periodo", "reporte_compras_pagos",
    "live_acceso", "live_sesiones", "live_facturar",
    "pagina_web_acceso", "pagina_web_gestionar",
]

# Flags de _ALL_PERM_FIELDS que NO se conceden a un usuario sin fila de FacEx
# Settings (acceso total heredado): solo con el check marcado o System Manager.
_DENY_BY_DEFAULT_FIELDS = (
    "reporte_ventas_vendedor", "reporte_cierre_general",
    # Trazabilidad de Inventario (Gerencia): solo con el check marcado.
    "reporte_trazabilidad",
    # Comisiones de vendedores: dato sensible de pago → solo con el check marcado.
    "comisionador",
    # Analítica de ventas/clientes (Gerencia): solo con el check marcado.
    "analitica",
    # Reportes de Compras (cuentas por pagar y pagos): solo con el check marcado.
    "reporte_compras_antiguedad", "reporte_compras_periodo", "reporte_compras_pagos",
    # Pagos a proveedores: sale dinero de caja/banco → solo con el check marcado.
    "pago_proveedor_grabar_borrador", "pago_proveedor_validar", "pago_proveedor_cancelar",
    # Ventas por Live: módulo nuevo, solo donde Gerencia lo active.
    "live_acceso", "live_sesiones", "live_facturar",
    # Página web: solo en compañías con página web y usuarios con el check.
    "pagina_web_acceso", "pagina_web_gestionar",
)

def get_usuarios_ocultos() -> tuple:
    """Usuarios que NO deben aparecer en los selectores de usuario/vendedor de
    FacEx en este sitio (cuentas de soporte/administración). Se configura por
    sitio en site_config.json: "facex_usuarios_ocultos": ["a@x.com", ...].
    Solo oculta del listado: sus permisos y su información no cambian."""
    val = frappe.conf.get("facex_usuarios_ocultos") or []
    if isinstance(val, str):
        val = [v.strip() for v in val.split(",")]
    return tuple(v for v in val if v)


def _full_access() -> dict:
    return {f: 1 for f in _ALL_PERM_FIELDS}


# ---------------------------------------------------------------------------
# Resolvedor único
# ---------------------------------------------------------------------------
# Toda lectura de permisos pasa por aquí: la fila de FacEx Settings del
# usuario+compañía (y sus grids de bodegas/listas) se lee UNA vez por
# petición y queda en frappe.local. Los get_facex_* de este archivo son
# envoltorios de una línea sobre _row/_flag; sus reglas (deny-by-default,
# System Manager, "sin fila") viven en un solo lugar.

def _is_sm(user: str = None) -> bool:
    return "System Manager" in frappe.get_roles(user)


def _cache(name: str) -> dict:
    cache = getattr(frappe.local, name, None)
    if cache is None:
        cache = {}
        setattr(frappe.local, name, cache)
    return cache


def clear_permissions_cache(doc=None, method=None) -> None:
    """Invalida la caché de la petición (hook on_update/on_trash de FacEx Settings)."""
    frappe.local.facex_settings_rows = None
    frappe.local.facex_settings_children = None
    frappe.local.facex_series_rows = None


def _row(company: str, user: str = None):
    """Fila completa de FacEx Settings de user+company (dict) o None."""
    if not company:
        return None
    user = user or frappe.session.user
    cache = _cache("facex_settings_rows")
    key = (user, company)
    if key not in cache:
        cache[key] = frappe.db.get_value(
            "FacEx Settings", {"user": user, "bfel_company": company}, "*", as_dict=True
        )
    return cache[key]


def _children(company: str, child_doctype: str, fields: list) -> list:
    """Filas del grid `child_doctype` de la fila del usuario (lista, posiblemente vacía)."""
    row = _row(company)
    if not row:
        return []
    cache = _cache("facex_settings_children")
    key = (row.name, child_doctype)
    if key not in cache:
        cache[key] = frappe.get_all(
            child_doctype,
            filters={"parent": row.name, "parenttype": "FacEx Settings"},
            fields=fields,
            # Orden del grid: «la primera bodega permitida» (fallback de
            # Compras) es la primera fila que el administrador ve.
            order_by="idx asc",
        )
    return cache[key]


def _value(company: str, field: str, default=""):
    """Preferencia del usuario (no permiso): valor del campo o `default`."""
    row = _row(company)
    return (row or {}).get(field) or default


def _flag(company: str, field: str) -> bool:
    """Permiso deny-by-default: System Manager siempre; sin compañía o sin
    fila, no; si no, el check."""
    if _is_sm():
        return True
    if not company:
        return False
    return bool(int((_row(company) or {}).get(field) or 0))



def get_facex_permissions_for_company(company: str) -> dict:
    """
    Retorna el dict de permisos para frappe.session.user + company.
    Llamado internamente desde get_defaults — no whitelist propio.
    Sin compañía, System Manager o sin fila → acceso total (legacy).
    """
    if not company or _is_sm():
        perms = _full_access()
    else:
        row = _row(company)
        if not row:
            perms = {**_full_access(), **{f: 0 for f in _DENY_BY_DEFAULT_FIELDS}}
        else:
            perms = {k: int(row.get(k) or 0) for k in _ALL_PERM_FIELDS}
    if not _live_habilitado():
        perms.update({f: 0 for f in _LIVE_FIELDS})
    if not pagina_web_habilitada(company):
        perms.update({f: 0 for f in _PAGINA_WEB_FIELDS})
    return perms


_LIVE_FIELDS = ("live_acceso", "live_sesiones", "live_facturar")
_PAGINA_WEB_FIELDS = ("pagina_web_acceso", "pagina_web_gestionar")


def pagina_web_habilitada(company: str) -> bool:
    """La página web se enciende por compañía en FacEx Configuracion Compania
    (`pagina_web_activa`). Sin compañía o sin la casilla: apagado para todos,
    aun para System Manager (las demás compañías no ven nada de esto)."""
    if not company or not frappe.db.table_exists(CONFIG_DOCTYPE):
        return False
    if not frappe.get_meta(CONFIG_DOCTYPE).has_field("pagina_web_activa"):
        return False  # campo aún sin migrar
    return bool(int(frappe.db.get_value(CONFIG_DOCTYPE, company, "pagina_web_activa") or 0))


def _live_habilitado(user: str = None) -> bool:
    """Ventas por Live se enciende por sitio en site_config.json:
    "facex_live_usuarios": ["Administrator", ...] (solo esos usuarios, aun siendo
    System Manager) o "*" (todos, según sus permisos). Sin la clave, apagado."""
    usuarios = frappe.conf.get("facex_live_usuarios")
    if usuarios == "*":
        return True
    return (user or frappe.session.user) in (usuarios or [])


def require_facex_permission(company: str, *flags: str, msg: str = None) -> None:
    """Exige uno o más flags de _ALL_PERM_FIELDS para frappe.session.user + company.

    Retrocompatible con el resto de este archivo: sin fila de FacEx Settings o
    System Manager → get_facex_permissions_for_company devuelve acceso total y
    la comprobación pasa. Sólo un usuario configurado con el flag en 0 recibe
    PermissionError. Pensado para blindar los @frappe.whitelist() que hasta
    ahora sólo ocultaban el botón en el front (puede_facturar, puede_guardar,
    puede_validar, puede_compras, crea_clientes, actualiza_precios, …).
    """
    from facex_multi.api.invoice import get_effective_company

    perms = get_facex_permissions_for_company(get_effective_company(company))
    if any(not perms.get(f) for f in flags):
        frappe.throw(
            msg or "No tiene permiso para realizar esta acción en FacEx.",
            frappe.PermissionError,
        )


# Los checks de permiso que un «FacEx Perfil de Permisos» define y que la
# fila de FacEx Settings materializa (perfil + excepciones = valor efectivo).
# Semilla del catálogo de permisos: agregar un permiso nuevo es agregarlo aquí,
# en FacEx Settings y en el perfil.
PROFILE_PERM_FIELDS = [
    "puede_ver_tablero",
    "puede_facturar",
    "puede_ver_pos",
    "puede_ver_menu_inventario",
    "permite_navegar_erp",
    "puede_guardar",
    "puede_validar",
    "puede_certificar",
    "crea_clientes",
    "modifica_clientes",
    "crea_proveedores",
    "modifica_proveedores",
    "crea_items",
    "modifica_items",
    "actualiza_precios",
    "puede_editar_precio",
    "edita_tipo_cambio",
    "gestiona_listas_materiales",
    "asignacion_precios",
    "puede_eliminar_ventas_espera",
    "puede_anular_facturas",
    "puede_emitir_nota_credito",
    "puede_emitir_nota_debito",
    "permite_descargar_xml",
    "reporte_ventas_fecha",
    "reporte_ventas_producto",
    "reporte_facturas_canceladas",
    "reporte_estados_cuenta",
    "reporte_antiguedad_saldos",
    "reporte_cotizaciones",
    "reporte_recibos_pagos",
    "reporte_crecimiento_ventas",
    "reporte_imprimir_recibo",
    "reporte_analisis_utilidad",
    "reporte_auditoria_sistema",
    "reporte_ventas_vendedor",
    "reporte_cierre_general",
    "reporte_trazabilidad",
    "comisionador",
    "analitica",
    "puede_compras",
    "puede_validar_compras",
    "puede_cancelar_compras",
    "oc_grabar_borrador",
    "oc_validar",
    "oc_cancelar",
    "entrada_compra_grabar_borrador",
    "entrada_compra_validar",
    "entrada_compra_cancelar",
    "factura_compra_grabar_borrador",
    "devolucion_compra_grabar_borrador",
    "devolucion_compra_validar",
    "devolucion_compra_cancelar",
    "nc_compra_grabar_borrador",
    "nc_compra_validar",
    "nc_compra_cancelar",
    "pago_proveedor_grabar_borrador",
    "pago_proveedor_validar",
    "pago_proveedor_cancelar",
    "reporte_compras_antiguedad",
    "reporte_compras_periodo",
    "reporte_compras_pagos",
    "puede_ver_inventario",
    "puede_hacer_entradas",
    "puede_hacer_salidas",
    "puede_hacer_transferencias",
    "puede_recibir_traslados",
    "puede_cancelar_movimientos",
    "puede_hacer_transformaciones",
    "puede_ver_costos",
    "ver_solo_mis_movimientos",
    "entrada_grabar_borrador",
    "entrada_validar_confirmar",
    "salida_grabar_borrador",
    "salida_validar_confirmar",
    "transferencia_grabar_borrador",
    "transferencia_validar_confirmar",
    "transformar_grabar_borrador",
    "transformar_autorizar",
    "reporte_inv_kardex",
    "reporte_inv_existencias",
    "reporte_inv_trazabilidad",
    "reporte_inv_kardex_producto",
    "reporte_inv_valuacion",
    "reporte_inv_vencimientos",
    "reporte_inv_rotacion",
    "reporte_inv_entradas_proveedor",
    "reporte_inv_transformaciones",
    "mantiene_costos_items",
    "mantiene_almacenes",
    "puede_crear_cierres",
    "cierre_supervisar",
    "cierre_reabrir",
    "puede_reclasificar_condicion",
    "puede_ver_menu_transporte",
    "puede_administrar_transportistas",
    "puede_editar_guias_transporte",
    "puede_cargar_liquidaciones_transporte",
    "puede_ver_reportes_transporte",
    "puede_ver_kpis_transporte",
    "consulta_familias",
    "mantiene_familias",
    "consulta_grupo_items",
    "mantiene_grupo_items",
    "puede_ver_facex_settings",
    "puede_resetear_password",
    "puede_cambiar_password",
    "wa_factura",
    "wa_cotizacion",
    "wa_pago",
    "live_acceso",
    "live_sesiones",
    "live_facturar",
    "pagina_web_acceso",
    "pagina_web_gestionar",
    "reportes_todas_bodegas",
    "puede_autorellenar_recepcion",
]

# Selects de alcance de datos que el perfil define (mismo modelo perfil +
# excepción que los checks). Valor vacío en la fila → criterio heredado.
SCOPE_OWN = "Solo lo creado por mí"
SCOPE_CUSTOMERS = "Clientes donde soy vendedor"
SCOPE_ALL = "Toda la compañía"
PROFILE_SCOPE_FIELDS = {
    "alcance_ventas": (SCOPE_OWN, SCOPE_CUSTOMERS, SCOPE_ALL),
    "alcance_inventario": (SCOPE_OWN, SCOPE_ALL),
    "alcance_compras": (SCOPE_OWN, SCOPE_ALL),
}


_COMPANY_CONFIG_FIELDS = [
    "maneja_series", "maneja_adendas", "concatena_descripcion2",
    "maneja_inventario", "tipo_x_defecto",
    "mostrar_almacen", "mostrar_desc_pct", "mostrar_adenda", "mostrar_tipo", "mostrar_uom",
    "exige_pago_completo", "permite_pago_credito", "permite_pago_contra_entrega",
    "validar_pagos_automaticamente",
    "exige_familia_item", "mostrar_tipo_iva_item",
    "exige_vendedor",
    "item_flete", "mayusculas_items", "mayusculas_clientes",
    "sin_sufijo_compania_items",
    "cuenta_recargo_entrega", "cuenta_flete", "recargo_flete_con_iva",
    "recargo_es_venta", "flete_es_venta",
    "cuenta_dif_comision_ganancia", "cuenta_dif_comision_perdida",
    "maneja_cierre_diario", "cierre_pendiente_modo", "cierre_pendiente_dias_gracia",
    "lineas_nuevas_al_inicio",
    # Página web de la compañía (ver api/pagina_web.py): solo si existe y su dominio.
    "pagina_web_activa", "pagina_web_dominio",
]
# Campos texto (Select/Data/Link) — no convertir a int
_CONFIG_TEXT_FIELDS = {"tipo_x_defecto", "item_flete", "cuenta_recargo_entrega", "cuenta_flete",
                       "cuenta_dif_comision_ganancia", "cuenta_dif_comision_perdida",
                       "cierre_pendiente_modo", "pagina_web_dominio"}
# Check fields que están ON por defecto cuando no hay config
_CONFIG_DEFAULT_ON = {"mostrar_almacen", "mostrar_desc_pct", "mostrar_adenda", "mostrar_tipo"}


def _config_default() -> dict:
    result = {}
    for k in _COMPANY_CONFIG_FIELDS:
        if k == "cierre_pendiente_modo":
            result[k] = "Avisar"
        elif k in _CONFIG_TEXT_FIELDS:
            result[k] = ""
        elif k in _CONFIG_DEFAULT_ON:
            result[k] = 1
        else:
            result[k] = 0
    return result


def get_facex_default_warehouse(company: str) -> str:
    """
    Bodega por defecto del usuario en FacEx Screen (campo bodega_por_defecto).
    System Manager y usuarios sin registro/valor configurado devuelven "" —
    sin restricción, se ven todos los productos.
    """
    if _is_sm():
        return ""
    return _value(company, "bodega_por_defecto")


# Cada fila del grid bodegas_habilitadas declara qué operaciones admite esa
# bodega. `operacion=None` = capa de visibilidad (¿ve la bodega?), que es lo que
# usan reportes y consultas; una operación concreta = capa de transacción
# (¿puede emitir ESTE documento contra esa bodega?).
BODEGA_OPERACIONES = {
    "venta": "permite_venta",
    "compra": "permite_compra",
    "entrada": "permite_entrada",
    "salida": "permite_salida",
    "transferencia": "permite_transferencia",
}


def get_facex_allowed_warehouses(company: str, operacion: str = None):
    """
    Lista de bodegas habilitadas para frappe.session.user + company (grid
    bodegas_habilitadas de FacEx Settings). Retorna None cuando NO hay
    restricción — System Manager, sin fila de FacEx Settings, o fila con el
    grid vacío — en cuyo caso el caller debe tratarlo como "todas las
    bodegas de la compañía". Con `operacion` (clave de BODEGA_OPERACIONES) la
    lista se acota a las bodegas con ese check marcado; ahí la lista vacía SÍ
    es significativa y nunca degrada a None.
    """
    # `operacion` puede venir de un endpoint whitelisted (get_warehouses) — una
    # clave desconocida debe fallar, nunca degradar a "sin filtro".
    field = BODEGA_OPERACIONES.get(operacion) if operacion else None
    if operacion and not field:
        frappe.throw(f"Operación de bodega desconocida: '{operacion}'.")
    if _is_sm() or not company:
        return None
    rows = _children(company, "FacEx Settings Bodega", ["warehouse"] + list(BODEGA_OPERACIONES.values()))
    if not rows:
        return None
    if not field:
        return [r.warehouse for r in rows]
    return [r.warehouse for r in rows if int(r.get(field) or 0)]


def warehouse_allows(warehouse: str, company: str, operacion: str) -> bool:
    """¿`warehouse` admite `operacion` para el usuario actual? Bodega vacía o
    usuario sin restricción configurada → True."""
    if not warehouse:
        return True
    allowed = get_facex_allowed_warehouses(company, operacion)
    return allowed is None or warehouse in allowed


def get_facex_default_sales_partner(company: str) -> str:
    """
    Socio de Venta por defecto del usuario en FacEx/FacEx Screen (campo
    socio_venta_por_defecto). Vacío si no hay registro/valor configurado.
    """
    return _value(company, "socio_venta_por_defecto")


# ---------------------------------------------------------------------------
# Estado FEL por defecto al facturar (FacEx Screen y Clásico)
# ---------------------------------------------------------------------------
# No es un permiso (nada que restringir), es una preferencia de precarga: con
# qué bfel_status arranca una factura nueva. Sin fila de FacEx Settings o con
# el Select vacío -> "01 Enviar" (comportamiento histórico del sistema).

_BFEL_STATUS_OPTIONS = ("01 Enviar", "00 No enviar")


def get_facex_default_bfel_status(company: str) -> str:
    value = _value(company, "bfel_status_por_defecto", None)
    return value if value in _BFEL_STATUS_OPTIONS else "01 Enviar"


# ---------------------------------------------------------------------------
# Editar precio manualmente en venta (FacEx Screen y Clásico)
# ---------------------------------------------------------------------------
# Deny-by-default: sin fila de FacEx Settings o con puede_editar_precio=0 el
# usuario NO puede sobrescribir el precio unitario — se factura siempre con el
# precio de la lista. A diferencia del resto de _ALL_PERM_FIELDS (acceso total
# cuando no hay config), aquí "sin config → sin permiso".

def get_facex_can_edit_price(company: str) -> bool:
    return _flag(company, "puede_editar_precio")


# Multimoneda (ver api/moneda.py): el tipo de cambio de una venta en moneda
# extranjera es el de referencia de Banguat del día. Solo con este check (o
# System Manager) se puede escribir otro. Deny-by-default como el precio.
def get_facex_can_edit_exchange_rate(company: str) -> bool:
    return _flag(company, "edita_tipo_cambio")


# ---------------------------------------------------------------------------
# Listas de Precios habilitadas / por defecto (FacEx Screen y Clásico)
# ---------------------------------------------------------------------------
# Mismo criterio retrocompatible que las bodegas: None = sin restricción
# (System Manager, sin fila de FacEx Settings, o grid vacío) → el caller debe
# tratarlo como "todas las listas de venta de la compañía".

def get_facex_allowed_price_lists(company: str):
    if _is_sm() or not company:
        return None
    return [r.price_list for r in _children(company, "FacEx Settings Lista Precios", ["price_list"])] or None


def get_facex_default_price_list(company: str) -> str:
    """
    Lista de precios por defecto del usuario (campo lista_precios_por_defecto).
    Se usa SOLO cuando el cliente no tiene una lista asignada en su ficha —
    la del cliente siempre tiene prioridad. Vacío si no hay valor configurado.
    """
    return _value(company, "lista_precios_por_defecto")


# ---------------------------------------------------------------------------
# Segregación de clientes por Socio de Ventas
# ---------------------------------------------------------------------------
# Si el usuario tiene socio_venta_por_defecto asignado en FacEx Settings, solo
# puede ver/usar los clientes de ese socio (Customer.default_sales_partner).
# Vacío/null en TODAS sus filas → sin restricción (ve todos y elige cualquiera).
# System Manager → sin restricción siempre.

def get_facex_user_sales_partner(company: str = None, user: str = None) -> str:
    """
    Socio de Ventas al que está limitado `user` (por defecto la sesión activa).
    Si `company` viene dado, mira solo esa fila; si no, mira todas las filas de
    FacEx Settings del usuario y devuelve el valor solo si es único y no vacío
    (evita ambigüedad cuando el usuario opera en varias compañías con socios
    distintos).
    """
    user = user or frappe.session.user
    if user in ("Administrator", "Guest"):
        return ""
    if _is_sm(user):
        return ""
    if company:
        return (_row(company, user) or {}).get("socio_venta_por_defecto") or ""
    valores = {
        v for v in frappe.get_all(
            "FacEx Settings", filters={"user": user}, pluck="socio_venta_por_defecto"
        ) if v
    }
    return valores.pop() if len(valores) == 1 else ""


def get_facex_customer_partner_sql(company: str = None, alias: str = "tabCustomer"):
    """
    Devuelve (condicion_sql, params) para acotar una consulta de Customer al
    socio de ventas del usuario, o ("", {}) si no hay restricción. `alias` es
    el nombre de tabla/alias tal como aparece en el FROM del caller.
    El cliente mostrador (Consumidor Final) queda siempre visible.
    """
    sp = get_facex_user_sales_partner(company)
    if not sp:
        return "", {}
    cond = (
        f"(`{alias}`.default_sales_partner = %(facex_sp)s "
        f"OR `{alias}`.customer_name = 'Consumidor Final')"
    )
    return cond, {"facex_sp": sp}


def get_facex_invoice_partner_sql(company: str = None, alias: str = "tabSales Invoice"):
    """
    Devuelve (condicion_sql, params) para acotar una consulta de Sales Invoice
    (o Quotation, Delivery Note, etc. — cualquier doctype con campo
    sales_partner) al socio de ventas del usuario, o ("", {}) si no hay
    restricción. `alias` = tabla/alias tal como aparece en el FROM del caller.
    Cubre reportes, historial, KPIs y transporte de FacEx (consultas SQL crudas
    que no pasan por permission_query_conditions).
    """
    sp = get_facex_user_sales_partner(company)
    if not sp:
        return "", {}
    return f"`{alias}`.sales_partner = %(facex_inv_sp)s", {"facex_inv_sp": sp}


def get_facex_sales_scope_sql(company: str, alias: str = "si", param_prefix: str = "facex_scope"):
    """(condicion_sql, params) que acota una consulta de Sales Invoice al
    Alcance en Ventas del usuario en `company`, o ("", {}) si ve toda la
    compañía. Para consultas SQL crudas (Transporte y similares) que no pasan
    por los reportes de reports.py:
    - Solo lo creado por mí → owner = usuario.
    - Clientes donde soy vendedor → lo suyo + clientes cuyo Vendedor
      (Customer.default_sales_partner) es su Socio de Venta.
    `param_prefix` distingue los parámetros cuando se combinan varias
    compañías en una misma consulta."""
    scope = get_facex_sales_scope(company)
    if scope == SCOPE_ALL:
        return "", {}
    me, sp_key = f"{param_prefix}_me", f"{param_prefix}_sp"
    own = f"{alias}.owner = %({me})s"
    params = {me: frappe.session.user}
    sp = get_facex_user_sales_partner(company) if scope == SCOPE_CUSTOMERS else None
    if not sp:
        return own, params
    params[sp_key] = sp
    return (
        f"({own} OR {alias}.customer IN (SELECT c.name FROM `tabCustomer` c "
        f"WHERE c.default_sales_partner = %({sp_key})s))",
        params,
    )


def get_facex_companies_sales_scope_sql(companies, alias: str = "si"):
    """Igual que get_facex_sales_scope_sql para una consulta sobre varias
    compañías: (compañía AND su alcance) OR ... Devuelve ("", {}) si en todas
    ve toda la compañía."""
    parts, params, restricted = [], {}, False
    for i, company in enumerate(companies or []):
        cond, p = get_facex_sales_scope_sql(company, alias, f"facex_scope{i}")
        restricted = restricted or bool(cond)
        key = f"facex_scope{i}_co"
        params[key] = company
        params.update(p)
        parts.append(f"({alias}.company = %({key})s AND {cond})" if cond else f"{alias}.company = %({key})s")
    if not restricted:
        return "", {}
    return "(" + " OR ".join(parts) + ")", params


def assert_facex_invoice_in_sales_scope(doc) -> None:
    """PermissionError si la factura `doc` está fuera del Alcance en Ventas
    del usuario (escrituras puntuales sobre facturas, p. ej. guías)."""
    scope = get_facex_sales_scope(doc.company)
    if scope == SCOPE_ALL or doc.owner == frappe.session.user:
        return
    if scope == SCOPE_CUSTOMERS:
        sp = get_facex_user_sales_partner(doc.company)
        if sp and frappe.db.get_value("Customer", doc.customer, "default_sales_partner") == sp:
            return
    frappe.throw("La factura está fuera de su alcance de ventas.", frappe.PermissionError)


def sales_invoice_query_conditions(user: str = None) -> str:
    """Hook permission_query_conditions para Sales Invoice (escritorio, report
    view, links). Dos recortes, que se acumulan:
    - Socio de ventas: un usuario limitado a un socio solo ve sus facturas.
    - Corte por inicio de operación: nada anterior a la fecha de arranque de la
      compañía (ver api.corte). Cubre listas, report view y búsquedas de link
      del escritorio de un solo golpe; las consultas crudas de FacEx llevan el
      corte explícito."""
    partes = []
    sp = get_facex_user_sales_partner(user=user)
    if sp:
        partes.append(f"`tabSales Invoice`.sales_partner = {frappe.db.escape(sp)}")
    partes.append(_corte_sql_literal(user))
    return " AND ".join(p for p in partes if p)


def _corte_sql_literal(user: str = None) -> str:
    """El corte como SQL literal — `permission_query_conditions` devuelve una
    cadena, sin hueco para parámetros."""
    from facex_multi.api.corte import get_corte

    conf = get_corte()
    if not conf["fecha"] or (user or frappe.session.user) in conf["sin_restriccion"]:
        return ""
    partes = [f"`tabSales Invoice`.posting_date >= {frappe.db.escape(str(conf['fecha']))}"]
    if conf["visibles"]:
        lista = ", ".join(frappe.db.escape(u) for u in conf["visibles"])
        partes.append(f"`tabSales Invoice`.owner IN ({lista})")
    if frappe.get_meta("Sales Invoice").has_field("custom_es_saldo_inicial"):
        partes.append("COALESCE(`tabSales Invoice`.custom_es_saldo_inicial, 0) = 1")
    return "(" + " OR ".join(partes) + ")"


def sales_invoice_has_permission(doc, user: str = None, ptype: str = None) -> bool:
    if ptype in ("create", "select"):
        return True
    from facex_multi.api.corte import invoice_visible

    # Corte por inicio de operación: una factura de las pruebas previas al
    # arranque no se abre ni se imprime ni se referencia. Es el mismo criterio
    # que oculta la lista, aplicado al documento puntual (get_invoice, el
    # formulario del escritorio, los enlaces viejos).
    if not invoice_visible(doc=doc, user=user):
        return False
    sp = get_facex_user_sales_partner(user=user)
    if not sp:
        return True
    return (getattr(doc, "sales_partner", "") or "") == sp


def customer_query_conditions(user: str = None) -> str:
    """Hook permission_query_conditions para Customer (escritorio, reportes,
    link de Cliente en Factura)."""
    sp = get_facex_user_sales_partner(user=user)
    if not sp:
        return ""
    sp_esc = frappe.db.escape(sp)
    return (
        f"(`tabCustomer`.default_sales_partner = {sp_esc} "
        f"OR `tabCustomer`.customer_name = 'Consumidor Final')"
    )


def customer_has_permission(doc, user: str = None, ptype: str = None) -> bool:
    """Hook has_permission para Customer — mismo criterio que
    customer_query_conditions para el acceso a un cliente puntual."""
    if ptype in ("create", "select"):
        return True
    sp = get_facex_user_sales_partner(user=user)
    if not sp:
        return True
    if getattr(doc, "customer_name", "") == "Consumidor Final":
        return True
    return (getattr(doc, "default_sales_partner", "") or "") == sp


CONFIG_DOCTYPE = "FacEx Configuracion Compania"


def get_facex_company_config(company: str) -> dict:
    """
    Configuración de FacEx a nivel de compañía (DIGECAM, columnas visibles,
    condiciones de pago, flete, políticas de catálogo).
    Vive en «FacEx Configuracion Compania» (uno por compañía). Mientras ese
    registro no exista —código desplegado antes del migrate que lo crea— se
    lee de la fila heredada de FacEx Settings con Usuario en blanco.
    Sin ninguno de los dos: defaults (columnas visibles ON, resto OFF).
    """
    if not company:
        return _config_default()
    row = None
    if frappe.db.table_exists(CONFIG_DOCTYPE):
        meta = frappe.get_meta(CONFIG_DOCTYPE)
        existing = [f for f in _COMPANY_CONFIG_FIELDS if meta.has_field(f)]
        row = frappe.db.get_value(CONFIG_DOCTYPE, company, existing, as_dict=True) if existing else None
    if not row:
        # Solo columnas que existen físicamente (campos nuevos aún sin migrar).
        meta = frappe.get_meta("FacEx Settings")
        existing = [f for f in _COMPANY_CONFIG_FIELDS if meta.has_field(f)]
        row = frappe.db.get_value(
            "FacEx Settings",
            {"bfel_company": company, "user": ["is", "not set"]},
            existing,
            as_dict=True,
        ) if existing else None
    if not row:
        return _config_default()
    result = {}
    for k in _COMPANY_CONFIG_FIELDS:
        v = row.get(k)
        if k == "cierre_pendiente_modo":
            result[k] = str(v or "Avisar")
        elif k in _CONFIG_TEXT_FIELDS:
            result[k] = str(v or "")
        elif k in _CONFIG_DEFAULT_ON:
            result[k] = int(v) if v is not None else 1
        else:
            result[k] = int(v or 0)
    # Entero/Fracción (ver facex_multi.api.fraccion): llega a las pantallas
    # dentro de company_config.
    from facex_multi.api.fraccion import get_fraction_config
    result["fraccion"] = get_fraction_config(company)
    # Multimoneda (ver facex_multi.api.moneda): moneda por defecto y permitidas.
    from facex_multi.api.moneda import get_currency_config
    result["monedas"] = get_currency_config(company)
    return result


# ---------------------------------------------------------------------------
# Módulo de Inventario (Entradas / Salidas / Transferencias / Reportes)
# ---------------------------------------------------------------------------
# A diferencia de _ALL_PERM_FIELDS (Ventas/Compras), aquí NO hay acceso total
# por defecto. Sin fila de FacEx Settings para el usuario+compañía → sin
# acceso. Es una decisión deliberada: el módulo de inventario mueve stock,
# no debe quedar expuesto a usuarios que nunca fueron configurados para él.

_INVENTORY_PERM_FIELDS = [
    "puede_ver_inventario",
    "puede_hacer_entradas",
    "puede_hacer_salidas",
    "puede_hacer_transferencias",
    "puede_cancelar_movimientos",
    "puede_hacer_transformaciones",
    "reporte_inv_kardex",
    "reporte_inv_existencias",
    "reporte_inv_trazabilidad",
    "reporte_inv_kardex_producto",
    "reporte_inv_valuacion",
    "reporte_inv_vencimientos",
    "reporte_inv_rotacion",
    "reporte_inv_entradas_proveedor",
    "mantiene_costos_items",
    "mantiene_almacenes",
    "puede_recibir_traslados",
    "puede_autorellenar_recepcion",
    "entrada_grabar_borrador", "entrada_validar_confirmar",
    "salida_grabar_borrador", "salida_validar_confirmar",
    "transferencia_grabar_borrador", "transferencia_validar_confirmar",
    "transformar_grabar_borrador", "transformar_autorizar",
    "reporte_inv_transformaciones",
]


# ---------------------------------------------------------------------------
# Grabar Borrador / Validar y Confirmar por operación (Entrada/Salida/Transferencia)
# ---------------------------------------------------------------------------
# `puede_hacer_<op>` queda como legacy: por sí solo = "acceso + validación
# directa". Si el admin marca alguna de las casillas nuevas, esas mandan.

MOV_FLAGS = {
    "in":       ("puede_hacer_entradas",       "entrada_grabar_borrador",       "entrada_validar_confirmar"),
    "out":      ("puede_hacer_salidas",        "salida_grabar_borrador",        "salida_validar_confirmar"),
    "transfer": ("puede_hacer_transferencias", "transferencia_grabar_borrador", "transferencia_validar_confirmar"),
}


def movement_gate(perms: dict, mode: str) -> dict:
    """A partir del dict de get_facex_inventory_permissions, resuelve para `mode`:
    can_access (¿ve la operación?), can_draft (¿graba borrador?), can_submit
    (¿valida/somete?)."""
    legacy_f, draft_f, submit_f = MOV_FLAGS[mode]
    legacy_v = bool(perms.get(legacy_f))
    draft_v = bool(perms.get(draft_f))
    submit_v = bool(perms.get(submit_f))
    has_new = draft_v or submit_v
    return {
        "can_access": legacy_v or has_new,
        "can_draft": draft_v,
        "can_submit": submit_v or (legacy_v and not has_new),
    }


def _inventory_no_access() -> dict:
    return {f: 0 for f in _INVENTORY_PERM_FIELDS}


def _inventory_full_access() -> dict:
    return {f: 1 for f in _INVENTORY_PERM_FIELDS}


def get_facex_inventory_permissions(company: str) -> dict:
    """
    Retorna el dict de permisos de inventario para frappe.session.user + company.
    Deny-by-default: sin fila configurada → sin acceso (salvo System Manager).
    """
    if _is_sm():
        return _inventory_full_access()
    row = _row(company)
    if not row:
        return _inventory_no_access()
    return {k: int(row.get(k) or 0) for k in _INVENTORY_PERM_FIELDS}


# ---------------------------------------------------------------------------
# Ver Costos y Valores de Inventario (reportes, grids de Entradas/Salidas,
# flotante de existencia y pantallas nuevas del módulo de Inventario)
# ---------------------------------------------------------------------------
# Deny-by-default: información sensible. Sin fila de FacEx Settings o con
# puede_ver_costos=0 el usuario NO ve ningún costo/valor dentro del módulo de
# Inventario — ni en pantalla, ni al imprimir, ni al exportar. NO afecta el
# Análisis de Utilidad / Asignación de Precios de FacEx Clásico (permisos aparte).

def get_facex_can_view_costs(company: str) -> bool:
    return _flag(company, "puede_ver_costos")


def get_facex_see_only_own_movements(company: str) -> bool:
    """True → en «Movimientos del Mes» del módulo de Inventario el usuario solo
    ve los Stock Entry que él mismo creó. Default 0 (ve todos). System Manager
    siempre ve todos. No afecta el Kardex ni los demás reportes de inventario."""
    if _is_sm():
        return False
    return bool(int(_value(company, "ver_solo_mis_movimientos", 0)))


_COST_BASES = ("estandar", "ponderado", "ultima_compra")


def get_facex_default_cost_basis(company: str) -> str:
    """Base de costo por defecto del usuario para las Entradas de Inventario
    (campo costo_entrada_por_defecto). Cae a 'estandar' si no hay valor o es
    desconocido."""
    value = _value(company, "costo_entrada_por_defecto", None)
    return value if value in _COST_BASES else "estandar"


def get_facex_can_maintain_item_costs(company: str) -> bool:
    """Pantalla «Costos a Ítems». Deny-by-default."""
    return _flag(company, "mantiene_costos_items")


def get_facex_can_view_familias(company: str) -> bool:
    """«Mantenimiento de Familias» en modo lectura. Deny-by-default.
    Mantener familias implica poder verlas."""
    return _flag(company, "consulta_familias") or _flag(company, "mantiene_familias")


def get_facex_can_maintain_familias(company: str) -> bool:
    """Crear / editar / eliminar Familias de Precio. Deny-by-default."""
    return _flag(company, "mantiene_familias")


def get_facex_requires_item_familia(company: str) -> bool:
    """Política de la compañía: ¿toda alta/edición de ítems FacEx exige Familia?
    Se lee del registro de compañía (user='')."""
    if not company:
        return False
    return bool(int(get_facex_company_config(company).get("exige_familia_item") or 0))


def get_facex_flete_item(company: str) -> str:
    """Ítem de Flete configurado a nivel de COMPAÑÍA (registro user='').
    Vacío = no hay flete configurado (la casilla "Incluir Flete" no se muestra)."""
    if not company:
        return ""
    return str(get_facex_company_config(company).get("item_flete") or "")


def get_facex_item_code_without_suffix(company: str) -> bool:
    """Política de la compañía: ¿guardar el Código de Ítems SIN concatenar el
    sufijo "-ABREVIATURA" al crearlos desde FacEx? Se lee del registro de
    compañía (user='')."""
    if not company:
        return False
    return bool(int(get_facex_company_config(company).get("sin_sufijo_compania_items") or 0))


def get_facex_uppercase_items(company: str) -> bool:
    """Política de la compañía: ¿forzar Nombre/Código de Ítems a MAYÚSCULAS
    al crear/editar? Se lee del registro de compañía (user='')."""
    if not company:
        return False
    return bool(int(get_facex_company_config(company).get("mayusculas_items") or 0))


def get_facex_uppercase_customers(company: str) -> bool:
    """Política de la compañía: ¿forzar Nombre de Clientes a MAYÚSCULAS al
    crear/editar? Se lee del registro de compañía (user='')."""
    if not company:
        return False
    return bool(int(get_facex_company_config(company).get("mayusculas_clientes") or 0))


def get_facex_can_receive_traslados(company: str) -> bool:
    """Pantalla «Recepción de Traslados». Deny-by-default."""
    return _flag(company, "puede_recibir_traslados")


def get_facex_transito_warehouse(company: str) -> str:
    """Almacén de tránsito del usuario (campo transito_por_defecto). Vacío si no
    hay valor configurado."""
    return _value(company, "transito_por_defecto")


def get_facex_can_maintain_warehouses(company: str) -> bool:
    """Pantalla «Almacenes». Deny-by-default y además exige acceso a TODAS las
    bodegas de la compañía — un usuario con bodegas_habilitadas restringidas no
    puede administrar el árbol de almacenes."""
    if _is_sm():
        return True
    return _flag(company, "mantiene_almacenes") and get_facex_allowed_warehouses(company) is None


# ---------------------------------------------------------------------------
# Eliminar Ventas en Espera (FacEx Screen)
# ---------------------------------------------------------------------------
# Deny-by-default igual que el módulo de Inventario: es una acción destructiva
# e irreversible (borra el documento), así que un usuario sin fila configurada
# en FacEx Settings NO la tiene, a diferencia de _ALL_PERM_FIELDS.

def get_facex_can_delete_held_sales(company: str) -> bool:
    return _flag(company, "puede_eliminar_ventas_espera")


# ---------------------------------------------------------------------------
# Anular/Cancelar facturas desde FacEx Screen (FEL o interna)
# ---------------------------------------------------------------------------
# Deny-by-default: es una acción destructiva/irreversible (anula ante la SAT
# o revierte contabilidad e inventario), así que un usuario sin fila
# configurada en FacEx Settings NO la tiene.

def get_facex_can_cancel_invoices(company: str) -> bool:
    return _flag(company, "puede_anular_facturas")


# ---------------------------------------------------------------------------
# Notas de Crédito / Débito desde FacEx
# ---------------------------------------------------------------------------
# Deny-by-default: todos los usuarios nacen sin estos permisos (la emisión
# de NC/ND desde FacEx aún no está habilitada). Ver api/series.py.

# ---------------------------------------------------------------------------
# Descargar el XML certificado de una factura (FacEx Clásico / FacEx Screen)
# ---------------------------------------------------------------------------
# Deny-by-default: el XML es el DTE completo que quedó ante la SAT (cliente,
# NIT, líneas y precios), así que solo con el check marcado.

def get_facex_can_download_xml(company: str) -> bool:
    return _flag(company, "permite_descargar_xml")


def get_facex_can_issue_credit_notes(company: str) -> bool:
    return _flag(company, "puede_emitir_nota_credito")


def get_facex_can_issue_debit_notes(company: str) -> bool:
    return _flag(company, "puede_emitir_nota_debito")


# ---------------------------------------------------------------------------
# Botón "POS" en el menú del page FacEx (redirige a FacEx Screen)
# ---------------------------------------------------------------------------
# Deny-by-default: el botón nuevo no debe aparecer para nadie hasta que se
# habilite explícitamente por usuario+compañía en FacEx Settings.

def get_facex_can_access_pos(company: str) -> bool:
    return _flag(company, "puede_ver_pos")


# ---------------------------------------------------------------------------
# Botón "Inventario" en el menú del page FacEx (redirige a FacEx Inventario)
# ---------------------------------------------------------------------------
# Deny-by-default, igual que el botón POS. Deliberadamente separado de
# get_facex_inventory_permissions/puede_ver_inventario: aquél gobierna el
# acceso a las operaciones dentro del módulo de Inventario, este solo la
# visibilidad del atajo en el menú de FacEx — un admin puede querer otorgar
# uno sin el otro.

def get_facex_can_access_inventory_menu(company: str) -> bool:
    return _flag(company, "puede_ver_menu_inventario")


# Roles que ya tienen acceso al page FacEx (ver facex_inventario.json > roles).
# Stock Entry, por defecto en ERPNext, solo lo tienen "Stock User"/"Stock Manager" —
# aquí se les otorga el permiso nativo para que el motor de ERPNext los valide de
# forma normal (create/write/submit/cancel). El filtro fino de QUÉ compañía y QUÉ
# acción (entrada/salida/transferencia) sigue resuelto por FacEx Settings arriba;
# esto solo abre la puerta a nivel de DocType, como ya ocurre con Sales Invoice.
STOCK_ENTRY_ROLES = [
    "Sales User", "Accounts User", "Sales Manager",
    "Accounts Manager", "System Manager", "facex_multi",
]


def ensure_stock_entry_permissions():
    """
    Idempotente: otorga permiso nativo de Stock Entry (read/write/create/
    submit/cancel/report/print) a los roles que ya usa FacEx, si no lo tienen.
    Se llama desde after_migrate (hooks.py) para que sobreviva a futuros
    `bench migrate` sin depender de que alguien lo corra a mano.
    """
    for role in STOCK_ENTRY_ROLES:
        if frappe.db.exists("Custom DocPerm", {"parent": "Stock Entry", "role": role}):
            continue
        frappe.get_doc({
            "doctype": "Custom DocPerm",
            "parent": "Stock Entry",
            "parenttype": "DocType",
            "parentfield": "permissions",
            "role": role,
            "permlevel": 0,
            "read": 1,
            "write": 1,
            "create": 1,
            "submit": 1,
            "cancel": 1,
            "delete": 0,
            "report": 1,
            "export": 0,
            "print": 1,
            "email": 0,
            "share": 0,
        }).insert(ignore_permissions=True)
    frappe.db.commit()
    frappe.clear_cache(doctype="Stock Entry")


# ---------------------------------------------------------------------------
# Series de numeración por tipo de movimiento (Entradas/Salidas/Transferencias)
# ---------------------------------------------------------------------------
# ".ABBR." ya lo resuelve ERPNext de forma nativa (erpnext.hooks.naming_series_variables
# -> parse_naming_series_variable), para cualquier doctype con campo "company".
# No hay que reimplementar esa lógica: solo declarar las series como opciones
# válidas del campo naming_series de Stock Entry.

STOCK_ENTRY_NAMING_SERIES = [
    "MAT-STE-.YYYY.-",   # serie nativa de ERPNext — no se retira, la siguen usando Repack/Manufacture/etc.
    "ING-.ABBR.-.####",  # Entradas
    "SAL-.ABBR.-.####",  # Salidas (fase futura)
    "TRA-.ABBR.-.####",  # Transferencias (fase futura)
    "TRF-.ABBR.-.####",  # Transformaciones (Listas de Materiales, modo Padre)
]


def ensure_stock_entry_naming_series():
    """Idempotente: agrega ING-/SAL-/TRA- a las opciones de Stock Entry.naming_series
    vía Property Setter, sin quitar la serie nativa. Se llama desde after_migrate."""
    from frappe.custom.doctype.property_setter.property_setter import make_property_setter

    meta_options = frappe.get_meta("Stock Entry").get_field("naming_series").options or ""
    current_options = [o.strip() for o in meta_options.split("\n") if o.strip()]
    missing = [o for o in STOCK_ENTRY_NAMING_SERIES if o not in current_options]
    if not missing:
        return

    new_value = "\n".join(current_options + missing)
    existing_name = frappe.db.get_value(
        "Property Setter",
        {"doc_type": "Stock Entry", "field_name": "naming_series", "property": "options"},
    )
    if existing_name:
        frappe.db.set_value("Property Setter", existing_name, "value", new_value)
    else:
        make_property_setter("Stock Entry", "naming_series", "options", new_value, "Text")

    frappe.db.commit()
    frappe.clear_cache(doctype="Stock Entry")


# ---------------------------------------------------------------------------
# Sucursal (BFEL Establecimiento) por Almacén
# ---------------------------------------------------------------------------
# No existía ninguna relación entre Almacén y BFEL Establecimientos (esa tabla
# solo se usaba para series fiscales de facturación). La agregamos aquí como
# campo simple (igual convención que bfel_establecimiento en Sales/Purchase
# Invoice: Data guardando el establecimiento_id, no un Link).

def ensure_warehouse_establecimiento_field():
    """Idempotente: agrega el campo bfel_establecimiento a Warehouse si no existe."""
    if frappe.db.exists("Custom Field", "Warehouse-bfel_establecimiento"):
        return
    frappe.get_doc({
        "doctype": "Custom Field",
        "dt": "Warehouse",
        "fieldname": "bfel_establecimiento",
        "label": "Establecimiento (Sucursal)",
        "fieldtype": "Data",
        "insert_after": "company",
        "description": "ID de BFEL Establecimientos al que pertenece este almacén. Vacío = sin asignar.",
    }).insert(ignore_permissions=True)
    frappe.db.commit()
    frappe.clear_cache(doctype="Warehouse")


# Tipo de Almacén (FacEx) — clasificación funcional del almacén, editable desde
# la pantalla «Almacenes» del módulo de Inventario. Prefijo bfel_ para que lo
# capture el fixture de Custom Field existente (hooks.py).
WAREHOUSE_TIPO_ALMACEN_OPTIONS = "\nVenta\nTransito\nConsignación\nDevoluciones\nCuarentena\nGeneral\nOtros"


def ensure_warehouse_tipo_almacen_field():
    """Idempotente: agrega el campo Select bfel_tipo_almacen a Warehouse si no existe."""
    if frappe.db.exists("Custom Field", "Warehouse-bfel_tipo_almacen"):
        return
    frappe.get_doc({
        "doctype": "Custom Field",
        "dt": "Warehouse",
        "fieldname": "bfel_tipo_almacen",
        "label": "Tipo de Almacén",
        "fieldtype": "Select",
        "options": WAREHOUSE_TIPO_ALMACEN_OPTIONS,
        "insert_after": "bfel_establecimiento",
        "module": "FacEx Multi",
        "description": "Clasificación funcional del almacén usada por FacEx (Venta, Tránsito, Consignación, etc.).",
    }).insert(ignore_permissions=True)
    frappe.db.commit()
    frappe.clear_cache(doctype="Warehouse")


# ---------------------------------------------------------------------------
# Módulo de Transporte (Catálogo de Transportistas / Guías / Liquidaciones)
# ---------------------------------------------------------------------------
# Deny-by-default, igual que Inventario y las acciones destructivas de arriba:
# un usuario sin fila configurada en FacEx Settings NO tiene acceso a estas
# 4 acciones hasta que se le habilite explícitamente por usuario+compañía.

def get_facex_can_administer_transportistas(company: str) -> bool:
    return _flag(company, "puede_administrar_transportistas")


def get_facex_can_upload_liquidaciones_transporte(company: str) -> bool:
    return _flag(company, "puede_cargar_liquidaciones_transporte")


def get_facex_liquidacion_especial(company: str, user: str = None) -> dict:
    """Excepción por usuario (no permiso, no viene del perfil): al cargar una
    liquidación, el abono a la factura se topa en su saldo y lo que sobre queda
    como excedente en la liquidación en vez de hacer fallar el Payment Entry.
    Sin fila o sin el check → None (comportamiento normal)."""
    row = _row(company, user)
    if not row or not int(row.get("liquidacion_especial") or 0):
        return None
    return {"etiqueta": (row.get("etiqueta_liquidacion_especial") or "").strip() or "Liquidación Especial"}


def get_facex_can_edit_guias_transporte(company: str) -> bool:
    return _flag(company, "puede_editar_guias_transporte")


def get_facex_can_view_transporte_reportes(company: str) -> bool:
    return _flag(company, "puede_ver_reportes_transporte")


def get_facex_companies_with_transporte_report_access(companies: list) -> list:
    """
    Filtra `companies` (típicamente el resultado de get_user_companies())
    dejando solo aquellas donde el usuario tiene puede_ver_reportes_transporte=1.
    System Manager conserva la lista completa.
    """
    if not companies:
        return []
    if "System Manager" in frappe.get_roles():
        return companies
    return frappe.get_all(
        "FacEx Settings",
        filters={
            "user": frappe.session.user,
            "bfel_company": ["in", companies],
            "puede_ver_reportes_transporte": 1,
        },
        pluck="bfel_company",
    )


def get_facex_can_view_transporte_menu(company: str) -> bool:
    """Llave maestra del menú 'Transporte' en FacEx Screen — si es False, el
    menú completo se oculta sin importar los demás permisos de transporte."""
    return _flag(company, "puede_ver_menu_transporte")


def get_facex_can_view_transporte_kpis(company: str) -> bool:
    return _flag(company, "puede_ver_kpis_transporte")


# ---------------------------------------------------------------------------
# Grupo de Ítems (Item Group nativo) — Mantenimiento
# ---------------------------------------------------------------------------
# Deny-by-default, mismo criterio que Familias de Precio: mantener implica ver.

def get_facex_can_view_item_groups(company: str) -> bool:
    """«Mantenimiento de Grupo de Ítems» en modo lectura. Deny-by-default."""
    return _flag(company, "consulta_grupo_items") or _flag(company, "mantiene_grupo_items")


def get_facex_can_maintain_item_groups(company: str) -> bool:
    """Crear / editar / eliminar Grupos de Ítems. Deny-by-default."""
    return _flag(company, "mantiene_grupo_items")


# ---------------------------------------------------------------------------
# Módulo de Seguridad (editar FacEx Settings de otros usuarios) y Reinicio de
# Contraseña
# ---------------------------------------------------------------------------
# Deny-by-default: son acciones administrativas sensibles (permisos de otros
# usuarios, contraseñas). System Manager siempre tiene acceso.

def get_facex_can_view_seguridad(company: str) -> bool:
    """Habilita el módulo «Seguridad»: editar FacEx Settings de otros usuarios."""
    return _flag(company, "puede_ver_facex_settings")


# ---------------------------------------------------------------------------
# Rol de Clasificación (Bodega / Ventas / Producción / Gerencia)
# ---------------------------------------------------------------------------
# INFORMATIVO desde 2026-09: lo que antes habilitaba «Gerencia» ahora son
# campos propios (alcance_ventas, reportes_todas_bodegas, cierre_supervisar,
# cierre_reabrir — ver «Alcance de datos» al final de este archivo). Solo se
# sigue leyendo como criterio heredado para filas sin esos campos.

def get_facex_is_gerencia(company: str) -> bool:
    if _is_sm():
        return True
    return _value(company, "rol_clasificacion") == "Gerencia"


def get_facex_can_reset_password(company: str) -> bool:
    """Reiniciar contraseña de otros usuarios (nunca de System Manager). Deny-by-default.

    Independiente de get_facex_can_view_seguridad: un usuario puede tener SOLO
    este privilegio (sin ver el resto del módulo de Seguridad)."""
    return _flag(company, "puede_resetear_password")


def get_facex_can_change_password(company: str) -> bool:
    """Opción «Cambiar Contraseña» del menú de usuario. A diferencia del resto,
    es ALLOW-by-default: sin fila (o fila sin el campo) se permite. Los sitios
    que lo restringen (neko: solo Gerencia) lo dejan en 0 por perfil/usuario."""
    if _is_sm() or not company:
        return True
    row = _row(company)
    if not row or row.get("puede_cambiar_password") is None:
        return True
    return bool(int(row.get("puede_cambiar_password") or 0))


# ---------------------------------------------------------------------------
# Cierre Diario de Ventas
# ---------------------------------------------------------------------------
# Deny-by-default. `puede_crear_cierres` habilita el módulo «Cierre Diario»
# para las ventas PROPIAS del usuario (caja). Ver todos los cierres, crear /
# cerrar los de cualquier usuario y REABRIR un cierre Cerrado corresponde al
# Rol (Clasificación) «Gerencia» (get_facex_is_gerencia). System Manager
# siempre tiene acceso total. Toda la lógica está en facex_multi.api.cierre.

def get_facex_can_create_cierres(company: str) -> bool:
    # Sitio sin migrar (bench compartido): el módulo no existe todavía.
    if not frappe.db.table_exists("FacEx Cierre Diario") or not frappe.get_meta("FacEx Settings").has_field("puede_crear_cierres"):
        return False
    return _flag(company, "puede_crear_cierres")


# ---------------------------------------------------------------------------
# Alcance de datos (reportes de Ventas / Inventario / Compras) y los permisos
# que antes dependían del Rol (Clasificación) «Gerencia»
# ---------------------------------------------------------------------------
# Rol (Clasificación) queda informativo. Mientras una fila no tenga guardado
# el campo nuevo (sitio sin migrar, o fila creada sin perfil), se aplica el
# criterio heredado: Gerencia = todo; resto = solo lo propio en Ventas y
# todo en Inventario/Compras (lo que esos reportes hacían antes).

def _legacy_gerencia(company: str) -> bool:
    return (_row(company) or {}).get("rol_clasificacion") == "Gerencia"


def get_facex_scope(company: str, dominio: str) -> str:
    """Alcance de datos del usuario en `dominio` (ventas | inventario | compras)."""
    field = f"alcance_{dominio}"
    if field not in PROFILE_SCOPE_FIELDS:
        frappe.throw(f"Dominio de alcance desconocido: '{dominio}'.")
    if _is_sm():
        return SCOPE_ALL
    value = (_row(company) or {}).get(field)
    if value in PROFILE_SCOPE_FIELDS[field]:
        return value
    if dominio == "ventas":
        return SCOPE_ALL if _legacy_gerencia(company) else SCOPE_OWN
    return SCOPE_ALL


def get_facex_sales_scope(company: str) -> str:
    return get_facex_scope(company, "ventas")


def get_facex_inventory_scope(company: str) -> str:
    return get_facex_scope(company, "inventario")


def get_facex_purchase_scope(company: str) -> str:
    return get_facex_scope(company, "compras")


def _flag_or_legacy_gerencia(company: str, field: str) -> bool:
    if _is_sm():
        return True
    row = _row(company) or {}
    if field in row:
        return bool(int(row.get(field) or 0))
    return _legacy_gerencia(company)


def get_facex_can_see_all_report_warehouses(company: str) -> bool:
    """Reportes: elegir cualquier bodega de la compañía (sin marcar → solo sus
    Bodegas Habilitadas)."""
    return _flag_or_legacy_gerencia(company, "reportes_todas_bodegas")


def get_facex_can_supervise_cierres(company: str) -> bool:
    """Cierre Diario: ver los cierres de todos y crear/cerrar por otro usuario."""
    return _flag_or_legacy_gerencia(company, "cierre_supervisar")


def get_facex_can_reopen_cierres(company: str) -> bool:
    """Cierre Diario: reabrir un cierre Cerrado."""
    return _flag_or_legacy_gerencia(company, "cierre_reabrir")


def get_facex_can_reclassify_terms(company: str) -> bool:
    """Cierre Diario: cambiar la condición de pago de facturas validadas.
    Deny-by-default (sin criterio heredado de «Gerencia»)."""
    return _flag(company, "puede_reclasificar_condicion")


def get_user_can_supervise_cierres(user: str, company: str) -> bool:
    """Igual que get_facex_can_supervise_cierres para un `user` explícito
    (hooks de permiso del escritorio)."""
    if _is_sm(user):
        return True
    row = _row(company, user) or {}
    if "cierre_supervisar" in row:
        return bool(int(row.get("cierre_supervisar") or 0))
    return row.get("rol_clasificacion") == "Gerencia"

