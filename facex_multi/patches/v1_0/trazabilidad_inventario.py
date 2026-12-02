"""Trazabilidad de Inventario (2026-12-01): permiso «reporte_trazabilidad» en
FacEx Settings y en el Perfil de Permisos. Nace apagado en todos los sitios
(deny-by-default; System Manager siempre entra). En neko.chappsa.com se marca
en el perfil «Gerencia», que lo propaga a sus usuarios."""
import frappe

NEKO_SITE = "neko.chappsa.com"
PERFIL = "Gerencia"


def execute():
    for dt in ("facex_perfil_de_permisos", "facex_settings"):
        frappe.reload_doc("facex_multi", "doctype", dt)
    if frappe.local.site == NEKO_SITE and frappe.db.exists("FacEx Perfil de Permisos", PERFIL):
        doc = frappe.get_doc("FacEx Perfil de Permisos", PERFIL)
        if not int(doc.get("reporte_trazabilidad") or 0):
            doc.reporte_trazabilidad = 1
            doc.save(ignore_permissions=True)
    from facex_multi.api.permissions import clear_permissions_cache
    clear_permissions_cache()
