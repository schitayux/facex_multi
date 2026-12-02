// FacEx Multi — Pedidos en línea (carrito de la página web de la compañía).
// Page sobre «FacEx Pedido en Linea» (ver api/pagina_web.py). Cada pedido llega
// POR AUTORIZAR (estado Recibido): aquí se edita (comprador, cliente FacEx,
// productos) y se autoriza; al autorizar se crea su cotización (factura en
// borrador), que se revisa y valida en FacEx como cualquier otra. Requiere
// «Ver pedidos en línea» en FacEx Settings y «Página web» en la compañía.

frappe.pages["facex-pedidos-web"].on_page_load = function (wrapper) {
	const page = frappe.ui.make_app_page({ parent: wrapper, title: "Pedidos en línea — FacEx", single_column: true });
	// Modo FacEx (sin barra ni menú lateral de Frappe), como Compras, Pagos y Live.
	$("body").addClass("facex-fullscreen-mode");
	frappe.router.on("change", () => {
		if (frappe.get_route()[0] !== "facex-pedidos-web") $("body").removeClass("facex-fullscreen-mode");
	});
	wrapper.facexPedidosWeb = new FacexPedidosWeb(page);
};

frappe.pages["facex-pedidos-web"].on_page_show = function (wrapper) {
	$("body").addClass("facex-fullscreen-mode");
	if (wrapper.facexPedidosWeb) wrapper.facexPedidosWeb.cargar();
};

const PW_CSS = `
/* Marco FacEx: misma barra superior que Compras/Pagos */
.pw-frame{min-height:100vh;background:#f8f9fb}
.pw-topbar{position:sticky;top:0;z-index:100;display:flex;align-items:center;justify-content:space-between;gap:10px;background:#fff;border-bottom:1px solid #d1d8dd;padding:10px 20px}
.pw-logo{display:flex;align-items:center;gap:8px;font-weight:800;font-size:17px;color:#153375;background:none;border:none;padding:0;cursor:pointer}
.pw-logo-sub{font-weight:600;font-size:13px;color:#6c757d}
.pw-cia{display:inline-flex;align-items:center;gap:6px;background:#eef2ff;color:#4361ee;padding:5px 12px;border-radius:20px;font-size:12px;font-weight:700;border:1px solid #c7d2fe;text-transform:uppercase;letter-spacing:.4px;max-width:420px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pw-topbar-right{display:flex;align-items:center;gap:10px}
.pw-links{display:flex;gap:4px}
.pw-link{display:block;padding:6px 10px;border-radius:4px;font-size:13px;font-weight:500;color:#495057;text-decoration:none}
.pw-link:hover{background:#f1f5f9;color:#153375;text-decoration:none}
.pw-user{position:relative}
.pw-user-btn{padding:6px 10px;border-radius:20px;background:#f1f5f9;border:1px solid #cbd5e1;display:flex;align-items:center;cursor:pointer}
.pw-user-menu{display:none;position:absolute;top:120%;right:0;width:250px;max-width:calc(100vw - 24px);background:#fff;border:1px solid #d1d8dd;border-radius:10px;box-shadow:0 10px 15px -3px rgba(0,0,0,.1);padding:14px;z-index:1001}
.pw-menu-label{font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:#6c757d;margin-bottom:4px}
.pw-user-name{font-size:14px;font-weight:700;color:#0f172a}
.pw-user-email{font-size:12px;color:#6c757d;margin-bottom:12px;word-break:break-all}
.pw-user-menu .pw-btn{display:block;width:100%;margin-bottom:8px}
@media (max-width:768px){.pw-links,.pw-cia{display:none}.pw-topbar{padding:8px 12px}}
.pw{padding:16px 20px;font-size:13px;color:#1f2937;max-width:1440px;margin:0 auto}
.pw *{box-sizing:border-box}
.pw-top{display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:10px;margin-bottom:12px}
.pw-top h2{margin:0;font-size:20px;color:#153375}
.pw-sub{color:#6b7280;font-size:12px;margin-top:2px}
.pw-sub a{color:#153375;font-weight:600}
.pw-acciones{display:flex;gap:8px;flex-wrap:wrap}
.pw-btn{height:32px;padding:0 12px;border-radius:6px;border:1px solid #153375;background:#fff;color:#153375;font-weight:600;cursor:pointer;white-space:nowrap}
.pw-btn.pri{background:#153375;color:#fff}.pw-btn.dng{border-color:#b91c1c;color:#b91c1c}.pw-btn.sm{height:28px;padding:0 9px;font-size:12px}
.pw-tabs{display:flex;gap:4px;border-bottom:2px solid #e5e7eb;margin-bottom:14px;flex-wrap:wrap}
.pw-tab{padding:8px 16px;border:0;background:none;cursor:pointer;font-weight:600;color:#6b7280;border-bottom:3px solid transparent;margin-bottom:-2px}
.pw-tab.on{color:#153375;border-color:#153375}
.pw-card{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:14px;margin-bottom:12px;display:flex;gap:16px;flex-wrap:wrap}
.pw-datos{flex:1 1 420px;min-width:0}
.pw-lado{flex:0 0 220px;display:flex;flex-direction:column;gap:8px;align-items:stretch}
.pw-nombre{font-size:16px;font-weight:700;color:#111827}
.pw-suave{color:#6b7280;font-size:12px}
.pw-pill{display:inline-block;padding:2px 9px;border-radius:999px;font-size:11px;font-weight:700;margin-right:6px}
.pw-pill.Recibido{background:#fef3c7;color:#92400e}.pw-pill.Cotizado{background:#dbeafe;color:#1e40af}
.pw-pill.Facturado{background:#dcfce7;color:#166534}.pw-pill.Cancelado{background:#f3f4f6;color:#4b5563}
.pw-tabla{width:100%;border-collapse:collapse;margin:8px 0;font-size:12px}
.pw-tabla td{padding:4px 6px;border-top:1px solid #f1f5f9}.pw-tabla td.n{text-align:right;white-space:nowrap}
.pw-error{background:#fef2f2;color:#991b1b;border:1px solid #fecaca;border-radius:6px;padding:6px 8px;margin-top:6px;font-size:12px}
.pw-vacio{padding:40px;text-align:center;color:#6b7280;background:#fff;border:1px dashed #cbd5e1;border-radius:10px}
.pw-total{font-size:18px;font-weight:700;text-align:right}
/* Editar pedido: diseño FacEx Clásico (misma paleta y tabla) */
.pwx{--x-pri:#4361ee;--x-bor:#e2e8f0;--x-txt:#1e293b;--x-mut:#64748b;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:var(--x-txt);font-size:13px}
.pwx-bar{display:flex;justify-content:space-between;align-items:center;background:var(--x-pri);color:#fff;padding:8px 14px;border-radius:8px;margin-bottom:12px}
.pwx-bar-sub{font-size:11px;opacity:.85}
.pwx-card{background:#fff;border:1px solid var(--x-bor);border-radius:8px;padding:12px 14px;margin-bottom:12px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
.pwx-card-title{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:var(--x-mut);margin-bottom:8px}
.pwx-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px 12px}
.pwx label,.pwx-lbl{display:block;font-size:11px;font-weight:600;color:var(--x-mut);margin:0}
.pwx-full{margin-top:8px!important}
.pwx-in{display:block;width:100%;height:32px;padding:4px 8px;margin-top:3px;border:1px solid #cbd5e1;border-radius:6px;font-size:13px;color:var(--x-txt);background:#fff}
textarea.pwx-in{height:auto}
.pwx-in:focus{outline:none;border-color:var(--x-pri);box-shadow:0 0 0 2px rgba(67,97,238,.15)}
.pwx-buscar{position:relative;margin-bottom:8px}
.pwx-res{display:none;position:absolute;z-index:20;left:0;right:0;top:36px;background:#fff;border:1px solid var(--x-bor);border-radius:6px;box-shadow:0 10px 25px rgba(0,0,0,.12);max-height:260px;overflow:auto}
.pwx-opt{padding:6px 10px;cursor:pointer;border-radius:4px}
.pwx-opt[data-i]:hover,.pwx-opt[data-c]:hover{background:#eef2ff}
.pwx-table{width:100%;border-collapse:collapse;font-size:13px}
.pwx-table th{background:#f1f5f9;padding:8px 10px;text-align:left;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.4px;color:var(--x-mut);border-bottom:2px solid var(--x-bor);white-space:nowrap}
.pwx-table td{padding:4px 8px;border-bottom:1px solid #f1f5f9;vertical-align:middle}
.pwx-table tr:hover td{background:#fafbff}
.pwx-table .n{text-align:right;white-space:nowrap}.pwx-table .c{text-align:center;width:36px}
.pwx-qty{width:90px;display:inline-block;text-align:right;height:28px;margin:0}
.pwx-uom{color:var(--x-mut);font-size:11px;margin-left:6px}
.pwx-del{width:26px;height:26px;border:none;border-radius:50%;background:#fee2e2;color:#b91c1c;font-weight:700;cursor:pointer}
.pwx-sin{color:#b91c1c;font-size:11px;font-weight:600}
.pwx-vacio{text-align:center;color:var(--x-mut);padding:16px!important}
.pwx-total{display:flex;justify-content:flex-end;align-items:baseline;gap:14px;margin-top:10px;padding-top:10px;border-top:2px solid var(--x-bor)}
.pwx-total span{font-size:11px;font-weight:700;letter-spacing:.5px;color:var(--x-mut)}
.pwx-total b{font-size:20px;color:var(--x-pri)}
.pwx-nota{color:var(--x-mut);font-size:12px;margin-top:6px}
`;

function _pw_esc(v) {
	return frappe.utils.escape_html(v == null ? "" : String(v));
}

class FacexPedidosWeb {
	constructor(page) {
		this.page = page;
		this.lista = "activos";
		this.datos = null;
		if (!document.getElementById("pw-css")) $(`<style id="pw-css">${PW_CSS}</style>`).appendTo("head");
		const $frame = $(`
			<div class="pw-frame">
				<div class="pw-topbar">
					<div style="display:flex;align-items:center;gap:12px;min-width:0">
						<button type="button" class="pw-logo" data-pwt="facex" title="Ir a FacEx">
							<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#153375" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
							FacEx <span class="pw-logo-sub">Pedidos en línea</span>
						</button>
						<span class="pw-cia" style="display:none"></span>
					</div>
					<div class="pw-topbar-right">
						<div class="pw-links"></div>
						<div class="pw-user">
							<button type="button" class="pw-user-btn" data-pwt="usuario" title="Perfil de Usuario">
								<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#475569" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
							</button>
							<div class="pw-user-menu">
								<div class="pw-menu-label">Usuario Conectado</div>
								<div class="pw-user-name">${_pw_esc(frappe.session.user_fullname || "Usuario")}</div>
								<div class="pw-user-email">${_pw_esc(frappe.session.user)}</div>
								<button type="button" class="pw-btn" data-pwt="recargar">Recargar</button>
								<button type="button" class="pw-btn dng" data-pwt="salir">Cerrar Sesión</button>
							</div>
						</div>
					</div>
				</div>
				<div class="pw"></div>
			</div>`).appendTo(page.main);
		this.$frame = $frame;
		this.$body = $frame.find(".pw");
		const $menu = $frame.find(".pw-user-menu");
		$frame.on("click", "[data-pwt]", (e) => {
			const que = $(e.currentTarget).data("pwt");
			if (que === "facex") frappe.set_route("facex");
			if (que === "usuario") { e.stopPropagation(); $menu.toggle(); }
			if (que === "recargar") facex_multi.reload_app ? facex_multi.reload_app(false) : window.location.reload();
			if (que === "salir") frappe.app.logout();
		});
		$(document).off(".pwUserMenu").on("click.pwUserMenu", (e) => { if (!$(e.target).closest(".pw-user").length) $menu.hide(); });
		this.$body.on("click", "[data-pw]", (e) => this.accion($(e.currentTarget)));
		this.cargar();
	}

	cargar() {
		frappe.call({
			method: "facex_multi.api.pagina_web.pantalla",
			args: { lista: this.lista },
			callback: (r) => { this.datos = r.message; this.pintar(); },
			error: () => this.$body.html(`<div class="pw-vacio">No tiene acceso a los pedidos en línea de esta compañía.</div>`),
		});
	}

	pintar() {
		const d = this.datos;
		// Barra superior: compañía y accesos según permisos (como Compras).
		const a = d.accesos || {};
		this.$frame.find(".pw-cia").text(d.company || "").toggle(!!d.company).attr("title", d.company || "");
		this.$frame.find(".pw-links").html([
			a.puede_facturar && ["Facturador", "/app/facex"],
			a.live_acceso && ["Live", "/app/facex-live"],
			a.puede_ver_menu_inventario && ["Inventario", "/app/facex-inventario"],
			a.puede_compras && ["Compras", "/app/facex-compras"],
		].filter(Boolean).map(([t, h]) => `<a class="pw-link" href="${h}">${t}</a>`).join(""));
		const tabs = [["activos", "Por atender"], ["facturados", "Facturados"], ["cancelados", "Cancelados"]];
		const dominio = d.dominio ? `<a href="https://${_pw_esc(d.dominio)}" target="_blank" rel="noopener">🌐 ${_pw_esc(d.dominio)}</a>` : "Sin dominio";
		const envio = d.ultimo_envio
			? `Catálogo enviado ${_pw_esc(frappe.datetime.prettyDate(d.ultimo_envio))} · ${_pw_esc(d.estado_envio)}`
			: "El catálogo aún no se ha enviado.";
		this.$body.html(`
			<div class="pw-top">
				<div><h2>Pedidos en línea</h2><div class="pw-sub">${_pw_esc(d.company)} · ${dominio}</div><div class="pw-sub">${envio}</div></div>
				<div class="pw-acciones">
					${d.puede_gestionar ? `<button class="pw-btn" data-pw="categorias">Revisar categorías</button><button class="pw-btn" data-pw="publicar">Publicar catálogo</button>` : ""}
					<button class="pw-btn" data-pw="facex">Volver a FacEx</button>
				</div>
			</div>
			<div class="pw-tabs">${tabs.map(([k, t]) => `<button class="pw-tab ${k === this.lista ? "on" : ""}" data-pw="lista" data-lista="${k}">${t}${d.cuantos[k] ? ` (${d.cuantos[k]})` : ""}</button>`).join("")}</div>
			${d.pedidos.length ? d.pedidos.map((p) => this.tarjeta(p)).join("") : `<div class="pw-vacio">${this.lista === "activos" ? "No hay pedidos por atender." : "No hay pedidos aquí."}</div>`}
		`);
	}

	tarjeta(p) {
		const quien = p.empresa_cliente ? `${_pw_esc(p.empresa_cliente)} <span class="pw-suave">· ${_pw_esc(p.comprador_nombre)}</span>` : _pw_esc(p.comprador_nombre);
		const contacto = [
			p.telefono ? `<a href="tel:${_pw_esc(p.telefono)}">${_pw_esc(p.telefono)}</a>` : "",
			p.correo ? `<a href="mailto:${_pw_esc(p.correo)}">${_pw_esc(p.correo)}</a>` : "",
			p.nit && p.nit !== "CF" ? `NIT ${_pw_esc(p.nit)}` : "CF",
		].filter(Boolean).join(" · ");
		const por_autorizar = p.estado === "Recibido";
		const filas = (p.articulos || []).map((a) => {
			const precio = por_autorizar
				? `<td class="n">${a.precio != null ? format_currency(a.precio) : '<span style="color:#b91c1c">sin precio</span>'}</td><td class="n">${a.precio != null ? format_currency(a.precio * a.cantidad) : ""}</td>`
				: "";
			return `<tr><td>${_pw_esc(a.descripcion)}<div class="pw-suave">${_pw_esc(a.item_code)}</div></td><td class="n">${_pw_esc(a.cantidad)} ${_pw_esc(a.uom || "")}</td>${precio}</tr>`;
		}).join("");
		const activo = ["Recibido", "Cotizado"].includes(p.estado);
		const etiqueta = { Recibido: "Por autorizar", Cotizado: "Autorizado · por revisar" }[p.estado] || p.estado;
		return `
			<div class="pw-card">
				<div class="pw-datos">
					<div><span class="pw-pill ${_pw_esc(p.estado)}">${_pw_esc(etiqueta)}</span><span class="pw-suave">${_pw_esc(p.name)} · ${_pw_esc(frappe.datetime.str_to_user(p.recibido_el))}</span></div>
					<div class="pw-nombre" style="margin-top:6px">${quien}</div>
					<div class="pw-suave">${contacto}</div>
					${p.cliente ? `<div class="pw-suave">Cliente FacEx: <b>${_pw_esc(p.cliente_nombre || p.cliente)}</b></div>` : ""}
					${p.direccion ? `<div class="pw-suave">Entregar en: ${_pw_esc(p.direccion)}</div>` : ""}
					${p.comentario ? `<div class="pw-suave">Comentario: ${_pw_esc(p.comentario)}</div>` : ""}
					<table class="pw-tabla">${filas}</table>
					${p.notas ? `<div class="pw-suave">Notas: ${_pw_esc(p.notas)}</div>` : ""}
					${p.error && por_autorizar ? `<div class="pw-error">No se pudo crear la cotización: ${_pw_esc(p.error)}</div>` : ""}
				</div>
				<div class="pw-lado">
					${p.cotizacion ? `<div class="pw-total">${p.total != null ? format_currency(p.total) : ""}</div><div class="pw-suave" style="text-align:right">Cotización ${_pw_esc(p.cotizacion)}</div>
						<button class="pw-btn pri" data-pw="abrir" data-si="${_pw_esc(p.cotizacion)}">${p.estado === "Facturado" ? "Ver factura" : "Abrir cotización en FacEx"}</button>` : ""}
					${por_autorizar ? `
						${p.total_estimado != null ? `<div class="pw-total">${format_currency(p.total_estimado)}</div><div class="pw-suave" style="text-align:right">Total estimado${p.sin_precio ? ` · ${p.sin_precio} sin precio` : ""}</div>` : ""}
						<button class="pw-btn pri" data-pw="autorizar" data-p="${_pw_esc(p.name)}">Autorizar</button>
						<button class="pw-btn" data-pw="editar" data-p="${_pw_esc(p.name)}">Editar pedido</button>` : ""}
					${activo ? `<button class="pw-btn" data-pw="notas" data-p="${_pw_esc(p.name)}">Notas</button><button class="pw-btn dng" data-pw="cancelar" data-p="${_pw_esc(p.name)}">Cancelar pedido</button>` : ""}
				</div>
			</div>`;
	}

	// ---------------------------------------------------------------------
	// Editar pedido (diseño FacEx Clásico) → pregunta CF → cliente
	// ---------------------------------------------------------------------

	editar(nombre) {
		const p = this.datos.pedidos.find((x) => x.name === nombre);
		if (!p) return;
		const company = this.datos.company;
		const lineas = (p.articulos || []).map((a) => ({ item_code: a.item_code, item_name: a.descripcion, uom: a.uom, cantidad: a.cantidad, precio: a.precio }));
		const v = (x) => _pw_esc(x == null ? "" : x);

		const dlg = new frappe.ui.Dialog({ title: `Editar pedido ${p.name}`, size: "extra-large", fields: [{ fieldtype: "HTML", fieldname: "cuerpo" }] });
		const $c = dlg.fields_dict.cuerpo.$wrapper;
		$c.html(`
			<div class="pwx">
				<div class="pwx-bar"><span>Pedido en línea <b>${v(p.name)}</b></span><span class="pwx-bar-sub">${v(company)}</span></div>
				<div class="pwx-card">
					<div class="pwx-card-title">Comprador</div>
					<div class="pwx-grid">
						<label>Nombre *<input class="pwx-in" data-f="nombre" value="${v(p.comprador_nombre)}"></label>
						<label>Empresa<input class="pwx-in" data-f="empresa" value="${v(p.empresa_cliente)}"></label>
						<label>NIT (o CF)<input class="pwx-in" data-f="nit" value="${v(p.nit || "CF")}"></label>
						<label>Teléfono *<input class="pwx-in" data-f="telefono" value="${v(p.telefono)}"></label>
						<label>Correo *<input class="pwx-in" data-f="correo" value="${v(p.correo)}"></label>
						<label>Dirección de entrega<input class="pwx-in" data-f="direccion" value="${v(p.direccion)}"></label>
					</div>
					<label class="pwx-full">Comentario del cliente<textarea class="pwx-in" data-f="comentario" rows="2">${v(p.comentario)}</textarea></label>
				</div>
				<div class="pwx-card">
					<div class="pwx-card-title">Productos</div>
					<div class="pwx-buscar">
						<input class="pwx-in pwx-q" placeholder="Buscar producto por código o nombre… (Enter agrega el primero)" autocomplete="off">
						<div class="pwx-res"></div>
					</div>
					<div class="ef-table-wrapper"><table class="pwx-table">
						<thead><tr><th class="c">#</th><th>Código</th><th>Descripción</th><th class="n">Cantidad</th><th class="n">Precio</th><th class="n">Subtotal</th><th></th></tr></thead>
						<tbody></tbody>
					</table></div>
					<div class="pwx-total"><span>TOTAL ESTIMADO</span><b class="pwx-total-v"></b></div>
					<div class="pwx-nota">Precios de la lista de la página. Descuentos, precios especiales y condiciones de pago se ajustan en la cotización después de autorizar.</div>
				</div>
			</div>`);

		const pintar = () => {
			const filas = lineas.map((l, i) => `
				<tr>
					<td class="c">${i + 1}</td>
					<td>${v(l.item_code)}</td>
					<td>${v(l.item_name)}<span class="pwx-uom">${v(l.uom)}</span></td>
					<td class="n"><input class="pwx-in pwx-qty" type="number" min="0" step="any" data-i="${i}" value="${v(l.cantidad)}"></td>
					<td class="n">${l.precio != null ? format_currency(l.precio) : '<span class="pwx-sin">sin precio</span>'}</td>
					<td class="n">${l.precio != null ? format_currency(l.precio * (flt(l.cantidad) || 0)) : ""}</td>
					<td class="c"><button class="pwx-del" data-i="${i}" title="Quitar">×</button></td>
				</tr>`).join("");
			$c.find("tbody").html(filas || '<tr><td colspan="7" class="pwx-vacio">Sin productos. Búsquelos arriba.</td></tr>');
			totales();
		};
		const totales = () => {
			$c.find("tbody tr").each((i, tr) => {
				const l = lineas[i];
				if (l) $(tr).children().eq(5).html(l.precio != null ? format_currency(l.precio * (flt(l.cantidad) || 0)) : "");
			});
			const total = lineas.reduce((s, l) => s + (l.precio != null ? l.precio * (flt(l.cantidad) || 0) : 0), 0);
			const sin = lineas.filter((l) => l.precio == null).length;
			$c.find(".pwx-total-v").html(`${format_currency(total)}${sin ? ` <span class="pwx-sin">(${sin} sin precio)</span>` : ""}`);
		};
		const precios = (codigos) => frappe.call({ method: "facex_multi.api.pagina_web.precios_pedido", args: { pedido: p.name, items: codigos } })
			.then((r) => { const m = r.message || {}; lineas.forEach((l) => { if (codigos.includes(l.item_code)) l.precio = m[l.item_code] != null ? m[l.item_code] : null; }); pintar(); });
		const agregar = (it) => {
			const ya = lineas.find((l) => l.item_code === it.name);
			if (ya) ya.cantidad = (flt(ya.cantidad) || 0) + 1;
			else lineas.push({ item_code: it.name, item_name: it.item_name, uom: it.stock_uom, cantidad: 1, precio: null });
			$c.find(".pwx-q").val("").focus();
			$c.find(".pwx-res").empty().hide();
			pintar();
			if (!ya) precios([it.name]);
		};

		let encontrados = [], t = null;
		$c.on("input", ".pwx-q", (e) => {
			clearTimeout(t);
			const txt = $(e.currentTarget).val().trim();
			if (txt.length < 2) { $c.find(".pwx-res").empty().hide(); return; }
			t = setTimeout(() => frappe.call({ method: "facex_multi.api.item.search_items", args: { txt, company } }).then((r) => {
				encontrados = (r.message || []).slice(0, 12);
				$c.find(".pwx-res").show().html(encontrados.length
					? encontrados.map((it, i) => `<div class="pwx-opt" data-i="${i}"><b>${v(it.name)}</b> ${v(it.item_name)} <span class="pwx-uom">${v(it.stock_uom)}</span></div>`).join("")
					: '<div class="pwx-opt pwx-sin">Sin resultados</div>');
			}), 250);
		});
		$c.on("keydown", ".pwx-q", (e) => { if (e.key === "Enter" && encontrados.length) { e.preventDefault(); agregar(encontrados[0]); } });
		$c.on("click", ".pwx-opt[data-i]", (e) => agregar(encontrados[$(e.currentTarget).data("i")]));
		$c.on("input", ".pwx-qty", (e) => { lineas[$(e.currentTarget).data("i")].cantidad = $(e.currentTarget).val(); totales(); });
		$c.on("click", ".pwx-del", (e) => { lineas.splice($(e.currentTarget).data("i"), 1); pintar(); });

		dlg.set_primary_action("Guardar cambios", () => {
			const f = {};
			$c.find("[data-f]").each((_, el) => { f[$(el).data("f")] = $(el).val(); });
			const datos = {
				comprador: { nombre: f.nombre, empresa: f.empresa, nit: f.nit, telefono: f.telefono, correo: f.correo },
				direccion: f.direccion || "", comentario: f.comentario || "",
				articulos: lineas.map((l) => ({ item_code: l.item_code, cantidad: l.cantidad })),
			};
			frappe.call({ method: "facex_multi.api.pagina_web.editar_pedido", args: { pedido: p.name, datos }, freeze: true }).then((r) => {
				dlg.hide();
				frappe.show_alert({ message: (r.message && r.message.aviso) || "Pedido guardado", indicator: "green" });
				this.preguntar_cliente(p.name, { ...p, comprador_nombre: f.nombre, empresa_cliente: f.empresa, nit: (f.nit || "CF").toUpperCase(), telefono: f.telefono, correo: f.correo, direccion: f.direccion });
			});
		});
		dlg.show();
		pintar();
		const sin_precio = lineas.map((l) => l.item_code);
		if (sin_precio.length) precios(sin_precio);
		setTimeout(() => $c.find(".pwx-q").focus(), 300);
	}

	// `despues`: qué hacer cuando el cliente ya quedó (al venir de Autorizar,
	// autorizar el pedido). Sin él solo se recarga la lista.
	preguntar_cliente(pedido, p, despues) {
		const quien = _pw_esc(p.empresa_cliente || p.comprador_nombre);
		const listo = () => (despues ? despues() : this.cargar());
		const d = new frappe.ui.Dialog({
			title: despues ? "Antes de autorizar: cliente del pedido" : "Cliente del pedido",
			fields: [{ fieldtype: "HTML", fieldname: "txt", options: `
				<div class="pwx" style="font-size:14px">
					<p style="margin:0 0 8px">¿Facturar a <b>Consumidor Final (CF)</b>?</p>
					<p class="pwx-nota" style="margin:0">
						<b>Sí</b>: se crea el cliente <b>${quien}</b> con identificación CF.<br>
						<b>No</b>: se abre la ventana de cliente para poner su NIT y datos, o elegir un cliente existente.
					</p>
				</div>` }],
			primary_action_label: "Sí, Consumidor Final",
			primary_action: () => {
				d.hide();
				frappe.call({ method: "facex_multi.api.pagina_web.cliente_cf", args: { pedido }, freeze: true }).then((r) => {
					frappe.show_alert({ message: (r.message && r.message.aviso) || "Cliente CF asignado", indicator: "green" });
					listo();
				});
			},
			secondary_action_label: "No, editar cliente",
			secondary_action: () => { d.hide(); this.dialogo_cliente(pedido, p, despues); },
		});
		d.show();
		this.cargar();
	}

	dialogo_cliente(pedido, p, despues) {
		const company = this.datos.company;
		const nit = (p.nit || "CF").toUpperCase();
		const dlg = new frappe.ui.Dialog({
			title: "Cliente",
			size: "large",
			fields: [
				{ fieldtype: "HTML", fieldname: "buscar", options: `
					<div class="pwx" style="margin-bottom:12px">
						<label class="pwx-lbl">Buscar cliente existente</label>
						<input class="pwx-in pwx-cq" placeholder="Nombre, NIT o código…" autocomplete="off" style="width:100%">
						<div class="pwx-cres" style="margin-top:6px;max-height:180px;overflow-y:auto"></div>
						<div class="pwx-modo pwx-nota" style="margin-top:6px">Nuevo cliente con los datos del comprador.</div>
					</div>` },
				{ fieldtype: "Section Break", label: "General" },
				{ fieldname: "customer_name", fieldtype: "Data", label: "Nombre Cliente", reqd: 1, default: p.empresa_cliente || p.comprador_nombre },
				{ fieldname: "bfel_identificacion", fieldtype: "Select", label: "Identificación (FEL)", options: "NIT\nCUI\nPASAPORTE\nCF", default: nit === "CF" ? "CF" : "NIT" },
				{ fieldname: "bfel_id_receptor", fieldtype: "Data", label: "Número de NIT", default: nit },
				{ fieldtype: "Column Break" },
				{ fieldname: "direccion", fieldtype: "Data", label: "Dirección", default: p.direccion },
				{ fieldname: "departamento", fieldtype: "Data", label: "Departamento" },
				{ fieldname: "telefono", fieldtype: "Data", label: "Teléfono", default: p.telefono },
				{ fieldname: "correo", fieldtype: "Data", label: "Correo", options: "Email", default: p.correo },
			],
			primary_action_label: despues ? "Guardar y autorizar" : "Guardar y usar en el pedido",
			primary_action: (val) => {
				if ((val.direccion || "").trim() && !(val.departamento || "").trim() && !(dlg._generico && dlg._cliente)) {
					frappe.msgprint("Escriba también el <b>Departamento</b>, o borre la dirección (la dirección de entrega ya va en la cotización).");
					return;
				}
				const partes = (p.comprador_nombre || "").split(" ");
				const data = {
					name: dlg._cliente || "",
					customer_name: val.customer_name,
					bfel_identificacion: val.bfel_identificacion || "",
					bfel_id_receptor: val.bfel_identificacion === "CF" ? "CF" : (val.bfel_id_receptor || "").replace(/[\s-]/g, "").toUpperCase(),
					direccion: val.direccion || "", departamento: val.departamento || "",
					contacto_nombre: partes[0] || "", contacto_apellido: partes.slice(1).join(" "),
					contacto_telefono: val.telefono || "", contacto_email: val.correo || "",
				};
				// Cliente genérico de la compañía (Consumidor Final): no se toca su ficha, solo se asigna.
				const guardar = dlg._generico && dlg._cliente
					? Promise.resolve({ message: { name: dlg._cliente } })
					: frappe.call({ method: "facex_multi.api.customer.create_or_update_customer", args: { data_json: JSON.stringify(data), company }, freeze: true, freeze_message: "Guardando cliente…" });
				guardar
					.then((r) => frappe.call({ method: "facex_multi.api.pagina_web.asignar_cliente", args: { pedido, cliente: r.message.name }, freeze: true }))
					.then((r) => {
						dlg.hide();
						frappe.show_alert({ message: (r.message && r.message.aviso) || "Cliente asignado", indicator: "green" });
						if (despues) despues(); else this.cargar();
					});
			},
		});
		dlg._cliente = "";
		dlg.show();

		const ident = dlg.fields_dict.bfel_identificacion;
		ident.$input && ident.$input.on("change", () => {
			const rec = dlg.fields_dict.bfel_id_receptor;
			if (ident.get_value() === "CF") rec.set_value("CF");
			else if ((rec.get_value() || "").toUpperCase() === "CF") rec.set_value("");
		});

		const cargar = (name) => frappe.call({ method: "facex_multi.api.customer.get_customer", args: { name, company } }).then((r) => {
			const c = r.message || {};
			dlg._cliente = c.name || name;
			dlg.set_value("customer_name", c.customer_name || "");
			dlg.set_value("bfel_identificacion", c.bfel_identificacion || (c.bfel_id_receptor === "CF" ? "CF" : "NIT"));
			dlg.set_value("bfel_id_receptor", c.bfel_id_receptor || "");
			dlg._generico = !!c.cliente_generico;
			if (c.direccion) dlg.set_value("direccion", c.direccion);
			if (c.departamento) dlg.set_value("departamento", c.departamento);
			if (c.contacto_telefono) dlg.set_value("telefono", c.contacto_telefono);
			if (c.contacto_email) dlg.set_value("correo", c.contacto_email);
			dlg.$wrapper.find(".pwx-modo").html(`Modificando el cliente existente <b>${_pw_esc(c.customer_name || name)}</b> · <a href="#" class="pwx-nuevo">usar uno nuevo</a>`);
		});
		const $w = dlg.$wrapper;
		$w.on("click", ".pwx-nuevo", (e) => {
			e.preventDefault();
			dlg._cliente = "";
			dlg._generico = false;
			dlg.set_value("customer_name", p.empresa_cliente || p.comprador_nombre);
			dlg.set_value("bfel_identificacion", nit === "CF" ? "CF" : "NIT");
			dlg.set_value("bfel_id_receptor", nit);
			$w.find(".pwx-modo").text("Nuevo cliente con los datos del comprador.");
		});
		let t = null;
		$w.on("input", ".pwx-cq", (e) => {
			clearTimeout(t);
			const txt = $(e.currentTarget).val().trim();
			if (txt.length < 2) { $w.find(".pwx-cres").empty(); return; }
			t = setTimeout(() => frappe.call({ method: "facex_multi.api.customer.search_customer", args: { txt, company } }).then((r) => {
				const cs = r.message || [];
				$w.find(".pwx-cres").html(cs.length ? cs.map((c) => `<div class="pwx-opt" data-c="${_pw_esc(c.name)}"><b>${_pw_esc(c.customer_name || c.name)}</b> <span class="pwx-uom">${_pw_esc(c.name)}</span>${c.tax_id ? `<span style="float:right" class="pwx-uom">${_pw_esc(c.tax_id)}</span>` : ""}</div>`).join("")
					: '<div class="pwx-opt pwx-sin">Sin resultados</div>');
			}), 250);
		});
		$w.on("click", ".pwx-opt[data-c]", (e) => { $w.find(".pwx-cq").val(""); $w.find(".pwx-cres").empty(); cargar($(e.currentTarget).data("c")); });
		if (p.cliente) cargar(p.cliente);
	}

	accion($b) {
		const que = $b.data("pw");
		const p = $b.data("p");
		const llamar = (method, args, aviso) =>
			frappe.call({ method: `facex_multi.api.pagina_web.${method}`, args, freeze: true }).then((r) => {
				const m = (r.message && r.message.aviso) || aviso;
				if (m) frappe.show_alert({ message: m, indicator: "green" });
				this.cargar();
				return r;
			});
		if (que === "lista") { this.lista = $b.data("lista"); this.cargar(); }
		if (que === "facex") frappe.set_route("facex");
		// Navegación completa como Cierre/Comisiones: set_route desde otra página
		// dejaba ?invoice="…" (con comillas) y Clásico no abría la cotización.
		if (que === "abrir") window.location.href = `/app/facex?invoice=${encodeURIComponent($b.data("si"))}`;
		if (que === "editar") this.editar(p);
		if (que === "autorizar") {
			const pd = this.datos.pedidos.find((x) => x.name === p) || {};
			const autorizar = () => llamar("autorizar_pedido", { pedido: p });
			if (!pd.cliente) {
				// Sin cliente elegido: primero la pregunta CF / editar cliente y luego se autoriza.
				this.preguntar_cliente(p, pd, autorizar);
			} else {
				frappe.confirm(
					`¿Autorizar el pedido <b>${_pw_esc(p)}</b> a nombre de <b>${_pw_esc(pd.cliente_nombre || pd.cliente)}</b>?<br><span class="pw-suave">Se creará su factura en borrador (cotización) para revisarla y validarla en FacEx. Después ya no se edita aquí, sino en la cotización.</span>`,
					autorizar,
				);
			}
		}
		if (que === "publicar") {
			frappe.call({ method: "facex_multi.api.pagina_web.publicar_ahora", freeze: true, freeze_message: "Enviando el catálogo a la página…" }).then((r) => {
				const m = r.message || {};
				frappe.msgprint({ title: m.ok ? "Catálogo enviado" : "No se pudo enviar", message: _pw_esc(m.mensaje), indicator: m.ok ? "green" : "red" });
				this.cargar();
			});
		}
		if (que === "notas") {
			const actual = (this.datos.pedidos.find((x) => x.name === p) || {}).notas || "";
			frappe.prompt({ fieldname: "notas", fieldtype: "Small Text", label: "Notas internas", default: actual }, (v) => llamar("guardar_notas", { pedido: p, notas: v.notas }, "Notas guardadas"), "Notas del pedido", "Guardar");
		}
		if (que === "cancelar") {
			frappe.prompt({ fieldname: "motivo", fieldtype: "Data", label: "Motivo", reqd: 1 }, (v) => llamar("cancelar_pedido", { pedido: p, motivo: v.motivo }, "Pedido cancelado"), "Cancelar el pedido", "Cancelar pedido");
		}
		if (que === "categorias") this.categorias();
	}

	categorias() {
		frappe.call({ method: "facex_multi.api.pagina_web.vista_previa_categorias", freeze: true }).then((r) => {
			const cambios = (r.message && r.message.cambios) || [];
			if (!cambios.length) {
				frappe.msgprint({ title: "Categorías", message: "Todos los productos ya están en su categoría.", indicator: "green" });
				return;
			}
			const filas = cambios.map((c, i) => `<tr><td><input type="checkbox" data-i="${i}" checked></td><td>${_pw_esc(c.item_name)}<div class="pw-suave">${_pw_esc(c.item_code)}</div></td><td class="pw-suave">${_pw_esc(c.actual)}</td><td><b>${_pw_esc(c.nuevo)}</b></td></tr>`).join("");
			const dlg = new frappe.ui.Dialog({
				title: `Categorías sugeridas (${cambios.length} de ${r.message.total_productos} productos)`,
				size: "extra-large",
				fields: [{ fieldtype: "HTML", fieldname: "tabla" }],
				primary_action_label: "Aplicar a los marcados",
				primary_action: () => {
					const items = dlg.$wrapper.find("input[data-i]:checked").map((_, el) => cambios[$(el).data("i")].item_code).get();
					if (!items.length) return;
					frappe.call({ method: "facex_multi.api.pagina_web.aplicar_categorias", args: { items }, freeze: true }).then((x) => {
						dlg.hide();
						frappe.show_alert({ message: `${x.message.cambiados} productos cambiados de grupo`, indicator: "green" });
						this.cargar();
					});
				},
			});
			dlg.fields_dict.tabla.$wrapper.html(`
				<p class="pw-suave">Solo se cambia el grupo de los productos marcados. Los que ya están dentro del catálogo no se tocan.</p>
				<div style="max-height:60vh;overflow:auto"><table class="pw-tabla"><tr><td></td><td><b>Producto</b></td><td><b>Grupo actual</b></td><td><b>Grupo nuevo</b></td></tr>${filas}</table></div>`);
			dlg.show();
		});
	}
}
