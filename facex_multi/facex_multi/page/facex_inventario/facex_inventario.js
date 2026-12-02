// FacEx Multi — Módulo de Inventario (Entradas / Salidas / Transferencias / Reportes)
// Interfaz amigable sobre Stock Entry / Warehouse / Batch / Serial No nativos de ERPNext.
// Toda la lógica de stock, valuación y GL permanece en ERPNext core.
//
// Entradas y Salidas comparten toda la pantalla (formulario, grid, flotante de
// existencia, resultado post-guardado, pestaña de movimientos) mediante un
// parámetro "mode" ('in'/'out') — evita mantener dos copias del mismo flujo.

frappe.pages["facex-inventario"].on_page_load = function (wrapper) {
	const page = frappe.ui.make_app_page({
		parent: wrapper,
		title: "Inventario — FacEx",
		single_column: true,
	});
	// Mismo Modo Enfoque que FacEx / FacEx Screen. Frappe Desk es un SPA —
	// el <body> persiste entre rutas — así que hay que quitar la clase apenas
	// el usuario navega a OTRA pantalla, o el resto de ERPNext se quedaría
	// sin navbar/sidebar.
	$("body").addClass("facex-fullscreen-mode");
	frappe.router.on("change", () => {
		if (frappe.get_route()[0] !== "facex-inventario") {
			$("body").removeClass("facex-fullscreen-mode");
		}
	});
	// facex_transporte_module.js: mismo módulo compartido con FacEx clásico y
	// FacEx Screen para el menú aéreo de Transporte (ver _open_transporte).
	frappe.require(["/assets/facex_multi/js/facex_transporte_module.js"], function () {
		wrapper.facexInventario = new FacexInventario(page, wrapper);
		facex_multi.setup_back_guard({ to: "/app", is_dirty: () => (wrapper.facexInventario.entry_rows || []).length > 0 });
	});
};

frappe.pages["facex-inventario"].on_page_show = function (wrapper) {
	$("body").addClass("facex-fullscreen-mode");
	if (!wrapper.facexInventario) return;
	// Rearmar en cada re-entrada: on_page_load solo corre una vez por sesión
	// de pestaña (ver history_guard.js), así que sin esto el guard del botón
	// Atrás dejaría de funcionar después de la primera visita a esta página.
	facex_multi.setup_back_guard({ to: "/app", is_dirty: () => (wrapper.facexInventario.entry_rows || []).length > 0 });
	// Link de la notificación de Transformar con la página ya abierta.
	wrapper.facexInventario._check_url_transformar();
	wrapper.facexInventario._check_url_movimiento();
};

const INV_MOVEMENTS = [
	{ key: "puede_hacer_entradas", id: "inv-card-entradas", mode: "in", title: "Entradas", desc: "Registrar ingresos de mercadería a un almacén." },
	{ key: "puede_hacer_salidas", id: "inv-card-salidas", mode: "out", title: "Salidas", desc: "Registrar egresos de mercadería de un almacén." },
	{ key: "puede_hacer_transferencias", id: "inv-card-transferencias", mode: "transfer", title: "Transferencias", desc: "Mover mercadería entre almacenes de la misma compañía." },
];

const INV_REPORTS = [
	{ key: "reporte_inv_kardex", id: "inv-rep-kardex", title: "Kardex de Movimientos", desc: "Entradas, salidas y transferencias por fecha, almacén o producto." },
	{ key: "reporte_inv_existencias", id: "inv-rep-existencias", title: "Existencias", desc: "Status de stock por almacén, antigüedad y productos sin rotación." },
	{ key: "reporte_inv_trazabilidad", id: "inv-rep-trazabilidad", title: "Trazabilidad Serie / Lote", desc: "Ubicación e historial por número de serie o lote." },
	{ key: "reporte_inv_kardex_producto", id: "inv-rep-kardex-prod", title: "Kardex Valorizado por Producto", desc: "Saldo corrido de un producto en unidades y valorizado a la base de costo elegida." },
	{ key: "reporte_inv_valuacion", id: "inv-rep-valuacion", title: "Valuación de Inventario", desc: "Valor de existencias por almacén y grupo, con reconciliación contra la cuenta contable." },
	{ key: "reporte_inv_vencimientos", id: "inv-rep-vencimientos", title: "Productos por Vencer", desc: "Lotes con existencia próximos a vencer o ya caducados, por rango de días." },
	{ key: "reporte_inv_rotacion", id: "inv-rep-rotacion", title: "Rotación y Análisis ABC", desc: "Rotación de inventario y clasificación ABC por valor de consumo del periodo." },
	{ key: "reporte_inv_entradas_proveedor", id: "inv-rep-entradas-prov", title: "Entradas por Proveedor", desc: "Resumen de ingresos de mercadería vía Facturas de Compra, por proveedor y producto." },
	{ key: "reporte_inv_transformaciones", id: "inv-rep-transformaciones", title: "Transformaciones", desc: "Documentos Transformar por estado, con usuario creador y usuario que autorizó o rechazó." },
];

const INV_MAESTROS = [
	{ key: "puede_ver_inventario", id: "inv-maestro-items", maestro: "items", title: "Maestro de Ítems", desc: "Consultar y mantener el catálogo de productos (según sus permisos de Mantenimiento)." },
	{ key: "mantiene_costos_items", id: "inv-maestro-costos", maestro: "costos", title: "Costos a Ítems", desc: "Fijar el Costo Estándar FacEx de forma masiva, con referencia de promedio ponderado y última compra." },
	{ key: "mantiene_almacenes", id: "inv-maestro-almacenes", maestro: "almacenes", title: "Almacenes", desc: "Alta, edición y baja de almacenes, con sucursal y Tipo de Almacén." },
];

const COST_BASIS_LABELS = {
	estandar: "Costo Estándar (FacEx)",
	ponderado: "Promedio Ponderado",
	ultima_compra: "Último Precio de Compra",
};

// Listas de Materiales para venta (paquetes/kits) y su operación de Transformación.
const INV_BOM = [
	{ key: "gestiona_listas_materiales", id: "inv-bom-listas", bom: "listas", title: "Listas de Materiales", desc: "Crear paquetes/kits de venta combinando varios productos, con stock en el padre o en los componentes." },
	{ key: "puede_hacer_transformaciones", id: "inv-bom-transformar", bom: "transformar", title: "Transformación", desc: "Convertir componentes en unidades del producto padre (solo Listas de Materiales con stock en el padre)." },
];

const WAREHOUSE_FIELD_LABEL = { source: "Almacén origen", target: "Almacén destino" };

// `ops` mapea cada extremo a la operación que esa bodega debe tener marcada en
// Bodegas Habilitadas (FacEx Settings); debe coincidir con _MOVEMENT_CONFIG del
// backend, que es quien valida de verdad.
const MOVEMENT_CONFIG = {
	in: {
		label: "Entrada",
		fields: ["target"],
		ops: { target: "entrada" },
		show_cost: true,
		show_account: true,
		show_total: true,
		api_create: "facex_multi.api.stock.create_stock_entry_in",
		api_list: "facex_multi.api.stock.list_stock_entries_in",
	},
	out: {
		label: "Salida",
		fields: ["source"],
		ops: { source: "salida" },
		show_cost: false,
		show_account: true,
		show_total: true,
		api_create: "facex_multi.api.stock.create_stock_entry_out",
		api_list: "facex_multi.api.stock.list_stock_entries_out",
	},
	transfer: {
		label: "Transferencia",
		fields: ["source", "target"],
		ops: { source: "transferencia", target: "transferencia" },
		show_cost: false,
		show_account: false,
		show_total: false,
		api_create: "facex_multi.api.stock.create_stock_entry_transfer",
		api_list: "facex_multi.api.stock.list_stock_entries_transfer",
	},
};

function cint(v) {
	return parseInt(v) || 0;
}

function flt(v) {
	return parseFloat(v) || 0;
}

class FacexInventario {
	constructor(page, wrapper) {
		this.page = page;
		this.wrapper = wrapper;
		this.$page_root = $(page.body);
		this.defaults = null;
		this.page.add_menu_item(__("FacEx - Clásico"), () => {
			window.location.href = "/app/facex";
		});
		// Barra superior (marca + accesos + perfil de usuario) persistente:
		// se dibuja UNA sola vez, fuera del área que las pantallas internas
		// (_render_shell / _render_movement / reportes / etc.) reemplazan por
		// completo en cada navegación — por eso this.$body queda apuntando al
		// contenedor interno, no al body completo de la página.
		this._render_topbar();
		this._bind_gms();
		this.$body = this.$page_root.find("#inv-content-root");
		this._init();
	}

	// ──────────────────────────────────────────────
	// Barra superior — misma marca/patrón de perfil de usuario (compañía,
	// contraseña, cerrar sesión) ya replicado en FacEx y FacEx Screen. Aquí
	// además hace de reemplazo al menú "..." estándar de Frappe, que el Modo
	// Enfoque oculta junto con el resto del navbar/page-head.
	// ──────────────────────────────────────────────

	_render_topbar() {
		this.$page_root.html(`
<style>${INV_TOPBAR_STYLES}</style>
<div class="inv-topbar">
	<div class="inv-topbar-left">
		<span class="inv-topbar-logo" id="inv-topbar-logo" title="Ir al menú principal" style="cursor:pointer;">
			<svg width="18" height="18" viewBox="0 0 24 24" fill="#153375"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
			FacEx <span class="inv-topbar-sub">Inventario</span>
		</span>
	</div>
	<div class="inv-topbar-right">
		<button type="button" class="inv-topbar-link" id="inv-topbar-billing">Facturador</button>
		<button type="button" class="inv-topbar-link" id="inv-topbar-pos">POS</button>
		<div class="inv-transporte-dropdown" id="inv-transporte-dropdown" style="display:none;">
			<button type="button" class="inv-topbar-link inv-transporte-btn" id="inv-btn-transporte" title="Transporte">
				Transporte
				<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
			</button>
			<div class="inv-transporte-menu" id="inv-transporte-menu"></div>
		</div>
		<div class="inv-user-dropdown" id="inv-user-dropdown">
			<button class="inv-user-btn" id="inv-btn-user-profile" title="Perfil de Usuario">
				<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#475569" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg>
			</button>
			<div class="inv-user-menu" id="inv-user-menu" style="display:none;">
				<div class="inv-user-menu-label">Usuario Conectado</div>
				<div class="inv-user-fullname" id="inv-active-user-fullname"></div>
				<div class="inv-user-email" id="inv-active-user-email"></div>
				<div class="inv-company-switcher" id="inv-company-switcher-section" style="display:none;">
					<div class="inv-user-menu-label">Cambiar Compañía</div>
					<select id="inv-user-company-select" class="inv-select inv-company-select"></select>
					<button type="button" class="inv-btn inv-btn-secondary inv-user-menu-btn" id="inv-btn-switch-company">Aplicar Compañía</button>
					<hr />
				</div>
				<button type="button" class="inv-btn inv-btn-secondary inv-user-menu-btn" id="inv-btn-reload" title="Limpia la caché y recarga con la última versión"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:4px"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>Recargar</button>
				<button type="button" class="inv-btn inv-btn-secondary inv-user-menu-btn" id="inv-btn-change-password">Cambiar Contraseña</button>
				<button type="button" class="inv-btn inv-btn-danger inv-user-menu-btn" id="inv-btn-logout">Cerrar Sesión</button>
			</div>
		</div>
	</div>
</div>
<div id="inv-nav-bar" style="display:none;"></div>
<div id="inv-content-root"></div>
		`);

		this.$page_root.find("#inv-topbar-billing").on("click", () => { window.location.href = "/app/facex"; });
		this.$page_root.find("#inv-topbar-pos").on("click", () => { window.location.href = "/app/facex-screen"; });

		// Logo (icono de compañía): un click lleva siempre al menú principal
		// de Inventario, mismo criterio que el icono de compañía en FacEx
		// clásico y FacEx Screen. Ignorado mientras this.defaults todavía no
		// ha terminado de cargar (primer render, antes de _load_defaults).
		this.$page_root.find("#inv-topbar-logo").on("click", () => {
			if (this.defaults) this._render_shell();
		});

		// Menú aéreo de Transporte — mismo patrón de dropdown flotante que el
		// perfil de usuario (toggle + cierre al hacer click afuera), poblado
		// una vez que this.defaults.permissions esté listo (ver _render_transporte_menu).
		this.$page_root.find("#inv-btn-transporte").on("click", (e) => {
			e.stopPropagation();
			const $menu = this.$page_root.find("#inv-transporte-menu");
			if ($menu.is(":hidden")) $menu.fadeIn(150);
			else $menu.fadeOut(150);
		});
		$(document).off(".invTransporteMenu").on("click.invTransporteMenu", (e) => {
			const $menu = this.$page_root.find("#inv-transporte-menu");
			if ($menu.length && !$(e.target).closest("#inv-transporte-dropdown").length) {
				$menu.fadeOut(150);
			}
		});

		this.$page_root.find("#inv-btn-user-profile").on("click", (e) => {
			e.stopPropagation();
			const $menu = this.$page_root.find("#inv-user-menu");
			if ($menu.is(":hidden")) {
				this.$page_root.find("#inv-active-user-fullname").text(frappe.session.user_fullname || "Usuario");
				this.$page_root.find("#inv-active-user-email").text(frappe.session.user);
				frappe.call({
					method: "facex_multi.api.invoice.get_user_companies",
					callback: (r) => {
						const companies = r.message || [];
						if (companies.length > 1) {
							const $sel = this.$page_root.find("#inv-user-company-select");
							const $sec = this.$page_root.find("#inv-company-switcher-section");
							const currentCompany = (this.defaults && this.defaults.company) || "";
							$sel.html(companies.map((c) => `<option value="${frappe.utils.escape_html(c)}" ${c === currentCompany ? "selected" : ""}>${frappe.utils.escape_html(c)}</option>`).join(""));
							$sec.show();
						}
					},
				});
				$menu.fadeIn(150);
			} else {
				$menu.fadeOut(150);
			}
		});

		this.$page_root.find("#inv-btn-switch-company").on("click", (e) => {
			e.stopPropagation();
			const company = this.$page_root.find("#inv-user-company-select").val();
			if (!company) return;
			frappe.call({
				method: "facex_multi.api.invoice.set_active_company",
				args: { company },
				freeze: true,
				freeze_message: `Cambiando a ${company}...`,
				callback: (r) => {
					if (!r.exc) {
						frappe.show_alert({ message: `Compañía cambiada a <b>${company}</b>. Recargando...`, indicator: "green" });
						setTimeout(() => window.location.reload(), 1200);
					}
				},
			});
		});

		this.$page_root.find("#inv-btn-reload").on("click", () => facex_multi.reload_app((this.entry_rows || []).length > 0));
		this.$page_root.find("#inv-btn-logout").on("click", () => frappe.app.logout());

		this.$page_root.find("#inv-btn-change-password").on("click", (e) => {
			e.stopPropagation();
			this.$page_root.find("#inv-user-menu").fadeOut(150);
			this._show_change_password_dialog();
		});

		// Namespace propio (.invUserMenu), distinto de ".facexInv" que las
		// pantallas internas limpian en cada navegación — así el cierre del
		// dropdown de usuario sigue funcionando sin importar qué pantalla
		// interna esté activa.
		$(document).off(".invUserMenu").on("click.invUserMenu", (e) => {
			const $menu = this.$page_root.find("#inv-user-menu");
			if ($menu.length && !$(e.target).closest("#inv-user-dropdown").length) {
				$menu.fadeOut(150);
			}
		});
	}

	_show_change_password_dialog() {
		const dlg = new frappe.ui.Dialog({
			title: __("Cambiar Contraseña"),
			fields: [
				{ fieldtype: "Password", fieldname: "old_password", label: __("Contraseña Actual"), reqd: 1 },
				{ fieldtype: "Password", fieldname: "new_password", label: __("Nueva Contraseña"), reqd: 1 },
				{ fieldtype: "Password", fieldname: "confirm_password", label: __("Confirmar Nueva Contraseña"), reqd: 1 },
			],
			primary_action_label: __("Actualizar Contraseña"),
			primary_action: (values) => {
				if (values.new_password !== values.confirm_password) {
					frappe.msgprint({
						title: __("Error de Validación"),
						message: __("La nueva contraseña y la confirmación no coinciden."),
						indicator: "red",
					});
					return;
				}
				dlg.get_primary_btn().attr("disabled", true);
				frappe.call({
					method: "frappe.core.doctype.user.user.update_password",
					args: { old_password: values.old_password, new_password: values.new_password, logout_all_sessions: 0 },
					callback: (r) => {
						dlg.get_primary_btn().attr("disabled", false);
						if (!r.exc) {
							frappe.show_alert({ message: __("Contraseña actualizada exitosamente."), indicator: "green" });
							dlg.hide();
						}
					},
					error: () => dlg.get_primary_btn().attr("disabled", false),
				});
			},
		});
		dlg.show();
	}

	// ──────────────────────────────────────────────
	// Transporte — menú aéreo de la topbar. Reutiliza FacexTransporteModule
	// (mismo módulo compartido con FacEx clásico / FacEx Screen); cada ítem
	// salta directo a su sección, gateado por su propio permiso específico
	// (mismo criterio que ya usan las tarjetas del hub del módulo).
	// ──────────────────────────────────────────────

	_has_transporte_access() {
		const p = (this.defaults && this.defaults.permissions) || {};
		if (!p.puede_ver_menu_transporte) return false;
		return !!(p.puede_editar_guias_transporte || p.puede_administrar_transportistas
			|| p.puede_ver_reportes_transporte || p.puede_cargar_liquidaciones_transporte || p.puede_ver_kpis_transporte);
	}

	_render_transporte_menu() {
		const hasAccess = this._has_transporte_access();
		this.$page_root.find("#inv-transporte-dropdown").toggle(hasAccess);
		if (!hasAccess) return;

		const p = this.defaults.permissions || {};
		const items = [];
		if (p.puede_administrar_transportistas) items.push({ label: "Transportistas", method: "showTransportistas" });
		if (p.puede_editar_guias_transporte) {
			items.push({ label: "Envíos Pendientes", method: "showPendingGuias" });
			items.push({ label: "Guías", method: "showGuias" });
		}
		if (p.puede_cargar_liquidaciones_transporte) items.push({ label: "Liquidaciones", method: "showLiquidaciones" });
		if (p.puede_ver_reportes_transporte) items.push({ label: "Reportes de Transporte", method: "showReportes" });

		const $menu = this.$page_root.find("#inv-transporte-menu");
		$menu.html(items.map((it) =>
			`<button type="button" class="inv-transporte-menu-item" data-method="${it.method}">${frappe.utils.escape_html(it.label)}</button>`
		).join(""));
		$menu.find(".inv-transporte-menu-item").on("click", (e) => {
			$menu.fadeOut(150);
			this._open_transporte($(e.currentTarget).data("method"));
		});
	}

	_transporte_module() {
		const ctx = { perms: this.defaults.permissions || {}, company: this.defaults.company };
		if (!this._transporteModuleInstance) {
			this._transporteModuleInstance = new FacexTransporteModule({
				$container: this.$body,
				...ctx,
				onBack: () => this._render_shell(),
			});
		} else {
			this._transporteModuleInstance.setContext(ctx);
		}
		return this._transporteModuleInstance;
	}

	_open_transporte(method) {
		this._transporte_module()[method]();
	}

	_init() {
		this._install_nav();
		this._render_loading();
		this._load_defaults();
	}

	// ──────────────────────────────────────────────
	// Ruta de navegación: al pasar de una ventana a otra se guarda la anterior
	// (con sus filtros, pestaña y líneas sin grabar) y aparece el botón
	// «Volver a …» para regresar exactamente a ella.
	// ──────────────────────────────────────────────

	_install_nav() {
		this._nav_stack = [];
		this._cur_view = null;
		this._nav_restoring = false;

		const named = {
			_open_kardex: "Kardex de Movimientos",
			_open_existencias: "Existencias",
			_open_trazabilidad: "Trazabilidad",
			_open_kardex_producto: "Kardex por Producto",
			_open_valuacion: "Valuación",
			_open_vencimientos: "Vencimientos",
			_open_rotacion_abc: "Rotación ABC",
			_open_entradas_proveedor: "Entradas por Proveedor",
			_open_rep_transformaciones: "Informe de Transformaciones",
			_open_maestro_items: "Maestro de Ítems",
			_open_costos_items: "Costos a Ítems",
			_open_almacenes: "Almacenes",
			_open_recepcion_traslados: "Recepción de Traslados",
			_open_lista_materiales: "Listas de Materiales",
			_open_transformacion: "Transformación",
			_open_transformar: "Transformar",
			_open_movement: (mode) => (INV_MOVEMENTS.find((m) => m.mode === mode) || {}).title || "Movimientos",
			_render_movement_result: (doc) => `${doc.name}`,
		};
		Object.entries(named).forEach(([fn, label]) => {
			const orig = this[fn].bind(this);
			this[fn] = (...args) => {
				this._nav_enter({
					label: typeof label === "function" ? label(...args) : label,
					reopen: () => orig(...args),
					is_movement: fn === "_open_movement",
				});
				return orig(...args);
			};
		});

		const shell = this._render_shell.bind(this);
		this._render_shell = (...args) => {
			this._nav_enter(null);
			return shell(...args);
		};
	}

	// Foto de la ventana actual: valores de filtros/campos por id, pestaña,
	// scroll y (en Entradas/Salidas/Transferencias) las líneas aún sin grabar.
	_nav_capture(view) {
		const fields = {};
		this.$body.find("input[id],select[id],textarea[id]").each((i, el) => {
			if (["file", "password", "button", "submit"].includes(el.type)) return;
			fields[el.id] = (el.type === "checkbox" || el.type === "radio") ? { c: el.checked } : { v: $(el).val() };
		});
		const snap = {
			view,
			fields,
			wh: this._movement_wh_selected ? this._movement_wh_selected() : [],
			st: [...(this._mov_st_sel || [])],
			gms: this.$body.find(".inv-gms").map((i, el) => [[el.id, $(el).find(".inv-gms-chk:checked").map((j, c) => c.value).get()]]).get(),
			xwh: this.$body.find(".inv-x-wh-chk:checked").map((i, el) => el.value).get(),
			xgrp: this.$body.find(".inv-x-group-cb:checked").map((i, el) => el.value).get(),
			tab: this.$body.find(".inv-tab-active").data("tab") || null,
			scroll: window.scrollY || 0,
		};
		if (view.is_movement && (this.entry_rows || []).length) snap.rows = this.entry_rows.map((r) => ({ ...r }));
		return snap;
	}

	_nav_enter(view) {
		const cur = this._cur_view;
		if (!this._nav_restoring && cur && (!view || view.label !== cur.label)) {
			const snap = this._nav_capture(cur);
			this._nav_stack = this._nav_stack.filter((x) => x.view.label !== cur.label);
			this._nav_stack.push(snap);
			if (this._nav_stack.length > 10) this._nav_stack.shift();
		}
		this._cur_view = view;
		this._nav_update_bar();
	}

	_nav_update_bar() {
		const $bar = this.$page_root.find("#inv-nav-bar");
		// Si la pila apunta a la ventana actual no tiene sentido ofrecer volver a ella.
		const top = [...this._nav_stack].reverse().find((x) => !this._cur_view || x.view.label !== this._cur_view.label);
		if (!top) { $bar.hide().empty(); return; }
		const esc = frappe.utils.escape_html;
		$bar.html(`
<div style="display:flex;align-items:center;gap:10px;padding:8px 16px;background:#fff7ed;border-bottom:1px solid #fdba74;">
  <button type="button" id="inv-nav-back" style="background:#f97316;color:#fff;border:0;border-radius:20px;padding:6px 18px;font-weight:700;font-size:13px;cursor:pointer;box-shadow:0 2px 6px rgba(249,115,22,.4);">&#8617; Volver a ${esc(top.view.label)}</button>
  <span style="font-size:12px;color:#9a5b1f;">Se conservan sus filtros</span>
  <button type="button" id="inv-nav-clear" title="Descartar" style="margin-left:auto;background:none;border:0;color:#9a5b1f;font-size:16px;cursor:pointer;">&times;</button>
</div>`).show();
		$bar.find("#inv-nav-back").on("click", () => this._nav_back(top));
		$bar.find("#inv-nav-clear").on("click", () => { this._nav_stack = []; this._nav_update_bar(); });
	}

	_nav_back(snap) {
		this._nav_stack = this._nav_stack.filter((x) => x !== snap);
		this._nav_restoring = true;
		try { snap.view.reopen(); } finally { this._nav_restoring = false; }
		this._cur_view = snap.view;
		this._nav_update_bar();
		this._nav_apply(snap, 0);
	}

	// La ventana puede terminar de dibujarse después de una llamada al servidor:
	// se reintenta unos instantes hasta que existan los campos guardados.
	_nav_apply(snap, tries) {
		const ids = Object.keys(snap.fields);
		const missing = ids.filter((id) => !this.$body.find(`[id="${id}"]`).length);
		if (missing.length && ids.length && tries < 15) {
			setTimeout(() => this._nav_apply(snap, tries + 1), 150);
			return;
		}
		ids.forEach((id) => {
			const $el = this.$body.find(`[id="${id}"]`);
			if (!$el.length) return;
			const f = snap.fields[id];
			if ("c" in f) $el.prop("checked", f.c); else $el.val(f.v);
		});
		const wh = new Set(snap.wh || []);
		if (wh.size) {
			this.$body.find(".inv-m-wh-chk").each((i, el) => { el.checked = wh.has(el.value); });
			this.$body.find("#inv-m-wh-all").prop("checked", false);
			this._wh_sync_groups();
			this._movement_wh_label();
		}
		(snap.gms || []).forEach(([id, vals]) => { if (vals.length) this._ms_set(id, vals); });
		if ((snap.xwh || []).length || (snap.xgrp || []).length) {
			const xs = new Set(snap.xwh || []), gs = new Set(snap.xgrp || []);
			this.$body.find(".inv-x-wh-chk").each((i, el) => { el.checked = xs.has(el.value); });
			this.$body.find(".inv-x-group-cb").each((i, el) => { el.checked = gs.has(el.value); });
			this.$body.find("#inv-x-wh-all").prop("checked", !xs.size);
			this.$body.find("#inv-x-grp-all").prop("checked", !gs.size);
			this._wh_sync_groups("x");
			this._exist_ms_labels();
		}
		if (snap.st && snap.st.length) this._mov_st_sel = new Set(snap.st);
		if (snap.rows && snap.rows.length) {
			this.entry_rows = snap.rows;
			this._entry_uid = Math.max(this._entry_uid || 0, ...snap.rows.map((r) => r.uid || 0));
			this._render_entry_rows();
		}
		if (snap.tab === "movs" && snap.view.is_movement) {
			this._switch_movement_tab("movs");
		} else {
			// Vuelve a ejecutar la consulta con los filtros restaurados.
			const $btn = this.$body.find('button[id$="-refresh"], button#inv-mi-search, button#inv-ci-search').filter(":visible").first();
			if ($btn.length) $btn.trigger("click");
		}
		if (snap.scroll) setTimeout(() => window.scrollTo(0, snap.scroll), 400);
	}

	_render_loading() {
		this.$body.off();
		$(document).off(".facexInv");
		this.$body.html(`<div style="padding:40px;text-align:center;color:#6c757d;">Cargando...</div>`);
	}

	_load_defaults(company) {
		frappe.call({
			method: "facex_multi.api.stock.get_inventory_defaults",
			args: { company: company || null },
			callback: (r) => {
				this.defaults = r.message || {};
				this._can_costs = !!((this.defaults.permissions || {}).puede_ver_costos);
				// Permiso «Cambiar Mi Contraseña» (FacEx Settings): sin él no aparece la opción.
				if ((this.defaults.permissions || {}).puede_cambiar_password === 0) this.$page_root.find("#inv-btn-change-password").hide();
				this._render_transporte_menu();
				// Cambio de compañía: lo guardado pertenecía a otra compañía.
				this._nav_stack = [];
				this._cur_view = null;
				this._render_shell();
				this._bind_trn_realtime();
				this._check_url_transformar();
				this._check_url_movimiento();
			},
			error: () => {
				this.$body.html(`<div style="padding:40px;text-align:center;color:#e03e2d;">No se pudo cargar el módulo de Inventario.</div>`);
			},
		});
	}

	// ──────────────────────────────────────────────
	// Shell principal (tarjetas de Movimientos / Reportes)
	// ──────────────────────────────────────────────

	_render_shell() {
		const d = this.defaults;
		const perms = d.permissions || {};
		const companies = d.companies || [];

		if (!companies.length) {
			this.$body.off();
			$(document).off(".facexInv");
			this.$body.html(`
<div style="max-width:600px;margin:60px auto;text-align:center;">
  <div style="font-size:15px;color:#495057;">No tiene ninguna compañía asignada.</div>
  <div style="font-size:13px;color:#6c757d;margin-top:6px;">Contacte a un administrador para que le asigne una compañía.</div>
</div>`);
			return;
		}

		this.$body.html(`
<div id="inv-app" style="max-width:1200px;margin:0 auto;padding:16px 8px;">

  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 20px;margin-bottom:16px;display:flex;align-items:center;gap:16px;flex-wrap:wrap;justify-content:space-between;">
    <div style="display:flex;align-items:center;gap:10px;">
      <label class="inv-label" style="margin:0;">Compañía</label>
      <select id="inv-company" class="inv-select" style="min-width:220px;">
        ${companies.map(c => `<option value="${frappe.utils.escape_html(c)}" ${c === d.company ? "selected" : ""}>${frappe.utils.escape_html(c)}</option>`).join("")}
      </select>
    </div>
  </div>

  ${!perms.puede_ver_inventario ? `
  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:40px;text-align:center;">
    <div style="font-size:15px;color:#495057;">No tiene acceso al módulo de Inventario para esta compañía.</div>
    <div style="font-size:13px;color:#6c757d;margin-top:6px;">Contacte a un administrador para solicitar acceso.</div>
  </div>
  ` : `
  <div id="inv-trn-banner"></div>
  <div style="font-size:13px;font-weight:600;color:#6c757d;text-transform:uppercase;letter-spacing:.4px;margin:4px 0 10px;">Movimientos</div>
  <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:14px;margin-bottom:24px;">
    ${INV_MOVEMENTS.map(m => this._movement_card(m, !!this._mov_gate(m.mode).can_access)).join("")}
    ${(perms.puede_recibir_traslados && perms.transito_por_defecto) ? `
    <div id="inv-card-recepcion" class="inv-card" data-recepcion="1">
      <div class="inv-card-title">Recepción de Traslados</div>
      <div class="inv-card-desc">Ingresar a bodega o devolver el stock que llega a su almacén de tránsito.</div>
      <div class="inv-card-tag">Abrir →</div>
    </div>` : ""}
    ${this._trn_access() ? `
    <div id="inv-card-transformar" class="inv-card" data-transformar="1">
      <div class="inv-card-title">Transformar</div>
      <div class="inv-card-desc">Convertir existencia de productos hijos en un producto padre, con autorización.</div>
      <div class="inv-trn-chips" style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap;"></div>
      <div class="inv-card-tag">Abrir →</div>
    </div>` : ""}
  </div>

  <div style="font-size:13px;font-weight:600;color:#6c757d;text-transform:uppercase;letter-spacing:.4px;margin:4px 0 10px;">Listas de Materiales para Venta</div>
  <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:14px;margin-bottom:24px;">
    ${INV_BOM.map(b => this._bom_card(b, !!perms[b.key])).join("")}
  </div>

  <div style="font-size:13px;font-weight:600;color:#6c757d;text-transform:uppercase;letter-spacing:.4px;margin:4px 0 10px;">Reportes de Operaciones</div>
  <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:14px;margin-bottom:24px;">
    ${INV_REPORTS.map(r => this._report_card(r, !!perms[r.key])).join("")}
  </div>

  ${INV_MAESTROS.some(m => !!perms[m.key]) ? `
  <div style="font-size:13px;font-weight:600;color:#6c757d;text-transform:uppercase;letter-spacing:.4px;margin:4px 0 10px;">Maestros y Mantenimiento</div>
  <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:14px;">
    ${INV_MAESTROS.filter(m => !!perms[m.key]).map(m => this._maestro_card(m)).join("")}
  </div>` : ""}
  `}

</div>

<style>${INV_STYLES}</style>
		`);

		this._bind_shell_events();
		if (perms.puede_ver_inventario) this._refresh_trn_badges();
	}

	_movement_card(item, allowed) {
		return `
<div id="${item.id}" class="inv-card ${allowed ? "" : "inv-card-disabled"}" data-action="${allowed ? item.key : ""}">
  <div class="inv-card-title">${item.title}</div>
  <div class="inv-card-desc">${item.desc}</div>
  ${allowed ? `<div class="inv-card-tag">Abrir →</div>` : `<div class="inv-card-tag" style="color:#adb5bd;">Sin acceso</div>`}
</div>`;
	}

	_report_card(item, allowed) {
		return `
<div id="${item.id}" class="inv-card ${allowed ? "" : "inv-card-disabled"}" data-report="${allowed ? item.key : ""}">
  <div class="inv-card-title">${item.title}</div>
  <div class="inv-card-desc">${item.desc}</div>
  ${allowed ? `<div class="inv-card-tag">Ver reporte →</div>` : `<div class="inv-card-tag" style="color:#adb5bd;">Sin acceso</div>`}
</div>`;
	}

	_bom_card(item, allowed) {
		return `
<div id="${item.id}" class="inv-card ${allowed ? "" : "inv-card-disabled"}" data-bom="${allowed ? item.bom : ""}">
  <div class="inv-card-title">${item.title}</div>
  <div class="inv-card-desc">${item.desc}</div>
  ${allowed ? `<div class="inv-card-tag">Abrir →</div>` : `<div class="inv-card-tag" style="color:#adb5bd;">Sin acceso</div>`}
</div>`;
	}

	_maestro_card(item) {
		return `
<div id="${item.id}" class="inv-card" data-maestro="${item.maestro}">
  <div class="inv-card-title">${item.title}</div>
  <div class="inv-card-desc">${item.desc}</div>
  <div class="inv-card-tag">Abrir →</div>
</div>`;
	}

	_bind_shell_events() {
		// Siempre limpiar TODO lo previamente atado a $body antes de re-atar
		// (causa raíz de un bug ya corregido: handlers se acumulaban en cada render).
		this.$body.off();
		$(document).off(".facexInv");

		this.$body.on("change", "#inv-company", (e) => {
			this._load_defaults(e.target.value);
		});

		this.$body.on("click", "[data-action]", (e) => {
			const action = $(e.currentTarget).data("action");
			if (!action) return;
			const cfgItem = INV_MOVEMENTS.find((m) => m.key === action);
			if (cfgItem && cfgItem.mode) {
				this._open_movement(cfgItem.mode);
				return;
			}
			frappe.show_alert({ message: __("Próximamente: {0}", [action]), indicator: "blue" });
		});

		this.$body.on("click", "[data-report]", (e) => {
			const report = $(e.currentTarget).data("report");
			if (!report) return;
			if (report === "reporte_inv_kardex") { this._open_kardex(); return; }
			if (report === "reporte_inv_existencias") { this._open_existencias(); return; }
			if (report === "reporte_inv_trazabilidad") { this._open_trazabilidad(); return; }
			if (report === "reporte_inv_kardex_producto") { this._open_kardex_producto(); return; }
			if (report === "reporte_inv_valuacion") { this._open_valuacion(); return; }
			if (report === "reporte_inv_vencimientos") { this._open_vencimientos(); return; }
			if (report === "reporte_inv_rotacion") { this._open_rotacion_abc(); return; }
			if (report === "reporte_inv_entradas_proveedor") { this._open_entradas_proveedor(); return; }
			if (report === "reporte_inv_transformaciones") { this._open_rep_transformaciones(); return; }
			frappe.show_alert({ message: __("Próximamente: {0}", [report]), indicator: "blue" });
		});

		this.$body.on("click", "[data-bom]", (e) => {
			const bom = $(e.currentTarget).data("bom");
			if (!bom) return;
			if (bom === "listas") { this._open_lista_materiales(); return; }
			if (bom === "transformar") { this._open_transformacion(); return; }
		});

		this.$body.on("click", "[data-maestro]", (e) => {
			const maestro = $(e.currentTarget).data("maestro");
			if (!maestro) return;
			if (maestro === "items") { this._open_maestro_items(); return; }
			if (maestro === "costos") { this._open_costos_items(); return; }
			if (maestro === "almacenes") { this._open_almacenes(); return; }
		});

		this.$body.on("click", "[data-recepcion]", () => this._open_recepcion_traslados());
		this.$body.on("click", "[data-transformar]", () => this._open_transformar());
		this.$body.on("click", "[data-trn-open]", (e) => this._open_transformar($(e.currentTarget).data("trn-open")));
	}

	// ──────────────────────────────────────────────
	// Entradas / Salidas / Transferencias (Stock Entry)
	// ──────────────────────────────────────────────

	_open_movement(mode, prefill) {
		this.mode = mode;
		// Entero/Fracción: cada documento arranca leyendo enteros.
		this._frac_mode = "entero";
		this.entry_rows = [];
		this._entry_uid = 0;
		this._saving = false;
		this._client_token = frappe.utils.get_random(20);
		this._mov_st_sel = new Set();
		this._mov_rows = [];

		this._entry_prefill_source = (prefill && (prefill.source_warehouse || prefill.s_warehouse)) || "";
		this._entry_prefill_target = (prefill && (prefill.target_warehouse || prefill.t_warehouse)) || "";
		this._entry_prefill_remarks = (prefill && prefill.remarks) || "";
		this._draft_name = (prefill && prefill.draft_name) || null;

		if (prefill && prefill.items) {
			prefill.items.forEach((it) => {
				this._entry_uid += 1;
				this.entry_rows.push({
					...it,
					uid: this._entry_uid,
					qty: flt(it.qty) || it.qty,
					has_batch_no: cint(it.has_batch_no),
					has_serial_no: cint(it.has_serial_no),
				});
			});
		}

		this._render_movement();
	}

	// Compuertas Grabar Borrador / Validar y Confirmar del modo indicado.
	_mov_gate(mode) {
		return (((this.defaults || {}).permissions || {}).movimientos || {})[mode]
			|| { can_access: 0, can_draft: 0, can_submit: 0 };
	}

	// true = el guardado somete directo (usuario solo puede validar, no borrador).
	_mov_wants_submit() {
		const g = this._mov_gate(this.mode);
		return !g.can_draft && g.can_submit;
	}

	_save_button_label() {
		if (this._draft_name) return "Guardar cambios del borrador";
		return this._mov_wants_submit() ? "Validar y Confirmar" : "Grabar Borrador";
	}

	// Config del movimiento activo, con las columnas de costo/total ocultas si el
	// usuario no tiene permiso `puede_ver_costos` (en ese caso el backend asigna
	// el costo automáticamente según la base por defecto).
	_movement_cfg() {
		const base = MOVEMENT_CONFIG[this.mode];
		return {
			...base,
			show_cost: !!base.show_cost && !!this._can_costs,
			show_total: !!base.show_total && !!this._can_costs,
		};
	}

	// Bodegas que tienen marcada `operacion` en Bodegas Habilitadas del usuario.
	// Es un subconjunto de defaults.warehouses, que sigue siendo la lista completa
	// de visibilidad para los reportes.
	_warehouses_for(operacion) {
		return (this.defaults.warehouses_por_operacion || {})[operacion] || [];
	}

	_render_movement() {
		const d = this.defaults;
		const cfg = this._movement_cfg();
		const first_day = frappe.datetime.month_start();
		const last_day = frappe.datetime.month_end();

		this.$body.html(`
<div id="inv-entradas-app" style="max-width:1200px;margin:0 auto;padding:16px 8px;">

  <div style="display:flex;align-items:center;gap:10px;margin-bottom:16px;">
    <button type="button" id="inv-back" class="inv-btn inv-btn-secondary">&larr; Volver</button>
    <div style="font-size:16px;font-weight:600;color:#333;">${cfg.label} de Inventario${this._draft_name ? ` · editando borrador ${frappe.utils.escape_html(this._draft_name)}` : ""}</div>
    <div style="font-size:12.5px;color:#6c757d;">${frappe.utils.escape_html(d.company)}</div>
  </div>

  <div class="inv-tabs">
    <div class="inv-tab inv-tab-active" data-tab="nueva">${this._draft_name ? "Editar borrador" : `Nueva ${cfg.label}`}</div>
    <div class="inv-tab" data-tab="movs">Movimientos del Mes</div>
  </div>

  <div id="inv-e-tab-nueva">

    <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:18px 20px;margin-bottom:16px;">
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px;">
        ${cfg.fields.map(f => `
        <div>
          <label class="inv-label">${WAREHOUSE_FIELD_LABEL[f]} <span style="color:#e03e2d;">*</span></label>
          <select id="inv-e-warehouse-${f}" class="inv-select inv-e-warehouse-field" data-wh="${f}" style="width:100%;">
            <option value="">Seleccione...</option>
            ${this._warehouses_for(cfg.ops[f]).map(w => `<option value="${frappe.utils.escape_html(w)}" ${w === (f === "source" ? this._entry_prefill_source : this._entry_prefill_target) ? "selected" : ""}>${frappe.utils.escape_html(w)}</option>`).join("")}
          </select>
        </div>`).join("")}
        <div>
          <label class="inv-label">Fecha</label>
          <input type="date" id="inv-e-date" class="inv-select" style="width:100%;" value="${frappe.datetime.get_today()}">
        </div>
        ${(this.mode === "in" && this._can_costs) ? `
        <div>
          <label class="inv-label">Base de costo de esta entrada</label>
          <select id="inv-e-cost-basis" class="inv-select" style="width:100%;">
            ${Object.keys(COST_BASIS_LABELS).map(k => `<option value="${k}" ${k === (this.defaults.permissions || {}).costo_entrada_por_defecto ? "selected" : ""}>${COST_BASIS_LABELS[k]}</option>`).join("")}
          </select>
        </div>` : ""}
        <div style="grid-column:1/-1;">
          <label class="inv-label">Comentario</label>
          <input type="text" id="inv-e-remarks" class="inv-select" style="width:100%;" placeholder="Motivo de la ${cfg.label.toLowerCase()} (opcional)" value="${frappe.utils.escape_html(this._entry_prefill_remarks)}">
        </div>
      </div>
    </div>

    <div class="card inv-e-search-card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:18px 20px;margin-bottom:16px;display:flex;justify-content:space-between;align-items:flex-end;gap:14px;flex-wrap:wrap;">
      <div style="flex:1;min-width:260px;">
        <label class="inv-label">Buscar producto para agregar</label>
        <div style="position:relative;max-width:420px;">
          <input type="text" id="inv-e-item-search" class="inv-select" style="width:100%;" placeholder="Código o nombre del producto..." autocomplete="off">
          <div id="inv-e-item-results" class="inv-autocomplete"></div>
        </div>
        <div id="inv-frac-slot" style="margin-top:8px;"></div>
      </div>
      <button type="button" id="inv-e-paste-btn" class="inv-btn inv-btn-secondary" title="También puede pegar (Ctrl+V) directamente sobre la tabla">Pegar datos</button>
    </div>

    <div class="card" id="inv-e-grid-card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;margin-bottom:16px;overflow-x:auto;">
      <table class="inv-table" style="width:100%;">
        <thead>
          <tr>
            <th>Producto</th>
            <th style="width:100px;">Cantidad</th>
            ${this._show_uom() ? `<th style="width:80px;">UdM</th>` : ""}
            <th style="width:140px;">Lote</th>
            <th style="width:200px;">N° de Serie</th>
            ${cfg.show_account ? `<th style="width:180px;">Cuenta Contable</th>` : ""}
            ${cfg.show_cost ? `<th style="width:110px;">Costo Unit.</th>` : ""}
            ${cfg.show_total ? `<th style="width:120px;">Total</th>` : ""}
            <th style="width:50px;"></th>
          </tr>
        </thead>
        <tbody id="inv-e-tbody"></tbody>
        ${cfg.show_total ? `
        <tfoot>
          <tr>
            <td colspan="${(this._show_uom() ? 5 : 4) + (cfg.show_account ? 1 : 0) + (cfg.show_cost ? 1 : 0)}" style="text-align:right;font-weight:600;color:#495057;border-top:2px solid #dee2e6;">Total General</td>
            <td style="font-weight:700;color:#333;border-top:2px solid #dee2e6;" id="inv-e-grand-total">Q 0.00</td>
            <td style="border-top:2px solid #dee2e6;"></td>
          </tr>
        </tfoot>` : ""}
      </table>
    </div>

    <div style="display:flex;justify-content:flex-end;gap:10px;">
      <button type="button" id="inv-e-save" class="inv-btn inv-btn-primary">${this._save_button_label()}</button>
    </div>

  </div>

  <div id="inv-e-tab-movs" style="display:none;">

    ${this._filter_panel_html(`
      <div><label class="inv-label">Desde</label><input type="date" id="inv-m-from" class="inv-select" value="${first_day}"></div>
      <div><label class="inv-label">Hasta</label><input type="date" id="inv-m-to" class="inv-select" value="${last_day}"></div>
      <div class="inv-wh-ms" style="position:relative;">
        <label class="inv-label">Almacén</label>
        <button type="button" id="inv-m-wh-btn" class="inv-select inv-ms-btn">Todos los almacenes ▾</button>
        <div id="inv-m-wh-panel" class="inv-ms-panel" style="min-width:300px;">
          <input type="text" id="inv-m-wh-q" class="inv-select" placeholder="Buscar almacén..." autocomplete="off" style="width:calc(100% - 16px);margin:2px 8px 6px;">
          <label class="inv-ms-row" style="font-weight:600;"><input type="checkbox" id="inv-m-wh-all" checked> Todos</label>
          ${this._wh_tree_html()}
        </div>
      </div>
      <div class="inv-st-ms" style="position:relative;">
        <label class="inv-label">Estado</label>
        <button type="button" id="inv-m-st-btn" class="inv-select inv-ms-btn">Todos los estados ▾</button>
        <div id="inv-m-st-panel" class="inv-ms-panel" style="min-width:300px;"></div>
      </div>
    `, `<button type="button" id="inv-m-refresh" class="inv-btn inv-btn-primary">Filtrar</button>`)}

    <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;overflow-x:auto;">
      <table class="inv-table" style="width:100%;">
        <thead>
          <tr>
            <th>Documento</th>
            <th>Fecha</th>
            <th>Almacén</th>
            <th style="width:140px;">Usuario</th>
            <th style="width:70px;">Ítems</th>
            <th style="width:110px;">Valor</th>
            <th style="width:90px;">Estado</th>
            <th>Comentario</th>
          </tr>
        </thead>
        <tbody id="inv-m-tbody"><tr><td colspan="8" style="text-align:center;color:#adb5bd;padding:20px;">Cargando...</td></tr></tbody>
      </table>
    </div>

  </div>

</div>

<style>${INV_STYLES}</style>
		`);

		this._render_entry_rows();
		this._bind_movement_events();
		this._setup_fraccion();
		// Cámara del celular (PWA): lee el código y lo manda por el mismo camino del lector.
		facex_multi.scanner.attach(this.$body.find("#inv-e-item-search"), this.$body.find("#inv-e-item-search").parent());
	}

	_switch_movement_tab(tab) {
		this.$body.find(".inv-tab").removeClass("inv-tab-active");
		this.$body.find(`.inv-tab[data-tab="${tab}"]`).addClass("inv-tab-active");
		this.$body.find("#inv-e-tab-nueva").toggle(tab === "nueva");
		this.$body.find("#inv-e-tab-movs").toggle(tab === "movs");
		if (tab === "movs") this._load_movement_list();
	}

	// Almacenes marcados en el filtro de Movimientos del Mes ([] = todos).
	_movement_wh_selected() {
		return this.$body.find(".inv-m-wh-chk:checked").map((i, el) => el.value).get();
	}

	_movement_wh_label() {
		const sel = this._movement_wh_selected();
		const txt = !sel.length ? "Todos los almacenes" : (sel.length === 1 ? sel[0] : `${sel.length} almacenes`);
		this.$body.find("#inv-m-wh-btn").text(txt + " ▾");
	}

	// Datos de auditoría del documento ya creado: quién, cuándo y qué cambió.
	_movement_audit_html(doc) {
		const esc = frappe.utils.escape_html;
		const fmt = (d) => (d ? frappe.datetime.str_to_user(d) : "");
		const changed = doc.modified && doc.modified !== doc.creation;
		const changes = (doc.changes || []).map((c) =>
			`<div style="margin-top:2px;">${esc(fmt(c.when))} · ${esc(c.user)} — <span style="color:#6c757d;">${esc((c.fields || []).join(", "))}</span></div>`).join("");
		return `
<div class="inv-audit" style="font-size:12.5px;color:#495057;border:1px solid #e9ecef;background:#f8f9fa;border-radius:6px;padding:8px 12px;margin-bottom:12px;line-height:1.5;">
  <div><span style="color:#6c757d;">Creado por</span> <strong>${esc(doc.owner_name || doc.owner || "")}</strong> · ${esc(fmt(doc.creation))}</div>
  ${changed ? `<div><span style="color:#6c757d;">Última modificación</span> <strong>${esc(doc.modified_by_name || "")}</strong> · ${esc(fmt(doc.modified))}</div>` : ""}
  ${changes ? `<div style="margin-top:4px;"><span style="color:#6c757d;">Cambios</span>${changes}</div>` : ""}
</div>`;
	}

	// Ventana emergente con el movimiento; solo el enlace del documento abre
	// el Stock Entry (en pestaña nueva).
	_show_movement_popup(doc) {
		const esc = frappe.utils.escape_html;
		const cfg = this._movement_cfg();
		const STATUS = { 0: ["Borrador", "#6c757d"], 1: ["Sometido", "#28a745"], 2: ["Anulado", "#e03e2d"] };
		const [label, color] = STATUS[cint(doc.docstatus)] || STATUS[0];
		const link = `/app/stock-entry/${encodeURIComponent(doc.name)}`;
		const d = new frappe.ui.Dialog({
			title: `${cfg.label} de Inventario`,
			size: "large",
			primary_action_label: "Abrir con acciones",
			primary_action: () => { d.hide(); this._render_movement_result(doc); },
			secondary_action_label: "Cerrar",
			secondary_action: () => d.hide(),
		});
		const rows = (doc.items || []).map((r) => `<tr>
  <td><strong>${esc(r.item_code)}</strong><br><span style="color:#6c757d;">${esc(r.item_name || "")}</span></td>
  <td>${esc(String(r.qty))}${this._show_uom() ? " " + esc(r.uom || "") : ""}</td>
  ${cfg.show_cost ? `<td>${r.rate === null || r.rate === undefined ? "—" : frappe.format(flt(r.rate), { fieldtype: "Currency" })}</td>` : ""}
</tr>`).join("");
		d.$body.html(`
<div style="margin-bottom:10px;">
  <a href="${link}" target="_blank" rel="noopener" style="font-size:16px;font-weight:700;">${esc(doc.name)} ↗</a>
  <span style="color:${color};font-weight:600;margin-left:8px;">${label}</span>
  <div style="font-size:12.5px;color:#6c757d;">${esc(this._movement_warehouse_display(doc))} · ${esc(doc.posting_date || "")}</div>
</div>
${this._movement_audit_html(doc)}
<div style="margin-bottom:12px;">
  <div style="font-size:11.5px;color:#6c757d;text-transform:uppercase;letter-spacing:.4px;">Comentario</div>
  <div style="white-space:pre-wrap;">${doc.remarks ? esc(doc.remarks) : `<span style="color:#adb5bd;">Sin comentario</span>`}</div>
</div>
<table class="inv-table" style="width:100%;">
  <thead><tr><th>Producto</th><th style="width:130px;">Cantidad</th>${cfg.show_cost ? `<th style="width:110px;">Costo Unit.</th>` : ""}</tr></thead>
  <tbody>${rows}</tbody>
</table>`);
		d.show();
	}

	_load_movement_list() {
		const cfg = this._movement_cfg();
		const from_date = this.$body.find("#inv-m-from").val();
		const to_date = this.$body.find("#inv-m-to").val();
		const $tbody = this.$body.find("#inv-m-tbody");
		$tbody.html(`<tr><td colspan="8" style="text-align:center;color:#adb5bd;padding:20px;">Cargando...</td></tr>`);

		frappe.call({
			method: cfg.api_list,
			args: { company: this.defaults.company, from_date, to_date, warehouses: this._movement_wh_selected() },
			callback: (r) => {
				this._inv_corte(r.message, "#inv-m-from");
				this._mov_rows = (r.message && r.message.rows) || [];
				this._render_movement_estado_options();
				this._paint_movement_rows();
			},
		});
	}

	// Estados que existen en las filas cargadas: el de documento (Borrador /
	// Sometido / Anulado) y, en traslados, el de recepción.
	_mov_estado_keys(row) {
		// Transferencias: solo Borrador / Sometido y las dos pendientes de «Recepción de transferencia».
		if (this.mode === "transfer") {
			const k = [];
			if (row.docstatus === 0) k.push("Borrador");
			if (row.docstatus === 1) k.push("Sometido");
			if (row.docstatus === 1 && (row.recepcion_tono === "pending" || row.recepcion_tono === "partial")) k.push("Pendientes de recepción");
			if (row.docstatus === 1 && row.recepcion_tono === "return") k.push("Pendientes de devolución");
			return k;
		}
		const keys = [({ 0: "Borrador", 1: "Sometido", 2: "Anulado" })[row.docstatus] || "Borrador"];
		if (row.recepcion_estado) keys.push(row.recepcion_estado.replace(/^(Ingreso de recepción)\s*\(.*\)$/, "$1"));
		return keys;
	}

	_render_movement_estado_options() {
		if (this.mode === "transfer") {
			const sel = this._mov_st_sel || (this._mov_st_sel = new Set());
			const esc = frappe.utils.escape_html;
			const opt = (k, pad) => `<label class="inv-ms-row" style="padding-left:${pad}px;"><input type="checkbox" class="inv-m-st-chk" value="${k}" ${sel.has(k) ? "checked" : ""}> ${esc(k)}</label>`;
			this.$body.find("#inv-m-st-panel").html(`
<label class="inv-ms-row" style="font-weight:600;"><input type="checkbox" id="inv-m-st-all" ${sel.size ? "" : "checked"}> Todas</label>
${opt("Borrador", 10)}
${opt("Sometido", 10)}
<div style="padding:6px 10px 2px;font-size:11px;color:#6c757d;text-transform:uppercase;letter-spacing:.4px;">Recepción de transferencia</div>
${opt("Pendientes de recepción", 22)}
${opt("Pendientes de devolución", 22)}`);
			this._movement_st_label();
			return;
		}
		const found = new Set();
		(this._mov_rows || []).forEach((r) => this._mov_estado_keys(r).forEach((k) => found.add(k)));
		const base = ["Borrador", "Sometido", "Anulado"].filter((k) => found.has(k));
		const extra = [...found].filter((k) => !base.includes(k)).sort();
		const sel = this._mov_st_sel || (this._mov_st_sel = new Set());
		// Una selección previa que ya no existe en los datos no debe ocultar todo.
		[...sel].forEach((k) => { if (!found.has(k)) sel.delete(k); });
		const esc = frappe.utils.escape_html;
		this.$body.find("#inv-m-st-panel").html(`
<label class="inv-ms-row" style="font-weight:600;"><input type="checkbox" id="inv-m-st-all" ${sel.size ? "" : "checked"}> Todos</label>
${[...base, ...extra].map((k) => `<label class="inv-ms-row"><input type="checkbox" class="inv-m-st-chk" value="${esc(k)}" ${sel.has(k) ? "checked" : ""}> ${esc(k)}</label>`).join("")}`);
		this._movement_st_label();
	}

	_movement_st_label() {
		const n = (this._mov_st_sel || new Set()).size;
		this.$body.find("#inv-m-st-btn").text((!n ? (this.mode === "transfer" ? "Todas" : "Todos los estados") : (n === 1 ? [...this._mov_st_sel][0] : `${n} estados`)) + " ▾");
	}

	// <option>s de almacenes agrupados (<optgroup>) por su almacén padre, para los
	// selectores de los informes. Los que no tienen padre quedan sueltos al inicio.
	_wh_options_html() {
		const esc = frappe.utils.escape_html;
		const parent = {};
		(this.defaults.warehouses_meta || []).forEach((m) => { parent[m.name] = m.parent_warehouse || ""; });
		const by = {};
		(this.defaults.warehouses || []).forEach((w) => { (by[parent[w] || ""] = by[parent[w] || ""] || []).push(w); });
		const opt = (w) => `<option value="${esc(w)}">${esc(w)}</option>`;
		const keys = Object.keys(by).filter((k) => k).sort((a, b) => a.localeCompare(b));
		return (by[""] || []).map(opt).join("")
			+ keys.map((k) => `<optgroup label="${esc(k)}">${by[k].map(opt).join("")}</optgroup>`).join("");
	}

	// Árbol de almacenes agrupado por grupo de bodegas (Warehouse is_group).
	_wh_tree_html(ns = "m") {
		const esc = frappe.utils.escape_html;
		const leaves = this.defaults.warehouses || [];
		const meta = {};
		(this.defaults.warehouses_meta || []).forEach((m) => { meta[m.name] = m.parent_warehouse || ""; });
		const groups = {};
		(this.defaults.warehouse_groups || []).forEach((g) => { groups[g.name] = g.parent_warehouse || ""; });
		const node = (name) => ({ name, groups: {}, leaves: [] });
		const root = node("");
		const ensure = (g) => {
			if (!g || !(g in groups)) return root;
			const chain = [];
			for (let cur = g, n = 0; cur && cur in groups && n < 12; cur = groups[cur], n++) chain.unshift(cur);
			let at = root;
			chain.forEach((c) => { at = at.groups[c] || (at.groups[c] = node(c)); });
			return at;
		};
		leaves.forEach((w) => ensure(meta[w]).leaves.push(w));
		const render = (n, depth) => {
			const lv = n.leaves.map((w) => `<label class="inv-ms-row inv-wh-leaf" data-q="${esc(w.toLowerCase())}" style="padding-left:${10 + depth * 16}px;"><input type="checkbox" class="inv-${ns}-wh-chk" value="${esc(w)}"> ${esc(w)}</label>`).join("");
			const gr = Object.values(n.groups).map((g) => `
<div class="inv-wh-group" data-gname="${esc(g.name.toLowerCase())}">
  <label class="inv-ms-row inv-wh-ghead" style="padding-left:${10 + depth * 16}px;font-weight:600;">
    <span class="inv-wh-toggle" style="cursor:pointer;width:12px;display:inline-block;">▾</span>
    <input type="checkbox" class="inv-${ns}-wh-grp"> ${esc(g.name)}
  </label>
  <div class="inv-wh-children">${render(g, depth + 1)}</div>
</div>`).join("");
			return gr + lv;
		};
		return `<div id="inv-${ns}-wh-tree">${render(root, 0)}</div>`;
	}

	// Busca en el árbol: muestra solo almacenes que coinciden (o cuyo grupo coincide).
	_wh_tree_filter(q, ns = "m") {
		q = (q || "").trim().toLowerCase();
		const $t = this.$body.find(`#inv-${ns}-wh-tree`);
		$t.find(".inv-wh-leaf").each((i, el) => { $(el).toggle(!q || String($(el).data("q")).includes(q)); });
		$($t.find(".inv-wh-group").get().reverse()).each((i, el) => {
			const $g = $(el);
			const hit = !q || String($g.data("gname")).includes(q);
			if (hit) $g.find(".inv-wh-leaf").show();
			$g.toggle(hit || $g.find(".inv-wh-leaf:visible").length > 0);
		});
	}

	// Estado de las casillas de grupo según sus hijos (marcado / mixto / vacío).
	_wh_sync_groups(ns = "m") {
		this.$body.find(`#inv-${ns}-wh-tree .inv-wh-group`).each((i, el) => {
			const $c = $(el).find(`.inv-${ns}-wh-chk`);
			const on = $c.filter(":checked").length;
			const $g = $(el).children(".inv-wh-ghead").find(`.inv-${ns}-wh-grp`);
			$g.prop("checked", $c.length > 0 && on === $c.length).prop("indeterminate", on > 0 && on < $c.length);
		});
	}

	_paint_movement_rows() {
		const $tbody = this.$body.find("#inv-m-tbody");
		const sel = this._mov_st_sel || new Set();
		const rows = (this._mov_rows || []).filter((r) => !sel.size || this._mov_estado_keys(r).some((k) => sel.has(k)));
		{
			{
				if (!rows.length) {
					$tbody.html(`<tr><td colspan="8" style="text-align:center;color:#adb5bd;padding:20px;">Sin movimientos con estos filtros.</td></tr>`);
					return;
				}
				const STATUS = { 0: ["Borrador", "#6c757d"], 1: ["Sometido", "#28a745"], 2: ["Anulado", "#e03e2d"] };
				$tbody.html(rows.map((row) => {
					const [label, color] = STATUS[row.docstatus] || STATUS[0];
					const warehouse_display = this.mode === "transfer"
						? `${row.from_warehouse || ""} → ${row.to_warehouse || ""}`
						: (row.from_warehouse || row.to_warehouse || "");
					const value = this.mode === "in" ? row.total_incoming_value : row.total_outgoing_value;
					const value_cell = (value === null || value === undefined)
						? `<span style="color:#adb5bd;">—</span>`
						: frappe.format(value, { fieldtype: "Currency" });
					return `
<tr class="inv-mov-row" data-view="${frappe.utils.escape_html(row.name)}">
  <td><strong>${frappe.utils.escape_html(row.name)}</strong></td>
  <td>${frappe.utils.escape_html(row.posting_date || "")}</td>
  <td>${frappe.utils.escape_html(warehouse_display)}</td>
  <td>${frappe.utils.escape_html(row.owner_name || row.owner || "")}</td>
  <td>${row.item_count}</td>
  <td>${value_cell}</td>
  <td><span style="color:${color};font-weight:600;">${label}</span>${this._rt_estado_badge(row)}</td>
  <td>${frappe.utils.escape_html(row.remarks || "")}</td>
</tr>`;
				}).join(""));
			}
		}
	}

	// Traslados: estado del lado del receptor (lo calcula
	// traslados.estado_recepcion_traslados). Vacío si no pasa por tránsito.
	_rt_estado_badge(row) {
		if (!row.recepcion_estado) return "";
		const TONO = {
			pending: ["#fff4e5", "#b45309", "#f59e0b"],
			partial: ["#eef2ff", "#3730a3", "#818cf8"],
			return:  ["#fdecec", "#b91c1c", "#f87171"],
			done:    ["#e8f7ee", "#166534", "#4ade80"],
			info:    ["#f1f5f9", "#475569", "#cbd5e1"],
		};
		const [bg, fg, bd] = TONO[row.recepcion_tono] || TONO.info;
		return `<div style="margin-top:4px;"><span style="display:inline-block;background:${bg};color:${fg};border:1px solid ${bd};border-radius:10px;padding:1px 8px;font-size:11px;font-weight:600;white-space:normal;line-height:1.35;">${frappe.utils.escape_html(row.recepcion_estado)}</span></div>`;
	}

	_render_entry_rows() {
		const cfg = this._movement_cfg();
		const pick_serials = cfg.fields.includes("source"); // out/transfer: la serie ya debe existir
		const ncols = (this._show_uom() ? 6 : 5) + (cfg.show_account ? 1 : 0) + (cfg.show_cost ? 1 : 0) + (cfg.show_total ? 1 : 0);
		const $tbody = this.$body.find("#inv-e-tbody");
		if (!this.entry_rows.length) {
			$tbody.html(`<tr id="inv-e-empty-row"><td colspan="${ncols}" style="text-align:center;color:#adb5bd;padding:20px;">Busque un producto arriba para agregarlo.</td></tr>`);
			this._recompute_grand_total();
			return;
		}
		$tbody.html(this.entry_rows.map((row) => {
			const sinCosto = this.mode === "in" && row._has_estandar === false;
			return `
<tr data-row-id="${row.uid}" class="inv-e-row ${sinCosto ? "inv-row-invalid" : ""}${row._flash ? " inv-row-scan" : ""}">
  <td class="inv-e-prod">
    <span class="inv-row-info" data-info="${row.uid}" title="Ver existencia y costo">&#9432;</span>
    <strong>${frappe.utils.escape_html(row.item_code)}</strong><br>
    <span style="color:#6c757d;">${frappe.utils.escape_html(row.item_name || "")}</span>
    ${sinCosto ? `<br><span style="color:#e03e2d;font-size:11px;">Sin Costo Estándar — asígnelo en «Costos a Ítems»</span>` : ""}
  </td>
  <td data-label="Cantidad"><input type="number" min="0" step="any" class="inv-e-field" data-field="qty" value="${row.qty}"></td>
  ${this._show_uom() ? `<td data-label="UdM">${this._frac_uom_cell(row)}</td>` : ""}
  <td data-label="Lote" class="${row.has_batch_no ? "" : "inv-e-na"}">${row.has_batch_no ? `<input type="text" class="inv-e-field" data-field="batch_no" value="${frappe.utils.escape_html(row.batch_no || "")}" placeholder="Lote">` : `<span style="color:#adb5bd;">—</span>`}</td>
  <td data-label="Series" class="${row.has_serial_no ? "" : "inv-e-na"}">${this._render_serial_cell(row, cfg, pick_serials)}</td>
  ${cfg.show_account ? `<td data-label="Cuenta contable" class="inv-e-wide"><input type="text" class="inv-e-field" data-field="expense_account" value="${frappe.utils.escape_html(row.expense_account || "")}" placeholder="${row._account_loading ? "Cargando…" : "Cuenta contable"}"></td>` : ""}
  ${cfg.show_cost ? `<td data-label="Costo"><input type="number" min="0" step="any" class="inv-e-field" data-field="rate" value="${row.rate || ""}" placeholder="0.00"></td>` : ""}
  ${cfg.show_total ? `<td data-label="Total" class="inv-total-cell">${this._format_row_total(row)}</td>` : ""}
  <td class="inv-e-del"><span class="inv-row-remove" data-remove="${row.uid}">&times;</span></td>
</tr>`;
		}).join(""));
		this.entry_rows.forEach((r) => { r._flash = false; });

		this._recompute_grand_total();
		this._refresh_save_enabled();
	}

	// Deshabilita "Guardar" si alguna fila de Entrada no tiene Costo Estándar FacEx.
	_refresh_save_enabled() {
		if (this.mode !== "in") return;
		const bad = (this.entry_rows || []).some((r) => r._has_estandar === false);
		const $btn = this.$body.find("#inv-e-save");
		$btn.prop("disabled", bad);
		$btn.attr("title", bad ? "Hay productos sin Costo Estándar FacEx asignado." : "");
	}

	_render_serial_cell(row, cfg, pick_serials) {
		if (!row.has_serial_no) return `<span style="color:#adb5bd;">—</span>`;
		if (!pick_serials) {
			return `<input type="text" class="inv-e-field" data-field="serial_no" value="${frappe.utils.escape_html(row.serial_no || "")}" placeholder="Uno por línea o coma">`;
		}
		const count = (row.serial_no || "").split(/\n|,/).map((s) => s.trim()).filter(Boolean).length;
		const qty_n = cint(row.qty);
		const ok = qty_n > 0 && count === qty_n;
		return `<span class="inv-serial-picker" data-row="${row.uid}" style="cursor:pointer;text-decoration:underline;color:${ok ? "#28a745" : "#5e64ff"};">${count}/${qty_n || 0} series ${ok ? "&#10003;" : "— elegir"}</span>`;
	}

	_format_row_total(row) {
		const rate = this.mode === "in" ? flt(row.rate) : flt(row.auto_rate);
		// El costo es por unidad base: una Media Docena vale la mitad.
		const total = flt(row.qty) * this._row_cf(row) * rate;
		const sub = this.mode === "out"
			? `<br><span style="color:#adb5bd;font-size:10.5px;">@ ${frappe.format(rate, { fieldtype: "Currency" })}</span>`
			: "";
		return `${frappe.format(total, { fieldtype: "Currency" })}${sub}`;
	}

	_recompute_grand_total() {
		const cfg = this._movement_cfg();
		if (!cfg.show_total) return;
		let grand = 0;
		this.entry_rows.forEach((row) => {
			const rate = this.mode === "in" ? flt(row.rate) : flt(row.auto_rate);
			grand += flt(row.qty) * this._row_cf(row) * rate;
		});
		this.$body.find("#inv-e-grand-total").html(frappe.format(grand, { fieldtype: "Currency" }));
	}

	_update_row_display(uid) {
		const cfg = this._movement_cfg();
		const row = this.entry_rows.find((r) => r.uid === uid);
		if (!row) return;
		const $tr = this.$body.find(`tr[data-row-id="${uid}"]`);

		if (cfg.show_total) $tr.find(".inv-total-cell").html(this._format_row_total(row));

		if (row.has_serial_no && cfg.fields.includes("source")) {
			const count = (row.serial_no || "").split(/\n|,/).map((s) => s.trim()).filter(Boolean).length;
			const qty_n = cint(row.qty);
			const ok = qty_n > 0 && count === qty_n;
			$tr.find(".inv-serial-picker")
				.css("color", ok ? "#28a745" : "#5e64ff")
				.html(`${count}/${qty_n || 0} series ${ok ? "&#10003;" : "— elegir"}`);
		}

		this._recompute_grand_total();
	}

	_bind_movement_events() {
		this.$body.off();
		$(document).off(".facexInv");
		const $body = this.$body;

		$body.on("click", "#inv-back", () => this._render_shell());

		// Pestañas Nueva Entrada/Salida / Movimientos del Mes
		$body.on("click", ".inv-tab", (e) => this._switch_movement_tab($(e.currentTarget).data("tab")));
		$body.on("click", "#inv-m-refresh", () => { $body.find(".inv-ms-panel").hide(); this._load_movement_list(); });
		$body.on("click", "#inv-m-wh-btn", (e) => { e.stopPropagation(); $body.find("#inv-m-st-panel").hide(); $body.find("#inv-m-wh-panel").toggle(); });
		$body.on("click", "#inv-m-st-btn", (e) => { e.stopPropagation(); $body.find("#inv-m-wh-panel").hide(); $body.find("#inv-m-st-panel").toggle(); });
		$body.on("click", ".inv-ms-panel", (e) => e.stopPropagation());
		// Almacenes (árbol por grupo)
		$body.on("change", "#inv-m-wh-all", (e) => {
			if (e.target.checked) { $body.find(".inv-m-wh-chk").prop("checked", false); this._wh_sync_groups(); }
			else e.target.checked = true; // «Todos» no se desmarca solo: se elige un almacén
			this._movement_wh_label();
		});
		$body.on("change", ".inv-m-wh-chk", () => {
			$body.find("#inv-m-wh-all").prop("checked", !this._movement_wh_selected().length);
			this._wh_sync_groups();
			this._movement_wh_label();
		});
		$body.on("change", ".inv-m-wh-grp", (e) => {
			// Un grupo marca/desmarca solo los almacenes visibles de su rama (respeta la búsqueda).
			$(e.target).closest(".inv-wh-group").find(".inv-wh-leaf:visible .inv-m-wh-chk").prop("checked", e.target.checked);
			$body.find("#inv-m-wh-all").prop("checked", !this._movement_wh_selected().length);
			this._wh_sync_groups();
			this._movement_wh_label();
		});
		$body.on("click", ".inv-wh-toggle", (e) => {
			e.preventDefault(); e.stopPropagation();
			const $g = $(e.currentTarget).closest(".inv-wh-group");
			const $c = $g.children(".inv-wh-children").toggle();
			$(e.currentTarget).text($c.is(":visible") ? "▾" : "▸");
		});
		$body.on("input", "#inv-m-wh-q", (e) => this._wh_tree_filter(e.target.value));
		// Estado (filtra sobre lo ya cargado, sin volver al servidor)
		$body.on("change", "#inv-m-st-all", (e) => {
			if (e.target.checked) { this._mov_st_sel = new Set(); $body.find(".inv-m-st-chk").prop("checked", false); }
			else e.target.checked = true;
			this._movement_st_label(); this._paint_movement_rows();
		});
		$body.on("change", ".inv-m-st-chk", () => {
			this._mov_st_sel = new Set($body.find(".inv-m-st-chk:checked").map((i, el) => el.value).get());
			$body.find("#inv-m-st-all").prop("checked", !this._mov_st_sel.size);
			this._movement_st_label(); this._paint_movement_rows();
		});
		$(document).on("click.facexInv", (e) => {
			if (!$(e.target).closest(".inv-wh-ms, .inv-st-ms").length) $body.find(".inv-ms-panel").hide();
		});
		this._bind_filter_toggle();
		$body.on("click", ".inv-mov-row", (e) => {
			const name = $(e.currentTarget).data("view");
			frappe.call({
				method: "facex_multi.api.stock.get_stock_entry_detail",
				args: { name },
				freeze: true,
				callback: (r) => {
					if (!r.message) return;
					this._show_movement_popup(r.message);
				},
			});
		});

		// Búsqueda de producto
		let _item_timer = null;
		$body.on("input", "#inv-e-item-search", (e) => {
			clearTimeout(_item_timer);
			const val = e.target.value.trim();
			if (val.length < 2) { $body.find("#inv-e-item-results").hide(); return; }
			_item_timer = setTimeout(() => this._movement_search_item(val), 300);
		});
		$body.on("click", "#inv-e-item-results div", (e) => {
			const $d = $(e.currentTarget);
			this._movement_scan_item($d.data("item"), { merge: false });
			$body.find("#inv-e-item-search").val("").focus();
			$body.find("#inv-e-item-results").hide();
		});
		// Escaneo de código de barras / QR: Enter agrega el producto directamente
		// por coincidencia exacta (corrige además el guion/comilla mal leído por el lector).
		$body.on("keydown", "#inv-e-item-search", (e) => {
			if (e.key !== "Enter") return;
			e.preventDefault();
			clearTimeout(_item_timer);
			const $input = $body.find("#inv-e-item-search");
			const code = $input.val().trim();
			if (!code) return;
			// QR de modo Entero / Fracción: cambia el modo, no busca producto.
			const ctl = facex_multi.fraccion.control_code(this._frac_cfg(), code);
			if (ctl) {
				$input.val("").focus();
				this._set_frac_mode(ctl, true);
				return;
			}
			$input.prop("disabled", true);
			frappe.call({
				method: "facex_multi.api.item.find_item_by_code",
				args: { txt: code, company: this.defaults.company },
				callback: (r) => {
					$input.prop("disabled", false).val("").focus();
					$body.find("#inv-e-item-results").hide();
					if (!r.message) {
						frappe.show_alert({ message: __("Producto no encontrado para el código {0}.", [code]), indicator: "orange" });
						return;
					}
					this._movement_scan_item(r.message);
				},
				error: () => $input.prop("disabled", false).focus(),
			});
		});
		$(document).on("click.facexInv", (e) => {
			if (!$(e.target).closest("#inv-e-item-search, #inv-e-item-results").length)
				$body.find("#inv-e-item-results").hide();
			if (!$(e.target).closest(".inv-row-info, .inv-popover").length)
				$(".inv-popover").remove();
		});

		// Edición de celdas (input = actualización en vivo del total/badge de serie)
		$body.on("input", ".inv-e-field", (e) => {
			const $tr = $(e.target).closest("tr");
			const uid = $tr.data("row-id");
			const field = $(e.target).data("field");
			const row = this.entry_rows.find((r) => r.uid === uid);
			if (row) row[field] = $(e.target).val();
			this._update_row_display(uid);
		});

		// Entero/Fracción: regla 0.5 / 2.5 al terminar de escribir la cantidad
		// y selector de UdM de la línea.
		$body.on("focus", '.inv-e-field[data-field="qty"]', (e) => {
			const row = this.entry_rows.find((r) => r.uid === $(e.target).closest("tr").data("row-id"));
			if (row) row._qty_prev = flt(row.qty) || 1;
		});
		$body.on("change", '.inv-e-field[data-field="qty"]', (e) => {
			const row = this.entry_rows.find((r) => r.uid === $(e.target).closest("tr").data("row-id"));
			if (row) { row.qty = $(e.target).val(); this._frac_qty_check(row); }
		});
		$body.on("change", ".fx-uom-sel", (e) => {
			const row = this.entry_rows.find((r) => r.uid === $(e.target).closest("tr").data("row-id"));
			if (!row) return;
			// En Inventario el costo es por unidad base: solo cambia la UdM.
			facex_multi.fraccion.apply_uom_change(this._frac_cfg(), row, e.target.value, row.stock_uom, []);
			this._render_entry_rows();
		});

		// Quitar fila
		$body.on("click", "[data-remove]", (e) => {
			const uid = $(e.currentTarget).data("remove");
			this.entry_rows = this.entry_rows.filter((r) => r.uid !== uid);
			this._render_entry_rows();
		});

		// Flotante de existencia/costo por almacén
		$body.on("click", "[data-info]", (e) => {
			e.stopPropagation();
			const uid = $(e.currentTarget).data("info");
			const row = this.entry_rows.find((r) => r.uid === uid);
			if (row) this._show_stock_popover(row, e.currentTarget);
		});

		// Selector de números de serie disponibles (Salidas/Transferencias)
		$body.on("click", ".inv-serial-picker", (e) => {
			const uid = $(e.currentTarget).data("row");
			const row = this.entry_rows.find((r) => r.uid === uid);
			if (row) this._open_serial_picker(row);
		});

		// Cambio de almacén origen: refresca costo automático y limpia series
		// seleccionadas de un almacén distinto (ya no aplican).
		$body.on("change", "#inv-e-warehouse-source", () => {
			let changed = false;
			this.entry_rows.forEach((row) => {
				if (row.has_serial_no && row.serial_no) { row.serial_no = ""; changed = true; }
			});
			if (changed) this._render_entry_rows();
			this._refresh_out_rates();
		});

		$body.on("click", "#inv-e-save", () => this._movement_save());

		// Copiar/pegar masivo: botón, o Ctrl+V directo sobre la tarjeta del grid.
		$body.on("click", "#inv-e-paste-btn", () => this._open_paste_dialog());
		$body.on("paste", "#inv-e-grid-card", (e) => {
			const oe = e.originalEvent || e;
			const clipboard = oe.clipboardData;
			if (!clipboard) return;
			const text = clipboard.getData("text/plain") || "";
			const is_field = $(e.target).hasClass("inv-e-field");
			const is_multiline = /\n/.test(text.trim());
			if (is_field && !is_multiline) return; // pegado normal dentro de una sola celda
			e.preventDefault();
			this._paste_bulk_rows(text);
		});
	}

	_movement_search_item(txt) {
		frappe.call({
			method: "facex_multi.api.stock.search_items_for_stock",
			args: { txt, company: this.defaults.company },
			callback: (r) => {
				const $results = this.$body.find("#inv-e-item-results");
				const items = r.message || [];
				if (!items.length) {
					$results.html(`<div style="color:#adb5bd;">Sin resultados</div>`).show();
					return;
				}
				$results.html(items.map((it) => `
<div data-item='${JSON.stringify(it).replace(/'/g, "&#39;")}'>
  <strong>${frappe.utils.escape_html(it.item_code)}</strong> — ${frappe.utils.escape_html(it.item_name || "")}
</div>`).join("")).show();
			},
		});
	}

	// Escaneo: si el producto ya está en el grid suma +1 a su línea en lugar de
	// agregar otra (la última línea del mismo código, por si se partió en lotes).
	_movement_scan_item(item, opts = {}) {
		if (!item) return;
		const code = item.item_code || item.name;
		// Entero/Fracción: en modo fracción el producto entra en su unidad de
		// fracción y la llave de la línea es (código, fracción).
		const F = facex_multi.fraccion;
		const fcfg = this._frac_cfg();
		let frac = false;
		if (this._frac_mode === "fraccion" && F.on(fcfg)) {
			if (F.admite(fcfg, item.stock_uom)) frac = true;
			else frappe.show_alert({ message: `${frappe.utils.escape_html(item.item_name || code)} (${frappe.utils.escape_html(item.stock_uom || "")}) no admite ${frappe.utils.escape_html(fcfg.uom)}: se agregó entero.`, indicator: "orange" }, 5);
		}
		// Agregado desde la lista de resultados: línea nueva, como siempre.
		if (opts.merge === false) { this._movement_add_row(item, frac); return; }
		const row = [...this.entry_rows].reverse().find((r) => r.item_code === code && F.is_frac(fcfg, r) === frac);
		if (!row) { this._movement_add_row(item, frac); return; }
		row.qty = flt(row.qty) + 1;
		row._flash = true;
		// «Líneas nuevas al inicio» (Configuración de Compañía): la línea
		// re-escaneada sube a la primera posición.
		if (this._lines_on_top()) {
			const i = this.entry_rows.indexOf(row);
			if (i > 0) {
				this.entry_rows.splice(i, 1);
				this.entry_rows.unshift(row);
			}
		}
		this._render_entry_rows();
		this._scroll_entry_top();
	}

	_lines_on_top() {
		return !!((this.defaults.company_config || {}).lineas_nuevas_al_inicio);
	}

	// ── Entero / Fracción (ver public/js/fraccion.js) ─────────────────────

	_frac_cfg() {
		return facex_multi.fraccion.cfg(this.defaults.company_config);
	}

	// «Ver unidad de medida» (Configuración de Compañía): sin él no se dibuja la
	// UdM en los documentos de inventario.
	_show_uom() {
		return !!((this.defaults.company_config || {}).mostrar_uom);
	}

	// Factor de la línea respecto de la unidad base (costos y totales).
	_row_cf(row) {
		const F = facex_multi.fraccion, cfg = this._frac_cfg();
		return F.is_frac(cfg, row) ? F.factor(cfg) : 1;
	}

	_setup_fraccion() {
		const F = facex_multi.fraccion;
		const cfg = this._frac_cfg();
		const $slot = this.$body.find("#inv-frac-slot");
		if (!F.on(cfg)) { $slot.empty().hide(); return; }
		$slot.html(`<span style="font-size:12px;color:#495057;margin-right:6px;">Leer en:</span>${F.toggle_html(cfg, "inv-frac")}`);
		$slot.find("[data-fxmode]").on("click", (e) => {
			this._set_frac_mode($(e.currentTarget).data("fxmode"), true);
			this.$body.find("#inv-e-item-search").focus();
		});
		$slot.find("#inv-frac-qr").on("click", () => F.show_qr_sheet(this.defaults.company));
		this._paint_frac_mode();
	}

	_set_frac_mode(mode, announce) {
		const cfg = this._frac_cfg();
		if (!facex_multi.fraccion.on(cfg)) return;
		this._frac_mode = mode === "fraccion" ? "fraccion" : "entero";
		this._paint_frac_mode();
		if (announce) facex_multi.fraccion.mode_alert(cfg, this._frac_mode);
	}

	_paint_frac_mode() {
		facex_multi.fraccion.paint_toggle(this.$body, "inv-frac", this._frac_mode || "entero", this.$body.find("#inv-e-item-search"));
	}

	// Celda UdM: selector Entero/Fracción si el ítem lo admite; si no, el
	// campo de texto de siempre.
	_frac_uom_cell(row) {
		const F = facex_multi.fraccion;
		const cfg = this._frac_cfg();
		if (F.admite(cfg, row.stock_uom)) {
			return F.uom_select_html(cfg, row, row.stock_uom, "")
				+ (F.is_frac(cfg, row) && this.mode === "in" ? `<div style="font-size:10.5px;color:#7a4a00;">costo por ${frappe.utils.escape_html(row.stock_uom)}</div>` : "");
		}
		return `<input type="text" class="inv-e-field${F.is_frac(cfg, row) ? " fx-uom-frac" : ""}" data-field="uom" value="${frappe.utils.escape_html(row.uom || "")}">`;
	}

	// Misma regla que en Facturación: 0.5 → 1 Media Docena; 2.5 → 2 + nueva
	// línea de 1 Media Docena (con confirmación); en fracción la cantidad es entera.
	_frac_qty_check(row) {
		const F = facex_multi.fraccion;
		const cfg = this._frac_cfg();
		if (!F.on(cfg) || !F.admite(cfg, row.stock_uom)) return;
		const qty = flt(row.qty);
		const prev = row._qty_prev != null ? row._qty_prev : 1;
		if (F.is_frac(cfg, row)) {
			if (Math.abs(qty - Math.round(qty)) > 1e-9) {
				frappe.show_alert({ message: `La cantidad en ${frappe.utils.escape_html(cfg.uom)} debe ser entera.`, indicator: "orange" });
				row.qty = prev;
				this._render_entry_rows();
			}
			return;
		}
		const sp = F.split(cfg, qty);
		if (!sp) return;
		if (sp.enteros === 0) {
			F.apply_uom_change(cfg, row, cfg.uom, row.stock_uom, []);
			row.qty = sp.fracciones;
			frappe.show_alert({ message: `Se registró como <b>${sp.fracciones} ${frappe.utils.escape_html(cfg.uom)}</b>.`, indicator: "orange" });
			this._render_entry_rows();
			return;
		}
		F.ask_split(cfg, row.stock_uom, sp, () => {
			row.qty = sp.enteros;
			const existing = this.entry_rows.find((r) => r !== row && r.item_code === row.item_code && F.is_frac(cfg, r) && (r.batch_no || "") === (row.batch_no || ""));
			if (existing) {
				existing.qty = flt(existing.qty) + sp.fracciones;
			} else {
				this._entry_uid += 1;
				const fr = { ...row, uid: this._entry_uid, qty: sp.fracciones, serial_no: "" };
				F.apply_uom_change(cfg, fr, cfg.uom, row.stock_uom, []);
				this.entry_rows.splice(this.entry_rows.indexOf(row) + 1, 0, fr);
			}
			this._render_entry_rows();
		}, () => {
			row.qty = prev;
			this._render_entry_rows();
		});
	}

	// Trae a la vista la primera línea del grid (donde cae lo recién escaneado).
	_scroll_entry_top() {
		if (!this._lines_on_top()) return;
		const tr = this.$body.find("#inv-e-tbody tr").first()[0];
		if (tr && tr.scrollIntoView) tr.scrollIntoView({ block: "nearest" });
	}

	_movement_add_row(item, frac = false) {
		if (!item) return;
		const cfg = this._movement_cfg();
		this._entry_uid += 1;
		const uid = this._entry_uid;
		const row = {
			uid,
			item_code: item.item_code || item.name,
			item_name: item.item_name,
			uom: frac ? this._frac_cfg().uom : item.stock_uom,
			stock_uom: item.stock_uom,
			has_batch_no: cint(item.has_batch_no),
			has_serial_no: cint(item.has_serial_no),
			qty: 1,
			batch_no: "",
			serial_no: "",
			rate: "",
			auto_rate: 0,
			expense_account: "",
			_account_loading: cfg.show_account,
		};
		if (this._lines_on_top()) this.entry_rows.unshift(row);
		else this.entry_rows.push(row);
		this._render_entry_rows();
		this._scroll_entry_top();

		if (this.mode === "in") {
			row._has_estandar = true; // optimista hasta que responda el preview
			const basis = this.$body.find("#inv-e-cost-basis").val() || undefined;
			frappe.call({
				method: "facex_multi.api.stock.get_entry_cost_preview",
				args: { item_codes: JSON.stringify([row.item_code]), company: this.defaults.company, cost_basis: basis },
				callback: (r) => {
					const cur = this.entry_rows.find((x) => x.uid === uid);
					if (!cur) return;
					const info = ((r.message || {}).items || {})[cur.item_code] || {};
					cur._has_estandar = !!info.has_estandar;
					if (this._can_costs && info.resolved != null && !cur.rate) cur.rate = info.resolved;
					this._render_entry_rows();
					this._refresh_save_enabled();
				},
			});
		}

		if (cfg.show_account) {
			frappe.call({
				method: "facex_multi.api.stock.get_default_expense_account",
				args: { item_code: row.item_code, company: this.defaults.company },
				callback: (r) => {
					const current = this.entry_rows.find((x) => x.uid === uid);
					if (!current) return; // la fila pudo haberse quitado mientras cargaba
					current.expense_account = r.message || "";
					current._account_loading = false;
					this._render_entry_rows();
				},
			});
		}

		if (this.mode === "out" && cfg.show_total) this._refresh_out_rates();
	}

	_refresh_out_rates() {
		if (this.mode !== "out") return;
		const warehouse = this.$body.find("#inv-e-warehouse-source").val();
		if (!warehouse || !this.entry_rows.length) { this._recompute_grand_total(); return; }

		frappe.call({
			method: "facex_multi.api.stock.get_valuation_rates",
			args: { item_codes: JSON.stringify(this.entry_rows.map((r) => r.item_code)), warehouse },
			callback: (r) => {
				const rates = r.message || {};
				this.entry_rows.forEach((row) => {
					row.auto_rate = flt(rates[row.item_code]);
					this._update_row_display(row.uid);
				});
			},
		});
	}

	// ──────────────────────────────────────────────
	// Copiar / pegar masivo (Ctrl+V sobre el grid, o botón "Pegar datos")
	// ──────────────────────────────────────────────

	_paste_columns() {
		const cfg = this._movement_cfg();
		const cols = ["Código", "Cantidad", "UOM", "Lote", "Serie"];
		if (cfg.show_account) cols.push("Cuenta Contable");
		if (cfg.show_cost) cols.push("Costo");
		return cols;
	}

	_open_paste_dialog() {
		const cols = this._paste_columns();
		const d = new frappe.ui.Dialog({
			title: "Pegar datos al grid",
			fields: [
				{
					fieldtype: "HTML",
					fieldname: "hint",
					options: `<div style="font-size:12.5px;color:#6c757d;margin-bottom:8px;">
						Pegue filas separadas por tabulación (igual que copiar celdas desde Excel/Sheets), una por línea, en este orden:<br>
						<strong>${cols.join(" · ")}</strong><br>
						Deje en blanco lo que no aplique. También puede pegar directamente con Ctrl+V sobre la tabla.
					</div>`,
				},
				{ fieldtype: "Small Text", fieldname: "data", label: "Datos" },
			],
			primary_action_label: "Cargar",
			primary_action: (values) => {
				d.hide();
				this._paste_bulk_rows(values.data || "");
			},
		});
		d.show();
	}

	_paste_bulk_rows(text) {
		const cfg = this._movement_cfg();
		const lines = (text || "").replace(/\r/g, "").split("\n").map((l) => l.trim()).filter(Boolean);
		if (!lines.length) return;

		let idx = 5; // 0:código 1:cantidad 2:uom 3:lote 4:serie
		const account_idx = cfg.show_account ? idx++ : -1;
		const rate_idx = cfg.show_cost ? idx++ : -1;

		const parsed = lines
			.map((line) => {
				const c = line.split("\t");
				return {
					item_code: (c[0] || "").trim(),
					qty: (c[1] || "").trim(),
					uom: (c[2] || "").trim(),
					batch_no: (c[3] || "").trim(),
					serial_no: (c[4] || "").trim(),
					expense_account: account_idx >= 0 ? (c[account_idx] || "").trim() : "",
					rate: rate_idx >= 0 ? (c[rate_idx] || "").trim() : "",
				};
			})
			.filter((r) => r.item_code);

		if (!parsed.length) {
			frappe.show_alert({ message: "No se reconoció ninguna fila válida para pegar.", indicator: "orange" });
			return;
		}

		frappe.call({
			method: "facex_multi.api.stock.validate_items_bulk",
			args: { item_codes: JSON.stringify(parsed.map((p) => p.item_code)), company: this.defaults.company },
			freeze: true,
			freeze_message: "Validando productos…",
			callback: (r) => {
				const found = r.message || {};
				const missing = [];
				const pending_account_uids = [];

				parsed.forEach((p) => {
					const meta = found[p.item_code];
					if (!meta) { missing.push(p.item_code); return; }

					this._entry_uid += 1;
					const uid = this._entry_uid;
					const needs_account = cfg.show_account && !p.expense_account;
					this.entry_rows.push({
						uid,
						item_code: p.item_code,
						item_name: meta.item_name,
						uom: p.uom || meta.stock_uom,
						has_batch_no: cint(meta.has_batch_no),
						has_serial_no: cint(meta.has_serial_no),
						qty: flt(p.qty) || 1,
						stock_uom: meta.stock_uom,
						batch_no: p.batch_no,
						serial_no: p.serial_no,
						rate: p.rate,
						auto_rate: 0,
						expense_account: p.expense_account,
						_account_loading: needs_account,
					});
					if (needs_account) pending_account_uids.push(uid);
				});

				this._render_entry_rows();

				pending_account_uids.forEach((uid) => {
					const row = this.entry_rows.find((x) => x.uid === uid);
					frappe.call({
						method: "facex_multi.api.stock.get_default_expense_account",
						args: { item_code: row.item_code, company: this.defaults.company },
						callback: (rr) => {
							const current = this.entry_rows.find((x) => x.uid === uid);
							if (!current) return;
							current.expense_account = rr.message || "";
							current._account_loading = false;
							this._render_entry_rows();
						},
					});
				});

				if (this.mode === "out" && cfg.show_total) this._refresh_out_rates();

				const added = parsed.length - missing.length;
				frappe.show_alert({
					message: missing.length
						? `Se agregaron ${added} producto(s). No encontrados: ${missing.join(", ")}`
						: `Se agregaron ${added} producto(s).`,
					indicator: missing.length ? "orange" : "green",
				});
			},
		});
	}

	_open_serial_picker(row) {
		const warehouse = this.$body.find("#inv-e-warehouse-source").val();
		if (!warehouse) { frappe.show_alert({ message: "Seleccione primero el almacén origen.", indicator: "orange" }); return; }
		const qty_n = cint(row.qty);
		if (qty_n <= 0) { frappe.show_alert({ message: "Ingrese la cantidad antes de elegir las series.", indicator: "orange" }); return; }

		frappe.call({
			method: "facex_multi.api.stock.get_available_serials",
			args: { item_code: row.item_code, warehouse },
			freeze: true,
			callback: (r) => {
				const available = r.message || [];
				if (!available.length) {
					frappe.msgprint(`No hay números de serie disponibles de ${frappe.utils.escape_html(row.item_code)} en ${frappe.utils.escape_html(warehouse)}.`);
					return;
				}

				const already = (row.serial_no || "").split(/\n|,/).map((s) => s.trim()).filter(Boolean);
				const keep = already.filter((s) => available.includes(s)).slice(0, qty_n);
				const fill = available.filter((s) => !keep.includes(s)).slice(0, Math.max(0, qty_n - keep.length));
				const preselected = new Set([...keep, ...fill]);

				const d = new frappe.ui.Dialog({
					title: `Seleccionar series — ${row.item_code}`,
					fields: [
						{
							fieldtype: "HTML",
							fieldname: "info",
							options: `<div style="margin-bottom:8px;font-size:12.5px;color:#6c757d;">Necesita <strong>${qty_n}</strong> serie(s). Disponibles en <strong>${frappe.utils.escape_html(warehouse)}</strong>: ${available.length}.</div>`,
						},
						{
							fieldtype: "MultiCheck",
							fieldname: "serials",
							columns: 2,
							options: available.map((s) => ({ label: s, value: s, checked: preselected.has(s) })),
						},
					],
					primary_action_label: "Aplicar",
					primary_action: (values) => {
						const chosen = values.serials || [];
						if (chosen.length !== qty_n) {
							frappe.msgprint(`Debe seleccionar exactamente ${qty_n} serie(s) — hay ${chosen.length} seleccionadas.`);
							return;
						}
						row.serial_no = chosen.join("\n");
						d.hide();
						this._render_entry_rows();
					},
				});
				d.show();
			},
		});
	}

	_show_stock_popover(row, anchorEl) {
		$(".inv-popover").remove();
		const rect = anchorEl.getBoundingClientRect();
		const $pop = $(`
<div class="inv-popover" style="top:${rect.bottom + window.scrollY + 4}px;left:${rect.left + window.scrollX}px;">
  <div style="font-weight:600;margin-bottom:6px;">${frappe.utils.escape_html(row.item_code)}</div>
  <div class="inv-popover-body">Cargando...</div>
</div>`);
		$("body").append($pop);

		frappe.call({
			method: "facex_multi.api.stock.get_item_stock_summary",
			args: { item_code: row.item_code, company: this.defaults.company },
			callback: (r) => {
				const rows = r.message || [];
				const $b = $pop.find(".inv-popover-body");
				if (!rows.length) {
					$b.html(`<div style="color:#adb5bd;">Sin existencia registrada.</div>`);
					return;
				}
				const cc = this._can_costs;
				$b.html(`
<table style="width:100%;font-size:12px;">
  <tr><th style="text-align:left;">Almacén</th><th style="text-align:right;">Cant.</th>${cc ? `<th style="text-align:right;">Costo</th>` : ""}</tr>
  ${rows.map(w => `<tr>
    <td>${frappe.utils.escape_html(w.warehouse)}</td>
    <td style="text-align:right;">${frappe.format(w.actual_qty, { fieldtype: "Float" })}</td>
    ${cc ? `<td style="text-align:right;">${frappe.format(w.valuation_rate, { fieldtype: "Currency" })}</td>` : ""}
  </tr>`).join("")}
</table>`);
			},
		});
	}

	_movement_save(opts = {}) {
		if (this._saving) return;
		// Entero/Fracción: resumen de fracciones antes de grabar.
		if (!opts.fraccion_ok && facex_multi.fraccion.summary(this._frac_cfg(), this.entry_rows)) {
			facex_multi.fraccion.confirm_summary(this._frac_cfg(), this.entry_rows, "Grabar el movimiento", () => this._movement_save({ fraccion_ok: true }));
			return;
		}

		const cfg = this._movement_cfg();
		const source_warehouse = cfg.fields.includes("source") ? this.$body.find("#inv-e-warehouse-source").val() : "";
		const target_warehouse = cfg.fields.includes("target") ? this.$body.find("#inv-e-warehouse-target").val() : "";
		const posting_date = this.$body.find("#inv-e-date").val();
		const remarks = this.$body.find("#inv-e-remarks").val();

		for (const f of cfg.fields) {
			const val = f === "source" ? source_warehouse : target_warehouse;
			if (!val) { frappe.show_alert({ message: `Seleccione el ${WAREHOUSE_FIELD_LABEL[f].toLowerCase()}.`, indicator: "orange" }); return; }
		}
		if (this.mode === "transfer" && source_warehouse === target_warehouse) {
			frappe.show_alert({ message: "El almacén origen y destino no pueden ser el mismo.", indicator: "orange" });
			return;
		}
		if (!this.entry_rows.length) { frappe.show_alert({ message: "Agregue al menos un producto.", indicator: "orange" }); return; }

		const sinLote = this.entry_rows.find((r) => r.has_batch_no && !(r.batch_no || "").trim());
		if (sinLote) {
			frappe.show_alert({ message: `El producto ${frappe.utils.escape_html(sinLote.item_code)} se gestiona por lote — indique el número de lote.`, indicator: "orange" });
			return;
		}
		const sinSerie = this.entry_rows.find((r) => r.has_serial_no && !(r.serial_no || "").trim());
		if (sinSerie) {
			frappe.show_alert({ message: `El producto ${frappe.utils.escape_html(sinSerie.item_code)} requiere número(s) de serie.`, indicator: "orange" });
			return;
		}

		if (this.mode === "in" && this.entry_rows.some((r) => r._has_estandar === false)) {
			frappe.show_alert({ message: "Hay productos sin Costo Estándar FacEx. Asígnelo en «Costos a Ítems».", indicator: "red" });
			return;
		}

		const wantSubmit = this._mov_wants_submit();
		const payload = {
			company: this.defaults.company,
			source_warehouse,
			target_warehouse,
			posting_date,
			remarks,
			submit: wantSubmit ? 1 : 0,
			cost_basis: this.$body.find("#inv-e-cost-basis").val() || undefined,
			items: this.entry_rows.map((r) => ({
				item_code: r.item_code,
				qty: r.qty,
				uom: r.uom,
				batch_no: r.batch_no,
				serial_no: r.serial_no,
				rate: this._can_costs ? r.rate : undefined,
				expense_account: r.expense_account,
			})),
		};
		const client_token = this._client_token;
		const target_desc = this.mode === "transfer"
			? `de <strong>${frappe.utils.escape_html(source_warehouse)}</strong> a <strong>${frappe.utils.escape_html(target_warehouse)}</strong>`
			: `en <strong>${frappe.utils.escape_html(source_warehouse || target_warehouse)}</strong>`;

		const editing = !!this._draft_name;
		const confirmMsg = editing
			? `¿Guardar los cambios del borrador <strong>${frappe.utils.escape_html(this._draft_name)}</strong>?`
			: wantSubmit
				? `¿Confirmar la ${cfg.label.toLowerCase()} de <strong>${this.entry_rows.length}</strong> producto(s) ${target_desc}?`
				: `¿Grabar el borrador de la ${cfg.label.toLowerCase()} de <strong>${this.entry_rows.length}</strong> producto(s) ${target_desc}?`;

		frappe.confirm(
			confirmMsg,
			() => {
				if (this._saving) return; // guarda extra por si el diálogo se disparó dos veces
				this._saving = true;
				this.$body.find("#inv-e-save").prop("disabled", true);

				frappe.call({
					method: editing ? "facex_multi.api.stock.update_stock_movement_draft" : cfg.api_create,
					args: editing
						? { name: this._draft_name, payload: JSON.stringify(payload) }
						: { payload: JSON.stringify(payload), client_token },
					freeze: true,
					freeze_message: `Registrando ${cfg.label.toLowerCase()}…`,
					callback: (r) => {
						this._saving = false;
						if (!r.message) { this.$body.find("#inv-e-save").prop("disabled", false); return; }
						// Recargar el documento recién creado desde el servidor — misma fuente
						// de datos que al reabrirlo desde Movimientos (costo real, cuenta, etc).
						frappe.call({
							method: "facex_multi.api.stock.get_stock_entry_detail",
							args: { name: r.message.name },
							callback: (r2) => {
								if (r2.message) this._render_movement_result(r2.message);
							},
						});
					},
					error: () => {
						this._saving = false;
						this.$body.find("#inv-e-save").prop("disabled", false);
					},
				});
			}
		);
	}

	// ──────────────────────────────────────────────
	// Documento guardado: Cancelar / Duplicar / Imprimir / Nuevo / Salir
	// ──────────────────────────────────────────────

	_render_movement_result(doc) {
		this.mode = doc.mode || this.mode;
		const cfg = this._movement_cfg();
		this._result_doc = doc;
		const is_cancelled = cint(doc.docstatus) === 2;
		const is_draft = cint(doc.docstatus) === 0;
		this._result_cancelled = is_cancelled;
		const gate = this._mov_gate(this.mode);
		const headColor = is_cancelled ? "#e03e2d" : (is_draft ? "#6c757d" : "#28a745");
		const headTag = is_cancelled ? " (Anulado)" : (is_draft ? " (Borrador)" : "");

		this.$body.html(`
<div id="inv-result-app" style="max-width:900px;margin:0 auto;padding:16px 8px;">

  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:24px;margin-bottom:16px;text-align:center;">
    <div style="font-size:13px;color:#6c757d;text-transform:uppercase;letter-spacing:.4px;">${cfg.label} de Inventario</div>
    <div id="inv-r-name" style="font-size:22px;font-weight:700;color:${headColor};margin:6px 0;">${frappe.utils.escape_html(doc.name)}${headTag}</div>
    <div style="font-size:12.5px;color:#6c757d;">${frappe.utils.escape_html(this._movement_warehouse_display(doc))} · ${frappe.utils.escape_html(doc.posting_date || "")}</div>
  </div>

  ${doc.creation ? this._movement_audit_html(doc) : ""}

  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;margin-bottom:16px;overflow-x:auto;">
    <table class="inv-table" style="width:100%;">
      <thead>
        <tr>
          <th>Producto</th>
          <th style="width:100px;">Cantidad</th>
          ${this._show_uom() ? `<th style="width:80px;">UdM</th>` : ""}
          <th style="width:140px;">Lote</th>
          <th style="width:200px;">N° de Serie</th>
          ${cfg.show_account ? `<th style="width:180px;">Cuenta Contable</th>` : ""}
          ${cfg.show_cost ? `<th style="width:110px;">Costo Unit.</th>` : ""}
          ${cfg.show_total ? `<th style="width:120px;">Total</th>` : ""}
        </tr>
      </thead>
      <tbody>
        ${doc.items.map(r => `<tr>
          <td><strong>${frappe.utils.escape_html(r.item_code)}</strong><br><span style="color:#6c757d;">${frappe.utils.escape_html(r.item_name || "")}</span></td>
          <td>${frappe.utils.escape_html(String(r.qty))}</td>
          ${this._show_uom() ? `<td>${frappe.utils.escape_html(r.uom || "")}</td>` : ""}
          <td>${r.batch_no ? frappe.utils.escape_html(r.batch_no) : `<span style="color:#adb5bd;">—</span>`}</td>
          <td>${r.serial_no ? frappe.utils.escape_html(r.serial_no).replace(/\n/g, "<br>") : `<span style="color:#adb5bd;">—</span>`}</td>
          ${cfg.show_account ? `<td>${frappe.utils.escape_html(r.expense_account || "")}</td>` : ""}
          ${cfg.show_cost ? `<td>${frappe.format(flt(r.rate), { fieldtype: "Currency" })}</td>` : ""}
          ${cfg.show_total ? `<td>${frappe.format(flt(r.qty) * (flt(r.conversion_factor) || 1) * flt(r.rate), { fieldtype: "Currency" })}</td>` : ""}
        </tr>`).join("")}
      </tbody>
      ${cfg.show_total ? `
      <tfoot>
        <tr>
          <td colspan="${(this._show_uom() ? 5 : 4) + (cfg.show_account ? 1 : 0) + (cfg.show_cost ? 1 : 0)}" style="text-align:right;font-weight:600;color:#495057;border-top:2px solid #dee2e6;">Total General</td>
          <td style="font-weight:700;color:#333;border-top:2px solid #dee2e6;">${frappe.format(doc.items.reduce((sum, r) => sum + flt(r.qty) * (flt(r.conversion_factor) || 1) * flt(r.rate), 0), { fieldtype: "Currency" })}</td>
        </tr>
      </tfoot>` : ""}
    </table>
  </div>

  <div style="display:flex;justify-content:center;gap:10px;flex-wrap:wrap;">
    ${is_draft ? `
      ${gate.can_submit ? `<button type="button" id="inv-r-validar" class="inv-btn inv-btn-primary">Validar y Confirmar</button>` : ""}
      ${gate.can_draft ? `<button type="button" id="inv-r-editar" class="inv-btn inv-btn-secondary">Editar</button>` : ""}
      ${gate.can_draft ? `<button type="button" id="inv-r-eliminar" class="inv-btn inv-btn-danger">Eliminar borrador</button>` : ""}
    ` : `
      <button type="button" id="inv-r-cancelar" class="inv-btn inv-btn-danger" ${is_cancelled ? "disabled" : ""}>Cancelar</button>
    `}
    <button type="button" id="inv-r-duplicar" class="inv-btn inv-btn-secondary">Duplicar</button>
    <button type="button" id="inv-r-imprimir" class="inv-btn inv-btn-secondary">Imprimir</button>
    <button type="button" id="inv-r-nuevo" class="inv-btn ${is_draft ? "inv-btn-secondary" : "inv-btn-primary"}">Nuevo</button>
    <button type="button" id="inv-r-volver" class="inv-btn inv-btn-secondary">Movimientos</button>
    <button type="button" id="inv-r-salir" class="inv-btn inv-btn-secondary">Salir</button>
  </div>

</div>

<style>${INV_STYLES}</style>
		`);

		this._bind_movement_result_events();
	}

	_movement_warehouse_display(doc) {
		if (this.mode === "transfer") return `${doc.source_warehouse || ""} → ${doc.target_warehouse || ""}`;
		return doc.source_warehouse || doc.target_warehouse || "";
	}

	_bind_movement_result_events() {
		this.$body.off();
		$(document).off(".facexInv");
		const doc = this._result_doc;

		this.$body.on("click", "#inv-r-cancelar", () => this._movement_cancel());
		this.$body.on("click", "#inv-r-validar", () => this._movement_validate());
		this.$body.on("click", "#inv-r-editar", () => this._open_movement(this.mode, {
			draft_name: doc.name,
			source_warehouse: doc.source_warehouse,
			target_warehouse: doc.target_warehouse,
			remarks: doc.remarks,
			items: doc.items,
		}));
		this.$body.on("click", "#inv-r-eliminar", () => this._movement_delete_draft());
		this.$body.on("click", "#inv-r-duplicar", () => this._open_movement(this.mode, {
			source_warehouse: doc.source_warehouse,
			target_warehouse: doc.target_warehouse,
			remarks: doc.remarks,
			items: doc.items,
		}));
		this.$body.on("click", "#inv-r-imprimir", () => frappe.utils.print(
			"Stock Entry", doc.name,
			doc.print_format || "Movimiento de Inventario FacEx",
			doc.letter_head || (this.defaults || {}).letter_head || "",
		));
		this.$body.on("click", "#inv-r-nuevo", () => this._open_movement(this.mode));
		this.$body.on("click", "#inv-r-volver", () => {
			this._open_movement(this.mode);
			this._switch_movement_tab("movs");
		});
		this.$body.on("click", "#inv-r-salir", () => this._render_shell());
	}

	_movement_cancel() {
		if (this._result_cancelled) return;
		const doc = this._result_doc;

		frappe.confirm(
			`¿Anular el movimiento <strong>${frappe.utils.escape_html(doc.name)}</strong>? Esto revierte el stock afectado.`,
			() => {
				frappe.call({
					method: "facex_multi.api.stock.cancel_stock_entry",
					args: { name: doc.name },
					freeze: true,
					freeze_message: "Anulando…",
					callback: (r) => {
						if (!r.message) return;
						this._result_cancelled = true;
						this.$body.find("#inv-r-name").css("color", "#e03e2d").text(doc.name + " (Anulado)");
						this.$body.find("#inv-r-cancelar").prop("disabled", true);
						frappe.show_alert({ message: "Movimiento anulado.", indicator: "orange" });
					},
				});
			}
		);
	}

	_movement_validate() {
		const doc = this._result_doc;
		frappe.confirm(
			`¿Validar y confirmar el movimiento <strong>${frappe.utils.escape_html(doc.name)}</strong>? Afectará el stock.`,
			() => {
				frappe.call({
					method: "facex_multi.api.stock.submit_stock_movement",
					args: { name: doc.name },
					freeze: true,
					freeze_message: "Validando…",
					callback: (r) => {
						if (!r.message) return;
						frappe.call({
							method: "facex_multi.api.stock.get_stock_entry_detail",
							args: { name: doc.name },
							callback: (r2) => { if (r2.message) this._render_movement_result(r2.message); },
						});
					},
				});
			}
		);
	}

	_movement_delete_draft() {
		const doc = this._result_doc;
		frappe.confirm(
			`¿Eliminar el borrador <strong>${frappe.utils.escape_html(doc.name)}</strong>?`,
			() => {
				frappe.call({
					method: "facex_multi.api.stock.delete_stock_movement_draft",
					args: { name: doc.name },
					freeze: true,
					freeze_message: "Eliminando…",
					callback: (r) => {
						if (!r.message) return;
						frappe.show_alert({ message: "Borrador eliminado.", indicator: "orange" });
						this._open_movement(this.mode);
					},
				});
			}
		);
	}

	// ──────────────────────────────────────────────
	// Filtro de Establecimiento (compartido entre Kardex / Existencias / Trazabilidad)
	// ──────────────────────────────────────────────

	// Solo se muestra si la compañía tiene más de un establecimiento — si solo
	// tiene uno, no hay nada que elegir y se omite el filtro por completo.
	_sucursal_filter_html(selectId) {
		const est = this.defaults.establishments || [];
		if (est.length <= 1) return "";
		return `
<div>
  <label class="inv-label">Establecimiento</label>
  <select id="${selectId}" class="inv-select">
    <option value="">Todas</option>
    ${est.map(e => `<option value="${frappe.utils.escape_html(e.id)}">${frappe.utils.escape_html(e.nombre)}</option>`).join("")}
    <option value="__unassigned__">Sin asignar</option>
  </select>
</div>`;
	}

	// "" (Todas) -> no se envía el filtro. "__unassigned__" -> se traduce a
	// cadena vacía para que el backend filtre por almacenes sin sucursal asignada.
	_establecimiento_param(selectId) {
		const val = this.$body.find(`#${selectId}`).val();
		if (!val) return undefined;
		return val === "__unassigned__" ? "" : val;
	}

	// Desplegable de selección múltiple genérico (casillas + búsqueda, con
	// encabezados de grupo opcionales). items: [{value, label, group}].
	// Los eventos viven en $page_root (ver _bind_gms), así que valen en cualquier
	// informe sin volver a enlazarlos. Vacío = todos.
	_ms_html(id, label, items, allLabel) {
		const esc = frappe.utils.escape_html;
		const grouped = {};
		const order = [];
		items.forEach((it) => {
			const g = it.group || "";
			if (!(g in grouped)) { grouped[g] = []; order.push(g); }
			grouped[g].push(it);
		});
		order.sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)));
		const row = (it, pad) => `<label class="inv-ms-row inv-gms-item" data-q="${esc((it.label + " " + (it.group || "")).toLowerCase())}" style="padding-left:${pad}px;"><input type="checkbox" class="inv-gms-chk" value="${esc(it.value)}" data-label="${esc(it.label)}"> ${esc(it.label)}</label>`;
		const body = order.map((g) => g === ""
			? grouped[g].map((it) => row(it, 10)).join("")
			: `<div class="inv-gms-group" data-q="${esc(g.toLowerCase())}">
  <label class="inv-ms-row" style="font-weight:600;"><input type="checkbox" class="inv-gms-grp"> ${esc(g)}</label>
  ${grouped[g].map((it) => row(it, 24)).join("")}
</div>`).join("");
		return `
<div class="inv-gms" id="${id}" data-all="${esc(allLabel)}" style="position:relative;">
  <label class="inv-label">${esc(label)}</label>
  <button type="button" class="inv-select inv-ms-btn inv-gms-btn">${esc(allLabel)} ▾</button>
  <div class="inv-ms-panel inv-gms-panel" style="min-width:280px;">
    <input type="text" class="inv-select inv-gms-q" placeholder="Buscar..." autocomplete="off" style="width:calc(100% - 16px);margin:2px 8px 6px;">
    <label class="inv-ms-row" style="font-weight:600;"><input type="checkbox" class="inv-gms-all" checked> Todos</label>
    ${body}
  </div>
</div>`;
	}

	_wh_ms_html(id, label = "Almacén") {
		const parent = {};
		(this.defaults.warehouses_meta || []).forEach((m) => { parent[m.name] = m.parent_warehouse || ""; });
		return this._ms_html(id, label, (this.defaults.warehouses || []).map((w) => ({ value: w, label: w, group: parent[w] || "" })), "Todos los almacenes");
	}

	// Valores marcados ([] = todos).
	_ms_values(id) {
		return this.$body.find(`#${id} .inv-gms-chk:checked`).map((i, el) => el.value).get();
	}

	_ms_set(id, values) {
		const set = new Set(values || []);
		const $r = this.$body.find(`#${id}`);
		$r.find(".inv-gms-chk").each((i, el) => { el.checked = set.has(el.value); });
		this._gms_refresh($r);
	}

	_gms_refresh($r) {
		const $c = $r.find(".inv-gms-chk");
		const on = $c.filter(":checked");
		$r.find(".inv-gms-all").prop("checked", !on.length);
		$r.find(".inv-gms-group").each((i, g) => {
			const $cc = $(g).find(".inv-gms-chk");
			const n = $cc.filter(":checked").length;
			$(g).find(".inv-gms-grp").prop("checked", $cc.length > 0 && n === $cc.length).prop("indeterminate", n > 0 && n < $cc.length);
		});
		const all = $r.data("all");
		$r.find(".inv-gms-btn").text((!on.length ? all : (on.length === 1 ? on.first().data("label") : `${on.length} seleccionados`)) + " ▾");
	}

	_bind_gms() {
		const $root = this.$page_root;
		$root.on("click", ".inv-gms-btn", (e) => {
			e.stopPropagation();
			const $p = $(e.currentTarget).siblings(".inv-gms-panel");
			$root.find(".inv-gms-panel").not($p).hide();
			$p.toggle();
		});
		$root.on("click", ".inv-gms-panel", (e) => e.stopPropagation());
		$(document).off("click.invGms").on("click.invGms", () => $root.find(".inv-gms-panel").hide());
		const changed = ($r) => { this._gms_refresh($r); $r.trigger("gms-change"); };
		$root.on("change", ".inv-gms-all", (e) => {
			const $r = $(e.target).closest(".inv-gms");
			if (e.target.checked) $r.find(".inv-gms-chk, .inv-gms-grp").prop("checked", false); else e.target.checked = true;
			changed($r);
		});
		$root.on("change", ".inv-gms-chk", (e) => changed($(e.target).closest(".inv-gms")));
		$root.on("change", ".inv-gms-grp", (e) => {
			$(e.target).closest(".inv-gms-group").find(".inv-gms-item:visible .inv-gms-chk").prop("checked", e.target.checked);
			changed($(e.target).closest(".inv-gms"));
		});
		$root.on("input", ".inv-gms-q", (e) => {
			const q = e.target.value.trim().toLowerCase();
			const $r = $(e.target).closest(".inv-gms");
			$r.find(".inv-gms-item").each((i, el) => { $(el).toggle(!q || String($(el).data("q")).includes(q)); });
			$r.find(".inv-gms-group").each((i, g) => { $(g).toggle(!q || $(g).find(".inv-gms-item:visible").length > 0); });
		});
	}

	// Filtro "Usuario Creador" (selección múltiple) — misma fuente
	// (this.defaults.report_users) reutilizada en todos los reportes de
	// inventario que la soportan. Con alcance «Solo lo creado por mí» no se
	// dibuja: el backend fija sus propios documentos (_scoped_owner_condition).
	_owner_filter_html(selectId, dominio = "inventario") {
		const p = this.defaults.permissions || {};
		if (p[`alcance_${dominio}`] === "Solo lo creado por mí") return "";
		const users = this.defaults.report_users || [];
		return this._ms_html(selectId, "Usuario Creador", users.map((u) => ({ value: u.name, label: u.full_name || u.name })), "Todos los usuarios");
	}

	// Devuelve un array (posiblemente vacío) de usuarios seleccionados.
	_owner_param(selectId) {
		return this._ms_values(selectId);
	}

	// Panel de filtros colapsable, reutilizado en Kardex / Existencias / Trazabilidad.
	// Los campos van en `_filter_panel_html(gridHtml, refreshBtnHtml)`.
	_filter_panel_html(gridHtml, actionsHtml) {
		return `
<div class="inv-filter-panel">
  <div class="inv-filter-header" data-toggle-filters="1">
    <span class="inv-filter-title">Filtros</span>
    <span class="inv-filter-chevron">&#9662;</span>
  </div>
  <div class="inv-filter-body">
    <div class="inv-filter-grid">${gridHtml}</div>
    <div class="inv-filter-actions">${actionsHtml}</div>
  </div>
</div>`;
	}

	_bind_filter_toggle() {
		this.$body.on("click", "[data-toggle-filters]", (e) => {
			const $panel = $(e.currentTarget).closest(".inv-filter-panel");
			$panel.find(".inv-filter-body").slideToggle(150);
			$panel.toggleClass("inv-filter-collapsed");
		});
		// «Descripción (contiene)»: Enter consulta (botón Filtrar/Buscar del reporte).
		this.$body.on("keydown", ".inv-desc-filter", (e) => {
			if (e.key !== "Enter") return;
			e.preventDefault();
			this.$body.find("#inv-k-refresh, #inv-x-refresh, #inv-t-refresh, #inv-kp-refresh, #inv-val-refresh, #inv-ven-refresh, #inv-abc-refresh, #inv-ep-refresh, #inv-rt-refresh").first().trigger("click");
		});
	}

	// Filtro «Descripción (contiene)» de los reportes: LIKE sobre nombre,
	// descripción y código del artículo (lo aplica el servidor).
	_desc_filter_html(id) {
		return `<div><label class="inv-label">Descripción (contiene)</label><input type="text" id="${id}" class="inv-select inv-desc-filter" placeholder="p. ej. kuromi" autocomplete="off"></div>`;
	}

	_desc_val(id) {
		return (this.$body.find(`#${id}`).val() || "").trim() || undefined;
	}

	// ──────────────────────────────────────────────
	// Reporte: Kardex de Movimientos
	// ──────────────────────────────────────────────

	_open_kardex() {
		this._render_kardex();
	}

	_render_kardex() {
		const d = this.defaults;
		const warehouses = d.warehouses || [];
		const cc = this._can_costs;
		const NCOLS = cc ? 13 : 10;
		this.$body.html(`
<div id="inv-report-app" style="max-width:1500px;margin:0 auto;padding:16px 8px;">

  <div style="display:flex;align-items:center;gap:10px;margin-bottom:16px;">
    <button type="button" id="inv-back" class="inv-btn inv-btn-secondary">&larr; Volver</button>
    <div style="font-size:16px;font-weight:600;color:#333;">Kardex de Movimientos</div>
    <div style="font-size:12.5px;color:#6c757d;">${frappe.utils.escape_html(d.company)} · incluye todo documento que afecte el stock (no solo los creados aquí)</div>
  </div>

  ${this._filter_panel_html(`
    <div><label class="inv-label">Desde</label><input type="date" id="inv-k-from" class="inv-select" value="${frappe.datetime.month_start()}"></div>
    <div><label class="inv-label">Hasta</label><input type="date" id="inv-k-to" class="inv-select" value="${frappe.datetime.month_end()}"></div>
    ${this._ms_html("inv-k-type", "Tipo", [], "Todos los tipos")}
    ${cc ? `<div style="display:flex;align-items:flex-end;"><label class="inv-ms-row" style="padding:7px 0;font-weight:600;cursor:pointer;"><input type="checkbox" id="inv-k-vals"> Mostrar Valores QTZ</label></div>` : ""}
    <div style="display:flex;align-items:flex-end;"><label class="inv-ms-row" style="padding:7px 0;font-weight:600;cursor:pointer;"><input type="checkbox" id="inv-k-kpi"> Mostrar KPI y gráfica</label></div>
    ${this._wh_ms_html("inv-k-warehouse")}
    ${this._sucursal_filter_html("inv-k-establecimiento")}
    ${this._owner_filter_html("inv-k-owner")}
    <div style="position:relative;">
      <label class="inv-label">Producto</label>
      <input type="text" id="inv-k-item" class="inv-select" placeholder="Código o nombre..." autocomplete="off">
      <div id="inv-k-item-results" class="inv-autocomplete"></div>
      <input type="hidden" id="inv-k-item-code">
    </div>
    ${this._desc_filter_html("inv-k-desc")}
  `, `<button type="button" id="inv-k-refresh" class="inv-btn inv-btn-primary">Filtrar</button>`)}

  <div id="inv-k-summary" style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:16px;"></div>

  ${cc ? `
  <div class="inv-chart-card" id="inv-k-chart-card" style="display:none;">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
      <div class="inv-chart-title">Valor del inventario en el tiempo</div>
      <button type="button" class="inv-chart-expand inv-btn inv-btn-secondary" style="padding:2px 10px;font-size:12px;">⤢ Ampliar</button>
    </div>
    <div id="inv-k-chart"></div>
  </div>` : ""}

  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;overflow-x:auto;">
    <table class="inv-table inv-k-compact" style="width:100%;" id="inv-k-table"></table>
    <div id="inv-k-pager" style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:10px;font-size:12.5px;color:#6c757d;"></div>
  </div>

</div>
<style>${INV_STYLES}</style>
		`);
		this._k_rows = [];
		this._k_tipos_key = null;
		this._k_expanded = new Set();   // todo comprimido al abrir; el usuario despliega bajo demanda
		this._k_cf = {};
		this._k_page = 0;
		this._k_sort = { by: null, dir: "asc" };
		this._paint_kardex();
		this._bind_kardex_events();
		this._load_kardex();
	}

	_bind_kardex_events() {
		this.$body.off();
		$(document).off(".facexInv");
		const $body = this.$body;
		this._bind_filter_toggle();

		$body.on("click", "#inv-back", () => this._render_shell());
		$body.on("click", "#inv-k-refresh", () => this._load_kardex());
		let _cf_t = null;
		$body.on("input", ".inv-k-cf", (e) => {
			this._k_cf = this._k_cf || {};
			this._k_cf[$(e.target).data("k")] = e.target.value;
			this._k_page = 0;
			clearTimeout(_cf_t);
			_cf_t = setTimeout(() => this._paint_kardex(), 200);
		});
		$body.on("click", "#inv-k-table th[data-sortk]", (e) => {
			const k = $(e.currentTarget).data("sortk");
			const s = this._k_sort || (this._k_sort = { by: null, dir: "asc" });
			if (s.by === k) s.dir = s.dir === "asc" ? "desc" : "asc"; else { s.by = k; s.dir = "asc"; }
			this._k_sig = null;
			this._paint_kardex();
		});
		$body.on("click", ".inv-k-tog", (e) => {
			const k = String($(e.currentTarget).data("ck"));
			const set = this._k_expanded || (this._k_expanded = new Set());
			if (set.has(k)) set.delete(k); else set.add(k);
			this._paint_kardex();
		});
		$body.on("click", ".inv-k-allgrp", (e) => {
			e.preventDefault();
			const set = this._k_expanded = new Set();
			if ($(e.currentTarget).data("a") === "open") {
				(this._k_groups || []).forEach((g) => { set.add(`wh:${g.warehouse}`); set.add(`item:${g.group_key}`); });
			}
			this._k_page = 0;
			this._paint_kardex();
		});
		$body.on("click", ".inv-k-pg", (e) => { this._k_page += cint($(e.currentTarget).data("d")); this._paint_kardex(); });
		// Cualquier cambio de los filtros vuelve a consultar solo.
		let _k_auto = null;
		const kauto = () => { clearTimeout(_k_auto); _k_auto = setTimeout(() => this._load_kardex(), 350); };
		$body.on("change", "#inv-k-from, #inv-k-to, #inv-k-establecimiento", kauto);
		$body.on("change", "#inv-k-vals", () => this._paint_kardex());
		$body.on("change", "#inv-k-kpi", () => this._kardex_refresh_values());
		this.$page_root.off("gms-change.invK").on("gms-change.invK", "#inv-k-warehouse, #inv-k-owner, #inv-k-type", kauto);
		$body.on("click", "#inv-k-item-results div[data-code]", () => setTimeout(kauto, 0));
		this._bind_chart_expand();

		let _item_timer = null;
		$body.on("input", "#inv-k-item", (e) => {
			clearTimeout(_item_timer);
			const val = e.target.value.trim();
			if (!val) { $body.find("#inv-k-item-code").val(""); $body.find("#inv-k-item-results").hide(); return; }
			if (val.length < 2) { $body.find("#inv-k-item-results").hide(); return; }
			_item_timer = setTimeout(() => {
				frappe.call({
					method: "facex_multi.api.stock.search_items_for_stock",
					args: { txt: val, company: this.defaults.company },
					callback: (r) => {
						const items = r.message || [];
						const $res = $body.find("#inv-k-item-results");
						if (!items.length) { $res.html(`<div style="color:#adb5bd;">Sin resultados</div>`).show(); return; }
						$res.html(items.map((it) => `<div data-code="${frappe.utils.escape_html(it.item_code)}" data-label="${frappe.utils.escape_html(it.item_code)} — ${frappe.utils.escape_html(it.item_name || "")}"><strong>${frappe.utils.escape_html(it.item_code)}</strong> — ${frappe.utils.escape_html(it.item_name || "")}</div>`).join("")).show();
					},
				});
			}, 300);
		});
		$body.on("click", "#inv-k-item-results div", (e) => {
			const $d = $(e.currentTarget);
			$body.find("#inv-k-item").val($d.data("label"));
			$body.find("#inv-k-item-code").val($d.data("code"));
			$body.find("#inv-k-item-results").hide();
		});
		$(document).on("click.facexInv", (e) => {
			if (!$(e.target).closest("#inv-k-item, #inv-k-item-results").length) $body.find("#inv-k-item-results").hide();
		});

		$body.on("click", ".inv-kardex-row", (e) => {
			this._show_voucher_popup($(e.currentTarget).data("vtype"), $(e.currentTarget).data("vname"));
		});
	}

	// Columnas del detalle del Kardex. Producto y Almacén van en los encabezados
	// de grupo; los valores en dinero solo con «Mostrar Valores QTZ» y permiso.
	// «Bodega Central (BC-CEN) - NEKO» -> «BC-CEN» (si no hay paréntesis, quita el sufijo « - EMPRESA»).
	_wh_code(name) {
		if (!name) return "";
		const m = String(name).match(/\(([^)]+)\)/);
		return m ? m[1] : String(name).replace(/\s+-\s+[^-]+$/, "");
	}

	// KPIs (saldos y E/S) y gráfica: casilla propia. Los montos en dinero y la
	// gráfica además exigen permiso de costos.
	_kardex_show_kpi() {
		return this.$body.find("#inv-k-kpi").is(":checked");
	}

	_kardex_show_values() {
		return !!this._can_costs && this.$body.find("#inv-k-vals").is(":checked");
	}

	_kardex_cols() {
		const esc = frappe.utils.escape_html;
		const qty = (v) => (v ? String(Math.round(flt(v) * 1000) / 1000) : "");
		const q3 = (v) => String(Math.round(flt(v) * 1000) / 1000);
		const money = (v) => (v === null || v === undefined) ? "—" : frappe.format(v, { fieldtype: "Currency" });
		const cols = [
			{ k: "voucher_no", label: "Documento", text: (r) => r.voucher_no, html: (r) => `<strong>${esc(r.voucher_no)}</strong>` },
			{ k: "posting_date", label: "Fecha", w: 90, text: (r) => r.posting_date || "" },
			{ k: "movement_type_label", label: "Tipo", w: 150, text: (r) => r.movement_type_label,
				html: (r) => `<span style="color:${r.is_transfer ? "#5e64ff" : (r.qty_in && !r.qty_out ? "#28a745" : "#e03e2d")};font-weight:600;${r.is_cancelled ? "text-decoration:line-through;" : ""}">${esc(r.movement_type_label)}</span>` },
			{ k: "opening_qty", label: "Saldo Inicial", w: 95, num: true, none: true, text: () => "", html: () => "" },
			{ k: "qty_in", label: "Cant. Ingreso", w: 95, num: true, text: (r) => qty(r.qty_in), html: (r) => r.qty_in ? `<span style="color:#28a745;font-weight:600;">${esc(qty(r.qty_in))}</span>` : "" },
			{ k: "qty_out", label: "Cant. Salida", w: 95, num: true, text: (r) => qty(r.qty_out), html: (r) => r.qty_out ? `<span style="color:#e03e2d;font-weight:600;">${esc(qty(r.qty_out))}</span>` : "" },
			{ k: "balance_qty", label: "Acum. Cant.", w: 95, num: true, text: (r) => q3(r.balance_qty), html: (r) => `<strong>${esc(q3(r.balance_qty))}</strong>` },
			{ k: "counterpart", label: "Contraparte", text: (r) => `${r.counterpart || ""} ${this._wh_code(r.counterpart)}`,
				html: (r) => r.counterpart ? `<span style="color:#6c757d;">${r.qty_in ? "desde" : "hacia"}</span> <span title="${esc(r.counterpart)}">${esc(this._wh_code(r.counterpart))}</span>` : "" },
		];
		if (this._kardex_show_values()) {
			cols.push(
				{ k: "opening_value", label: "Saldo Inicial Q", w: 105, num: true, none: true, text: () => "", html: () => "" },
				{ k: "valuation_rate", label: "Costo", w: 90, num: true, text: (r) => String(r.valuation_rate ?? ""), html: (r) => money(r.valuation_rate) },
				{ k: "value_moved", label: "Valor", w: 100, num: true, text: (r) => String(r.value_moved ?? ""), html: (r) => money(r.value_moved) },
				{ k: "balance_value", label: "Acum. Saldo", w: 110, num: true, text: (r) => String(r.balance_value ?? ""), html: (r) => `<strong>${money(r.balance_value)}</strong>` },
			);
		}
		return cols;
	}

	// El filtro Tipo ofrece solo los que existen en los datos; se reconstruye
	// únicamente si cambió el conjunto (así no se cierra mientras el usuario marca).
	_kardex_set_tipos(tipos) {
		const key = tipos.join("|");
		if (key === this._k_tipos_key) return;
		this._k_tipos_key = key;
		const sel = this._ms_values("inv-k-type").filter((t) => tipos.includes(t));
		const items = tipos.map((t) => ({ value: t, label: t }));
		this.$body.find("#inv-k-type").replaceWith(this._ms_html("inv-k-type", "Tipo", items, "Todos los tipos"));
		if (sel.length) this._ms_set("inv-k-type", sel);
	}

	_kardex_summary_html(sm) {
		if (!sm) return "";
		if (!this._kardex_show_kpi()) return "";
		const sv = !!this._can_costs;
		if (!sv && !sm.has_item) return "";
		const money = (v) => frappe.format(v, { fieldtype: "Currency" });
		const num = (v) => (v === null || v === undefined) ? "—" : String(Math.round(flt(v) * 1000) / 1000);
		const card = (title, val, qtyv, color) => `
<div style="flex:1 1 170px;background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:8px 14px;border-top:3px solid ${color};">
  <div style="font-size:11px;color:#6c757d;text-transform:uppercase;letter-spacing:.4px;">${title}</div>
  ${sv ? `<div style="font-size:17px;font-weight:700;color:#333;">${money(val)}</div>` : ""}
  ${sm.has_item ? `<div style="font-size:12px;color:#6c757d;">${num(qtyv)} unidades</div>` : ""}
</div>`;
		return card("Saldo inicial", sm.opening_value, sm.opening_qty, "#6c757d")
			+ card("Entradas", sm.in_value, sm.in_qty, "#28a745")
			+ card("Salidas", sm.out_value, sm.out_qty, "#e03e2d")
			+ card("Saldo final", sm.closing_value, sm.closing_qty, "#5e64ff")
			+ (sm.has_item ? "" : `<div style="flex:1 1 100%;font-size:11.5px;color:#6c757d;">Los saldos son por almacén y producto (según el filtro de almacén). Elija un producto para ver también los totales en unidades.</div>`);
	}

	// Pop-up de solo lectura de cualquier documento del Kardex; «Abrir en FacEx»
	// lo carga completo (Movimiento de inventario / Factura en FacEx; el resto en
	// su pantalla estándar, pestaña nueva).
	_show_voucher_popup(voucher_type, voucher_no) {
		frappe.call({
			method: "facex_multi.api.stock_reports.get_voucher_preview",
			args: { voucher_type, voucher_no, company: this.defaults.company },
			freeze: true,
			callback: (r) => {
				const doc = r.message;
				if (!doc) return;
				const esc = frappe.utils.escape_html;
				const STATUS = { 0: ["Borrador", "#6c757d"], 1: ["Sometido", "#28a745"], 2: ["Anulado", "#e03e2d"] };
				const [label, color] = STATUS[cint(doc.docstatus)] || STATUS[0];
				const money = (v) => (v === null || v === undefined) ? "—" : frappe.format(flt(v), { fieldtype: "Currency" });
				const TIPOS = { "Stock Entry": "Movimiento de inventario", "Sales Invoice": "Factura de venta", "Delivery Note": "Nota de entrega", "Purchase Receipt": "Recepción de compra", "Purchase Invoice": "Factura de compra", "Stock Reconciliation": "Conciliación de inventario" };
				const in_facex = voucher_type === "Stock Entry" || voucher_type === "Sales Invoice";
				const d = new frappe.ui.Dialog({
					title: TIPOS[voucher_type] || voucher_type,
					size: "large",
					primary_action_label: in_facex ? "Abrir en FacEx" : "Abrir documento",
					primary_action: () => {
						d.hide();
						if (voucher_type === "Sales Invoice") {
							window.open(`/app/facex?invoice=${encodeURIComponent(voucher_no)}`, "_blank");
						} else if (voucher_type === "Stock Entry") {
							frappe.call({
								method: "facex_multi.api.stock.get_stock_entry_detail",
								args: { name: voucher_no },
								freeze: true,
								callback: (r2) => { if (r2.message) this._render_movement_result(r2.message); },
							});
						} else {
							window.open(`/app/${encodeURIComponent(frappe.router.slug(voucher_type))}/${encodeURIComponent(voucher_no)}`, "_blank");
						}
					},
					secondary_action_label: "Cerrar",
					secondary_action: () => d.hide(),
				});
				const rows = (doc.items || []).map((it) => `<tr>
  <td><strong>${esc(it.item_code)}</strong><br><span style="color:#6c757d;">${esc(it.item_name || "")}</span></td>
  <td>${esc(String(it.qty ?? ""))}${this._show_uom() ? " " + esc(it.uom || "") : ""}</td>
  <td>${esc(it.warehouse || "")}</td>
  ${doc.can_view_costs ? `<td>${money(it.rate)}</td>` : ""}
</tr>`).join("");
				d.$body.html(`
<div style="margin-bottom:10px;">
  <span style="font-size:16px;font-weight:700;">${esc(doc.name)}</span>
  <span style="color:${color};font-weight:600;margin-left:8px;">${label}</span>
  <div style="font-size:12.5px;color:#6c757d;">${esc(doc.posting_date)}${doc.party ? ` · ${esc(doc.party)}` : ""}</div>
</div>
${this._movement_audit_html(doc)}
<div style="margin-bottom:12px;">
  <div style="font-size:11.5px;color:#6c757d;text-transform:uppercase;letter-spacing:.4px;">Comentario</div>
  <div style="white-space:pre-wrap;">${doc.remarks ? esc(doc.remarks) : `<span style="color:#adb5bd;">Sin comentario</span>`}</div>
</div>
<table class="inv-table" style="width:100%;">
  <thead><tr><th>Producto</th><th style="width:120px;">Cantidad</th><th>Almacén</th>${doc.can_view_costs ? `<th style="width:110px;">${voucher_type === "Stock Entry" || voucher_type === "Stock Reconciliation" ? "Costo Unit." : "Precio"}</th>` : ""}</tr></thead>
  <tbody>${rows}</tbody>
</table>`);
				d.show();
			},
		});
	}

	// Inicio de operación (api/corte.py): con corte, los informes arrancan en esa
	// fecha y lo anterior es saldo inicial al día previo, sin documentos — igual
	// que la Trazabilidad. Ajusta «Desde» al período efectivo y deja el aviso.
	_inv_corte(m, from_sel) {
		const f = (d) => frappe.datetime.str_to_user(d);
		this.$body.find(".inv-corte-note").remove();
		if (!m || !m.corte_inventario) return;
		this._inv_corte_fecha = m.corte_inventario;
		const $from = from_sel ? this.$body.find(from_sel) : $();
		if ($from.length) {
			$from.attr("min", m.corte_inventario);
			if (m.from_date && (!$from.val() || $from.val() < m.from_date)) $from.val(m.from_date);
		}
		this.$body.prepend(`<div class="inv-corte-note" style="margin:0 0 10px;padding:8px 12px;border:1px solid #bde3ff;background:#eef6ff;border-radius:6px;font-size:12.5px;color:#1d3557;">
			<strong>Inicio de operación ${frappe.utils.escape_html(f(m.corte_inventario))}</strong> · lo anterior se muestra como saldo inicial al ${frappe.utils.escape_html(f(m.saldo_inicial_al))}, sin documentos.</div>`);
	}

	_load_kardex() {
		const $table = this.$body.find("#inv-k-table");
		$table.html(`<tr><td style="text-align:center;color:#adb5bd;padding:20px;">Cargando...</td></tr>`);
		const whs = this._ms_values("inv-k-warehouse");
		frappe.call({
			method: "facex_multi.api.stock_reports.get_kardex",
			args: {
				company: this.defaults.company,
				from_date: this.$body.find("#inv-k-from").val(),
				to_date: this.$body.find("#inv-k-to").val(),
				movement_types: this._ms_values("inv-k-type"),
				warehouse: whs,
				item_code: this.$body.find("#inv-k-item-code").val(),
				item_name: this._desc_val("inv-k-desc"),
				establecimiento: this._establecimiento_param("inv-k-establecimiento"),
				owners: this._owner_param("inv-k-owner"),
			},
			callback: (r) => {
				const m = r.message || {};
				this._inv_corte(m, "#inv-k-from");
				this._kardex_set_tipos(m.tipos || []);
				this._k_rows = m.rows || [];
				this._k_groups = m.groups || [];
				this._k_summary = m.summary;
				this._k_timeline = m.timeline || [];
				this._k_by_wh = whs.length !== 1;   // varias (o todas) las bodegas: primero por bodega
				this._k_truncated = !!m.truncated;
				this._k_page = 0;
				this._kardex_refresh_values();
				this._paint_kardex();
			},
		});
	}

	// KPIs y gráfica dependen de «Mostrar KPI y gráfica» (y del permiso de costos para montos/gráfica).
	_kardex_refresh_values() {
		const sv = !!this._can_costs && this._kardex_show_kpi();
		this.$body.find("#inv-k-summary").html(this._kardex_summary_html(this._k_summary));
		this.$body.find("#inv-k-chart-card").toggle(sv);
		if (sv) this._render_kardex_chart(this._k_timeline || []);
	}

	// Detalle agrupado: Almacén (si hay varios) > Producto > movimientos, con
	// saldo inicial al abrir el grupo y saldo final al cerrarlo.
	_kardex_entries() {
		const cols = this._kardex_cols();
		const cf = this._k_cf || {};
		const s = this._k_sort || {};
		const scol = cols.find((c) => c.k === s.by);
		const byKey = {};
		(this._k_rows || []).forEach((r) => { (byKey[r.group_key] = byKey[r.group_key] || []).push(r); });
		const entries = [];
		const open = this._k_expanded || (this._k_expanded = new Set());
		let lastWh = null;
		(this._k_groups || []).forEach((g) => {
			let rows = (byKey[g.group_key] || []).filter((r) => cols.every((c) => {
				const q = (cf[c.k] || "").trim().toLowerCase();
				return !q || String(c.text(r) ?? "").toLowerCase().includes(q);
			}));
			if (!rows.length) return;
			if (scol) {
				const dir = s.dir === "desc" ? -1 : 1;
				rows = [...rows].sort((a, b) => scol.num
					? (flt(a[scol.k]) - flt(b[scol.k])) * dir
					: String(scol.text(a) ?? "").toLowerCase().localeCompare(String(scol.text(b) ?? "").toLowerCase()) * dir);
			}
			if (this._k_by_wh && g.warehouse !== lastWh) {
				const mine = (this._k_groups || []).filter((x) => x.warehouse === g.warehouse);
				entries.push({ t: "wh", wh: g.warehouse, closed: !open.has(`wh:${g.warehouse}`),
					open_v: mine.reduce((a, x) => a + flt(x.opening_value), 0), close_v: mine.reduce((a, x) => a + flt(x.closing_value), 0) });
				lastWh = g.warehouse;
			}
			if (this._k_by_wh && !open.has(`wh:${g.warehouse}`)) return;   // bodega comprimida
			const closed = !open.has(`item:${g.group_key}`);
			entries.push({ t: "item", g, closed });
			if (closed) return;
			rows.forEach((r) => entries.push({ t: "row", r, g }));
			entries.push({ t: "foot", g });
		});
		return entries;
	}

	// Pinta encabezado + fila de filtros por columna (se reconstruye solo si cambian
	// las columnas, para no perder el foco al teclear) y la página actual (50 filas).
	_paint_kardex() {
		const PAGE = 50;
		const esc = frappe.utils.escape_html;
		const sv = this._kardex_show_values();
		const money = (v) => (v === null || v === undefined) ? "—" : frappe.format(v, { fieldtype: "Currency" });
		const q3 = (v) => String(Math.round(flt(v) * 1000) / 1000);
		const cols = this._kardex_cols();
		const $table = this.$body.find("#inv-k-table");
		const sig = cols.map((c) => c.k).join(",");
		if (!$table.find("thead").length || this._k_sig !== sig) {
			this._k_sig = sig;
			const s = this._k_sort || {};
			$table.html(`
<thead>
  <tr>${cols.map((c) => c.none
    ? `<th style="${c.w ? `width:${c.w}px;` : ""}white-space:nowrap;">${esc(c.label)}</th>`
    : `<th data-sortk="${c.k}" style="${c.w ? `width:${c.w}px;` : ""}cursor:pointer;white-space:nowrap;">${esc(c.label)}${s.by === c.k ? (s.dir === "desc" ? " ▼" : " ▲") : ""}</th>`).join("")}</tr>
  <tr class="inv-k-cfrow">${cols.map((c) => c.none ? "<th></th>" : `<th style="padding:3px 4px;"><input type="text" class="inv-k-cf" data-k="${c.k}" placeholder="Filtrar..." value="${esc((this._k_cf || {})[c.k] || "")}" style="width:100%;min-width:60px;padding:3px 6px;border:1px solid #d1d8dd;border-radius:3px;font-size:11.5px;font-weight:400;text-transform:none;"></th>`).join("")}</tr>
</thead>
<tbody id="inv-k-tbody"></tbody>`);
		}

		const entries = this._kardex_entries();
		// Páginas de 50 líneas visibles (encabezados de grupo incluidos): así, con todo
		// comprimido, también se pagina.
		const nLines = entries.length;
		const n = entries.filter((e) => e.t === "row").length;
		const pages = Math.max(1, Math.ceil(nLines / PAGE));
		this._k_page = Math.min(Math.max(this._k_page || 0, 0), pages - 1);
		let slice = entries.slice(this._k_page * PAGE, (this._k_page + 1) * PAGE);
		// Página que arranca a mitad de un grupo: repite sus encabezados (continúa).
		if (slice.length && slice[0].t === "row") {
			const g = slice[0].g;
			const head = [{ t: "item", g, cont: true }];
			if (this._k_by_wh) {
				const mine = (this._k_groups || []).filter((x) => x.warehouse === g.warehouse);
				head.unshift({ t: "wh", wh: g.warehouse, cont: true, closed: false,
					open_v: mine.reduce((acc, x) => acc + flt(x.opening_value), 0), close_v: mine.reduce((acc, x) => acc + flt(x.closing_value), 0) });
			}
			slice = head.concat(slice);
		}

		const colspan = cols.length;
		const html = slice.map((e) => {
			if (e.t === "wh") {
				const cells = cols.slice(3).map((c) => (c.k === "opening_value" ? `<td><strong>${money(e.open_v)}</strong></td>`
					: c.k === "balance_value" ? `<td><strong>${money(e.close_v)}</strong></td>` : "<td></td>")).join("");
				return `<tr class="inv-k-wh"><td colspan="3" style="background:#e9ecff;font-weight:700;color:#2d3190;"><span class="inv-k-tog" data-ck="${esc(`wh:${e.wh}`)}" title="Comprimir / desplegar">${e.closed ? "▸" : "▾"}</span> 🏬 ${esc(e.wh || "")}${e.cont ? " <span style='font-weight:400;'>(continúa)</span>" : ""}</td>${cells.replace(/<td>/g, '<td style="background:#e9ecff;">').replace(/<td><strong>/g, '<td style="background:#e9ecff;"><strong>')}</tr>`;
			}
			if (e.t === "row") {
				const r = e.r;
				return `<tr class="inv-kardex-row" data-vtype="${esc(r.voucher_type)}" data-vname="${esc(r.voucher_no)}">${cols.map((c) => `<td>${c.html ? c.html(r) : esc(String(c.text(r) ?? ""))}</td>`).join("")}</tr>`;
			}
			const g = e.g;
			const isItem = e.t === "item";
			const showTotals = !isItem || e.closed;   // pie del grupo, o encabezado comprimido
			const cells = cols.slice(3).map((c) => {
				if (c.k === "opening_qty") return `<td>${isItem ? `<strong>${q3(g.opening_qty)}</strong>` : ""}</td>`;
				if (c.k === "qty_in") return `<td>${showTotals ? `<span style="color:#28a745;font-weight:600;">${q3(g.in_qty)}</span>` : ""}</td>`;
				if (c.k === "qty_out") return `<td>${showTotals ? `<span style="color:#e03e2d;font-weight:600;">${q3(g.out_qty)}</span>` : ""}</td>`;
				if (c.k === "balance_qty") return `<td>${showTotals ? `<strong>${q3(g.closing_qty)}</strong>` : ""}</td>`;
				if (c.k === "opening_value") return `<td>${isItem ? `<strong>${money(g.opening_value)}</strong>` : ""}</td>`;
				if (c.k === "balance_value") return `<td>${showTotals ? `<strong>${money(g.closing_value)}</strong>` : ""}</td>`;
				return "<td></td>";
			}).join("");
			const tog = isItem ? `<span class="inv-k-tog" data-ck="${esc(`item:${g.group_key}`)}" title="Comprimir / desplegar">${e.closed ? "▸" : "▾"}</span> ` : "";
			const label = isItem
				? `${tog}<span style="font-weight:700;">${esc(g.item_code)}</span> <span style="color:#6c757d;">${esc(g.item_name || "")}</span> · ${esc(g.uom || "")}${e.cont ? ' <span style="color:#6c757d;">(continúa)</span>' : ""}`
				: `<span style="color:#6c757d;">Total · ${esc(g.item_code)}</span>`;
			return `<tr class="inv-k-${isItem ? "item" : "foot"}"><td colspan="3" style="${isItem ? "background:#f4f6fb;" : "background:#fafbfc;border-bottom:2px solid #dee2e6;"}">${label}</td>${cells}</tr>`;
		}).join("");
		this.$body.find("#inv-k-tbody").html(html || `<tr><td colspan="${colspan}" style="text-align:center;color:#adb5bd;padding:20px;">${(this._k_rows || []).length ? "Sin resultados con estos filtros de columna." : "Sin movimientos en este rango."}</td></tr>`);

		const from = nLines ? this._k_page * PAGE + 1 : 0;
		const to = Math.min(nLines, (this._k_page + 1) * PAGE);
		this.$body.find("#inv-k-pager").html(`
<div>${from}–${to} de ${nLines} línea(s) · ${n} movimiento(s) desplegado(s)${this._k_truncated ? " · se muestran los primeros 5,000, acote el rango" : ""}
  &nbsp;<a href="#" class="inv-k-allgrp" data-a="close">Comprimir todo</a> · <a href="#" class="inv-k-allgrp" data-a="open">Desplegar todo</a></div>
<div style="display:flex;gap:6px;align-items:center;">
  <button type="button" class="inv-btn inv-btn-secondary inv-k-pg" data-d="-1" ${this._k_page <= 0 ? "disabled" : ""}>&lsaquo; Anterior</button>
  <span>Página ${this._k_page + 1} de ${pages}</span>
  <button type="button" class="inv-btn inv-btn-secondary inv-k-pg" data-d="1" ${this._k_page >= pages - 1 ? "disabled" : ""}>Siguiente &rsaquo;</button>
</div>`);
	}

	_chart_height() {
		return this.$body.find(".inv-chart-full").length ? Math.max(320, window.innerHeight - 160) : 220;
	}

	// Ampliar / reducir la gráfica (pantalla completa sobre el informe; Esc o el
	// mismo botón la devuelven a su lugar).
	_bind_chart_expand() {
		const toggle = ($card) => {
			const on = !$card.hasClass("inv-chart-full");
			$card.toggleClass("inv-chart-full", on);
			$card.find(".inv-chart-expand").text(on ? "✕ Cerrar" : "⤢ Ampliar");
			setTimeout(() => {
				if ($card.find("#inv-k-chart").length) this._render_kardex_chart(this._k_chart_rows || []);
				else this._render_exist_chart(this._x_chart_spec);
			}, 60);
		};
		this.$body.on("click", ".inv-chart-expand", (e) => toggle($(e.currentTarget).closest(".inv-chart-card")));
		$(document).on("keydown.facexInv", (e) => {
			if (e.key === "Escape") { const $c = this.$body.find(".inv-chart-full"); if ($c.length) toggle($c); }
		});
	}

	_render_kardex_chart(timeline) {
		this._k_chart_rows = timeline;
		const $el = this.$body.find("#inv-k-chart");
		if (!timeline.length) { $el.html(`<div style="color:#adb5bd;font-size:12.5px;padding:20px;text-align:center;">Sin datos para graficar.</div>`); return; }
		const labels = timeline.map((t) => t[0]);
		const values = timeline.map((t) => t[1]);

		$el.empty();
		new frappe.Chart($el.get(0), {
			data: { labels, datasets: [{ name: "Valor del inventario", values }] },
			type: "line",
			height: this._chart_height(),
			colors: ["#5e64ff"],
			lineOptions: { regionFill: 1 },
			axisOptions: { xIsSeries: 1, shortenYAxisNumbers: 1 },
		});
	}

	// ──────────────────────────────────────────────
	// Reporte: Existencias (Status / Antigüedad / Sin Rotación)
	// ──────────────────────────────────────────────

	_open_existencias() {
		this._exist_tab = "status";
		this._exist_sort = { by: null, dir: "asc" };
		this._exist_rows = [];
		this._exist_f = null;
		this._render_existencias();
	}

	_render_existencias() {
		const d = this.defaults;
		const warehouses = d.warehouses || [];
		const groups = d.item_groups || [];
		this.$body.html(`
<div id="inv-report-app" style="max-width:1300px;margin:0 auto;padding:16px 8px;">

  <div style="display:flex;align-items:center;gap:10px;margin-bottom:16px;">
    <button type="button" id="inv-back" class="inv-btn inv-btn-secondary">&larr; Volver</button>
    <div style="font-size:16px;font-weight:600;color:#333;">Existencias</div>
    <div style="font-size:12.5px;color:#6c757d;">${frappe.utils.escape_html(d.company)}</div>
  </div>

  <div class="inv-tabs">
    <div class="inv-tab ${this._exist_tab === "status" ? "inv-tab-active" : ""}" data-etab="status">Status por Almacén</div>
    <div class="inv-tab ${this._exist_tab === "aging" ? "inv-tab-active" : ""}" data-etab="aging">Antigüedad</div>
    <div class="inv-tab ${this._exist_tab === "nonmoving" ? "inv-tab-active" : ""}" data-etab="nonmoving">Sin Rotación</div>
  </div>

  ${this._filter_panel_html(`
    <div class="inv-wh-ms" style="position:relative;">
      <label class="inv-label">Almacén</label>
      <button type="button" id="inv-x-wh-btn" class="inv-select inv-ms-btn">Todos los almacenes ▾</button>
      <div id="inv-x-wh-panel" class="inv-ms-panel" style="min-width:300px;">
        <input type="text" id="inv-x-wh-q" class="inv-select" placeholder="Buscar almacén..." autocomplete="off" style="width:calc(100% - 16px);margin:2px 8px 6px;">
        <label class="inv-ms-row" style="font-weight:600;"><input type="checkbox" id="inv-x-wh-all" checked> Todos</label>
        ${this._wh_tree_html("x")}
      </div>
    </div>
    ${this._sucursal_filter_html("inv-x-establecimiento")}
    <div style="position:relative;">
      <label class="inv-label">Producto</label>
      <input type="text" id="inv-x-item" class="inv-select" placeholder="Código o nombre..." autocomplete="off">
      <div id="inv-x-item-results" class="inv-autocomplete"></div>
      <input type="hidden" id="inv-x-item-code">
    </div>
    ${this._desc_filter_html("inv-x-desc")}
    ${this._exist_tab === "nonmoving" ? `
    <div>
      <label class="inv-label">Días sin salida</label>
      <input type="number" id="inv-x-days" class="inv-select" value="60" min="0" style="width:100px;">
    </div>` : ""}
    ${groups.length ? `
    <div class="inv-grp-ms" style="position:relative;">
      <label class="inv-label">Grupo de artículos</label>
      <button type="button" id="inv-x-grp-btn" class="inv-select inv-ms-btn">Todos los grupos ▾</button>
      <div id="inv-x-grp-panel" class="inv-ms-panel" style="min-width:280px;">
        <input type="text" id="inv-x-grp-q" class="inv-select" placeholder="Buscar grupo..." autocomplete="off" style="width:calc(100% - 16px);margin:2px 8px 6px;">
        <label class="inv-ms-row" style="font-weight:600;"><input type="checkbox" id="inv-x-grp-all" checked> Todos</label>
        ${groups.map(g => `<label class="inv-ms-row inv-x-grp-row" data-q="${frappe.utils.escape_html(g.toLowerCase())}"><input type="checkbox" class="inv-x-group-cb" value="${frappe.utils.escape_html(g)}"> ${frappe.utils.escape_html(g)}</label>`).join("")}
      </div>
    </div>` : ""}
  `, `
    <button type="button" id="inv-x-refresh" class="inv-btn inv-btn-primary">Filtrar</button>
    <button type="button" id="inv-x-excel" class="inv-btn inv-btn-secondary">Exportar a Excel</button>
    <button type="button" id="inv-x-pdf" class="inv-btn inv-btn-secondary">Imprimir PDF</button>
  `)}

  <div class="inv-chart-card">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
      <div class="inv-chart-title" id="inv-x-chart-title"></div>
      <button type="button" class="inv-chart-expand inv-btn inv-btn-secondary" style="padding:2px 10px;font-size:12px;">⤢ Ampliar</button>
    </div>
    <div id="inv-x-chart"></div>
  </div>

  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;overflow-x:auto;">
    <table class="inv-table" style="width:100%;" id="inv-x-table"></table>
  </div>

</div>
<style>${INV_STYLES}</style>
		`);
		this._bind_existencias_events();
		const f = this._exist_f;
		if (f) {
			(f.wh || []).forEach((w) => this.$body.find(".inv-x-wh-chk").filter((i, el) => el.value === w).prop("checked", true));
			this.$body.find("#inv-x-wh-all").prop("checked", !(f.wh || []).length);
			this.$body.find("#inv-x-grp-all").prop("checked", !(f.groups || []).length);
			this.$body.find("#inv-x-establecimiento").val(f.est || "");
			this.$body.find("#inv-x-item").val(f.item || "");
			this.$body.find("#inv-x-item-code").val(f.item_code || "");
			this.$body.find("#inv-x-desc").val(f.desc || "");
			if (f.days) this.$body.find("#inv-x-days").val(f.days);
			(f.groups || []).forEach((g) => this.$body.find(".inv-x-group-cb").filter((i, el) => el.value === g).prop("checked", true));
			this._wh_sync_groups("x");
			this._exist_ms_labels();
		}
		this._load_existencias();
	}

	_bind_existencias_events() {
		this.$body.off();
		$(document).off(".facexInv");
		const $body = this.$body;
		this._bind_filter_toggle();

		$body.on("click", "#inv-back", () => this._render_shell());
		$body.on("click", ".inv-tab", (e) => {
			// Los filtros (almacén, sucursal, producto, grupos, días) valen para
			// las tres pestañas: se guardan y se vuelven a aplicar al cambiar.
			this._exist_f = {
				wh: this._exist_wh_selected(),
				est: $body.find("#inv-x-establecimiento").val(),
				item: $body.find("#inv-x-item").val(),
				item_code: $body.find("#inv-x-item-code").val(),
				desc: $body.find("#inv-x-desc").val(),
				days: $body.find("#inv-x-days").val(),
				groups: this._exist_group_filter(),
			};
			this._exist_tab = $(e.currentTarget).data("etab");
			this._exist_sort = { by: null, dir: "asc" };
			this._render_existencias();
		});
		$body.on("click", "#inv-x-refresh", () => this._load_existencias());
		this._bind_chart_expand();
		this._bind_existencias_filters();
		$body.on("click", "#inv-x-excel", () => this._export_existencias("xlsx"));
		$body.on("click", "#inv-x-pdf", () => this._export_existencias("pdf"));

		$body.on("click", "#inv-x-table th[data-sortk]", (e) => {
			const k = $(e.currentTarget).data("sortk");
			const s = this._exist_sort;
			if (s.by === k) s.dir = s.dir === "asc" ? "desc" : "asc";
			else { s.by = k; s.dir = "asc"; }
			this._render_exist_grid();
		});

		let _item_timer = null;
		$body.on("input", "#inv-x-item", (e) => {
			clearTimeout(_item_timer);
			const val = e.target.value.trim();
			if (!val) { $body.find("#inv-x-item-code").val(""); $body.find("#inv-x-item-results").hide(); return; }
			if (val.length < 2) { $body.find("#inv-x-item-results").hide(); return; }
			_item_timer = setTimeout(() => {
				frappe.call({
					method: "facex_multi.api.stock.search_items_for_stock",
					args: { txt: val, company: this.defaults.company },
					callback: (r) => {
						const items = r.message || [];
						const $res = $body.find("#inv-x-item-results");
						if (!items.length) { $res.html(`<div style="color:#adb5bd;">Sin resultados</div>`).show(); return; }
						$res.html(items.map((it) => `<div data-code="${frappe.utils.escape_html(it.item_code)}" data-label="${frappe.utils.escape_html(it.item_code)} — ${frappe.utils.escape_html(it.item_name || "")}"><strong>${frappe.utils.escape_html(it.item_code)}</strong> — ${frappe.utils.escape_html(it.item_name || "")}</div>`).join("")).show();
					},
				});
			}, 300);
		});
		$body.on("click", "#inv-x-item-results div", (e) => {
			const $d = $(e.currentTarget);
			$body.find("#inv-x-item").val($d.data("label"));
			$body.find("#inv-x-item-code").val($d.data("code"));
			$body.find("#inv-x-item-results").hide();
		});
		$(document).on("click.facexInv", (e) => {
			if (!$(e.target).closest("#inv-x-item, #inv-x-item-results").length) $body.find("#inv-x-item-results").hide();
		});
	}

	_exist_wh_selected() {
		return this.$body.find(".inv-x-wh-chk:checked").map((_, el) => el.value).get();
	}

	_exist_ms_labels() {
		const w = this._exist_wh_selected();
		this.$body.find("#inv-x-wh-btn").text((!w.length ? "Todos los almacenes" : (w.length === 1 ? w[0] : `${w.length} almacenes`)) + " ▾");
		const g = this._exist_group_filter();
		this.$body.find("#inv-x-grp-btn").text((!g.length ? "Todos los grupos" : (g.length === 1 ? g[0] : `${g.length} grupos`)) + " ▾");
	}

	// Desplegables de selección múltiple (almacén en árbol, grupo de artículos) y
	// auto-actualización: cualquier cambio de filtro vuelve a consultar solo.
	_bind_existencias_filters() {
		const $body = this.$body;
		const auto = () => {
			this._exist_ms_labels();
			clearTimeout(this._x_timer);
			this._x_timer = setTimeout(() => this._load_existencias(), 350);
		};
		$body.on("click", "#inv-x-wh-btn", (e) => { e.stopPropagation(); $body.find("#inv-x-grp-panel").hide(); $body.find("#inv-x-wh-panel").toggle(); });
		$body.on("click", "#inv-x-grp-btn", (e) => { e.stopPropagation(); $body.find("#inv-x-wh-panel").hide(); $body.find("#inv-x-grp-panel").toggle(); });
		$body.on("click", ".inv-ms-panel", (e) => e.stopPropagation());
		$(document).on("click.facexInv", (e) => {
			if (!$(e.target).closest(".inv-wh-ms, .inv-grp-ms").length) $body.find(".inv-ms-panel").hide();
		});
		// Almacén
		$body.on("change", "#inv-x-wh-all", (e) => {
			if (e.target.checked) { $body.find(".inv-x-wh-chk").prop("checked", false); this._wh_sync_groups("x"); }
			else e.target.checked = true;
			auto();
		});
		$body.on("change", ".inv-x-wh-chk", () => {
			$body.find("#inv-x-wh-all").prop("checked", !this._exist_wh_selected().length);
			this._wh_sync_groups("x"); auto();
		});
		$body.on("change", ".inv-x-wh-grp", (e) => {
			$(e.target).closest(".inv-wh-group").find(".inv-wh-leaf:visible .inv-x-wh-chk").prop("checked", e.target.checked);
			$body.find("#inv-x-wh-all").prop("checked", !this._exist_wh_selected().length);
			this._wh_sync_groups("x"); auto();
		});
		$body.on("click", "#inv-x-wh-panel .inv-wh-toggle", (e) => {
			e.preventDefault(); e.stopPropagation();
			const $c = $(e.currentTarget).closest(".inv-wh-group").children(".inv-wh-children").toggle();
			$(e.currentTarget).text($c.is(":visible") ? "▾" : "▸");
		});
		$body.on("input", "#inv-x-wh-q", (e) => this._wh_tree_filter(e.target.value, "x"));
		// Grupo de artículos
		$body.on("change", "#inv-x-grp-all", (e) => {
			if (e.target.checked) $body.find(".inv-x-group-cb").prop("checked", false); else e.target.checked = true;
			auto();
		});
		$body.on("change", ".inv-x-group-cb", () => {
			$body.find("#inv-x-grp-all").prop("checked", !this._exist_group_filter().length);
			auto();
		});
		$body.on("input", "#inv-x-grp-q", (e) => {
			const q = e.target.value.trim().toLowerCase();
			$body.find(".inv-x-grp-row").each((i, el) => { $(el).toggle(!q || String($(el).data("q")).includes(q)); });
		});
		// Resto de filtros
		$body.on("change", "#inv-x-establecimiento, #inv-x-days", auto);
		$body.on("input", "#inv-x-days", auto);
		$body.on("input", "#inv-x-item", (e) => { if (!e.target.value.trim()) auto(); });
		$body.on("click", "#inv-x-item-results div[data-code]", () => setTimeout(auto, 0));
	}

	_exist_group_filter() {
		return this.$body.find(".inv-x-group-cb:checked").map((_, el) => el.value).get();
	}

	_exist_params() {
		const groups = this._exist_group_filter();
		return {
			company: this.defaults.company,
			warehouse: this._exist_wh_selected().length ? JSON.stringify(this._exist_wh_selected()) : undefined,
			item_code: this.$body.find("#inv-x-item-code").val(),
			item_name: this._desc_val("inv-x-desc"),
			establecimiento: this._establecimiento_param("inv-x-establecimiento"),
			item_groups: groups.length ? JSON.stringify(groups) : undefined,
			days: this._exist_tab === "nonmoving" ? (this.$body.find("#inv-x-days").val() || 60) : undefined,
		};
	}

	_load_existencias() {
		const $table = this.$body.find("#inv-x-table");
		$table.html(`<tr><td style="text-align:center;color:#adb5bd;padding:20px;">Cargando...</td></tr>`);
		const p = this._exist_params();
		const tab = this._exist_tab;
		const method = tab === "status" ? "get_stock_status"
			: tab === "aging" ? "get_stock_aging" : "get_non_moving_items";
		frappe.call({
			method: `facex_multi.api.stock_reports.${method}`,
			args: p,
			callback: (r) => {
				this._inv_corte(r.message);
				const rows = (r.message && r.message.rows) || [];
				if (tab === "nonmoving") {
					rows.forEach((row) => {
						row.stock_value_calc = (row.valuation_rate == null)
							? null : flt(row.actual_qty) * flt(row.valuation_rate);
					});
				}
				this._exist_rows = rows;
				this._render_exist_grid();
				this._render_exist_tab_chart();
			},
		});
	}

	// Especificación de columnas de la pestaña activa (con orden y formato).
	_exist_cols(tab) {
		const esc = frappe.utils.escape_html;
		const cc = this._can_costs;
		const prod = { k: "item_code", label: "Producto",
			render: (r) => `<strong>${esc(r.item_code)}</strong><br><span style="color:#6c757d;">${esc(r.item_name || "")}</span>` };
		const grupo = { k: "item_group", label: "Grupo", width: "150px" };
		const alm = { k: "warehouse", label: "Almacén", width: "170px" };
		const qty = { k: "actual_qty", label: "Cantidad", width: "100px", num: true,
			render: (r) => esc(String(r.actual_qty)) };

		if (tab === "status") {
			const c = [prod, grupo, alm, qty];
			if (cc) c.push(
				{ k: "valuation_rate", label: "Costo", width: "110px", num: true, money: true },
				{ k: "stock_value", label: "Valor", width: "120px", num: true, money: true });
			return c;
		}
		if (tab === "aging") {
			const BC = { "0-30 días": "#28a745", "31-60 días": "#ff9f43", "61-90 días": "#e08a2f", "+90 días": "#e03e2d", "Sin dato": "#adb5bd" };
			return [prod, grupo, alm, qty,
				{ k: "last_receipt_date", label: "Último Ingreso", width: "130px",
					render: (r) => !r.last_receipt_date ? "—" : r.saldo_inicial
						? `<span style="color:#6c757d;" title="Sin ingresos desde el inicio de operación">Saldo inicial ${esc(frappe.datetime.str_to_user(r.last_receipt_date))}</span>`
						: esc(r.last_receipt_date) },
				{ k: "days_in_stock", label: "Días", width: "70px", num: true,
					render: (r) => r.days_in_stock == null ? "—" : r.days_in_stock },
				{ k: "bucket", label: "Rango", width: "110px",
					render: (r) => `<span style="color:${BC[r.bucket] || "#333"};font-weight:600;">${esc(r.bucket)}</span>` }];
		}
		// nonmoving
		const c = [prod, grupo, alm, qty];
		if (cc) c.push({ k: "stock_value_calc", label: "Valor", width: "120px", num: true, money: true });
		c.push({ k: "last_outgoing_date", label: "Última Salida", width: "140px",
			render: (r) => r.last_outgoing_date ? esc(r.last_outgoing_date) : `<span style="color:#e03e2d;">${this._inv_corte_fecha
				? `Sin salidas desde ${esc(frappe.datetime.str_to_user(this._inv_corte_fecha))}` : "Nunca"}</span>` });
		return c;
	}

	_sort_exist_rows(rows) {
		const s = this._exist_sort;
		if (!s || !s.by) return rows;
		const col = this._exist_cols(this._exist_tab).find((c) => c.k === s.by);
		const num = !!(col && col.num);
		const dir = s.dir === "desc" ? -1 : 1;
		return [...rows].sort((a, b) => {
			const av = a[s.by], bv = b[s.by];
			const ae = av == null || av === "", be = bv == null || bv === "";
			if (ae && be) return 0;
			if (ae) return 1;   // vacíos siempre al final
			if (be) return -1;
			if (num) return (flt(av) - flt(bv)) * dir;
			return String(av).toLowerCase().localeCompare(String(bv).toLowerCase()) * dir;
		});
	}

	_render_exist_grid() {
		const $table = this.$body.find("#inv-x-table");
		const cols = this._exist_cols(this._exist_tab);
		const rows = this._sort_exist_rows(this._exist_rows || []);
		if (!rows.length) {
			$table.html(`<tr><td style="text-align:center;color:#adb5bd;padding:20px;">Sin resultados con estos filtros.</td></tr>`);
			return;
		}
		const s = this._exist_sort || {};
		const head = cols.map((col) => {
			const ar = s.by === col.k ? (s.dir === "desc" ? " ▼" : " ▲") : "";
			return `<th data-sortk="${col.k}" style="cursor:pointer;user-select:none;${col.width ? `width:${col.width};` : ""}${col.num ? "text-align:right;" : ""}">${frappe.utils.escape_html(col.label)}${ar}</th>`;
		}).join("");
		const body = rows.map((r) => "<tr>" + cols.map((col) => {
			let v;
			if (col.render) v = col.render(r);
			else if (col.money) v = this._money(r[col.k]);
			else v = frappe.utils.escape_html(r[col.k] == null ? "" : String(r[col.k]));
			return `<td${col.num ? ' style="text-align:right;"' : ""}>${v}</td>`;
		}).join("") + "</tr>").join("");
		$table.html(`<thead><tr>${head}</tr></thead><tbody>${body}</tbody>`);
	}

	_render_exist_tab_chart() {
		const rows = this._exist_rows || [];
		const cc = this._can_costs;
		if (!rows.length) { this._render_exist_chart(null); return; }

		if (this._exist_tab === "status") {
			if (!cc) { this._render_exist_chart(null); return; }
			const by_wh = new Map();
			rows.forEach((r) => by_wh.set(r.warehouse, (by_wh.get(r.warehouse) || 0) + flt(r.stock_value)));
			this._render_exist_chart({ title: "Valor por Almacén", labels: Array.from(by_wh.keys()), values: Array.from(by_wh.values()), color: "#5e64ff" });
		} else if (this._exist_tab === "aging") {
			const ORDER = ["0-30 días", "31-60 días", "61-90 días", "+90 días", "Sin dato"];
			const counts = new Map(ORDER.map((b) => [b, 0]));
			rows.forEach((r) => counts.set(r.bucket, (counts.get(r.bucket) || 0) + 1));
			const present = ORDER.filter((b) => counts.get(b) > 0);
			this._render_exist_chart({ title: "Productos por Antigüedad", labels: present, values: present.map((b) => counts.get(b)), color: "#3987e5" });
		} else {
			if (!cc) { this._render_exist_chart(null); return; }
			const top = [...rows].map((r) => ({ label: r.item_code, value: flt(r.stock_value_calc) }))
				.sort((a, b) => b.value - a.value).slice(0, 10);
			this._render_exist_chart({ title: "Valor Inmovilizado por Producto (top 10)", labels: top.map((t) => t.label), values: top.map((t) => t.value), color: "#e08a2f" });
		}
	}

	_export_existencias(formato) {
		const s = this._exist_sort || {};
		const params = {
			...this._exist_params(),
			tab: this._exist_tab,
			formato,
			sort_by: s.by || undefined,
			sort_dir: s.by ? s.dir : undefined,
		};
		window.open(this._export_url("facex_multi.api.stock_reports.export_existencias", params), "_blank");
	}

	_render_exist_chart(spec) {
		this._x_chart_spec = spec;
		const $el = this.$body.find("#inv-x-chart");
		const $title = this.$body.find("#inv-x-chart-title");
		if (!spec || !spec.labels.length) {
			$title.text("");
			$el.html(`<div style="color:#adb5bd;font-size:12.5px;padding:20px;text-align:center;">Sin datos para graficar.</div>`);
			return;
		}
		$title.text(spec.title);
		$el.empty();
		new frappe.Chart($el.get(0), {
			data: { labels: spec.labels, datasets: [{ name: spec.title, values: spec.values }] },
			type: "bar",
			height: this._chart_height(),
			colors: [spec.color],
			axisOptions: { shortenYAxisNumbers: 1 },
		});
	}

	// ──────────────────────────────────────────────
	// Reporte: Trazabilidad Serie / Lote
	// ──────────────────────────────────────────────

	_open_trazabilidad() {
		this._traz_tab = "serial";
		this._render_trazabilidad();
	}

	_render_trazabilidad() {
		const d = this.defaults;
		const warehouses = d.warehouses || [];
		this.$body.html(`
<div id="inv-report-app" style="max-width:1300px;margin:0 auto;padding:16px 8px;">

  <div style="display:flex;align-items:center;gap:10px;margin-bottom:16px;">
    <button type="button" id="inv-back" class="inv-btn inv-btn-secondary">&larr; Volver</button>
    <div style="font-size:16px;font-weight:600;color:#333;">Trazabilidad Serie / Lote</div>
    <div style="font-size:12.5px;color:#6c757d;">${frappe.utils.escape_html(d.company)}</div>
  </div>

  <div class="inv-tabs">
    <div class="inv-tab ${this._traz_tab === "serial" ? "inv-tab-active" : ""}" data-ttab="serial">Por Serie</div>
    <div class="inv-tab ${this._traz_tab === "batch" ? "inv-tab-active" : ""}" data-ttab="batch">Por Lote</div>
  </div>

  ${this._filter_panel_html(`
    <div style="grid-column:span 2;">
      <label class="inv-label">${this._traz_tab === "serial" ? "N° de Serie" : "N° de Lote"} (opcional)</label>
      <input type="text" id="inv-t-search" class="inv-select" style="width:100%;" placeholder="Buscar...">
    </div>
    <div style="position:relative;">
      <label class="inv-label">Producto</label>
      <input type="text" id="inv-t-item" class="inv-select" placeholder="Código o nombre..." autocomplete="off">
      <div id="inv-t-item-results" class="inv-autocomplete"></div>
      <input type="hidden" id="inv-t-item-code">
    </div>
    ${this._desc_filter_html("inv-t-desc")}
    ${this._wh_ms_html("inv-t-warehouse")}
    ${this._sucursal_filter_html("inv-t-establecimiento")}
    ${this._owner_filter_html("inv-t-owner")}
  `, `<button type="button" id="inv-t-refresh" class="inv-btn inv-btn-primary">Buscar</button>`)}

  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;overflow-x:auto;">
    <table class="inv-table" style="width:100%;" id="inv-t-table"></table>
  </div>

</div>
<style>${INV_STYLES}</style>
		`);
		this._bind_trazabilidad_events();
		this._load_trazabilidad();
	}

	_bind_trazabilidad_events() {
		this.$body.off();
		$(document).off(".facexInv");
		const $body = this.$body;
		this._bind_filter_toggle();

		$body.on("click", "#inv-back", () => this._render_shell());
		$body.on("click", ".inv-tab", (e) => {
			this._traz_tab = $(e.currentTarget).data("ttab");
			this._render_trazabilidad();
		});
		$body.on("click", "#inv-t-refresh", () => this._load_trazabilidad());

		let _item_timer = null;
		$body.on("input", "#inv-t-item", (e) => {
			clearTimeout(_item_timer);
			const val = e.target.value.trim();
			if (!val) { $body.find("#inv-t-item-code").val(""); $body.find("#inv-t-item-results").hide(); return; }
			if (val.length < 2) { $body.find("#inv-t-item-results").hide(); return; }
			_item_timer = setTimeout(() => {
				frappe.call({
					method: "facex_multi.api.stock.search_items_for_stock",
					args: { txt: val, company: this.defaults.company },
					callback: (r) => {
						const items = r.message || [];
						const $res = $body.find("#inv-t-item-results");
						if (!items.length) { $res.html(`<div style="color:#adb5bd;">Sin resultados</div>`).show(); return; }
						$res.html(items.map((it) => `<div data-code="${frappe.utils.escape_html(it.item_code)}" data-label="${frappe.utils.escape_html(it.item_code)} — ${frappe.utils.escape_html(it.item_name || "")}"><strong>${frappe.utils.escape_html(it.item_code)}</strong> — ${frappe.utils.escape_html(it.item_name || "")}</div>`).join("")).show();
					},
				});
			}, 300);
		});
		$body.on("click", "#inv-t-item-results div", (e) => {
			const $d = $(e.currentTarget);
			$body.find("#inv-t-item").val($d.data("label"));
			$body.find("#inv-t-item-code").val($d.data("code"));
			$body.find("#inv-t-item-results").hide();
		});
		$(document).on("click.facexInv", (e) => {
			if (!$(e.target).closest("#inv-t-item, #inv-t-item-results").length) $body.find("#inv-t-item-results").hide();
		});
	}

	_load_trazabilidad() {
		const search = this.$body.find("#inv-t-search").val();
		const item_code = this.$body.find("#inv-t-item-code").val();
		const warehouse = this._ms_values("inv-t-warehouse");
		const establecimiento = this._establecimiento_param("inv-t-establecimiento");
		const owners = this._owner_param("inv-t-owner");
		const item_name = this._desc_val("inv-t-desc");
		const $table = this.$body.find("#inv-t-table");
		$table.html(`<tr><td style="text-align:center;color:#adb5bd;padding:20px;">Cargando...</td></tr>`);

		if (this._traz_tab === "serial") {
			frappe.call({
				method: "facex_multi.api.stock_reports.get_serial_traceability",
				args: { company: this.defaults.company, serial_no: search, item_code, item_name, warehouse, establecimiento, owners },
				callback: (r) => this._render_traz_serial((r.message && r.message.rows) || []),
			});
		} else {
			frappe.call({
				method: "facex_multi.api.stock_reports.get_batch_traceability",
				args: { company: this.defaults.company, batch_no: search, item_code, item_name, warehouse, establecimiento, owners },
				callback: (r) => this._render_traz_batch((r.message && r.message.rows) || []),
			});
		}
	}

	_render_traz_serial(rows) {
		const $table = this.$body.find("#inv-t-table");
		if (!rows.length) { $table.html(`<tr><td style="text-align:center;color:#adb5bd;padding:20px;">Sin resultados.</td></tr>`); return; }
		const STATUS_COLOR = { Active: "#28a745", Delivered: "#5e64ff", Consumed: "#6c757d", Inactive: "#adb5bd", Expired: "#e03e2d" };
		$table.html(`
<thead><tr><th>N° Serie</th><th>Producto</th><th>Almacén Actual</th><th style="width:100px;">Estado</th><th>Último Documento</th></tr></thead>
<tbody>
${rows.map(r => `<tr>
  <td><strong>${frappe.utils.escape_html(r.serial_no)}</strong></td>
  <td>${frappe.utils.escape_html(r.item_code)}<br><span style="color:#6c757d;">${frappe.utils.escape_html(r.item_name || "")}</span></td>
  <td>${r.warehouse ? frappe.utils.escape_html(r.warehouse) : `<span style="color:#adb5bd;">—</span>`}</td>
  <td><span style="color:${STATUS_COLOR[r.status] || "#333"};font-weight:600;">${frappe.utils.escape_html(r.status || "")}</span></td>
  <td>${r.reference_name ? `${frappe.utils.escape_html(r.reference_doctype || "")}: ${frappe.utils.escape_html(r.reference_name)}` : "—"}</td>
</tr>`).join("")}
</tbody>`);
	}

	_render_traz_batch(rows) {
		const $table = this.$body.find("#inv-t-table");
		if (!rows.length) { $table.html(`<tr><td style="text-align:center;color:#adb5bd;padding:20px;">Sin resultados.</td></tr>`); return; }
		$table.html(`
<thead><tr><th>N° Lote</th><th>Producto</th><th>Almacén</th><th style="width:100px;">Cantidad</th><th style="width:130px;">Vencimiento</th></tr></thead>
<tbody>
${rows.map(r => `<tr>
  <td><strong>${frappe.utils.escape_html(r.batch_no)}</strong></td>
  <td>${frappe.utils.escape_html(r.item_code)}<br><span style="color:#6c757d;">${frappe.utils.escape_html(r.item_name || "")}</span></td>
  <td>${frappe.utils.escape_html(r.warehouse)}</td>
  <td>${frappe.utils.escape_html(String(r.qty_in_batch))}</td>
  <td>${r.expiry_date ? frappe.utils.escape_html(r.expiry_date) : "—"}</td>
</tr>`).join("")}
</tbody>`);
	}

	// ══════════════════════════════════════════════
	// Reportes nuevos (Kardex valorizado / Valuación / Vencimientos /
	// Rotación ABC / Entradas por proveedor) + Maestros (Ítems / Costos /
	// Almacenes). Todos respetan `this._can_costs` para columnas de costo.
	// ══════════════════════════════════════════════

	_report_shell(title, subtitle, filtersHtml, actionsHtml, bodyHtml) {
		const d = this.defaults;
		return `
<div id="inv-report-app" style="max-width:1500px;margin:0 auto;padding:16px 8px;">
  <div style="display:flex;align-items:center;gap:10px;margin-bottom:16px;">
    <button type="button" id="inv-back" class="inv-btn inv-btn-secondary">&larr; Volver</button>
    <div style="font-size:16px;font-weight:600;color:#333;">${title}</div>
    <div style="font-size:12.5px;color:#6c757d;">${frappe.utils.escape_html(d.company)}${subtitle ? " · " + subtitle : ""}</div>
  </div>
  ${filtersHtml ? this._filter_panel_html(filtersHtml, actionsHtml) : ""}
  ${bodyHtml}
</div>
<style>${INV_STYLES}</style>`;
	}

	_cost_basis_select(id) {
		const def = (this.defaults.permissions || {}).costo_entrada_por_defecto || "estandar";
		return `
<div>
  <label class="inv-label">Base de costo</label>
  <select id="${id}" class="inv-select">
    ${Object.keys(COST_BASIS_LABELS).map(k => `<option value="${k}" ${k === def ? "selected" : ""}>${COST_BASIS_LABELS[k]}</option>`).join("")}
  </select>
</div>`;
	}

	_report_item_filter(inputId, hiddenId) {
		return `
<div style="position:relative;">
  <label class="inv-label">Producto</label>
  <input type="text" id="${inputId}" class="inv-select" placeholder="Código o nombre..." autocomplete="off">
  <div id="${inputId}-results" class="inv-autocomplete"></div>
  <input type="hidden" id="${hiddenId}">
</div>`;
	}

	_bind_report_item_filter(inputId, hiddenId) {
		const $body = this.$body;
		let t = null;
		$body.on("input", `#${inputId}`, (e) => {
			clearTimeout(t);
			const val = e.target.value.trim();
			if (!val) { $body.find(`#${hiddenId}`).val(""); $body.find(`#${inputId}-results`).hide(); return; }
			if (val.length < 2) { $body.find(`#${inputId}-results`).hide(); return; }
			t = setTimeout(() => {
				frappe.call({
					method: "facex_multi.api.stock.search_items_for_stock",
					args: { txt: val, company: this.defaults.company },
					callback: (r) => {
						const items = r.message || [];
						const $res = $body.find(`#${inputId}-results`);
						if (!items.length) { $res.html(`<div style="color:#adb5bd;">Sin resultados</div>`).show(); return; }
						$res.html(items.map((it) => `<div data-code="${frappe.utils.escape_html(it.item_code)}" data-label="${frappe.utils.escape_html(it.item_code)} — ${frappe.utils.escape_html(it.item_name || "")}"><strong>${frappe.utils.escape_html(it.item_code)}</strong> — ${frappe.utils.escape_html(it.item_name || "")}</div>`).join("")).show();
					},
				});
			}, 300);
		});
		$body.on("click", `#${inputId}-results div`, (e) => {
			const $d = $(e.currentTarget);
			$body.find(`#${inputId}`).val($d.data("label"));
			$body.find(`#${hiddenId}`).val($d.data("code"));
			$body.find(`#${inputId}-results`).hide();
		});
		$(document).on("click.facexInv", (e) => {
			if (!$(e.target).closest(`#${inputId}, #${inputId}-results`).length) $body.find(`#${inputId}-results`).hide();
		});
	}

	_export_url(method, params) {
		const qs = Object.keys(params)
			.filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== "")
			.map((k) => `${k}=${encodeURIComponent(Array.isArray(params[k]) ? JSON.stringify(params[k]) : params[k])}`)
			.join("&");
		return `/api/method/${method}?${qs}`;
	}

	_money(v) {
		return (v === null || v === undefined) ? "—" : frappe.format(v, { fieldtype: "Currency" });
	}

	// ── Kardex Valorizado por Producto ─────────────────────────────
	_open_kardex_producto() { this._render_kardex_producto(); }

	_render_kardex_producto() {
		const cc = this._can_costs;
		const warehouses = this.defaults.warehouses || [];
		const filters = `
      <div><label class="inv-label">Desde</label><input type="date" id="inv-kp-from" class="inv-select" value="${frappe.datetime.month_start()}"></div>
      <div><label class="inv-label">Hasta</label><input type="date" id="inv-kp-to" class="inv-select" value="${frappe.datetime.month_end()}"></div>
      ${this._wh_ms_html("inv-kp-warehouse")}
      ${this._sucursal_filter_html("inv-kp-establecimiento")}
      ${this._owner_filter_html("inv-kp-owner")}
      ${this._report_item_filter("inv-kp-item", "inv-kp-item-code")}
      ${cc ? this._cost_basis_select("inv-kp-basis") : ""}`;
		const actions = `<button type="button" id="inv-kp-refresh" class="inv-btn inv-btn-primary">Filtrar</button>
      <button type="button" id="inv-kp-export" class="inv-btn inv-btn-secondary">Exportar a Excel</button>`;
		const body = `
  <div id="inv-kp-summary" style="margin:10px 0;font-size:13px;color:#495057;"></div>
  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;overflow-x:auto;">
    <table class="inv-table" style="width:100%;">
      <thead><tr>
        <th style="width:95px;">Fecha</th><th>Documento</th><th style="width:100px;">Tipo</th><th>Almacén</th>
        <th style="width:80px;">Entra</th><th style="width:80px;">Sale</th><th style="width:100px;">Saldo Unid.</th>
        ${cc ? `<th style="width:100px;">Costo Unit.</th><th style="width:110px;">Valor Mov.</th><th style="width:120px;">Saldo Valorizado</th>` : ""}
        <th style="width:80px;">Estado</th>
      </tr></thead>
      <tbody id="inv-kp-tbody"><tr><td colspan="${cc ? 11 : 8}" style="text-align:center;color:#adb5bd;padding:20px;">Seleccione un producto y filtre.</td></tr></tbody>
    </table>
  </div>`;
		this.$body.html(this._report_shell("Kardex Valorizado por Producto", "saldo corrido en unidades y valorizado a la base elegida", filters, actions, body));
		this.$body.off(); $(document).off(".facexInv");
		this._bind_filter_toggle();
		this._bind_report_item_filter("inv-kp-item", "inv-kp-item-code");
		this.$body.on("click", "#inv-back", () => this._render_shell());
		this.$body.on("click", "#inv-kp-refresh", () => this._load_kardex_producto());
		this.$body.on("click", "#inv-kp-export", () => {
			const p = this._kardex_producto_params();
			if (!p.item_code) { frappe.show_alert({ message: "Seleccione un producto.", indicator: "orange" }); return; }
			window.open(this._export_url("facex_multi.api.stock_reports.export_kardex_producto_excel", p), "_blank");
		});
	}

	_kardex_producto_params() {
		return {
			company: this.defaults.company,
			item_code: this.$body.find("#inv-kp-item-code").val(),
			from_date: this.$body.find("#inv-kp-from").val(),
			to_date: this.$body.find("#inv-kp-to").val(),
			warehouse: this._ms_values("inv-kp-warehouse"),
			establecimiento: this._establecimiento_param("inv-kp-establecimiento"),
			cost_basis: this.$body.find("#inv-kp-basis").val() || "estandar",
			owners: this._owner_param("inv-kp-owner"),
		};
	}

	_load_kardex_producto() {
		const cc = this._can_costs;
		const p = this._kardex_producto_params();
		if (!p.item_code) { frappe.show_alert({ message: "Seleccione un producto.", indicator: "orange" }); return; }
		const $tbody = this.$body.find("#inv-kp-tbody");
		$tbody.html(`<tr><td colspan="${cc ? 11 : 8}" style="text-align:center;color:#adb5bd;padding:20px;">Cargando...</td></tr>`);
		frappe.call({
			method: "facex_multi.api.stock_reports.get_kardex_producto", args: p,
			callback: (r) => {
				const m = r.message || {};
				this._inv_corte(m, "#inv-kp-from");
				const rows = m.rows || [];
				const s = m.summary || {};
				const $sum = this.$body.find("#inv-kp-summary");
				$sum.html(`<strong>${frappe.utils.escape_html(m.item_code || "")}</strong> ${frappe.utils.escape_html(m.item_name || "")}
					· Saldo inicial: ${frappe.format(m.opening_qty || 0, { fieldtype: "Float" })}
					· Saldo final: <strong>${frappe.format(s.final_qty || 0, { fieldtype: "Float" })}</strong>
					${cc ? ` · Valorizado final: <strong>${this._money(s.final_value)}</strong> (${frappe.utils.escape_html(s.cost_basis_label || "")})` : ""}`);
				if (!rows.length) { $tbody.html(`<tr><td colspan="${cc ? 11 : 8}" style="text-align:center;color:#adb5bd;padding:20px;">Sin movimientos en el rango.</td></tr>`); return; }
				const TC = { Entrada: "#28a745", Salida: "#e03e2d", Transferencia: "#5e64ff" };
				$tbody.html(rows.map((row) => `
<tr>
  <td>${frappe.utils.escape_html(row.posting_date || "")}</td>
  <td>${frappe.utils.escape_html(row.voucher_no || "")}</td>
  <td><span style="color:${TC[row.movement_type_label] || "#333"};font-weight:600;">${frappe.utils.escape_html(row.movement_type_label)}</span></td>
  <td>${frappe.utils.escape_html(row.warehouse || "")}</td>
  <td>${row.qty_in ? frappe.format(row.qty_in, { fieldtype: "Float" }) : ""}</td>
  <td>${row.qty_out ? frappe.format(row.qty_out, { fieldtype: "Float" }) : ""}</td>
  <td><strong>${frappe.format(row.balance_qty, { fieldtype: "Float" })}</strong></td>
  ${cc ? `<td>${this._money(row.unit_cost)}</td><td>${this._money(row.movement_value)}</td><td>${this._money(row.balance_value)}</td>` : ""}
  <td>${frappe.utils.escape_html(row.status_label)}</td>
</tr>`).join(""));
			},
		});
	}

	// ── Valuación de Inventario ────────────────────────────────────
	_open_valuacion() { this._render_valuacion(); }

	_render_valuacion() {
		const cc = this._can_costs;
		const warehouses = this.defaults.warehouses || [];
		const filters = `
      <div><label class="inv-label">Almacén</label><select id="inv-val-warehouse" class="inv-select"><option value="">Todos</option>${this._wh_options_html()}</select></div>
      <div style="position:relative;"><label class="inv-label">Grupo de artículo</label><input type="text" id="inv-val-group" class="inv-select" placeholder="Grupo..."></div>
      ${this._desc_filter_html("inv-val-desc")}
      ${this._sucursal_filter_html("inv-val-establecimiento")}
      ${cc ? this._cost_basis_select("inv-val-basis") : ""}`;
		const actions = `<button type="button" id="inv-val-refresh" class="inv-btn inv-btn-primary">Filtrar</button>
      <button type="button" id="inv-val-export" class="inv-btn inv-btn-secondary">Exportar a Excel</button>`;
		const body = `
  <div id="inv-val-summary" style="margin:10px 0;"></div>
  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;overflow-x:auto;">
    <table class="inv-table" style="width:100%;">
      <thead><tr><th>Producto</th><th>Grupo</th><th>Almacén</th><th style="width:100px;">Cantidad</th>
        ${cc ? `<th style="width:110px;">Costo Unit.</th><th style="width:130px;">Valor</th>` : ""}</tr></thead>
      <tbody id="inv-val-tbody"><tr><td colspan="${cc ? 6 : 4}" style="text-align:center;color:#adb5bd;padding:20px;">Filtre para ver la valuación.</td></tr></tbody>
    </table>
  </div>`;
		this.$body.html(this._report_shell("Valuación de Inventario", "foto del valor de existencias", filters, actions, body));
		this.$body.off(); $(document).off(".facexInv");
		this._bind_filter_toggle();
		this.$body.on("click", "#inv-back", () => this._render_shell());
		this.$body.on("click", "#inv-val-refresh", () => this._load_valuacion());
		this.$body.on("click", "#inv-val-export", () => window.open(this._export_url("facex_multi.api.stock_reports.export_stock_valuation_excel", this._valuacion_params()), "_blank"));
	}

	_valuacion_params() {
		return {
			company: this.defaults.company,
			warehouse: this.$body.find("#inv-val-warehouse").val(),
			item_group: this.$body.find("#inv-val-group").val(),
			item_name: this._desc_val("inv-val-desc"),
			establecimiento: this._establecimiento_param("inv-val-establecimiento"),
			cost_basis: this.$body.find("#inv-val-basis").val() || "estandar",
		};
	}

	_load_valuacion() {
		const cc = this._can_costs;
		const $tbody = this.$body.find("#inv-val-tbody");
		$tbody.html(`<tr><td colspan="${cc ? 6 : 4}" style="text-align:center;color:#adb5bd;padding:20px;">Cargando...</td></tr>`);
		frappe.call({
			method: "facex_multi.api.stock_reports.get_stock_valuation", args: this._valuacion_params(),
			callback: (r) => {
				const m = r.message || {};
				const rows = m.rows || [];
				const s = m.summary || {};
				const $sum = this.$body.find("#inv-val-summary");
				if (cc) {
					$sum.html(`
<div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:12px 16px;display:flex;gap:24px;flex-wrap:wrap;font-size:13px;">
  <div>Base: <strong>${frappe.utils.escape_html(s.cost_basis_label || "")}</strong></div>
  <div>Valor total: <strong>${this._money(s.total_value)}</strong></div>
  <div>Saldo contable (Stock): <strong>${this._money(s.gl_balance)}</strong></div>
  <div>Diferencia: <strong style="color:${flt(s.difference) === 0 ? "#28a745" : "#e03e2d"};">${this._money(s.difference)}</strong></div>
</div>`);
				} else { $sum.html(""); }
				if (!rows.length) { $tbody.html(`<tr><td colspan="${cc ? 6 : 4}" style="text-align:center;color:#adb5bd;padding:20px;">Sin existencias.</td></tr>`); return; }
				$tbody.html(rows.map((r2) => `
<tr>
  <td><strong>${frappe.utils.escape_html(r2.item_code)}</strong><br><span style="color:#6c757d;">${frappe.utils.escape_html(r2.item_name || "")}</span></td>
  <td>${frappe.utils.escape_html(r2.item_group || "")}</td>
  <td>${frappe.utils.escape_html(r2.warehouse)}</td>
  <td>${frappe.format(r2.actual_qty, { fieldtype: "Float" })}</td>
  ${cc ? `<td>${this._money(r2.unit_cost)}</td><td>${this._money(r2.stock_value)}</td>` : ""}
</tr>`).join(""));
			},
		});
	}

	// ── Productos por Vencer ───────────────────────────────────────
	_open_vencimientos() { this._render_vencimientos(); }

	_render_vencimientos() {
		const cc = this._can_costs;
		const warehouses = this.defaults.warehouses || [];
		const filters = `
      <div><label class="inv-label">Almacén</label><select id="inv-ven-warehouse" class="inv-select"><option value="">Todos</option>${this._wh_options_html()}</select></div>
      ${this._sucursal_filter_html("inv-ven-establecimiento")}
      ${this._report_item_filter("inv-ven-item", "inv-ven-item-code")}
      ${this._desc_filter_html("inv-ven-desc")}
      <div><label class="inv-label">Días hacia adelante</label><input type="number" id="inv-ven-days" class="inv-select" value="30" min="0" style="width:120px;"></div>
      <div><label class="inv-label">&nbsp;</label><label style="display:flex;align-items:center;gap:6px;font-size:13px;"><input type="checkbox" id="inv-ven-expired" checked> Incluir vencidos</label></div>`;
		const actions = `<button type="button" id="inv-ven-refresh" class="inv-btn inv-btn-primary">Filtrar</button>
      <button type="button" id="inv-ven-export" class="inv-btn inv-btn-secondary">Exportar a Excel</button>`;
		const body = `
  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;overflow-x:auto;">
    <table class="inv-table" style="width:100%;">
      <thead><tr><th>Lote</th><th>Producto</th><th>Almacén</th><th style="width:90px;">Cantidad</th>
        <th style="width:110px;">Vence</th><th style="width:80px;">Días</th><th style="width:110px;">Estado</th>
        ${cc ? `<th style="width:120px;">Valor</th>` : ""}</tr></thead>
      <tbody id="inv-ven-tbody"><tr><td colspan="${cc ? 8 : 7}" style="text-align:center;color:#adb5bd;padding:20px;">Filtre para ver los lotes.</td></tr></tbody>
    </table>
  </div>`;
		this.$body.html(this._report_shell("Productos por Vencer / Lotes Caducados", "", filters, actions, body));
		this.$body.off(); $(document).off(".facexInv");
		this._bind_filter_toggle();
		this._bind_report_item_filter("inv-ven-item", "inv-ven-item-code");
		this.$body.on("click", "#inv-back", () => this._render_shell());
		this.$body.on("click", "#inv-ven-refresh", () => this._load_vencimientos());
		this.$body.on("click", "#inv-ven-export", () => window.open(this._export_url("facex_multi.api.stock_reports.export_expiring_batches_excel", this._vencimientos_params()), "_blank"));
	}

	_vencimientos_params() {
		return {
			company: this.defaults.company,
			warehouse: this.$body.find("#inv-ven-warehouse").val(),
			item_code: this.$body.find("#inv-ven-item-code").val(),
			item_name: this._desc_val("inv-ven-desc"),
			establecimiento: this._establecimiento_param("inv-ven-establecimiento"),
			days_ahead: this.$body.find("#inv-ven-days").val() || 30,
			include_expired: this.$body.find("#inv-ven-expired").is(":checked") ? 1 : 0,
		};
	}

	_load_vencimientos() {
		const cc = this._can_costs;
		const $tbody = this.$body.find("#inv-ven-tbody");
		$tbody.html(`<tr><td colspan="${cc ? 8 : 7}" style="text-align:center;color:#adb5bd;padding:20px;">Cargando...</td></tr>`);
		frappe.call({
			method: "facex_multi.api.stock_reports.get_expiring_batches", args: this._vencimientos_params(),
			callback: (r) => {
				const rows = (r.message || {}).rows || [];
				if (!rows.length) { $tbody.html(`<tr><td colspan="${cc ? 8 : 7}" style="text-align:center;color:#adb5bd;padding:20px;">Sin lotes por vencer en el rango.</td></tr>`); return; }
				$tbody.html(rows.map((row) => `
<tr>
  <td><strong>${frappe.utils.escape_html(row.batch_no)}</strong></td>
  <td>${frappe.utils.escape_html(row.item_code)}<br><span style="color:#6c757d;">${frappe.utils.escape_html(row.item_name || "")}</span></td>
  <td>${frappe.utils.escape_html(row.warehouse)}</td>
  <td>${frappe.format(row.qty, { fieldtype: "Float" })}</td>
  <td>${frappe.utils.escape_html(String(row.expiry_date || ""))}</td>
  <td>${row.days_to_expiry}</td>
  <td class="${row.bucket === "Vencido" ? "inv-bucket-vencido" : ""}">${frappe.utils.escape_html(row.bucket)}</td>
  ${cc ? `<td>${this._money(row.stock_value)}</td>` : ""}
</tr>`).join(""));
			},
		});
	}

	// ── Rotación y Análisis ABC ────────────────────────────────────
	_open_rotacion_abc() { this._render_rotacion_abc(); }

	_render_rotacion_abc() {
		const cc = this._can_costs;
		const warehouses = this.defaults.warehouses || [];
		const filters = `
      <div><label class="inv-label">Desde</label><input type="date" id="inv-abc-from" class="inv-select" value="${frappe.datetime.add_days(frappe.datetime.get_today(), -90)}"></div>
      <div><label class="inv-label">Hasta</label><input type="date" id="inv-abc-to" class="inv-select" value="${frappe.datetime.get_today()}"></div>
      ${this._wh_ms_html("inv-abc-warehouse")}
      <div><label class="inv-label">Grupo de artículo</label><input type="text" id="inv-abc-group" class="inv-select" placeholder="Grupo..."></div>
      ${this._desc_filter_html("inv-abc-desc")}
      ${this._sucursal_filter_html("inv-abc-establecimiento")}
      ${this._owner_filter_html("inv-abc-owner")}
      ${cc ? this._cost_basis_select("inv-abc-basis") : ""}`;
		const actions = `<button type="button" id="inv-abc-refresh" class="inv-btn inv-btn-primary">Filtrar</button>
      <button type="button" id="inv-abc-export" class="inv-btn inv-btn-secondary">Exportar a Excel</button>`;
		const body = `
  <div id="inv-abc-summary" style="margin:10px 0;font-size:13px;color:#495057;"></div>
  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;overflow-x:auto;">
    <table class="inv-table" style="width:100%;">
      <thead><tr><th>Producto</th><th>Grupo</th><th style="width:100px;">Consumo</th><th style="width:100px;">Stock Final</th>
        <th style="width:90px;">Rotación</th><th style="width:70px;">ABC</th>
        ${cc ? `<th style="width:120px;">Valor Consumo</th><th style="width:90px;">% Pareto</th>` : ""}</tr></thead>
      <tbody id="inv-abc-tbody"><tr><td colspan="${cc ? 8 : 6}" style="text-align:center;color:#adb5bd;padding:20px;">Filtre para ver la rotación.</td></tr></tbody>
    </table>
  </div>`;
		this.$body.html(this._report_shell("Rotación y Análisis ABC", "por valor de consumo del periodo", filters, actions, body));
		this.$body.off(); $(document).off(".facexInv");
		this._bind_filter_toggle();
		this.$body.on("click", "#inv-back", () => this._render_shell());
		this.$body.on("click", "#inv-abc-refresh", () => this._load_rotacion_abc());
		this.$body.on("click", "#inv-abc-export", () => window.open(this._export_url("facex_multi.api.stock_reports.export_stock_turnover_abc_excel", this._rotacion_abc_params()), "_blank"));
	}

	_rotacion_abc_params() {
		return {
			company: this.defaults.company,
			from_date: this.$body.find("#inv-abc-from").val(),
			to_date: this.$body.find("#inv-abc-to").val(),
			warehouse: this._ms_values("inv-abc-warehouse"),
			item_group: this.$body.find("#inv-abc-group").val(),
			item_name: this._desc_val("inv-abc-desc"),
			establecimiento: this._establecimiento_param("inv-abc-establecimiento"),
			cost_basis: this.$body.find("#inv-abc-basis").val() || "estandar",
			owners: this._owner_param("inv-abc-owner"),
		};
	}

	_load_rotacion_abc() {
		const cc = this._can_costs;
		const $tbody = this.$body.find("#inv-abc-tbody");
		$tbody.html(`<tr><td colspan="${cc ? 8 : 6}" style="text-align:center;color:#adb5bd;padding:20px;">Cargando...</td></tr>`);
		frappe.call({
			method: "facex_multi.api.stock_reports.get_stock_turnover_abc", args: this._rotacion_abc_params(),
			callback: (r) => {
				const m = r.message || {};
				this._inv_corte(m, "#inv-abc-from");
				const rows = m.rows || [];
				const s = m.summary || {};
				this.$body.find("#inv-abc-summary").html(`Clase A: <strong>${s.count_a || 0}</strong> · Clase B: <strong>${s.count_b || 0}</strong> · Clase C: <strong>${s.count_c || 0}</strong>${cc ? ` · Valor total de consumo: <strong>${this._money(s.total_consumo_valor)}</strong> (${frappe.utils.escape_html(s.cost_basis_label || "")})` : ""}`);
				if (!rows.length) { $tbody.html(`<tr><td colspan="${cc ? 8 : 6}" style="text-align:center;color:#adb5bd;padding:20px;">Sin datos en el periodo.</td></tr>`); return; }
				$tbody.html(rows.map((row) => `
<tr>
  <td><strong>${frappe.utils.escape_html(row.item_code)}</strong><br><span style="color:#6c757d;">${frappe.utils.escape_html(row.item_name || "")}</span></td>
  <td>${frappe.utils.escape_html(row.item_group || "")}</td>
  <td>${frappe.format(row.consumo, { fieldtype: "Float" })}</td>
  <td>${frappe.format(row.stock_final, { fieldtype: "Float" })}</td>
  <td>${flt(row.rotacion).toFixed(2)}</td>
  <td><span class="inv-abc-badge inv-abc-${row.abc}">${row.abc}</span></td>
  ${cc ? `<td>${this._money(row.consumo_valor)}</td><td>${row.pareto_pct == null ? "—" : flt(row.pareto_pct).toFixed(1) + "%"}</td>` : ""}
</tr>`).join(""));
			},
		});
	}

	// ── Entradas por Proveedor ─────────────────────────────────────
	_open_entradas_proveedor() { this._render_entradas_proveedor(); }

	_render_entradas_proveedor() {
		const cc = this._can_costs;
		const filters = `
      <div><label class="inv-label">Desde</label><input type="date" id="inv-ep-from" class="inv-select" value="${frappe.datetime.month_start()}"></div>
      <div><label class="inv-label">Hasta</label><input type="date" id="inv-ep-to" class="inv-select" value="${frappe.datetime.month_end()}"></div>
      <div><label class="inv-label">Proveedor</label><input type="text" id="inv-ep-supplier" class="inv-select" placeholder="Nombre exacto del proveedor..."></div>
      ${this._report_item_filter("inv-ep-item", "inv-ep-item-code")}
      ${this._desc_filter_html("inv-ep-desc")}
      ${this._sucursal_filter_html("inv-ep-establecimiento")}
      ${this._owner_filter_html("inv-ep-owner", "compras")}`;
		const actions = `<button type="button" id="inv-ep-refresh" class="inv-btn inv-btn-primary">Filtrar</button>
      <button type="button" id="inv-ep-export" class="inv-btn inv-btn-secondary">Exportar a Excel</button>`;
		const body = `
  <div id="inv-ep-summary" style="margin:10px 0;font-size:13px;color:#495057;"></div>
  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;overflow-x:auto;">
    <table class="inv-table" style="width:100%;">
      <thead><tr><th>Proveedor</th><th>Producto</th><th style="width:100px;">Cantidad</th><th style="width:110px;">Últ. Fecha</th><th style="width:90px;">Facturas</th>
        ${cc ? `<th style="width:120px;">Monto Neto</th><th style="width:110px;">Costo Unit. Prom.</th>` : ""}</tr></thead>
      <tbody id="inv-ep-tbody"><tr><td colspan="${cc ? 7 : 5}" style="text-align:center;color:#adb5bd;padding:20px;">Filtre para ver las entradas.</td></tr></tbody>
    </table>
  </div>`;
		this.$body.html(this._report_shell("Entradas por Proveedor", "vía Facturas de Compra validadas", filters, actions, body));
		this.$body.off(); $(document).off(".facexInv");
		this._bind_filter_toggle();
		this._bind_report_item_filter("inv-ep-item", "inv-ep-item-code");
		this.$body.on("click", "#inv-back", () => this._render_shell());
		this.$body.on("click", "#inv-ep-refresh", () => this._load_entradas_proveedor());
		this.$body.on("click", "#inv-ep-export", () => window.open(this._export_url("facex_multi.api.stock_reports.export_receipts_by_supplier_excel", this._entradas_proveedor_params()), "_blank"));
	}

	_entradas_proveedor_params() {
		return {
			company: this.defaults.company,
			from_date: this.$body.find("#inv-ep-from").val(),
			to_date: this.$body.find("#inv-ep-to").val(),
			supplier: this.$body.find("#inv-ep-supplier").val(),
			item_code: this.$body.find("#inv-ep-item-code").val(),
			item_name: this._desc_val("inv-ep-desc"),
			establecimiento: this._establecimiento_param("inv-ep-establecimiento"),
			owners: this._owner_param("inv-ep-owner"),
		};
	}

	_load_entradas_proveedor() {
		const cc = this._can_costs;
		const $tbody = this.$body.find("#inv-ep-tbody");
		$tbody.html(`<tr><td colspan="${cc ? 7 : 5}" style="text-align:center;color:#adb5bd;padding:20px;">Cargando...</td></tr>`);
		frappe.call({
			method: "facex_multi.api.stock_reports.get_receipts_by_supplier", args: this._entradas_proveedor_params(),
			callback: (r) => {
				const m = r.message || {};
				this._inv_corte(m, "#inv-ep-from");
				const rows = m.rows || [];
				const s = m.summary || {};
				this.$body.find("#inv-ep-summary").html(`Cantidad total: <strong>${frappe.format(s.total_qty || 0, { fieldtype: "Float" })}</strong>${cc ? ` · Monto neto total: <strong>${this._money(s.total_net)}</strong>` : ""}`);
				if (!rows.length) { $tbody.html(`<tr><td colspan="${cc ? 7 : 5}" style="text-align:center;color:#adb5bd;padding:20px;">Sin entradas en el rango.</td></tr>`); return; }
				$tbody.html(rows.map((row) => `
<tr>
  <td>${frappe.utils.escape_html(row.supplier || "")}</td>
  <td>${frappe.utils.escape_html(row.item_code)}<br><span style="color:#6c757d;">${frappe.utils.escape_html(row.item_name || "")}</span></td>
  <td>${frappe.format(row.qty, { fieldtype: "Float" })}</td>
  <td>${frappe.utils.escape_html(String(row.last_date || ""))}</td>
  <td>${row.invoice_count}</td>
  ${cc ? `<td>${this._money(row.net_amount)}</td><td>${this._money(row.avg_net_rate)}</td>` : ""}
</tr>`).join(""));
			},
		});
	}

	// ══════════════════════════════════════════════
	// Maestro de Ítems
	// ══════════════════════════════════════════════
	_open_maestro_items() {
		this._mi_start = 0;
		this._render_maestro_items();
	}

	_render_maestro_items() {
		const p = this.defaults.permissions || {};
		const body = `
  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;margin-bottom:12px;display:flex;gap:12px;flex-wrap:wrap;align-items:flex-end;">
    <div><label class="inv-label">Código</label><input type="text" id="inv-mi-codigo" class="inv-select"></div>
    <div><label class="inv-label">Nombre</label><input type="text" id="inv-mi-nombre" class="inv-select"></div>
    <div><label class="inv-label">Grupo</label><input type="text" id="inv-mi-grupo" class="inv-select"></div>
    <button type="button" id="inv-mi-search" class="inv-btn inv-btn-primary">Buscar</button>
    ${p.crea_items ? `<button type="button" id="inv-mi-new" class="inv-btn inv-btn-secondary">+ Nuevo producto</button>` : ""}
  </div>
  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;overflow-x:auto;">
    <table class="inv-table" style="width:100%;">
      <thead><tr><th>Código</th><th>Nombre</th><th>Grupo</th><th style="width:80px;">UOM</th><th style="width:110px;">Gestión</th><th style="width:90px;">Estado</th><th style="width:200px;"></th></tr></thead>
      <tbody id="inv-mi-tbody"><tr><td colspan="7" style="text-align:center;color:#adb5bd;padding:20px;">Busque productos.</td></tr></tbody>
    </table>
    <div id="inv-mi-pager" style="margin-top:10px;text-align:center;"></div>
  </div>`;
		this.$body.html(this._report_shell("Maestro de Ítems", "catálogo de productos", "", "", body));
		this.$body.off(); $(document).off(".facexInv");
		this.$body.on("click", "#inv-back", () => this._render_shell());
		this.$body.on("click", "#inv-mi-search", () => { this._mi_start = 0; this._load_maestro_items(); });
		this.$body.on("click", "#inv-mi-new", () => this._maestro_item_dialog(null));
		this.$body.on("click", ".inv-mi-edit", (e) => this._maestro_item_dialog($(e.currentTarget).data("code")));
		this.$body.on("click", ".inv-mi-del", (e) => this._maestro_item_delete($(e.currentTarget).data("code")));
		this.$body.on("click", ".inv-mi-label", (e) => this._maestro_item_etiqueta($(e.currentTarget).data("code")));
		this.$body.on("click", ".inv-mi-page", (e) => { this._mi_start = $(e.currentTarget).data("start"); this._load_maestro_items(); });
		this._load_maestro_items();
	}

	_load_maestro_items() {
		const $tbody = this.$body.find("#inv-mi-tbody");
		$tbody.html(`<tr><td colspan="7" style="text-align:center;color:#adb5bd;padding:20px;">Cargando...</td></tr>`);
		const p = this.defaults.permissions || {};
		const etiba = this._etiba_disponible();
		const PAGE = 20;
		frappe.call({
			method: "facex_multi.api.item.search_items_maintenance",
			args: {
				company: this.defaults.company, start: this._mi_start || 0, page_length: PAGE,
				codigo: this.$body.find("#inv-mi-codigo").val(),
				nombre: this.$body.find("#inv-mi-nombre").val(),
				grupo: this.$body.find("#inv-mi-grupo").val(),
			},
			callback: (r) => {
				const m = r.message || {};
				const rows = m.rows || [];
				if (!rows.length) { $tbody.html(`<tr><td colspan="7" style="text-align:center;color:#adb5bd;padding:20px;">Sin resultados.</td></tr>`); this.$body.find("#inv-mi-pager").html(""); return; }
				$tbody.html(rows.map((row) => `
<tr>
  <td><strong>${frappe.utils.escape_html(row.name)}</strong></td>
  <td>${frappe.utils.escape_html(row.item_name || "")}</td>
  <td>${frappe.utils.escape_html(row.item_group || "")}</td>
  <td>${frappe.utils.escape_html(row.stock_uom || "")}</td>
  <td>${frappe.utils.escape_html(row.gestionado_por || "")}</td>
  <td>${row.disabled ? `<span style="color:#e03e2d;">Inactivo</span>` : `<span style="color:#28a745;">Activo</span>`}</td>
  <td style="white-space:nowrap;">
    ${etiba ? `<button type="button" class="inv-btn inv-btn-secondary inv-mi-label" data-code="${frappe.utils.escape_html(row.name)}" style="padding:2px 8px;" title="Imprimir etiqueta (eTIBA) con vista previa">e-Imprimir</button>` : ""}
    ${p.modifica_items ? `<button type="button" class="inv-btn inv-btn-secondary inv-mi-edit" data-code="${frappe.utils.escape_html(row.name)}" style="padding:2px 8px;">Editar</button>` : ""}
    ${p.modifica_items ? `<button type="button" class="inv-btn inv-btn-danger inv-mi-del" data-code="${frappe.utils.escape_html(row.name)}" style="padding:2px 8px;">✕</button>` : ""}
  </td>
</tr>`).join(""));
				const total = m.total || 0;
				const start = this._mi_start || 0;
				const pager = [];
				if (start > 0) pager.push(`<button type="button" class="inv-btn inv-btn-secondary inv-mi-page" data-start="${Math.max(0, start - PAGE)}">&larr; Anterior</button>`);
				pager.push(`<span style="margin:0 10px;color:#6c757d;">${start + 1}–${Math.min(total, start + rows.length)} de ${total}</span>`);
				if (start + PAGE < total) pager.push(`<button type="button" class="inv-btn inv-btn-secondary inv-mi-page" data-start="${start + PAGE}">Siguiente &rarr;</button>`);
				this.$body.find("#inv-mi-pager").html(pager.join(""));
			},
		});
	}

	_maestro_item_dialog(item_code) {
		const cc = this._can_costs;
		const exige_fam = !!(this.defaults.permissions || {}).exige_familia_item;
		const fields = [
			{ fieldtype: "Data", fieldname: "item_code", label: "Código", reqd: 1, read_only: !!item_code },
			{ fieldtype: "Data", fieldname: "item_name", label: "Nombre", reqd: 1 },
			{
				fieldtype: "Link", fieldname: "item_group", label: "Grupo de artículo", options: "Item Group",
				only_select: 1,
				get_query: () => ({
					or_filters: [
						["bfel_company", "=", this.defaults.company],
						["bfel_company_null", "=", 0],
					],
				}),
			},
			{
				fieldtype: "Link", fieldname: "familia", label: "Familia", options: "FacEx Familia de Precio",
				reqd: exige_fam ? 1 : 0,
				get_query: () => ({ filters: { bfel_company: this.defaults.company, activa: 1 } }),
				description: "Agrupa los ítems que comparten precio y costo. Al crear un ítem nuevo con familia se le generan solos sus precios.",
			},
			{
				// Visible solo si la compañía maneja plantilla exenta (p. ej. disfavil).
				fieldtype: "Select", fieldname: "tipo_familia", label: "Tipo (IVA)", hidden: 1,
				options: "\nGENERICO\nETICO",
				description: "GENERICO = exento de IVA · ETICO = con IVA 12%.",
			},
			{ fieldtype: "Link", fieldname: "stock_uom", label: "UOM (unidad)", options: "UOM", only_select: 1 },
			{
				fieldtype: "Select", fieldname: "gestionado_por", label: "Gestión de stock", options: "General\nLote\nSerie", default: "General",
				// Serie/Lote siempre son inventariables.
				change: () => {
					if (!dlg) return;
					const forced = ["Serie", "Lote"].includes(dlg.get_value("gestionado_por"));
					if (forced) dlg.set_value("is_stock_item", 1);
					dlg.set_df_property("is_stock_item", "read_only", forced ? 1 : 0);
				},
			},
			{
				// Producto nuevo: sigue a «Manejar Inventario» de la compañía.
				fieldtype: "Check", fieldname: "is_stock_item", label: "Inventariable",
				default: item_code ? 0 : (parseInt(((this.defaults || {}).company_config || {}).maneja_inventario || 0, 10) ? 1 : 0),
			},
			// Imagen principal: solo al crear (las demás se agregan desde FacEx Clásico / Item).
			...(item_code ? [] : [{ fieldtype: "Attach Image", fieldname: "image", label: "Imagen principal" }]),
		];
		if (cc) fields.push({ fieldtype: "Currency", fieldname: "costo_estandar", label: "Costo Estándar (FacEx)" });
		let dlg = null;
		dlg = new frappe.ui.Dialog({
			title: item_code ? "Editar producto" : "Nuevo producto",
			fields,
			// e-Imprimir (eTIBA) solo sobre productos ya guardados.
			...(item_code && this._etiba_disponible() ? {
				secondary_action_label: "e-Imprimir",
				secondary_action: () => this._maestro_item_etiqueta(item_code),
			} : {}),
			primary_action_label: "Guardar",
			primary_action: (v) => {
				dlg.get_primary_btn().prop("disabled", true);
				frappe.call({
					method: "facex_multi.api.item.create_or_update_item",
					args: { data_json: JSON.stringify(dlg.fields_dict.tipo_familia.df.hidden ? Object.assign({}, v, { tipo_familia: undefined }) : Object.assign({}, v, { tipo_familia: v.tipo_familia || "" })), company: this.defaults.company },
					callback: (r) => {
						dlg.get_primary_btn().prop("disabled", false);
						if (r.exc) return;
						frappe.show_alert({ message: "Producto guardado.", indicator: "green" });
						dlg.hide();
						this._load_maestro_items();
						const code = r.message && r.message.item_code;
						if (!item_code && code) this._maestro_item_dialog(code);
					},
					error: () => dlg.get_primary_btn().prop("disabled", false),
				});
			},
		});
		if (item_code) {
			frappe.call({
				method: "facex_multi.api.item.get_item",
				args: { name: item_code, company: this.defaults.company },
				callback: (r) => {
					const it = r.message || {};
					dlg.set_values({
						item_code: it.item_code || item_code,
						item_name: it.item_name || "",
						item_group: it.item_group || "",
						familia: it.familia || "",
						stock_uom: it.stock_uom || "",
						gestionado_por: it.has_serial_no ? "Serie" : (it.has_batch_no ? "Lote" : "General"),
						is_stock_item: it.is_stock_item ? 1 : 0,
						costo_estandar: it.costo_estandar || 0,
						tipo_familia: it.tipo_familia || "",
					});
				},
			});
		}
		frappe.call({
			method: "facex_multi.api.exencion.get_clasificacion_iva",
			args: { company: this.defaults.company },
			callback: (r) => { if (r.message && r.message.disponible) dlg.set_df_property("tipo_familia", "hidden", 0); },
		});
		dlg.show();
	}

	_etiba_disponible() {
		return !!(facex_multi.etiqueta_etiba && facex_multi.etiqueta_etiba.disponible());
	}

	_maestro_item_etiqueta(item_code) {
		// Diálogo compartido con FacEx Clásico (public/js/etiqueta_etiba.js):
		// formato/cantidad/serie + vista previa de la etiqueta antes de imprimir.
		facex_multi.etiqueta_etiba.abrir({ item_code, company: this.defaults.company, vista_previa: true });
	}

	_maestro_item_delete(item_code) {
		frappe.confirm(`¿Eliminar permanentemente el producto <strong>${frappe.utils.escape_html(item_code)}</strong>?`, () => {
			frappe.call({
				method: "facex_multi.api.item.delete_item",
				args: { item_code, company: this.defaults.company },
				callback: (r) => { if (!r.exc) { frappe.show_alert({ message: "Producto eliminado.", indicator: "orange" }); this._load_maestro_items(); } },
			});
		});
	}

	// ══════════════════════════════════════════════
	// Costos a Ítems
	// ══════════════════════════════════════════════
	_open_costos_items() {
		this._ci_start = 0;
		this._ci_dirty = {};
		this._ci_familias = [];
		this._render_costos_items();
	}

	_render_costos_items() {
		const body = `
  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;margin-bottom:12px;display:flex;gap:12px;flex-wrap:wrap;align-items:flex-end;">
    <div><label class="inv-label">Código</label><input type="text" id="inv-ci-codigo" class="inv-select"></div>
    <div><label class="inv-label">Grupo</label><input type="text" id="inv-ci-grupo" class="inv-select"></div>
    <div><label class="inv-label">Familia</label><select id="inv-ci-familia" class="inv-select"><option value="">(todas)</option></select></div>
    <div><label class="inv-label">UOM</label><input type="text" id="inv-ci-uom" class="inv-select" style="width:100px;"></div>
    <label style="display:flex;align-items:center;gap:6px;font-size:13px;"><input type="checkbox" id="inv-ci-con"> Solo con costo</label>
    <label style="display:flex;align-items:center;gap:6px;font-size:13px;"><input type="checkbox" id="inv-ci-sin"> Solo sin costo</label>
    <button type="button" id="inv-ci-search" class="inv-btn inv-btn-primary">Buscar</button>
    <button type="button" id="inv-ci-export" class="inv-btn inv-btn-secondary">Exportar a Excel</button>
    <button type="button" id="inv-ci-save" class="inv-btn inv-btn-primary" style="margin-left:auto;">Guardar cambios</button>
  </div>
  <div class="card" id="inv-ci-familia-box" style="display:none;background:#eef4ff;border:1px solid #b9d0ff;border-radius:6px;padding:12px 16px;margin-bottom:12px;gap:12px;flex-wrap:wrap;align-items:flex-end;">
    <div style="flex:1 1 auto;font-size:13px;color:#1b4b91;">
      <strong>Aplicar a toda la familia</strong><br>
      <span>Asigna el mismo Costo Estándar a <b>todos</b> los ítems de la familia seleccionada (se guarda de inmediato).</span>
    </div>
    <div><label class="inv-label">Costo para la familia</label><input type="number" min="0" step="any" id="inv-ci-familia-costo" class="inv-select" style="width:150px;"></div>
    <button type="button" id="inv-ci-familia-apply" class="inv-btn inv-btn-primary">Aplicar a la familia</button>
  </div>
  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;overflow-x:auto;">
    <table class="inv-table" style="width:100%;">
      <thead><tr><th>Código</th><th>Nombre</th><th>Grupo</th><th style="width:110px;">Familia</th><th style="width:80px;">UOM</th>
        <th style="width:150px;">Costo Estándar (FacEx)</th><th style="width:130px;">Prom. Ponderado</th><th style="width:130px;">Última Compra</th></tr></thead>
      <tbody id="inv-ci-tbody"><tr><td colspan="8" style="text-align:center;color:#adb5bd;padding:20px;">Busque productos.</td></tr></tbody>
    </table>
    <div id="inv-ci-pager" style="margin-top:10px;text-align:center;"></div>
  </div>`;
		this.$body.html(this._report_shell("Costos a Ítems", "Costo Estándar FacEx editable · promedio ponderado y última compra como referencia", "", "", body));
		this.$body.off(); $(document).off(".facexInv");
		this.$body.on("click", "#inv-back", () => this._render_shell());
		this.$body.on("click", "#inv-ci-search", () => { this._ci_start = 0; this._ci_dirty = {}; this._load_costos_items(); });
		this.$body.on("click", ".inv-ci-page", (e) => { this._ci_start = $(e.currentTarget).data("start"); this._load_costos_items(); });
		this.$body.on("change", ".inv-ci-cost", (e) => { this._ci_dirty[$(e.currentTarget).data("code")] = flt(e.currentTarget.value); });
		this.$body.on("click", "#inv-ci-save", () => this._save_costos_items());
		this.$body.on("change", "#inv-ci-familia", () => {
			const fam = this.$body.find("#inv-ci-familia").val();
			this.$body.find("#inv-ci-familia-box").css("display", fam ? "flex" : "none");
		});
		this.$body.on("click", "#inv-ci-familia-apply", () => this._apply_costo_familia());
		this.$body.on("click", "#inv-ci-export", () => window.open(this._export_url("facex_multi.api.item.export_item_costs_maintenance_excel", this._costos_items_params()), "_blank"));
		frappe.call({
			method: "facex_multi.api.familia.list_familia_codes",
			args: { company: this.defaults.company },
			callback: (r) => {
				this._ci_familias = r.message || [];
				const $sel = this.$body.find("#inv-ci-familia");
				this._ci_familias.forEach((f) => $sel.append(`<option value="${frappe.utils.escape_html(f.familia)}">${frappe.utils.escape_html(f.familia)}${f.descripcion ? " — " + frappe.utils.escape_html(f.descripcion) : ""}</option>`));
			},
		});
		this._load_costos_items();
	}

	_apply_costo_familia() {
		const familia = this.$body.find("#inv-ci-familia").val();
		const costo = flt(this.$body.find("#inv-ci-familia-costo").val());
		if (!familia) return;
		if (!(costo >= 0)) { frappe.msgprint("Indique un costo válido."); return; }
		frappe.call({
			method: "facex_multi.api.familia.get_familia_members",
			args: { familia, company: this.defaults.company },
			callback: (r) => {
				const m = r.message || {};
				let warn = "";
				if (m.disabled) warn += `<br><span style="color:#c0392b;">${m.disabled} deshabilitado(s) también recibirán el costo.</span>`;
				frappe.confirm(
					`Se asignará <b>Costo Estándar = ${format_currency(costo)}</b> a los <b>${m.count}</b> ítem(s) de la familia <b>${frappe.utils.escape_html(familia)}</b>.${warn}<br><br>Se guarda de inmediato. ¿Continuar?`,
					() => {
						frappe.call({
							method: "facex_multi.api.familia.apply_familia_costo",
							args: { familia, costo, company: this.defaults.company },
							freeze: true, freeze_message: "Aplicando costo a la familia…",
							callback: (res) => {
								if (res.exc) return;
								const d = res.message || {};
								frappe.show_alert({ message: `${(d.updated || []).length} ítem(s) actualizados.`, indicator: "green" });
								this._ci_dirty = {};
								this._load_costos_items();
							},
						});
					}
				);
			},
		});
	}

	_costos_items_params() {
		return {
			company: this.defaults.company,
			codigo: this.$body.find("#inv-ci-codigo").val(),
			grupo: this.$body.find("#inv-ci-grupo").val(),
			familia: this.$body.find("#inv-ci-familia").val(),
			uom: this.$body.find("#inv-ci-uom").val(),
			con_costo: this.$body.find("#inv-ci-con").is(":checked") ? 1 : 0,
			sin_costo: this.$body.find("#inv-ci-sin").is(":checked") ? 1 : 0,
		};
	}

	_load_costos_items() {
		const $tbody = this.$body.find("#inv-ci-tbody");
		$tbody.html(`<tr><td colspan="8" style="text-align:center;color:#adb5bd;padding:20px;">Cargando...</td></tr>`);
		const PAGE = 50;
		frappe.call({
			method: "facex_multi.api.item.get_item_costs_maintenance",
			args: { ...this._costos_items_params(), start: this._ci_start || 0, page_length: PAGE },
			callback: (r) => {
				const m = r.message || {};
				const rows = m.rows || [];
				if (!rows.length) { $tbody.html(`<tr><td colspan="8" style="text-align:center;color:#adb5bd;padding:20px;">Sin resultados.</td></tr>`); this.$body.find("#inv-ci-pager").html(""); return; }
				$tbody.html(rows.map((row) => {
					const dirty = this._ci_dirty[row.item_code];
					const val = dirty !== undefined ? dirty : row.costo_estandar;
					return `
<tr>
  <td><strong>${frappe.utils.escape_html(row.item_code)}</strong></td>
  <td>${frappe.utils.escape_html(row.item_name || "")}</td>
  <td>${frappe.utils.escape_html(row.item_group || "")}</td>
  <td>${frappe.utils.escape_html(row.familia || "")}</td>
  <td>${frappe.utils.escape_html(row.stock_uom || "")}</td>
  <td><input type="number" min="0" step="any" class="inv-e-field inv-ci-cost inv-maint-editable" data-code="${frappe.utils.escape_html(row.item_code)}" value="${val || ""}" placeholder="0.00"></td>
  <td style="text-align:right;color:#6c757d;">${frappe.format(row.costo_ponderado, { fieldtype: "Currency" })}</td>
  <td style="text-align:right;color:#6c757d;">${frappe.format(row.costo_ultima_compra, { fieldtype: "Currency" })}</td>
</tr>`;
				}).join(""));
				const total = m.total || 0;
				const start = this._ci_start || 0;
				const pager = [];
				if (start > 0) pager.push(`<button type="button" class="inv-btn inv-btn-secondary inv-ci-page" data-start="${Math.max(0, start - PAGE)}">&larr; Anterior</button>`);
				pager.push(`<span style="margin:0 10px;color:#6c757d;">${start + 1}–${Math.min(total, start + rows.length)} de ${total}</span>`);
				if (start + PAGE < total) pager.push(`<button type="button" class="inv-btn inv-btn-secondary inv-ci-page" data-start="${start + PAGE}">Siguiente &rarr;</button>`);
				this.$body.find("#inv-ci-pager").html(pager.join(""));
			},
		});
	}

	_save_costos_items() {
		const rows = Object.keys(this._ci_dirty).map((code) => ({ item_code: code, costo_estandar: this._ci_dirty[code] }));
		if (!rows.length) { frappe.show_alert({ message: "No hay cambios para guardar.", indicator: "orange" }); return; }
		frappe.call({
			method: "facex_multi.api.item.save_item_costs",
			args: { rows_json: JSON.stringify(rows), company: this.defaults.company },
			freeze: true, freeze_message: "Guardando costos…",
			callback: (r) => {
				if (r.exc) return;
				const m = r.message || {};
				frappe.show_alert({ message: `${(m.updated || []).length} ítem(s) actualizado(s).`, indicator: "green" });
				if ((m.errors || []).length) frappe.msgprint({ title: "Errores", message: m.errors.map((e) => `${e.item_code}: ${e.error}`).join("<br>"), indicator: "red" });
				this._ci_dirty = {};
				this._load_costos_items();
			},
		});
	}

	// ══════════════════════════════════════════════
	// Almacenes
	// ══════════════════════════════════════════════
	_open_almacenes() { this._load_almacenes_and_render(); }

	_load_almacenes_and_render() {
		frappe.call({
			method: "facex_multi.api.warehouse.list_warehouses_maintenance",
			args: { company: this.defaults.company },
			callback: (r) => {
				if (r.exc) { this._render_shell(); return; }
				this._almacenes_data = r.message || {};
				this._render_almacenes();
			},
		});
	}

	_render_almacenes() {
		const d = this._almacenes_data || {};
		const ws = d.warehouses || [];
		const body = `
  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;margin-bottom:12px;display:flex;gap:12px;align-items:center;">
    <button type="button" id="inv-al-new" class="inv-btn inv-btn-primary">+ Nuevo almacén</button>
    <span style="font-size:12.5px;color:#6c757d;">Solo se pueden eliminar almacenes sin movimientos de inventario.</span>
  </div>
  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;overflow-x:auto;">
    <table class="inv-table" style="width:100%;">
      <thead><tr><th>Almacén</th><th>Grupo padre</th><th style="width:160px;">Sucursal</th><th style="width:140px;">Tipo</th><th style="width:90px;">Estado</th><th style="width:150px;"></th></tr></thead>
      <tbody>
      ${ws.filter(w => w.is_group).map(g => `<tr style="background:#f8f9fa;"><td colspan="6"><strong>${frappe.utils.escape_html(g.warehouse_name)}</strong> <span style="color:#adb5bd;">(grupo)</span></td></tr>
        ${ws.filter(w => !w.is_group && w.parent_warehouse === g.name).map(w => this._almacen_row(w)).join("")}`).join("")}
      ${ws.filter(w => !w.is_group && !ws.some(g => g.is_group && g.name === w.parent_warehouse)).map(w => this._almacen_row(w)).join("")}
      </tbody>
    </table>
  </div>`;
		this.$body.html(this._report_shell("Almacenes", "alta, edición y baja de almacenes", "", "", body));
		this.$body.off(); $(document).off(".facexInv");
		this.$body.on("click", "#inv-back", () => this._render_shell());
		this.$body.on("click", "#inv-al-new", () => this._almacen_dialog(null));
		this.$body.on("click", ".inv-al-edit", (e) => this._almacen_dialog($(e.currentTarget).data("name")));
		this.$body.on("click", ".inv-al-del", (e) => this._almacen_delete($(e.currentTarget).data("name")));
	}

	_almacen_row(w) {
		return `
<tr>
  <td>${frappe.utils.escape_html(w.warehouse_name)}</td>
  <td style="color:#6c757d;">${frappe.utils.escape_html(w.parent_warehouse || "—")}</td>
  <td>${frappe.utils.escape_html(this._est_name(w.bfel_establecimiento) || "—")}</td>
  <td>${frappe.utils.escape_html(w.bfel_tipo_almacen || "—")}</td>
  <td>${w.disabled ? `<span style="color:#e03e2d;">Inactivo</span>` : `<span style="color:#28a745;">Activo</span>`}</td>
  <td>
    <button type="button" class="inv-btn inv-btn-secondary inv-al-edit" data-name="${frappe.utils.escape_html(w.name)}" style="padding:2px 8px;">Editar</button>
    <button type="button" class="inv-btn inv-btn-danger inv-al-del" data-name="${frappe.utils.escape_html(w.name)}" style="padding:2px 8px;" ${w.has_movements ? "disabled title='Tiene movimientos'" : ""}>✕</button>
  </td>
</tr>`;
	}

	_est_name(id) {
		if (!id) return "";
		const e = (this._almacenes_data.establishments || []).find((x) => x.id === id);
		return e ? e.nombre : id;
	}

	_almacen_dialog(name) {
		const d = this._almacenes_data || {};
		const estOpts = ["\n"].concat((d.establishments || []).map((e) => `${e.id}`)).join("\n");
		const fields = [
			{ fieldtype: "Data", fieldname: "warehouse_name", label: "Nombre del almacén", reqd: 1 },
			{ fieldtype: "Select", fieldname: "parent_warehouse", label: "Grupo padre", options: [""].concat((d.groups || []).map((g) => g.name)).join("\n"), reqd: !name ? 0 : 0 },
			{ fieldtype: "Select", fieldname: "bfel_establecimiento", label: "Sucursal (Establecimiento)", options: estOpts },
			{ fieldtype: "Select", fieldname: "bfel_tipo_almacen", label: "Tipo de Almacén", options: ["\n"].concat(d.tipo_almacen_options || []).join("\n") },
		];
		if (name) fields.push({ fieldtype: "Check", fieldname: "disabled", label: "Inactivo" });
		const dlg = new frappe.ui.Dialog({
			title: name ? "Editar almacén" : "Nuevo almacén",
			fields,
			primary_action_label: "Guardar",
			primary_action: (v) => {
				const payload = { ...v, company: this.defaults.company };
				dlg.get_primary_btn().prop("disabled", true);
				frappe.call({
					method: name ? "facex_multi.api.warehouse.update_warehouse" : "facex_multi.api.warehouse.create_warehouse",
					args: name ? { name, payload: JSON.stringify(payload) } : { payload: JSON.stringify(payload) },
					callback: (r) => {
						dlg.get_primary_btn().prop("disabled", false);
						if (!r.exc) { frappe.show_alert({ message: "Almacén guardado.", indicator: "green" }); dlg.hide(); this._load_almacenes_and_render(); }
					},
					error: () => dlg.get_primary_btn().prop("disabled", false),
				});
			},
		});
		if (name) {
			const w = (d.warehouses || []).find((x) => x.name === name) || {};
			dlg.set_values({
				warehouse_name: w.warehouse_name || "",
				parent_warehouse: w.parent_warehouse || "",
				bfel_establecimiento: w.bfel_establecimiento || "",
				bfel_tipo_almacen: w.bfel_tipo_almacen || "",
				disabled: w.disabled ? 1 : 0,
			});
		}
		dlg.show();
	}

	_almacen_delete(name) {
		frappe.confirm(`¿Eliminar el almacén <strong>${frappe.utils.escape_html(name)}</strong>?`, () => {
			frappe.call({
				method: "facex_multi.api.warehouse.delete_warehouse",
				args: { name, company: this.defaults.company },
				callback: (r) => { if (!r.exc) { frappe.show_alert({ message: "Almacén eliminado.", indicator: "orange" }); this._load_almacenes_and_render(); } },
			});
		});
	}

	// ══════════════════════════════════════════════
	// Recepción de Traslados en Tránsito (Por Recibir / Por Devolver)
	// ══════════════════════════════════════════════
	_open_recepcion_traslados() {
		this._rt_tab = "recibir";
		this._render_recepcion();
	}

	_render_recepcion() {
		this.$body.html(`
<div id="inv-rt-app" style="max-width:1300px;margin:0 auto;padding:16px 8px;">
  <div style="display:flex;align-items:center;gap:10px;margin-bottom:16px;">
    <button type="button" id="inv-back" class="inv-btn inv-btn-secondary">&larr; Volver</button>
    <div style="font-size:16px;font-weight:600;color:#333;">Recepción de Traslados</div>
    <div style="font-size:12.5px;color:#6c757d;">${frappe.utils.escape_html(this.defaults.company)} · tránsito: ${frappe.utils.escape_html((this.defaults.permissions || {}).transito_por_defecto || "")}</div>
  </div>
  <div class="inv-tabs">
    <div class="inv-tab ${this._rt_tab === "recibir" ? "inv-tab-active" : ""}" data-rttab="recibir">Por Recibir</div>
    <div class="inv-tab ${this._rt_tab === "devolver" ? "inv-tab-active" : ""}" data-rttab="devolver">Por Devolver</div>
  </div>
  <div id="inv-rt-body"></div>
</div>
<style>${INV_STYLES}</style>`);
		this.$body.off(); $(document).off(".facexInv");
		this.$body.on("click", "#inv-back", () => this._render_shell());
		this.$body.on("click", ".inv-tab[data-rttab]", (e) => {
			this._rt_tab = $(e.currentTarget).data("rttab");
			this._render_recepcion();
		});
		if (this._rt_tab === "recibir") this._load_rt_pendientes();
		else this._load_rt_devoluciones();
	}

	// ── Por Recibir ───────────────────────────────────────────────
	_load_rt_pendientes() {
		const $b = this.$body.find("#inv-rt-body");
		$b.html(`<div style="text-align:center;color:#adb5bd;padding:30px;">Cargando...</div>`);
		frappe.call({
			method: "facex_multi.api.traslados.list_traslados_pendientes",
			args: { company: this.defaults.company },
			callback: (r) => {
				const rows = (r.message || {}).rows || [];
				if (!rows.length) { $b.html(`<div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:30px;text-align:center;color:#6c757d;">No hay traslados pendientes de recibir en su tránsito.</div>`); return; }
				$b.html(`
<div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;overflow-x:auto;">
  <table class="inv-table" style="width:100%;">
    <thead><tr><th>Traslado</th><th style="width:100px;">Fecha</th><th>Bodega Origen</th><th style="width:70px;">Ítems</th><th style="width:110px;">Unid. Pend.</th><th style="width:190px;">Estado</th><th style="width:90px;"></th></tr></thead>
    <tbody>
    ${rows.map(row => `<tr>
      <td><strong>${frappe.utils.escape_html(row.name)}</strong></td>
      <td>${frappe.utils.escape_html(row.posting_date)}</td>
      <td>${frappe.utils.escape_html(row.from_warehouse || "")}</td>
      <td>${row.item_count}</td>
      <td>${frappe.format(row.unidades_pendientes, { fieldtype: "Float" })}</td>
      <td>${this._rt_estado_badge({
        recepcion_estado: (row.es_devolucion ? "Devolución · " : "") + (row.estado === "Sin iniciar" ? "por confirmar (usted)"
          : row.estado === "Pendiente" ? "recibido parcial, resto por confirmar (usted)" : row.estado),
        recepcion_tono: row.es_devolucion ? "return" : (row.estado === "Sin iniciar" ? "pending" : "partial"),
      })}</td>
      <td><button type="button" class="inv-btn inv-btn-primary inv-rt-open" data-se="${frappe.utils.escape_html(row.name)}" style="padding:3px 10px;">Recibir</button></td>
    </tr>`).join("")}
    </tbody>
  </table>
</div>`);
				$b.find(".inv-rt-open").on("click", (e) => this._open_rt_recepcion($(e.currentTarget).data("se")));
			},
		});
	}

	_open_rt_recepcion(stock_entry) {
		frappe.call({
			method: "facex_multi.api.traslados.get_traslado_para_recepcion",
			args: { stock_entry, company: this.defaults.company },
			freeze: true,
			callback: (r) => {
				if (r.exc) return;
				const d = r.message;
				this._rt_rec = {
					stock_entry,
					destinos: d.destinos || [],
					motivos: d.motivos || [],
					destino: d.destino_defecto || "",
					rows: (d.items || []).map((it) => ({
						...it,
						recibido: 0,
						resto: "devolucion",
						motivo: "",
					})),
					from_warehouse: d.from_warehouse,
					transito: d.transito,
					comentario: d.comentario || "",
					creado: d.creado || "",
					creado_por: d.creado_por || "",
				};
				this._render_rt_recepcion_detalle();
			},
		});
	}

	_render_rt_recepcion_detalle() {
		const rec = this._rt_rec;
		const $b = this.$body.find("#inv-rt-body");
		$b.html(`
<div style="display:flex;align-items:center;gap:10px;margin-bottom:12px;">
  <button type="button" id="inv-rt-back" class="inv-btn inv-btn-secondary">&larr; Lista</button>
  <div style="font-size:13px;color:#495057;">Traslado <strong>${frappe.utils.escape_html(rec.stock_entry)}</strong> · ${frappe.utils.escape_html(rec.from_warehouse || "")} → ${frappe.utils.escape_html(rec.transito || "")}</div>
</div>
${rec.comentario ? `<div style="background:#fff8e1;border:1px solid #f5c518;border-left:5px solid #f5c518;border-radius:6px;padding:12px 16px;margin-bottom:12px;">
  <div style="font-size:11px;color:#6c5a00;margin-bottom:4px;">Comentario del traslado · ${frappe.utils.escape_html(rec.creado_por)} · ${frappe.utils.escape_html(frappe.datetime.str_to_user(rec.creado))}</div>
  <div style="font-weight:700;font-size:14px;color:#3b2f00;white-space:pre-wrap;">${frappe.utils.escape_html(rec.comentario)}</div>
</div>` : ""}
<div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;margin-bottom:12px;display:flex;gap:16px;flex-wrap:wrap;align-items:flex-end;">
  <div style="flex:1;min-width:240px;">
    <label class="inv-label">Escanear (QR / código de barras / código de ítem)</label>
    <input type="text" id="inv-rt-scan" class="inv-select" style="width:100%;" autocomplete="off" placeholder="Escanee o teclee y presione Enter...">
  </div>
  <div>
    <label class="inv-label">Bodega destino <span style="color:#e03e2d;">*</span></label>
    <select id="inv-rt-destino" class="inv-select" style="min-width:220px;">
      ${rec.destinos.map(w => `<option value="${frappe.utils.escape_html(w)}" ${w === rec.destino ? "selected" : ""}>${frappe.utils.escape_html(w)}</option>`).join("")}
    </select>
  </div>
</div>
<div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;margin-bottom:12px;overflow-x:auto;">
  <table class="inv-table" style="width:100%;"><thead><tr>
    <th>Producto</th><th style="width:90px;">Enviado</th><th style="width:90px;">Pendiente</th>
    <th style="width:110px;">Recibido</th><th style="width:160px;">Resto</th><th style="width:190px;">Motivo devolución</th>
  </tr></thead><tbody id="inv-rt-tbody"></tbody></table>
</div>
<div style="display:flex;justify-content:flex-end;gap:10px;flex-wrap:wrap;">
  ${cint((this.defaults.permissions || {}).puede_autorellenar_recepcion)
    ? `<button type="button" id="inv-rt-autorellenar" class="inv-btn" style="background:#f5c518;border:1px solid #d9a900;color:#3b2f00;font-weight:600;" title="Marca como recibida toda la cantidad pendiente de cada línea">Auto rellenar cantidad recibida</button>` : ""}
  <button type="button" id="inv-rt-aceptar" class="inv-btn inv-btn-primary">Aceptar</button>
</div>`);
		this._render_rt_recepcion_rows();
		$b.find("#inv-rt-back").on("click", () => this._render_recepcion());
		$b.find("#inv-rt-destino").on("change", (e) => { rec.destino = e.target.value; });
		const $scan = $b.find("#inv-rt-scan");
		facex_multi.scanner.attach($scan);
		$scan.on("keydown", (e) => {
			if (e.key !== "Enter") return;
			e.preventDefault();
			const code = $scan.val().trim();
			$scan.val("");
			if (code) this._rt_scan(code);
		});
		setTimeout(() => $scan.focus(), 100);
		$b.on("change", ".inv-rt-recibido", (e) => {
			const i = +$(e.currentTarget).data("i");
			const row = rec.rows[i];
			row.recibido = Math.max(0, Math.min(flt(e.currentTarget.value), row.qty_pendiente));
			this._render_rt_recepcion_rows();
		});
		$b.on("change", ".inv-rt-resto", (e) => {
			rec.rows[+$(e.currentTarget).data("i")].resto = e.target.value;
			this._render_rt_recepcion_rows();
		});
		$b.on("change", ".inv-rt-motivo", (e) => {
			rec.rows[+$(e.currentTarget).data("i")].motivo = e.target.value;
		});
		$b.find("#inv-rt-aceptar").on("click", () => this._rt_aceptar());
		// Atajo para quien no necesita confirmar línea por línea (permiso
		// puede_autorellenar_recepcion): todo lo pendiente queda como recibido.
		$b.find("#inv-rt-autorellenar").on("click", () => {
			rec.rows.forEach((row) => { row.recibido = flt(row.qty_pendiente); });
			this._render_rt_recepcion_rows();
			frappe.show_alert({ message: "Cantidad recibida rellenada con lo pendiente de cada línea.", indicator: "green" });
		});
	}

	_render_rt_recepcion_rows() {
		const rec = this._rt_rec;
		const $tb = this.$body.find("#inv-rt-tbody");
		$tb.html(rec.rows.map((row, i) => {
			const parcial = row.recibido < row.qty_pendiente;
			return `
<tr class="inv-rt-row ${row._flash ? "inv-row-scan" : ""}">
  <td class="inv-rt-prod"><strong>${frappe.utils.escape_html(row.item_code)}</strong> <span style="color:#6c757d;">${frappe.utils.escape_html(row.item_name || "")}</span>
    ${row.batch_no ? `<br><span style="color:#6c757d;font-size:11px;">Lote ${frappe.utils.escape_html(row.batch_no)}</span>` : ""}
    ${row.has_serial_no ? `<br><span style="color:#ff9f43;font-size:11px;">Por serie — se recibe completo</span>` : ""}</td>
  <td data-label="Enviado">${this._qty_txt(row.qty_enviada)}</td>
  <td data-label="Pendiente">${this._qty_txt(row.qty_pendiente)}</td>
  <td data-label="Recibido"><input type="number" min="0" step="any" class="inv-e-field inv-rt-recibido" data-i="${i}" value="${row.recibido || ""}" ${row.has_serial_no ? "readonly" : ""} style="width:90px;"></td>
  <td data-label="Resto" class="${parcial ? "" : "inv-e-na"}">${parcial ? `<select class="inv-select inv-rt-resto" data-i="${i}" style="width:150px;">
      <option value="devolucion" ${row.resto === "devolucion" ? "selected" : ""}>Devolución</option>
      <option value="recepcion" ${row.resto === "recepcion" ? "selected" : ""}>Recepción posterior</option>
    </select>` : `<span style="color:#adb5bd;">—</span>`}</td>
  <td data-label="Motivo" class="${(parcial && row.resto === "devolucion") ? "" : "inv-e-na"}">${(parcial && row.resto === "devolucion") ? `<select class="inv-select inv-rt-motivo" data-i="${i}" style="width:180px;">
      <option value="">(sin motivo)</option>
      ${rec.motivos.map(m => `<option value="${frappe.utils.escape_html(m.name)}" ${m.name === row.motivo ? "selected" : ""}>${frappe.utils.escape_html(m.motivo)}</option>`).join("")}
    </select>` : `<span style="color:#adb5bd;">—</span>`}</td>
</tr>`;
		}).join(""));
		rec.rows.forEach((r) => { r._flash = false; });
	}

	// Cantidad legible: 0.5 / 2 / 1.25 (sin «0.500000»).
	_qty_txt(v) {
		return frappe.utils.escape_html(String(Math.round(flt(v) * 1000) / 1000));
	}

	_rt_scan(code) {
		const rec = this._rt_rec;
		frappe.call({
			method: "facex_multi.api.traslados.resolver_codigo_escaneado",
			args: { stock_entry: rec.stock_entry, code, company: this.defaults.company },
			callback: (r) => {
				const m = r.message;
				if (!m) { frappe.show_alert({ message: `No se reconoció «${code}» en este traslado.`, indicator: "orange" }); return; }
				const row = rec.rows.find((x) => x.item_code === m.item_code);
				if (!row) { frappe.show_alert({ message: `${m.item_code} no tiene pendiente en este traslado.`, indicator: "orange" }); return; }
				if (row.has_serial_no) {
					row.recibido = row.qty_pendiente;
				} else if (row.recibido >= row.qty_pendiente) {
					frappe.show_alert({ message: `${row.item_code}: ya alcanzó la cantidad pendiente (${row.qty_pendiente}).`, indicator: "orange" });
					return;
				} else {
					// Tope en lo pendiente (en unidad base puede quedar 0.5: Media Docena).
					row.recibido = Math.min(row.recibido + 1, flt(row.qty_pendiente));
				}
				row._flash = true;
				this._render_rt_recepcion_rows();
				this.$body.find("#inv-rt-scan").focus();
			},
		});
	}

	_rt_aceptar() {
		const rec = this._rt_rec;
		if (!rec.destino) { frappe.show_alert({ message: "Seleccione la bodega destino.", indicator: "orange" }); return; }
		const recibido = rec.rows.reduce((s, r) => s + flt(r.recibido), 0);
		const pendDev = rec.rows.filter(r => r.resto === "devolucion").reduce((s, r) => s + (flt(r.qty_pendiente) - flt(r.recibido)), 0);
		const pendRec = rec.rows.filter(r => r.resto === "recepcion").reduce((s, r) => s + (flt(r.qty_pendiente) - flt(r.recibido)), 0);
		if (recibido <= 0 && pendDev <= 0 && pendRec <= 0) { frappe.show_alert({ message: "No hay nada que procesar.", indicator: "orange" }); return; }

		const items = rec.rows.map((r) => ({
			item_code: r.item_code, batch_no: r.batch_no, serial_no: r.serial_no,
			qty_recibida: flt(r.recibido), resto: r.resto, motivo_devolucion: r.motivo || undefined,
		}));
		const payload = { company: this.defaults.company, stock_entry: rec.stock_entry, destino_warehouse: rec.destino, items };
		const doProc = () => {
			frappe.call({
				method: "facex_multi.api.traslados.procesar_recepcion",
				args: { payload: JSON.stringify(payload) },
				freeze: true, freeze_message: "Procesando recepción…",
				callback: (r) => { if (!r.exc) this._rt_result(r.message, "Recepción procesada"); },
			});
		};
		if (pendDev > 0 || pendRec > 0) {
			frappe.confirm(
				`Se recibirán <strong>${recibido}</strong> unidades. Quedarán <strong>${pendRec}</strong> pendientes de recepción y <strong>${pendDev}</strong> pendientes de devolución. ¿Continuar?`,
				doProc
			);
		} else {
			doProc();
		}
	}

	// ── Por Devolver ──────────────────────────────────────────────
	_load_rt_devoluciones() {
		const $b = this.$body.find("#inv-rt-body");
		$b.html(`<div style="text-align:center;color:#adb5bd;padding:30px;">Cargando...</div>`);
		frappe.call({
			method: "facex_multi.api.traslados.list_devoluciones_pendientes",
			args: { company: this.defaults.company },
			callback: (r) => {
				const rows = (r.message || {}).rows || [];
				if (!rows.length) { $b.html(`<div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:30px;text-align:center;color:#6c757d;">No hay traslados con pendientes de devolución.</div>`); return; }
				$b.html(`
<div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;overflow-x:auto;">
  <table class="inv-table" style="width:100%;">
    <thead><tr><th>Recepción</th><th>Traslado Origen</th><th>Bodega Origen</th><th style="width:130px;">Unid. a Devolver</th><th style="width:190px;">Estado</th><th style="width:90px;"></th></tr></thead>
    <tbody>
    ${rows.map(row => `<tr>
      <td><strong>${frappe.utils.escape_html(row.name)}</strong></td>
      <td>${frappe.utils.escape_html(row.stock_entry_origen || "")}</td>
      <td>${frappe.utils.escape_html(row.almacen_origen || "")}</td>
      <td>${frappe.format(row.total_pendiente_devolucion, { fieldtype: "Float" })}</td>
      <td>${this._rt_estado_badge({ recepcion_estado: "Devolución por confirmar (usted)", recepcion_tono: "return" })}</td>
      <td><button type="button" class="inv-btn inv-btn-primary inv-rt-dev-open" data-rec="${frappe.utils.escape_html(row.name)}" style="padding:3px 10px;">Devolver</button></td>
    </tr>`).join("")}
    </tbody>
  </table>
</div>`);
				$b.find(".inv-rt-dev-open").on("click", (e) => this._open_rt_devolucion($(e.currentTarget).data("rec")));
			},
		});
	}

	_open_rt_devolucion(recepcion) {
		frappe.call({
			method: "facex_multi.api.traslados.get_devolucion_detalle",
			args: { recepcion, company: this.defaults.company },
			freeze: true,
			callback: (r) => {
				if (r.exc) return;
				const d = r.message;
				this._rt_dev = {
					recepcion,
					transito: d.transito,
					destinos: d.destinos || [],
					destino: "",
					rows: (d.items || []).map((it) => ({ ...it, devolver: flt(it.qty_pendiente_devolucion) })),
				};
				this._render_rt_devolucion_detalle();
			},
		});
	}

	_render_rt_devolucion_detalle() {
		const dev = this._rt_dev;
		const $b = this.$body.find("#inv-rt-body");
		$b.html(`
<div style="display:flex;align-items:center;gap:10px;margin-bottom:12px;">
  <button type="button" id="inv-rt-dev-back" class="inv-btn inv-btn-secondary">&larr; Lista</button>
  <div style="font-size:13px;color:#495057;">Recepción <strong>${frappe.utils.escape_html(dev.recepcion)}</strong> · devolución desde ${frappe.utils.escape_html(dev.transito || "")}</div>
</div>
<div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;margin-bottom:12px;">
  <label class="inv-label">Bodega a la que devolverá <span style="color:#e03e2d;">*</span></label>
  <select id="inv-rt-dev-destino" class="inv-select" style="min-width:240px;">
    <option value="">Seleccione...</option>
    ${dev.destinos.map(w => `<option value="${frappe.utils.escape_html(w)}">${frappe.utils.escape_html(w)}</option>`).join("")}
  </select>
</div>
<div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;margin-bottom:12px;overflow-x:auto;">
  <table class="inv-table" style="width:100%;"><thead><tr>
    <th>Producto</th><th style="width:120px;">Pend. Devolución</th><th style="width:110px;">A Devolver</th><th style="width:180px;">Motivo</th>
  </tr></thead><tbody>
  ${dev.rows.map((row, i) => `<tr>
    <td><strong>${frappe.utils.escape_html(row.item_code)}</strong> <span style="color:#6c757d;">${frappe.utils.escape_html(row.item_name || "")}</span>${row.batch_no ? `<br><span style="color:#6c757d;font-size:11px;">Lote ${frappe.utils.escape_html(row.batch_no)}</span>` : ""}</td>
    <td>${frappe.format(row.qty_pendiente_devolucion, { fieldtype: "Float" })}</td>
    <td><input type="number" min="0" step="any" class="inv-e-field inv-rt-dev-qty" data-i="${i}" value="${row.devolver || ""}" ${row.has_serial_no ? "readonly" : ""} style="width:90px;"></td>
    <td>${frappe.utils.escape_html(row.motivo_devolucion || "—")}</td>
  </tr>`).join("")}
  </tbody></table>
</div>
<div style="display:flex;justify-content:flex-end;">
  <button type="button" id="inv-rt-devolver" class="inv-btn inv-btn-primary">Devolver</button>
</div>`);
		$b.find("#inv-rt-dev-back").on("click", () => this._render_recepcion());
		$b.find("#inv-rt-dev-destino").on("change", (e) => { dev.destino = e.target.value; });
		$b.on("change", ".inv-rt-dev-qty", (e) => {
			const i = +$(e.currentTarget).data("i");
			dev.rows[i].devolver = Math.max(0, Math.min(flt(e.currentTarget.value), dev.rows[i].qty_pendiente_devolucion));
			e.currentTarget.value = dev.rows[i].devolver || "";
		});
		$b.find("#inv-rt-devolver").on("click", () => this._rt_devolver());
	}

	_rt_devolver() {
		const dev = this._rt_dev;
		if (!dev.destino) { frappe.show_alert({ message: "Seleccione la bodega de devolución.", indicator: "orange" }); return; }
		const items = dev.rows.filter(r => flt(r.devolver) > 0).map(r => ({
			item_code: r.item_code, batch_no: r.batch_no, serial_no: r.serial_no, qty: flt(r.devolver),
		}));
		if (!items.length) { frappe.show_alert({ message: "Indique cantidades a devolver.", indicator: "orange" }); return; }
		const total = items.reduce((s, r) => s + r.qty, 0);
		frappe.confirm(`¿Devolver <strong>${total}</strong> unidades a <strong>${frappe.utils.escape_html(dev.destino)}</strong>?`, () => {
			frappe.call({
				method: "facex_multi.api.traslados.procesar_devolucion",
				args: { payload: JSON.stringify({ company: this.defaults.company, recepcion: dev.recepcion, almacen_devolucion: dev.destino, items }) },
				freeze: true, freeze_message: "Procesando devolución…",
				callback: (r) => { if (!r.exc) this._rt_result(r.message, "Devolución procesada"); },
			});
		});
	}

	_rt_result(msg, titulo) {
		const $b = this.$body.find("#inv-rt-body");
		const se = (msg || {}).stock_entry_generado;
		$b.html(`
<div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:30px;text-align:center;">
  <div style="font-size:16px;font-weight:600;color:#28a745;margin-bottom:8px;">${titulo}</div>
  ${se ? `<div style="font-size:13px;color:#495057;">Traslado generado: <strong>${frappe.utils.escape_html(se)}</strong></div>` : `<div style="font-size:13px;color:#6c757d;">Sin traslado de stock (no se recibió ninguna unidad).</div>`}
  <div style="font-size:12.5px;color:#6c757d;margin-top:4px;">Recepción ${frappe.utils.escape_html((msg || {}).recepcion || "")}</div>
  <div style="margin-top:6px;">${this._rt_estado_badge({
    recepcion_estado: ({
      "Pendiente": "Quedan unidades por confirmar (pestaña Por Recibir)",
      "Pendiente Devolución": "Quedan unidades por devolver (pestaña Por Devolver)",
      "Cerrado": "Cerrado · no queda nada pendiente",
    })[(msg || {}).estado] || ((msg || {}).estado || ""),
    recepcion_tono: ({ "Pendiente": "partial", "Pendiente Devolución": "return", "Cerrado": "done" })[(msg || {}).estado] || "info",
  })}</div>
  <div style="margin-top:16px;display:flex;gap:10px;justify-content:center;">
    ${se ? `<button type="button" id="inv-rt-print" class="inv-btn inv-btn-secondary">Imprimir traslado</button>` : ""}
    <button type="button" id="inv-rt-done" class="inv-btn inv-btn-primary">Volver a la lista</button>
  </div>
</div>`);
		if (se) $b.find("#inv-rt-print").on("click", () => frappe.utils.print(
			"Stock Entry", se,
			(this.defaults || {}).movimiento_print_format || "Movimiento de Inventario FacEx",
			(this.defaults || {}).letter_head || "",
		));
		$b.find("#inv-rt-done").on("click", () => this._render_recepcion());
	}

	// ──────────────────────────────────────────────
	// Listas de Materiales para Venta (paquetes/kits)
	// ──────────────────────────────────────────────

	_open_lista_materiales() {
		frappe.call({
			method: "facex_multi.api.item.list_listas_materiales",
			args: { company: this.defaults.company },
			freeze: true,
			callback: (r) => {
				this._lm_rows = r.message || [];
				this._render_lista_materiales_list();
			},
		});
	}

	_render_lista_materiales_list() {
		const rows = this._lm_rows || [];

		this.$body.html(`
<div id="inv-lm-app" style="max-width:1000px;margin:0 auto;padding:16px 8px;">

  <div style="display:flex;align-items:center;gap:10px;margin-bottom:16px;flex-wrap:wrap;">
    <button type="button" id="inv-back" class="inv-btn inv-btn-secondary">&larr; Volver</button>
    <div style="font-size:16px;font-weight:600;color:#333;flex:1;">Listas de Materiales</div>
    <button type="button" id="inv-lm-new" class="inv-btn inv-btn-primary">+ Nueva Lista de Materiales</button>
  </div>

  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;overflow-x:auto;">
    <table class="inv-table" style="width:100%;">
      <thead>
        <tr><th>Producto</th><th>Nombre</th><th style="width:120px;">Modo de Stock</th><th style="width:110px;">Estado</th></tr>
      </thead>
      <tbody>
        ${!rows.length ? `<tr><td colspan="4" style="text-align:center;color:#adb5bd;padding:20px;">Sin Listas de Materiales configuradas.</td></tr>` : rows.map(row => `
        <tr class="inv-mov-row" data-edit="${frappe.utils.escape_html(row.item_code)}">
          <td><strong>${frappe.utils.escape_html(row.item_code)}</strong></td>
          <td>${frappe.utils.escape_html(row.item_name || "")}</td>
          <td>${frappe.utils.escape_html(row.modo_stock || "")}</td>
          <td>${row.disabled ? `<span style="color:#adb5bd;">Deshabilitado</span>` : `<span style="color:#28a745;">Activo</span>`}</td>
        </tr>`).join("")}
      </tbody>
    </table>
  </div>

</div>
<style>${INV_STYLES}</style>
		`);

		this._bind_lista_materiales_list_events();
	}

	_bind_lista_materiales_list_events() {
		this.$body.off();
		$(document).off(".facexInv");
		this.$body.on("click", "#inv-back", () => this._render_shell());
		this.$body.on("click", "#inv-lm-new", () => this._open_lista_materiales_form());
		this.$body.on("click", "[data-edit]", (e) => {
			this._open_lista_materiales_form($(e.currentTarget).data("edit"));
		});
	}

	_open_lista_materiales_form(item_code) {
		this._lm_form = {
			item_code: item_code || "",
			item_name: "",
			modo_stock: "",
			items: [],
			uid_counter: 0,
		};

		if (!item_code) {
			this._render_lista_materiales_form();
			return;
		}

		frappe.call({
			method: "facex_multi.api.item.get_lista_materiales_detail",
			args: { item_code },
			freeze: true,
			callback: (r) => {
				const d = r.message || {};
				this._lm_form.modo_stock = d.modo_stock || "";
				(d.items || []).forEach((it) => {
					this._lm_form.uid_counter += 1;
					this._lm_form.items.push({
						uid: this._lm_form.uid_counter,
						item_code: it.item_code,
						item_name: it.item_name,
						qty: it.qty,
						uom: it.uom,
					});
				});
				frappe.call({
					method: "facex_multi.api.item.get_item",
					args: { name: item_code, company: this.defaults.company },
					callback: (r2) => {
						this._lm_form.item_name = (r2.message && r2.message.item_name) || item_code;
						this._render_lista_materiales_form();
					},
				});
			},
		});
	}

	_render_lista_materiales_form() {
		const f = this._lm_form;
		const is_edit = !!f.item_code;

		this.$body.html(`
<div id="inv-lm-form-app" style="max-width:900px;margin:0 auto;padding:16px 8px;">

  <div style="display:flex;align-items:center;gap:10px;margin-bottom:16px;">
    <button type="button" id="inv-lm-back" class="inv-btn inv-btn-secondary">&larr; Volver</button>
    <div style="font-size:16px;font-weight:600;color:#333;">${is_edit ? "Editar" : "Nueva"} Lista de Materiales</div>
  </div>

  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:18px 20px;margin-bottom:16px;">
    <label class="inv-label">Producto Padre</label>
    ${is_edit ? `
    <div style="font-size:14px;margin-top:6px;"><strong>${frappe.utils.escape_html(f.item_code)}</strong> — ${frappe.utils.escape_html(f.item_name || "")}</div>
    ` : `
    <div style="position:relative;max-width:420px;margin-top:6px;">
      <input type="text" id="inv-lm-item-search" class="inv-select" style="width:100%;" placeholder="Buscar producto existente..." autocomplete="off">
      <div id="inv-lm-item-results" class="inv-autocomplete"></div>
    </div>
    <div style="font-size:11.5px;color:#6c757d;margin-top:4px;">Debe ser un producto ya existente. Para crear productos nuevos use Mantenimiento &rarr; Productos.</div>
    `}
  </div>

  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:18px 20px;margin-bottom:16px;">
    <label class="inv-label">Manejo de Stock</label>
    <div style="display:flex;gap:20px;margin-top:10px;flex-wrap:wrap;">
      <label style="display:flex;gap:8px;align-items:flex-start;cursor:pointer;max-width:360px;">
        <input type="radio" name="inv-lm-modo" value="Padre" ${f.modo_stock === "Padre" ? "checked" : ""} style="margin-top:3px;">
        <span><strong>Padre lleva el stock</strong><br><span style="font-size:12px;color:#6c757d;">El producto padre tiene existencia propia. Se carga mediante la operación de Transformación.</span></span>
      </label>
      <label style="display:flex;gap:8px;align-items:flex-start;cursor:pointer;max-width:360px;">
        <input type="radio" name="inv-lm-modo" value="Hijos" ${f.modo_stock === "Hijos" ? "checked" : ""} style="margin-top:3px;">
        <span><strong>Hijos llevan el stock</strong><br><span style="font-size:12px;color:#6c757d;">El padre es solo un agrupador (sin stock propio). Al venderlo se descuentan sus componentes automáticamente.</span></span>
      </label>
    </div>
  </div>

  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:18px 20px;margin-bottom:16px;">
    <label class="inv-label">Buscar componente para agregar</label>
    <div style="position:relative;max-width:420px;margin-top:6px;">
      <input type="text" id="inv-lm-comp-search" class="inv-select" style="width:100%;" placeholder="Código o nombre del producto..." autocomplete="off">
      <div id="inv-lm-comp-results" class="inv-autocomplete"></div>
    </div>
  </div>

  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;margin-bottom:16px;overflow-x:auto;">
    <table class="inv-table" style="width:100%;">
      <thead>
        <tr><th>Producto</th><th style="width:160px;">Cantidad por unidad del padre</th><th style="width:80px;">UOM</th><th style="width:50px;"></th></tr>
      </thead>
      <tbody id="inv-lm-tbody"></tbody>
    </table>
  </div>

  <div style="display:flex;justify-content:space-between;gap:10px;">
    <div>
      ${is_edit ? `<button type="button" id="inv-lm-disable" class="inv-btn inv-btn-danger">Quitar de Listas de Materiales</button>` : ""}
    </div>
    <button type="button" id="inv-lm-save" class="inv-btn inv-btn-primary">Guardar</button>
  </div>

</div>
<style>${INV_STYLES}</style>
		`);

		this._lm_render_component_rows();
		this._bind_lista_materiales_form_events();
	}

	_lm_render_component_rows() {
		const rows = this._lm_form.items;
		const $tbody = this.$body.find("#inv-lm-tbody");
		if (!rows.length) {
			$tbody.html(`<tr><td colspan="4" style="text-align:center;color:#adb5bd;padding:20px;">Busque un producto arriba para agregarlo.</td></tr>`);
			return;
		}
		$tbody.html(rows.map((row) => `
<tr data-row-id="${row.uid}">
  <td><strong>${frappe.utils.escape_html(row.item_code)}</strong><br><span style="color:#6c757d;">${frappe.utils.escape_html(row.item_name || "")}</span></td>
  <td><input type="number" min="0" step="any" class="inv-lm-field" data-field="qty" value="${row.qty}"></td>
  <td>${frappe.utils.escape_html(row.uom || "")}</td>
  <td><span class="inv-row-remove" data-remove="${row.uid}">&times;</span></td>
</tr>`).join(""));
	}

	_bind_lista_materiales_form_events() {
		this.$body.off();
		$(document).off(".facexInv");
		const $body = this.$body;

		$body.on("click", "#inv-lm-back", () => this._open_lista_materiales());

		let _padre_timer = null;
		$body.on("input", "#inv-lm-item-search", (e) => {
			clearTimeout(_padre_timer);
			const val = e.target.value.trim();
			if (val.length < 2) { $body.find("#inv-lm-item-results").hide(); return; }
			_padre_timer = setTimeout(() => {
				frappe.call({
					method: "facex_multi.api.item.search_items",
					args: { txt: val, company: this.defaults.company },
					callback: (r) => {
						const items = r.message || [];
						const $results = $body.find("#inv-lm-item-results");
						if (!items.length) { $results.html(`<div style="color:#adb5bd;">Sin resultados</div>`).show(); return; }
						$results.html(items.map((it) => `
<div data-item='${JSON.stringify(it).replace(/'/g, "&#39;")}'>
  <strong>${frappe.utils.escape_html(it.item_code || it.name)}</strong> — ${frappe.utils.escape_html(it.item_name || "")}
</div>`).join("")).show();
					},
				});
			}, 300);
		});
		$body.on("click", "#inv-lm-item-results div", (e) => {
			const it = $(e.currentTarget).data("item");
			this._lm_form.item_code = it.item_code || it.name;
			this._lm_form.item_name = it.item_name || "";
			$body.find("#inv-lm-item-search").val(`${this._lm_form.item_code} — ${this._lm_form.item_name}`);
			$body.find("#inv-lm-item-results").hide();
		});

		$body.on("change", "input[name='inv-lm-modo']", (e) => {
			this._lm_form.modo_stock = e.target.value;
		});

		let _comp_timer = null;
		$body.on("input", "#inv-lm-comp-search", (e) => {
			clearTimeout(_comp_timer);
			const val = e.target.value.trim();
			if (val.length < 2) { $body.find("#inv-lm-comp-results").hide(); return; }
			_comp_timer = setTimeout(() => {
				frappe.call({
					method: "facex_multi.api.stock.search_items_for_stock",
					args: { txt: val, company: this.defaults.company },
					callback: (r) => {
						const items = r.message || [];
						const $results = $body.find("#inv-lm-comp-results");
						if (!items.length) { $results.html(`<div style="color:#adb5bd;">Sin resultados</div>`).show(); return; }
						$results.html(items.map((it) => `
<div data-item='${JSON.stringify(it).replace(/'/g, "&#39;")}'>
  <strong>${frappe.utils.escape_html(it.item_code)}</strong> — ${frappe.utils.escape_html(it.item_name || "")}
</div>`).join("")).show();
					},
				});
			}, 300);
		});
		$body.on("click", "#inv-lm-comp-results div", (e) => {
			const it = $(e.currentTarget).data("item");
			if (this._lm_form.item_code && it.item_code === this._lm_form.item_code) {
				frappe.show_alert({ message: "El producto padre no puede ser componente de sí mismo.", indicator: "orange" });
				return;
			}
			if (this._lm_form.items.some((r) => r.item_code === it.item_code)) {
				frappe.show_alert({ message: "Ese componente ya fue agregado.", indicator: "orange" });
				return;
			}
			this._lm_form.uid_counter += 1;
			this._lm_form.items.push({
				uid: this._lm_form.uid_counter,
				item_code: it.item_code,
				item_name: it.item_name,
				qty: 1,
				uom: it.stock_uom,
			});
			this._lm_render_component_rows();
			$body.find("#inv-lm-comp-search").val("").focus();
			$body.find("#inv-lm-comp-results").hide();
		});

		$(document).on("click.facexInv", (e) => {
			if (!$(e.target).closest("#inv-lm-item-search, #inv-lm-item-results").length) $body.find("#inv-lm-item-results").hide();
			if (!$(e.target).closest("#inv-lm-comp-search, #inv-lm-comp-results").length) $body.find("#inv-lm-comp-results").hide();
		});

		$body.on("input", ".inv-lm-field", (e) => {
			const uid = $(e.target).closest("tr").data("row-id");
			const row = this._lm_form.items.find((r) => r.uid === uid);
			if (row) row.qty = $(e.target).val();
		});

		$body.on("click", "[data-remove]", (e) => {
			const uid = $(e.currentTarget).data("remove");
			this._lm_form.items = this._lm_form.items.filter((r) => r.uid !== uid);
			this._lm_render_component_rows();
		});

		$body.on("click", "#inv-lm-save", () => this._lm_save());
		$body.on("click", "#inv-lm-disable", () => this._lm_disable());
	}

	_lm_save() {
		const f = this._lm_form;
		if (!f.item_code) { frappe.show_alert({ message: "Seleccione el producto padre.", indicator: "orange" }); return; }
		if (!f.modo_stock) { frappe.show_alert({ message: "Seleccione el modo de manejo de stock.", indicator: "orange" }); return; }
		if (!f.items.length) { frappe.show_alert({ message: "Agregue al menos un componente.", indicator: "orange" }); return; }
		for (const row of f.items) {
			if (!(flt(row.qty) > 0)) {
				frappe.show_alert({ message: `Cantidad inválida para '${row.item_code}'.`, indicator: "orange" });
				return;
			}
		}

		frappe.call({
			method: "facex_multi.api.item.save_lista_materiales",
			args: {
				item_code: f.item_code,
				modo_stock: f.modo_stock,
				items_json: JSON.stringify(f.items.map((r) => ({ item_code: r.item_code, qty: r.qty }))),
				company: this.defaults.company,
			},
			freeze: true,
			freeze_message: "Guardando…",
			callback: (r) => {
				if (!r.message) return;
				frappe.show_alert({ message: "Lista de Materiales guardada.", indicator: "green" });
				this._open_lista_materiales();
			},
		});
	}

	_lm_disable() {
		const item_code = this._lm_form.item_code;
		frappe.confirm(
			`¿Quitar a <strong>${frappe.utils.escape_html(item_code)}</strong> de las Listas de Materiales? Volverá a ser un producto normal.`,
			() => {
				frappe.call({
					method: "facex_multi.api.item.disable_lista_materiales",
					args: { item_code, company: this.defaults.company },
					freeze: true,
					callback: (r) => {
						if (!r.message) return;
						frappe.show_alert({ message: "Lista de Materiales eliminada.", indicator: "green" });
						this._open_lista_materiales();
					},
				});
			}
		);
	}

	// ──────────────────────────────────────────────
	// Transformación (Listas de Materiales en modo 'Padre')
	// ──────────────────────────────────────────────

	_open_transformacion() {
		this._trf = {
			item_code: "",
			item_name: "",
			cantidad: 1,
			components: [],
			target_warehouse: "",
		};
		this._trf_tab = "nueva";
		this._trf_client_token = frappe.utils.get_random(20);
		this._render_transformacion();
	}

	_render_transformacion() {
		const d = this.defaults;
		const t = this._trf;
		// El padre se da de alta en la bodega destino: exige "entrada".
		const warehouses = this._warehouses_for(MOVEMENT_CONFIG.in.ops.target);
		const first_day = frappe.datetime.month_start();
		const last_day = frappe.datetime.month_end();

		this.$body.html(`
<div id="inv-trf-app" style="max-width:1200px;margin:0 auto;padding:16px 8px;">

  <div style="display:flex;align-items:center;gap:10px;margin-bottom:16px;">
    <button type="button" id="inv-back" class="inv-btn inv-btn-secondary">&larr; Volver</button>
    <div style="font-size:16px;font-weight:600;color:#333;">Transformación de Inventario</div>
    <div style="font-size:12.5px;color:#6c757d;">${frappe.utils.escape_html(d.company)}</div>
  </div>

  <div class="inv-tabs">
    <div class="inv-tab ${this._trf_tab === "nueva" ? "inv-tab-active" : ""}" data-ttab="nueva">Nueva Transformación</div>
    <div class="inv-tab ${this._trf_tab === "movs" ? "inv-tab-active" : ""}" data-ttab="movs">Movimientos del Mes</div>
  </div>

  <div id="inv-trf-tab-nueva" style="display:${this._trf_tab === "nueva" ? "" : "none"};">

    <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:18px 20px;margin-bottom:16px;">
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:14px;align-items:end;">
        <div>
          <label class="inv-label">Producto Padre (Lista de Materiales)</label>
          <div style="position:relative;">
            <input type="text" id="inv-trf-item-search" class="inv-select" style="width:100%;" placeholder="Buscar producto..." autocomplete="off" value="${t.item_code ? frappe.utils.escape_html(`${t.item_code} — ${t.item_name}`) : ""}">
            <div id="inv-trf-item-results" class="inv-autocomplete"></div>
          </div>
        </div>
        <div>
          <label class="inv-label">Cantidad a Transformar</label>
          <input type="number" min="0" step="any" id="inv-trf-cantidad" class="inv-select" style="width:100%;" value="${t.cantidad}" ${t.item_code ? "" : "disabled"}>
        </div>
        <div>
          <label class="inv-label">Almacén Destino (Producto Padre) <span style="color:#e03e2d;">*</span></label>
          <select id="inv-trf-warehouse-target" class="inv-select" style="width:100%;" ${t.item_code ? "" : "disabled"}>
            <option value="">Seleccione...</option>
            ${warehouses.map(w => `<option value="${frappe.utils.escape_html(w)}" ${w === t.target_warehouse ? "selected" : ""}>${frappe.utils.escape_html(w)}</option>`).join("")}
          </select>
        </div>
        <div>
          <label class="inv-label">Fecha</label>
          <input type="date" id="inv-trf-date" class="inv-select" style="width:100%;" value="${frappe.datetime.get_today()}">
        </div>
        <div style="grid-column:1/-1;">
          <label class="inv-label">Comentario</label>
          <input type="text" id="inv-trf-remarks" class="inv-select" style="width:100%;" placeholder="Motivo de la transformación (opcional)">
        </div>
      </div>
    </div>

    <div class="card" id="inv-trf-comp-card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;margin-bottom:16px;overflow-x:auto;">
      <table class="inv-table" style="width:100%;">
        <thead>
          <tr>
            <th>Componente</th>
            <th style="width:110px;">Cant. Necesaria</th>
            <th style="width:220px;">Almacén Origen</th>
            <th style="width:140px;">Lote</th>
            <th style="width:200px;">N° de Serie</th>
          </tr>
        </thead>
        <tbody id="inv-trf-tbody"></tbody>
      </table>
    </div>

    <div style="display:flex;justify-content:flex-end;gap:10px;">
      <button type="button" id="inv-trf-save" class="inv-btn inv-btn-primary">Guardar Transformación</button>
    </div>

  </div>

  <div id="inv-trf-tab-movs" style="display:${this._trf_tab === "movs" ? "" : "none"};">

    <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 20px;margin-bottom:16px;display:flex;align-items:flex-end;gap:14px;flex-wrap:wrap;">
      <div>
        <label class="inv-label">Desde</label>
        <input type="date" id="inv-m-from" class="inv-select" value="${first_day}">
      </div>
      <div>
        <label class="inv-label">Hasta</label>
        <input type="date" id="inv-m-to" class="inv-select" value="${last_day}">
      </div>
      <button type="button" id="inv-m-refresh" class="inv-btn inv-btn-secondary">Actualizar</button>
    </div>

    <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;overflow-x:auto;">
      <table class="inv-table" style="width:100%;">
        <thead>
          <tr><th>Documento</th><th>Fecha</th><th style="width:140px;">Usuario</th><th style="width:70px;">Ítems</th><th style="width:110px;">Valor</th><th style="width:90px;">Estado</th><th>Comentario</th></tr>
        </thead>
        <tbody id="inv-m-tbody"><tr><td colspan="7" style="text-align:center;color:#adb5bd;padding:20px;">Cargando...</td></tr></tbody>
      </table>
    </div>

  </div>

</div>
<style>${INV_STYLES}</style>
		`);

		this._trf_render_components();
		this._bind_transformacion_events();
	}

	_trf_render_components() {
		const t = this._trf;
		const $tbody = this.$body.find("#inv-trf-tbody");
		if (!t.item_code) {
			$tbody.html(`<tr><td colspan="5" style="text-align:center;color:#adb5bd;padding:20px;">Busque un producto padre (Lista de Materiales, modo Padre) arriba.</td></tr>`);
			return;
		}
		if (!t.components.length) {
			$tbody.html(`<tr><td colspan="5" style="text-align:center;color:#adb5bd;padding:20px;">Este producto no tiene componentes.</td></tr>`);
			return;
		}
		$tbody.html(t.components.map((c) => {
			const needed = flt(c.qty_per_unit) * flt(t.cantidad);
			const stock_hint = (c.stock || []).map(s => `${frappe.utils.escape_html(s.warehouse)}: ${flt(s.actual_qty)}`).join(" · ") || "Sin existencia";
			return `
<tr data-comp="${frappe.utils.escape_html(c.item_code)}">
  <td><strong>${frappe.utils.escape_html(c.item_code)}</strong><br><span style="color:#6c757d;">${frappe.utils.escape_html(c.item_name || "")}</span></td>
  <td>${needed} ${frappe.utils.escape_html(c.stock_uom || "")}</td>
  <td>
    <select class="inv-select inv-trf-source" data-comp="${frappe.utils.escape_html(c.item_code)}" style="width:100%;">
      <option value="">Seleccione...</option>
      ${this._warehouses_for(MOVEMENT_CONFIG.out.ops.source).map(w => `<option value="${frappe.utils.escape_html(w)}" ${w === c.source_warehouse ? "selected" : ""}>${frappe.utils.escape_html(w)}</option>`).join("")}
    </select>
    <div style="font-size:10.5px;color:#6c757d;margin-top:3px;">${stock_hint}</div>
  </td>
  <td>${c.has_batch_no ? `<input type="text" class="inv-trf-field" data-comp="${frappe.utils.escape_html(c.item_code)}" data-field="batch_no" value="${frappe.utils.escape_html(c.batch_no || "")}" placeholder="Lote">` : `<span style="color:#adb5bd;">—</span>`}</td>
  <td>${c.has_serial_no ? `<input type="text" class="inv-trf-field" data-comp="${frappe.utils.escape_html(c.item_code)}" data-field="serial_no" value="${frappe.utils.escape_html(c.serial_no || "")}" placeholder="Uno por línea o coma">` : `<span style="color:#adb5bd;">—</span>`}</td>
</tr>`;
		}).join(""));
	}

	_bind_transformacion_events() {
		this.$body.off();
		$(document).off(".facexInv");
		const $body = this.$body;

		$body.on("click", "#inv-back", () => this._render_shell());
		$body.on("click", ".inv-tab", (e) => this._switch_transformacion_tab($(e.currentTarget).data("ttab")));
		$body.on("click", "#inv-m-refresh", () => this._load_transformacion_list());
		$body.on("click", ".inv-mov-row", (e) => this._trf_view_detail($(e.currentTarget).data("view")));

		let _timer = null;
		$body.on("input", "#inv-trf-item-search", (e) => {
			clearTimeout(_timer);
			const val = e.target.value.trim();
			if (val.length < 2) { $body.find("#inv-trf-item-results").hide(); return; }
			_timer = setTimeout(() => {
				frappe.call({
					method: "facex_multi.api.stock.search_items_padre_transformables",
					args: { txt: val, company: this.defaults.company },
					callback: (r) => {
						const items = r.message || [];
						const $results = $body.find("#inv-trf-item-results");
						if (!items.length) { $results.html(`<div style="color:#adb5bd;">Sin resultados</div>`).show(); return; }
						$results.html(items.map((it) => `
<div data-item='${JSON.stringify(it).replace(/'/g, "&#39;")}'>
  <strong>${frappe.utils.escape_html(it.item_code)}</strong> — ${frappe.utils.escape_html(it.item_name || "")}
</div>`).join("")).show();
					},
				});
			}, 300);
		});
		$body.on("click", "#inv-trf-item-results div", (e) => {
			const it = $(e.currentTarget).data("item");
			$body.find("#inv-trf-item-results").hide();
			this._trf_load_bom(it.item_code);
		});
		$(document).on("click.facexInv", (e) => {
			if (!$(e.target).closest("#inv-trf-item-search, #inv-trf-item-results").length) $body.find("#inv-trf-item-results").hide();
		});

		$body.on("input", "#inv-trf-cantidad", (e) => {
			this._trf.cantidad = e.target.value;
			this._trf_render_components();
		});
		$body.on("change", "#inv-trf-warehouse-target", (e) => { this._trf.target_warehouse = e.target.value; });
		$body.on("change", ".inv-trf-source", (e) => {
			const comp = $(e.target).data("comp");
			const row = this._trf.components.find((c) => c.item_code === comp);
			if (row) row.source_warehouse = e.target.value;
		});
		$body.on("input", ".inv-trf-field", (e) => {
			const comp = $(e.target).data("comp");
			const field = $(e.target).data("field");
			const row = this._trf.components.find((c) => c.item_code === comp);
			if (row) row[field] = e.target.value;
		});

		$body.on("click", "#inv-trf-save", () => this._trf_save());
	}

	_switch_transformacion_tab(tab) {
		this._trf_tab = tab;
		this.$body.find(".inv-tab").removeClass("inv-tab-active");
		this.$body.find(`.inv-tab[data-ttab="${tab}"]`).addClass("inv-tab-active");
		this.$body.find("#inv-trf-tab-nueva").toggle(tab === "nueva");
		this.$body.find("#inv-trf-tab-movs").toggle(tab === "movs");
		if (tab === "movs") this._load_transformacion_list();
	}

	_trf_load_bom(item_code) {
		frappe.call({
			method: "facex_multi.api.stock.get_lista_materiales_for_transform",
			args: { item_code, company: this.defaults.company },
			freeze: true,
			callback: (r) => {
				if (!r.message) return;
				const d = r.message;
				this._trf.item_code = item_code;
				this._trf.item_name = d.item_name || "";
				this._trf.components = (d.items || []).map((it) => ({
					item_code: it.item_code,
					item_name: it.item_name,
					qty_per_unit: it.qty,
					stock_uom: it.stock_uom,
					has_batch_no: cint(it.has_batch_no),
					has_serial_no: cint(it.has_serial_no),
					stock: it.stock || [],
					source_warehouse: "",
					batch_no: "",
					serial_no: "",
				}));
				this._render_transformacion();
			},
		});
	}

	_trf_save() {
		const t = this._trf;
		if (!t.item_code) { frappe.show_alert({ message: "Seleccione el producto padre.", indicator: "orange" }); return; }
		const cantidad = flt(t.cantidad);
		if (!(cantidad > 0)) { frappe.show_alert({ message: "La cantidad a transformar debe ser mayor a cero.", indicator: "orange" }); return; }
		const target_warehouse = this.$body.find("#inv-trf-warehouse-target").val();
		if (!target_warehouse) { frappe.show_alert({ message: "Seleccione el almacén destino del producto padre.", indicator: "orange" }); return; }
		if (!t.components.length) { frappe.show_alert({ message: "Este producto no tiene componentes configurados.", indicator: "orange" }); return; }
		for (const c of t.components) {
			if (!c.source_warehouse) {
				frappe.show_alert({ message: `Seleccione el almacén origen de '${c.item_code}'.`, indicator: "orange" });
				return;
			}
		}

		const posting_date = this.$body.find("#inv-trf-date").val();
		const remarks = this.$body.find("#inv-trf-remarks").val();

		const payload = {
			company: this.defaults.company,
			item_padre: t.item_code,
			cantidad,
			target_warehouse,
			posting_date,
			remarks,
			componentes: t.components.map((c) => ({
				item_code: c.item_code,
				source_warehouse: c.source_warehouse,
				batch_no: c.batch_no,
				serial_no: c.serial_no,
			})),
		};
		const client_token = this._trf_client_token;

		frappe.confirm(
			`¿Confirmar la transformación de <strong>${cantidad}</strong> unidad(es) de <strong>${frappe.utils.escape_html(t.item_code)}</strong>?`,
			() => {
				frappe.call({
					method: "facex_multi.api.stock.create_transformacion",
					args: { payload: JSON.stringify(payload), client_token },
					freeze: true,
					freeze_message: "Registrando transformación…",
					callback: (r) => {
						if (!r.message) return;
						frappe.show_alert({ message: `Transformación ${r.message.name} registrada.`, indicator: "green" });
						this._open_transformacion();
					},
				});
			}
		);
	}

	_load_transformacion_list() {
		const from_date = this.$body.find("#inv-m-from").val();
		const to_date = this.$body.find("#inv-m-to").val();
		const $tbody = this.$body.find("#inv-m-tbody");
		$tbody.html(`<tr><td colspan="7" style="text-align:center;color:#adb5bd;padding:20px;">Cargando...</td></tr>`);

		frappe.call({
			method: "facex_multi.api.stock.list_stock_entries_transform",
			args: { company: this.defaults.company, from_date, to_date },
			callback: (r) => {
				this._inv_corte(r.message, "#inv-m-from");
				const rows = (r.message && r.message.rows) || [];
				if (!rows.length) {
					$tbody.html(`<tr><td colspan="7" style="text-align:center;color:#adb5bd;padding:20px;">Sin transformaciones en este rango.</td></tr>`);
					return;
				}
				const STATUS = { 0: ["Borrador", "#6c757d"], 1: ["Sometido", "#28a745"], 2: ["Anulado", "#e03e2d"] };
				$tbody.html(rows.map((row) => {
					const [label, color] = STATUS[row.docstatus] || STATUS[0];
					const value_cell = (row.total_incoming_value === null || row.total_incoming_value === undefined)
						? `<span style="color:#adb5bd;">—</span>`
						: frappe.format(row.total_incoming_value, { fieldtype: "Currency" });
					return `
<tr class="inv-mov-row" data-view="${frappe.utils.escape_html(row.name)}">
  <td><strong>${frappe.utils.escape_html(row.name)}</strong></td>
  <td>${frappe.utils.escape_html(row.posting_date || "")}</td>
  <td>${frappe.utils.escape_html(row.owner_name || row.owner || "")}</td>
  <td>${row.item_count}</td>
  <td>${value_cell}</td>
  <td><span style="color:${color};font-weight:600;">${label}</span></td>
  <td>${frappe.utils.escape_html(row.remarks || "")}</td>
</tr>`;
				}).join(""));
			},
		});
	}

	_trf_view_detail(name) {
		frappe.call({
			method: "facex_multi.api.stock.get_stock_entry_detail",
			args: { name },
			freeze: true,
			callback: (r) => {
				if (!r.message) return;
				this._show_transformacion_detail(r.message);
			},
		});
	}

	_show_transformacion_detail(doc) {
		const is_cancelled = cint(doc.docstatus) === 2;
		const padre = doc.items.find((it) => cint(it.is_finished_item));
		const componentes = doc.items.filter((it) => !cint(it.is_finished_item));

		const rows_html = `
<tr style="background:#f0f4ff;">
  <td><strong>${frappe.utils.escape_html(padre ? padre.item_code : "")}</strong><br><span style="color:#6c757d;">${frappe.utils.escape_html(padre ? padre.item_name || "" : "")}</span></td>
  <td>Producido</td>
  <td>+${padre ? flt(padre.qty) : 0} ${frappe.utils.escape_html(padre ? padre.uom || "" : "")}</td>
</tr>
${componentes.map((c) => `
<tr>
  <td><strong>${frappe.utils.escape_html(c.item_code)}</strong><br><span style="color:#6c757d;">${frappe.utils.escape_html(c.item_name || "")}</span></td>
  <td>Consumido</td>
  <td>-${flt(c.qty)} ${frappe.utils.escape_html(c.uom || "")}</td>
</tr>`).join("")}`;

		const d = new frappe.ui.Dialog({
			title: `Transformación ${doc.name}${is_cancelled ? " (Anulado)" : ""}`,
			fields: [
				{
					fieldtype: "HTML",
					fieldname: "detail",
					options: `
<div style="font-size:12.5px;color:#6c757d;margin-bottom:10px;">${frappe.utils.escape_html(doc.posting_date || "")}${doc.remarks ? " · " + frappe.utils.escape_html(doc.remarks) : ""}</div>
<table class="inv-table" style="width:100%;"><thead><tr><th>Producto</th><th style="width:90px;">Tipo</th><th style="width:130px;">Cantidad</th></tr></thead><tbody>${rows_html}</tbody></table>
<style>${INV_STYLES}</style>`,
				},
			],
			primary_action_label: is_cancelled ? "Cerrar" : "Anular",
			primary_action: () => {
				if (is_cancelled) { d.hide(); return; }
				frappe.confirm(`¿Anular la transformación <strong>${doc.name}</strong>? Esta acción no se puede deshacer.`, () => {
					frappe.call({
						method: "facex_multi.api.stock.cancel_stock_entry",
						args: { name: doc.name },
						freeze: true,
						callback: (r) => {
							if (!r.message) return;
							d.hide();
							frappe.show_alert({ message: "Transformación anulada.", indicator: "green" });
							this._load_transformacion_list();
						},
					});
				});
			},
		});
		d.show();
	}

	// ──────────────────────────────────────────────
	// Transformar (padre ← hijos, Borrador → Autorizar)
	// Backend: facex_multi.api.transformar
	// ──────────────────────────────────────────────

	_trn_access() {
		const p = (this.defaults || {}).permissions || {};
		return !!(p.transformar_grabar_borrador || p.transformar_autorizar);
	}

	// Contadores de la tarjeta + banner del inicio (pendientes de autorizar /
	// resoluciones que el creador aún no vio).
	_refresh_trn_badges() {
		if (!this._trn_access()) return;
		frappe.call({
			method: "facex_multi.api.transformar.get_badges",
			args: { company: this.defaults.company },
			callback: (r) => {
				const b = r.message || {};
				this._trn_badges = b;
				const $card = this.$body.find("#inv-card-transformar");
				if ($card.length) {
					const chips = [];
					if (b.pendientes) chips.push(`<span class="inv-trn-chip inv-trn-chip-warn">${b.pendientes} por autorizar</span>`);
					if (b.no_vistos) chips.push(`<span class="inv-trn-chip inv-trn-chip-new">${b.no_vistos} sin leer</span>`);
					if (b.mis_borradores) chips.push(`<span class="inv-trn-chip">${b.mis_borradores} en borrador</span>`);
					$card.find(".inv-trn-chips").html(chips.join(""));
				}
				const $banner = this.$body.find("#inv-trn-banner");
				if ($banner.length) {
					const msgs = [];
					if (b.pendientes) msgs.push(`<div class="inv-trn-banner inv-trn-banner-warn"><span>Hay <strong>${b.pendientes}</strong> documento(s) Transformar pendientes de autorizar.</span><button type="button" class="inv-btn inv-btn-primary" data-trn-open="pendientes">Revisar</button></div>`);
					if (b.no_vistos) msgs.push(`<div class="inv-trn-banner inv-trn-banner-new"><span>Tiene <strong>${b.no_vistos}</strong> transformación(es) resueltas que aún no ha visto.</span><button type="button" class="inv-btn inv-btn-secondary" data-trn-open="mis">Ver</button></div>`);
					$banner.html(msgs.join(""));
				}
				const $tabp = this.$body.find("#inv-trn-count-pend");
				if ($tabp.length) $tabp.text(b.pendientes ? ` (${b.pendientes})` : "");
				const $tabm = this.$body.find("#inv-trn-count-mis");
				if ($tabm.length) $tabm.text(b.no_vistos ? ` (${b.no_vistos} nuevo${b.no_vistos > 1 ? "s" : ""})` : "");
			},
		});
	}

	// Aviso en vivo (Notification Log + publish_realtime del backend).
	_bind_trn_realtime() {
		if (this._trn_rt_bound || !frappe.realtime) return;
		this._trn_rt_bound = true;
		frappe.realtime.on("facex_transformar", (data) => {
			if (!this.defaults || (data && data.company && data.company !== this.defaults.company)) return;
			this._refresh_trn_badges();
			if (this.$body.find("#inv-trn-app").length) this._trn_load_tab();
		});
	}

	// /app/facex-inventario?transformar=TRN-... (link de la notificación).
	_check_url_transformar() {
		if (!this.defaults) return;
		const params = new URLSearchParams(window.location.search);
		const name = params.get("transformar");
		if (!name) return;
		params.delete("transformar");
		const qs = params.toString();
		window.history.replaceState(null, "", window.location.pathname + (qs ? `?${qs}` : ""));
		if (!this._trn_access()) return;
		this._open_transformar("mis", () => this._trn_view(name));
	}

	// /app/facex-inventario?movimiento=SAL-… (enlaces de los informes de FacEx:
	// el documento se abre aquí, nunca en el escritorio de ERPNext).
	_check_url_movimiento() {
		if (!this.defaults) return;
		const params = new URLSearchParams(window.location.search);
		const name = params.get("movimiento");
		if (!name) return;
		params.delete("movimiento");
		const qs = params.toString();
		window.history.replaceState(null, "", window.location.pathname + (qs ? `?${qs}` : ""));
		frappe.call({
			method: "facex_multi.api.stock.get_stock_entry_detail",
			args: { name },
			freeze: true,
			callback: (r) => {
				const doc = r.message;
				if (!doc) return;
				if (MOVEMENT_CONFIG[doc.mode]) this._render_movement_result(doc);
				else this._show_transformacion_detail(doc);
			},
		});
	}

	_open_transformar(tab, after) {
		frappe.call({
			method: "facex_multi.api.transformar.get_context",
			args: { company: this.defaults.company },
			freeze: true,
			callback: (r) => {
				if (!r.message) return;
				const ctx = r.message;
				this._trn_ctx = ctx;
				this._trn_estado = this._trn_estado || "";
				this._trn_tab = tab || (ctx.can_draft ? "nuevo" : "pendientes");
				if (!this._trn_form) this._trn_reset_form();
				this._render_transformar();
				if (after) after();
			},
		});
	}

	_trn_default_wh(list) {
		const def = this._trn_ctx.bodega_por_defecto;
		if (def && list.includes(def)) return def;
		return list.length === 1 ? list[0] : "";
	}

	_trn_reset_form() {
		this._trn_form = {
			name: null,
			item_padre: "", item_name: "", stock_uom: "", uoms: [], uom: "",
			cantidad: 1, has_batch_no: 0, batch_no: "", comentario: "", componentes: [],
			almacen_destino: this._trn_default_wh(this._trn_ctx.almacenes_entrada || []),
			items: [],
		};
		this._trn_uid = 0;
		this._trn_token = frappe.utils.get_random(20);
	}

	_render_transformar() {
		const ctx = this._trn_ctx;
		const tabs = [];
		if (ctx.can_draft || ctx.can_authorize) tabs.push(["nuevo", this._trn_form.name ? `Editar ${frappe.utils.escape_html(this._trn_form.name)}` : "Nueva Transformación"]);
		tabs.push(["mis", `Mis Transformaciones<span id="inv-trn-count-mis"></span>`]);
		if (ctx.can_authorize) {
			tabs.push(["pendientes", `Por Autorizar<span id="inv-trn-count-pend"></span>`]);
			tabs.push(["resueltas", "Resueltas por mí"]);
		}
		this.$body.html(`
<div id="inv-trn-app" style="max-width:1200px;margin:0 auto;padding:16px 8px;">
  <div style="display:flex;align-items:center;gap:10px;margin-bottom:16px;flex-wrap:wrap;">
    <button type="button" id="inv-back" class="inv-btn inv-btn-secondary">&larr; Volver</button>
    <div style="font-size:16px;font-weight:600;color:#333;">Transformar</div>
    <div style="font-size:12.5px;color:#6c757d;">${frappe.utils.escape_html(ctx.company)}</div>
  </div>
  <div class="inv-tabs" style="overflow-x:auto;">
    ${tabs.map(([k, l]) => `<div class="inv-tab ${this._trn_tab === k ? "inv-tab-active" : ""}" data-trn-tab="${k}" style="white-space:nowrap;">${l}</div>`).join("")}
  </div>
  <div id="inv-trn-body"></div>
</div>
<style>${INV_STYLES}</style>`);
		this._bind_transformar_events();
		this._trn_load_tab();
		this._refresh_trn_badges();
	}

	_trn_load_tab() {
		const tab = this._trn_tab;
		if (tab === "nuevo") { this._trn_render_form(); return; }
		const $b = this.$body.find("#inv-trn-body");
		if (tab === "mis") {
			const estados = [["", "Todas"], ["Borrador", "Borrador"], ["Autorizado", "Autorizadas"], ["Rechazado", "Rechazadas"], ["Anulado", "Anuladas"]];
			const con_fecha = !["Borrador", "Rechazado"].includes(this._trn_estado);
			$b.html(`
<div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:14px 18px;margin-bottom:14px;display:flex;align-items:flex-end;gap:12px;flex-wrap:wrap;">
  <div style="display:flex;gap:6px;flex-wrap:wrap;">
    ${estados.map(([v, l]) => `<button type="button" class="inv-btn ${this._trn_estado === v ? "inv-btn-primary" : "inv-btn-secondary"}" data-trn-estado="${v}">${l}</button>`).join("")}
  </div>
  ${con_fecha ? `
  <div><label class="inv-label">Desde</label><br><input type="date" id="inv-trn-from" class="inv-select" value="${this._trn_from || frappe.datetime.month_start()}"></div>
  <div><label class="inv-label">Hasta</label><br><input type="date" id="inv-trn-to" class="inv-select" value="${this._trn_to || frappe.datetime.month_end()}"></div>
  <button type="button" id="inv-trn-refresh" class="inv-btn inv-btn-secondary">Actualizar</button>` : `<span style="font-size:12px;color:#6c757d;">Se muestran todos (trabajo pendiente, sin filtro de fecha).</span>`}
</div>
${this._trn_table_html()}`);
			this._trn_fetch_list("facex_multi.api.transformar.list_mis_transformaciones", {
				estado: this._trn_estado || null,
				from_date: con_fecha ? (this._trn_from || frappe.datetime.month_start()) : null,
				to_date: con_fecha ? (this._trn_to || frappe.datetime.month_end()) : null,
			}, true);
			return;
		}
		if (tab === "pendientes") {
			$b.html(`<div style="font-size:12.5px;color:#6c757d;margin-bottom:10px;">Borradores de la compañía que involucran sus bodegas, del más antiguo al más reciente. Ábralos para autorizar o rechazar.</div>${this._trn_table_html()}`);
			this._trn_fetch_list("facex_multi.api.transformar.list_pendientes", {}, false);
			return;
		}
		if (tab === "resueltas") {
			$b.html(`
<div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:14px 18px;margin-bottom:14px;display:flex;align-items:flex-end;gap:12px;flex-wrap:wrap;">
  <div><label class="inv-label">Desde</label><br><input type="date" id="inv-trn-from" class="inv-select" value="${this._trn_from || frappe.datetime.month_start()}"></div>
  <div><label class="inv-label">Hasta</label><br><input type="date" id="inv-trn-to" class="inv-select" value="${this._trn_to || frappe.datetime.month_end()}"></div>
  <button type="button" id="inv-trn-refresh" class="inv-btn inv-btn-secondary">Actualizar</button>
</div>
${this._trn_table_html()}`);
			this._trn_fetch_list("facex_multi.api.transformar.list_resueltas_por_mi", {
				from_date: this._trn_from || frappe.datetime.month_start(),
				to_date: this._trn_to || frappe.datetime.month_end(),
			}, false);
		}
	}

	_trn_table_html() {
		return `
<div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:12px 14px;overflow-x:auto;">
  <table class="inv-table" style="width:100%;min-width:760px;">
    <thead><tr><th>Documento</th><th style="width:100px;">Estado</th><th>Producto Padre</th><th>Almacén Destino</th><th style="width:60px;">Hijos</th><th>Creado por</th><th>Autorizado / Rechazado por</th></tr></thead>
    <tbody id="inv-trn-tbody"><tr><td colspan="7" style="text-align:center;color:#adb5bd;padding:20px;">Cargando...</td></tr></tbody>
  </table>
</div>`;
	}

	_trn_estado_badge(estado) {
		const cls = { Borrador: "borrador", Autorizado: "autorizado", Rechazado: "rechazado", Anulado: "anulado" }[estado] || "borrador";
		const label = estado === "Borrador" ? "Por autorizar" : estado;
		return `<span class="inv-trn-estado inv-trn-estado-${cls}">${frappe.utils.escape_html(label)}</span>`;
	}

	_trn_fecha(v) {
		return v ? frappe.datetime.str_to_user(String(v).slice(0, 16)) : "";
	}

	_trn_fetch_list(method, args, mark_new) {
		frappe.call({
			method,
			args: { company: this.defaults.company, ...args },
			callback: (r) => {
				const rows = (r.message && r.message.rows) || [];
				const $tbody = this.$body.find("#inv-trn-tbody");
				if (!rows.length) {
					$tbody.html(`<tr><td colspan="7" style="text-align:center;color:#adb5bd;padding:20px;">Sin transformaciones.</td></tr>`);
					return;
				}
				$tbody.html(rows.map((row) => {
					const nuevo = mark_new && !cint(row.visto_por_creador);
					return `
<tr class="inv-mov-row ${nuevo ? "inv-trn-row-new" : ""}" data-trn-view="${frappe.utils.escape_html(row.name)}">
  <td><strong>${frappe.utils.escape_html(row.name)}</strong>${nuevo ? ` <span class="inv-trn-chip inv-trn-chip-new">Nuevo</span>` : ""}</td>
  <td>${this._trn_estado_badge(row.estado)}</td>
  <td>${frappe.utils.escape_html(row.item_padre)} <span style="color:#6c757d;">${frappe.utils.escape_html(row.item_name || "")}</span><br><strong>+${flt(row.cantidad)} ${frappe.utils.escape_html(row.uom || "")}</strong></td>
  <td>${frappe.utils.escape_html(row.almacen_destino || "")}</td>
  <td>${cint(row.hijos)}</td>
  <td>${frappe.utils.escape_html(row.creado_por_nombre || "")}<br><span style="color:#6c757d;font-size:11.5px;">${this._trn_fecha(row.fecha_creacion)}</span></td>
  <td>${frappe.utils.escape_html(row.autorizado_por_nombre || "—")}<br><span style="color:#6c757d;font-size:11.5px;">${this._trn_fecha(row.fecha_autorizacion)}</span></td>
</tr>`;
				}).join(""));
			},
		});
	}

	_bind_transformar_events() {
		this.$body.off();
		$(document).off(".facexInv");
		const $body = this.$body;

		$body.on("click", "#inv-back", () => this._render_shell());
		$body.on("click", "[data-trn-tab]", (e) => {
			this._trn_tab = $(e.currentTarget).data("trn-tab");
			$body.find(".inv-tab").removeClass("inv-tab-active");
			$(e.currentTarget).addClass("inv-tab-active");
			this._trn_load_tab();
		});
		$body.on("click", "[data-trn-estado]", (e) => {
			this._trn_estado = String($(e.currentTarget).data("trn-estado") || "");
			this._trn_load_tab();
		});
		$body.on("click", "#inv-trn-refresh", () => {
			this._trn_from = $body.find("#inv-trn-from").val();
			this._trn_to = $body.find("#inv-trn-to").val();
			this._trn_load_tab();
		});
		$body.on("click", "[data-trn-view]", (e) => this._trn_view($(e.currentTarget).data("trn-view")));

		// Formulario — producto padre
		this._trn_bind_search("#inv-trn-padre-search", "#inv-trn-padre-results", (it) => this._trn_set_padre(it.item_code));
		// Formulario — agregar hijo
		this._trn_bind_search("#inv-trn-hijo-search", "#inv-trn-hijo-results", (it) => this._trn_add_hijo(it.item_code));
		$(document).on("click.facexInv", (e) => {
			if (!$(e.target).closest("#inv-trn-padre-search, #inv-trn-padre-results").length) $body.find("#inv-trn-padre-results").hide();
			if (!$(e.target).closest("#inv-trn-hijo-search, #inv-trn-hijo-results").length) $body.find("#inv-trn-hijo-results").hide();
		});

		$body.on("input change", "[data-trn-f]", (e) => {
			const f = $(e.currentTarget).data("trn-f");
			this._trn_form[f] = e.currentTarget.value;
		});
		$body.on("input change", "[data-trn-h]", (e) => {
			const uid = cint($(e.currentTarget).closest("tr").data("uid"));
			const row = this._trn_form.items.find((x) => x.uid === uid);
			if (!row) return;
			const f = $(e.currentTarget).data("trn-h");
			row[f] = e.currentTarget.value;
			if (f === "uom" || f === "almacen" || f === "cantidad") this._trn_update_hint(row);
		});
		$body.on("click", "[data-trn-remove]", (e) => {
			const uid = cint($(e.currentTarget).closest("tr").data("uid"));
			this._trn_form.items = this._trn_form.items.filter((x) => x.uid !== uid);
			this._trn_render_hijos();
		});
		$body.on("click", "#inv-trn-load-bom", () => this._trn_load_bom());
		$body.on("click", "#inv-trn-cancel-edit", () => { this._trn_reset_form(); this._render_transformar(); });
		$body.on("click", "[data-trn-save]", (e) => this._trn_save(cint($(e.currentTarget).data("trn-save"))));
	}

	_trn_bind_search(input, results, on_pick) {
		const $body = this.$body;
		let timer = null;
		$body.on("input", input, (e) => {
			clearTimeout(timer);
			const val = e.target.value.trim();
			if (val.length < 2) { $body.find(results).hide(); return; }
			timer = setTimeout(() => {
				frappe.call({
					method: "facex_multi.api.stock.search_items_for_stock",
					args: { txt: val, company: this.defaults.company },
					callback: (r) => {
						const items = r.message || [];
						const $res = $body.find(results);
						if (!items.length) { $res.html(`<div style="color:#adb5bd;">Sin resultados</div>`).show(); return; }
						$res.html(items.map((it) => `<div data-code="${frappe.utils.escape_html(it.item_code)}"><strong>${frappe.utils.escape_html(it.item_code)}</strong> — ${frappe.utils.escape_html(it.item_name || "")} <span style="color:#adb5bd;">${frappe.utils.escape_html(it.stock_uom || "")}</span></div>`).join("")).show();
					},
				});
			}, 300);
		});
		$body.on("keydown", input, (e) => {
			if (e.key !== "Enter") return;
			e.preventDefault();
			const $first = $body.find(`${results} div[data-code]`).first();
			if ($first.length) $first.trigger("click");
		});
		$body.on("click", `${results} div[data-code]`, (e) => {
			$body.find(results).hide();
			$body.find(input).val("");
			on_pick({ item_code: String($(e.currentTarget).data("code")) });
		});
	}

	_trn_item_info(item_code) {
		return frappe.xcall("facex_multi.api.transformar.get_item_info", { item_code, company: this.defaults.company });
	}

	_trn_set_padre(item_code) {
		this._trn_item_info(item_code).then((info) => {
			const f = this._trn_form;
			Object.assign(f, {
				item_padre: info.item_code, item_name: info.item_name, stock_uom: info.stock_uom,
				uoms: info.uoms || [], uom: info.stock_uom, has_batch_no: cint(info.has_batch_no),
				batch_no: "", componentes: info.componentes || [],
			});
			this._trn_render_form();
		});
	}

	_trn_new_row(info, extra) {
		this._trn_uid += 1;
		const stock = {};
		(info.stock || []).forEach((s) => { stock[s.warehouse] = flt(s.actual_qty); });
		return {
			uid: this._trn_uid,
			item_code: info.item_code, item_name: info.item_name, stock_uom: info.stock_uom,
			uoms: info.uoms || [{ uom: info.stock_uom, conversion_factor: 1 }],
			uom: info.stock_uom, cantidad: 1,
			almacen: this._trn_default_wh(this._trn_ctx.almacenes_salida || []),
			has_batch_no: cint(info.has_batch_no), has_serial_no: cint(info.has_serial_no),
			batch_no: "", serial_no: "", stock,
			...(extra || {}),
		};
	}

	_trn_add_hijo(item_code) {
		if (item_code === this._trn_form.item_padre) {
			frappe.show_alert({ message: "El producto padre no puede ser también hijo.", indicator: "orange" });
			return;
		}
		const existing = this._trn_form.items.find((x) => x.item_code === item_code);
		if (existing) {
			existing.cantidad = flt(existing.cantidad) + 1;
			this._trn_render_hijos();
			return;
		}
		this._trn_item_info(item_code).then((info) => {
			this._trn_form.items.push(this._trn_new_row(info));
			this._trn_render_hijos();
			this.$body.find("#inv-trn-hijo-search").focus();
		});
	}

	// Sugerencia: si el padre es Lista de Materiales, precarga sus componentes
	// (cantidad por unidad × cantidad del padre); el usuario puede editarlos.
	_trn_load_bom() {
		const f = this._trn_form;
		const comps = f.componentes || [];
		if (!comps.length) return;
		Promise.all(comps.map((c) => this._trn_item_info(c.item_code))).then((infos) => {
			f.items = infos.map((info, i) => this._trn_new_row(info, { cantidad: flt(comps[i].qty) * (flt(f.cantidad) || 1) }));
			this._trn_render_hijos();
		});
	}

	_trn_render_form() {
		const f = this._trn_form;
		const ctx = this._trn_ctx;
		const ent = ctx.almacenes_entrada || [];
		const esc = frappe.utils.escape_html;
		const uom_opts = (f.uoms.length ? f.uoms : [{ uom: f.stock_uom || "", conversion_factor: 1 }])
			.map((u) => `<option value="${esc(u.uom)}" ${u.uom === f.uom ? "selected" : ""}>${esc(u.uom)}${u.conversion_factor !== 1 ? ` (× ${flt(u.conversion_factor)})` : ""}</option>`).join("");
		const buttons = [];
		if (ctx.can_draft) buttons.push(`<button type="button" class="inv-btn ${ctx.can_authorize ? "inv-btn-secondary" : "inv-btn-primary"}" data-trn-save="0">${f.name ? "Guardar cambios (Borrador)" : "Grabar Borrador"}</button>`);
		if (ctx.can_authorize) buttons.push(`<button type="button" class="inv-btn inv-btn-primary" data-trn-save="1">${ctx.can_draft ? "Grabar y Autorizar" : "Autorizar"}</button>`);

		this.$body.find("#inv-trn-body").html(`
${!ctx.hay_autorizadores && !ctx.can_authorize ? `<div class="inv-trn-banner inv-trn-banner-warn" style="margin-bottom:12px;"><span>No hay ningún usuario con permiso «Transformar — Autorizar» en esta compañía: su borrador quedará pendiente hasta que se configure uno.</span></div>` : ""}
<div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;margin-bottom:14px;">
  <div style="font-size:13px;font-weight:600;color:#153375;margin-bottom:10px;">Producto Padre (ingresa a inventario)</div>
  <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:12px;align-items:end;">
    <div style="grid-column:span 2;min-width:0;">
      <label class="inv-label">Producto <span style="color:#e03e2d;">*</span></label>
      ${f.item_padre ? `<div style="padding:6px 0;font-size:13px;"><strong>${esc(f.item_padre)}</strong> — ${esc(f.item_name || "")}</div>` : ""}
      <div style="position:relative;">
        <input type="text" id="inv-trn-padre-search" class="inv-select" style="width:100%;" placeholder="${f.item_padre ? "Cambiar producto padre..." : "Buscar o escanear producto..."}" autocomplete="off">
        <div id="inv-trn-padre-results" class="inv-autocomplete"></div>
      </div>
    </div>
    <div>
      <label class="inv-label">Unidad de Medida</label>
      <select class="inv-select" style="width:100%;" data-trn-f="uom" ${f.item_padre ? "" : "disabled"}>${uom_opts}</select>
    </div>
    <div>
      <label class="inv-label">Cantidad <span style="color:#e03e2d;">*</span></label>
      <input type="number" min="0" step="any" class="inv-select" style="width:100%;" data-trn-f="cantidad" value="${esc(String(f.cantidad))}">
    </div>
    <div>
      <label class="inv-label">Almacén de Ingreso <span style="color:#e03e2d;">*</span></label>
      <select class="inv-select" style="width:100%;" data-trn-f="almacen_destino">
        <option value="">Seleccione...</option>
        ${ent.map((w) => `<option value="${esc(w)}" ${w === f.almacen_destino ? "selected" : ""}>${esc(w)}</option>`).join("")}
      </select>
    </div>
    ${f.has_batch_no ? `
    <div>
      <label class="inv-label">Lote de Ingreso <span style="color:#e03e2d;">*</span></label>
      <input type="text" class="inv-select" style="width:100%;" data-trn-f="batch_no" value="${esc(f.batch_no || "")}" placeholder="Lote">
    </div>` : ""}
    <div style="grid-column:1/-1;">
      <label class="inv-label">Comentario</label>
      <input type="text" class="inv-select" style="width:100%;" data-trn-f="comentario" value="${esc(f.comentario || "")}" placeholder="Motivo u observación (opcional)">
    </div>
  </div>
</div>

<div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:16px 18px;margin-bottom:14px;">
  <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:10px;">
    <div style="font-size:13px;font-weight:600;color:#153375;">Productos Hijos (salen de inventario)</div>
    ${(f.componentes || []).length ? `<button type="button" id="inv-trn-load-bom" class="inv-btn inv-btn-secondary">Cargar componentes de la Lista de Materiales</button>` : ""}
  </div>
  <div style="position:relative;max-width:520px;margin-bottom:10px;">
    <input type="text" id="inv-trn-hijo-search" class="inv-select" style="width:100%;" placeholder="Agregar producto hijo (buscar o escanear)..." autocomplete="off">
    <div id="inv-trn-hijo-results" class="inv-autocomplete"></div>
  </div>
  <div style="overflow-x:auto;">
    <table class="inv-table" style="width:100%;min-width:720px;">
      <thead><tr><th>Producto</th><th style="width:100px;">Cantidad</th><th style="width:150px;">Unidad de Medida</th><th style="width:220px;">Almacén de Salida</th><th style="width:170px;">Lote / Serie</th><th style="width:30px;"></th></tr></thead>
      <tbody id="inv-trn-hijos"></tbody>
    </table>
  </div>
</div>

<div style="display:flex;justify-content:flex-end;gap:10px;flex-wrap:wrap;">
  ${f.name ? `<button type="button" id="inv-trn-cancel-edit" class="inv-btn inv-btn-secondary">Descartar edición</button>` : ""}
  ${buttons.join("")}
</div>`);
		this._trn_render_hijos();
	}

	_trn_render_hijos() {
		const f = this._trn_form;
		const sal = this._trn_ctx.almacenes_salida || [];
		const esc = frappe.utils.escape_html;
		const $tb = this.$body.find("#inv-trn-hijos");
		if (!f.items.length) {
			$tb.html(`<tr><td colspan="6" style="text-align:center;color:#adb5bd;padding:18px;">Agregue los productos que se descargarán para formar el padre.</td></tr>`);
			return;
		}
		$tb.html(f.items.map((r) => `
<tr data-uid="${r.uid}">
  <td><strong>${esc(r.item_code)}</strong><br><span style="color:#6c757d;">${esc(r.item_name || "")}</span></td>
  <td><input type="number" min="0" step="any" data-trn-h="cantidad" value="${esc(String(r.cantidad))}"></td>
  <td><select class="inv-select" style="width:100%;" data-trn-h="uom">${r.uoms.map((u) => `<option value="${esc(u.uom)}" ${u.uom === r.uom ? "selected" : ""}>${esc(u.uom)}${u.conversion_factor !== 1 ? ` (× ${flt(u.conversion_factor)})` : ""}</option>`).join("")}</select></td>
  <td>
    <select class="inv-select" style="width:100%;" data-trn-h="almacen">
      <option value="">Seleccione...</option>
      ${sal.map((w) => `<option value="${esc(w)}" ${w === r.almacen ? "selected" : ""}>${esc(w)}</option>`).join("")}
    </select>
    <div class="inv-trn-hint" style="font-size:11px;margin-top:3px;"></div>
  </td>
  <td>
    ${r.has_batch_no ? `<input type="text" data-trn-h="batch_no" value="${esc(r.batch_no || "")}" placeholder="Lote">` : ""}
    ${r.has_serial_no ? `<input type="text" data-trn-h="serial_no" value="${esc(r.serial_no || "")}" placeholder="Series (coma)" style="margin-top:3px;">` : ""}
    ${!r.has_batch_no && !r.has_serial_no ? `<span style="color:#adb5bd;">—</span>` : ""}
  </td>
  <td><span class="inv-row-remove" data-trn-remove="1" title="Quitar">&times;</span></td>
</tr>`).join(""));
		f.items.forEach((r) => this._trn_update_hint(r));
	}

	_trn_cf(row) {
		const u = (row.uoms || []).find((x) => x.uom === row.uom);
		return u ? flt(u.conversion_factor) || 1 : 1;
	}

	// Existencia del hijo en el almacén elegido vs. lo que se va a descargar.
	_trn_update_hint(row) {
		const $hint = this.$body.find(`#inv-trn-hijos tr[data-uid="${row.uid}"] .inv-trn-hint`);
		if (!row.almacen) { $hint.html(""); return; }
		const disp = flt((row.stock || {})[row.almacen]);
		const need = flt(row.cantidad) * this._trn_cf(row);
		const ok = disp >= need;
		$hint.html(`<span style="color:${ok ? "#28a745" : "#e03e2d"};">Existencia: ${disp} ${frappe.utils.escape_html(row.stock_uom || "")}${ok ? "" : ` · faltan ${flt(need - disp)}`}</span>`);
	}

	_trn_save(autorizar) {
		const f = this._trn_form;
		const warn = (m) => frappe.show_alert({ message: m, indicator: "orange" });
		if (!f.item_padre) return warn("Seleccione el producto padre.");
		if (!(flt(f.cantidad) > 0)) return warn("La cantidad del producto padre debe ser mayor a cero.");
		if (!f.almacen_destino) return warn("Seleccione el almacén de ingreso del producto padre.");
		if (f.has_batch_no && !(f.batch_no || "").trim()) return warn("Indique el lote de ingreso del producto padre.");
		if (!f.items.length) return warn("Agregue al menos un producto hijo.");
		for (const r of f.items) {
			if (!(flt(r.cantidad) > 0)) return warn(`La cantidad de '${r.item_code}' debe ser mayor a cero.`);
			if (!r.almacen) return warn(`Seleccione el almacén de salida de '${r.item_code}'.`);
			if (r.has_batch_no && !(r.batch_no || "").trim()) return warn(`Indique el lote de '${r.item_code}'.`);
		}
		const payload = {
			company: this.defaults.company,
			name: f.name,
			autorizar,
			item_padre: f.item_padre, uom: f.uom, cantidad: flt(f.cantidad),
			almacen_destino: f.almacen_destino, batch_no: f.batch_no, comentario: f.comentario,
			items: f.items.map((r) => ({
				item_code: r.item_code, cantidad: flt(r.cantidad), uom: r.uom, almacen: r.almacen,
				batch_no: r.batch_no, serial_no: r.serial_no,
			})),
		};
		const faltantes = f.items.filter((r) => flt((r.stock || {})[r.almacen]) < flt(r.cantidad) * this._trn_cf(r));
		const esc = frappe.utils.escape_html;
		const resumen = `<strong>+${flt(f.cantidad)} ${esc(f.uom)}</strong> de <strong>${esc(f.item_padre)}</strong> en ${esc(f.almacen_destino)}, descargando ${f.items.length} producto(s).`;
		const go = () => frappe.call({
			method: "facex_multi.api.transformar.save_transformacion",
			args: { payload: JSON.stringify(payload), client_token: this._trn_token },
			freeze: true,
			freeze_message: autorizar ? "Autorizando transformación…" : "Grabando borrador…",
			callback: (r) => {
				if (!r.message) return;
				const m = r.message;
				frappe.show_alert({
					message: m.estado === "Autorizado"
						? `Transformación ${m.name} autorizada (movimiento ${m.stock_entry}).`
						: `Transformación ${m.name} grabada en Borrador; se avisó a los autorizadores.`,
					indicator: "green",
				}, 7);
				this._trn_reset_form();
				this._trn_tab = "mis";
				this._trn_estado = "";
				this._render_transformar();
				this._trn_view(m.name);
			},
			error: () => { this._trn_token = frappe.utils.get_random(20); },
		});
		if (autorizar) {
			frappe.confirm(
				`¿Autorizar ahora? Se registrará ${resumen}${faltantes.length ? `<br><br><span style="color:#e03e2d;">Atención: ${faltantes.length} hijo(s) sin existencia suficiente; ERPNext rechazará la operación si no permite stock negativo.</span>` : ""}`,
				go,
			);
		} else {
			go();
		}
	}

	_trn_view(name) {
		frappe.call({
			method: "facex_multi.api.transformar.get_transformacion",
			args: { name },
			freeze: true,
			callback: (r) => {
				if (!r.message) return;
				this._trn_show_detail(r.message);
				this._refresh_trn_badges();
				// La fila «Nuevo» deja de serlo al abrirla.
				this.$body.find(`tr[data-trn-view="${name}"]`).removeClass("inv-trn-row-new").find(".inv-trn-chip-new").remove();
			},
		});
	}

	_trn_show_detail(doc) {
		const esc = frappe.utils.escape_html;
		const exist = doc.existencia || {};
		const rows = (doc.items || []).map((h) => {
			let hint = "";
			if (doc.estado === "Borrador") {
				const disp = flt((exist[h.item_code] || {})[h.almacen]);
				const need = flt(h.stock_qty || h.cantidad);
				hint = `<br><span style="font-size:11px;color:${disp >= need ? "#28a745" : "#e03e2d"};">Existencia: ${disp}${disp >= need ? "" : ` · faltan ${flt(need - disp)}`}</span>`;
			}
			return `<tr>
  <td><strong>${esc(h.item_code)}</strong><br><span style="color:#6c757d;">${esc(h.item_name || "")}</span></td>
  <td style="color:#e03e2d;font-weight:600;">-${flt(h.cantidad)} ${esc(h.uom || "")}</td>
  <td>${esc(h.almacen || "")}${hint}</td>
  <td>${esc(h.batch_no || "")}${h.serial_no ? `<br><span style="font-size:11px;">${esc(h.serial_no).replace(/\n/g, ", ")}</span>` : ""}</td>
</tr>`;
		}).join("");
		const audit = [
			["Creado por", `${esc(doc.creado_por_nombre || "")} · ${this._trn_fecha(doc.fecha_creacion)}`],
			doc.autorizado_por ? [doc.estado === "Rechazado" ? "Rechazado por" : "Autorizado por", `${esc(doc.autorizado_por_nombre)} · ${this._trn_fecha(doc.fecha_autorizacion)}`] : null,
			doc.motivo_rechazo ? ["Motivo del rechazo", esc(doc.motivo_rechazo)] : null,
			doc.anulado_por ? ["Anulado por", `${esc(doc.anulado_por_nombre)} · ${this._trn_fecha(doc.fecha_anulacion)}`] : null,
			doc.stock_entry ? ["Movimiento de inventario", esc(doc.stock_entry)] : null,
			(doc.valor_total !== null && doc.valor_total !== undefined && doc.estado !== "Borrador") ? ["Valor", this._money(doc.valor_total)] : null,
			doc.comentario ? ["Comentario", esc(doc.comentario)] : null,
		].filter(Boolean);

		const actions = [];
		if (doc.puede_editar) {
			actions.push(`<button type="button" class="inv-btn inv-btn-secondary" data-trn-act="editar">Editar${doc.estado === "Rechazado" ? " y reenviar" : ""}</button>`);
			actions.push(`<button type="button" class="inv-btn inv-btn-danger" data-trn-act="eliminar">Eliminar</button>`);
		}
		if (doc.puede_autorizar) {
			actions.push(`<button type="button" class="inv-btn inv-btn-danger" data-trn-act="rechazar">Rechazar</button>`);
			actions.push(`<button type="button" class="inv-btn inv-btn-primary" data-trn-act="autorizar">Autorizar</button>`);
		}
		if (doc.puede_anular) actions.push(`<button type="button" class="inv-btn inv-btn-danger" data-trn-act="anular">Anular</button>`);

		const d = new frappe.ui.Dialog({
			title: `Transformar ${doc.name}`,
			size: "large",
			fields: [{
				fieldtype: "HTML",
				fieldname: "detail",
				options: `
<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px;">${this._trn_estado_badge(doc.estado)}<span style="font-size:12.5px;color:#6c757d;">${esc(doc.company)}</span></div>
<div style="background:#f0f4ff;border-radius:6px;padding:10px 12px;margin-bottom:12px;">
  <div style="font-size:11px;text-transform:uppercase;color:#6c757d;font-weight:600;">Producto padre (ingresa)</div>
  <div style="font-size:14px;"><strong>${esc(doc.item_padre)}</strong> — ${esc(doc.item_name || "")}</div>
  <div style="font-size:13px;color:#28a745;font-weight:600;">+${flt(doc.cantidad)} ${esc(doc.uom || "")} → ${esc(doc.almacen_destino || "")}${doc.batch_no ? ` · Lote ${esc(doc.batch_no)}` : ""}</div>
</div>
<div style="overflow-x:auto;"><table class="inv-table" style="width:100%;min-width:520px;"><thead><tr><th>Producto hijo (sale)</th><th style="width:110px;">Cantidad</th><th>Almacén</th><th style="width:130px;">Lote / Serie</th></tr></thead><tbody>${rows}</tbody></table></div>
<table style="width:100%;margin-top:12px;font-size:12.5px;">${audit.map(([k, v]) => `<tr><td style="color:#6c757d;padding:3px 8px 3px 0;width:170px;vertical-align:top;">${k}</td><td style="padding:3px 0;">${v}</td></tr>`).join("")}</table>
${actions.length ? `<div style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;margin-top:16px;border-top:1px solid #eee;padding-top:12px;">${actions.join("")}</div>` : ""}
<style>${INV_STYLES}</style>`,
			}],
		});
		d.$wrapper.on("click", "[data-trn-act]", (e) => {
			const act = $(e.currentTarget).data("trn-act");
			if (act === "editar") { d.hide(); this._trn_edit(doc); return; }
			if (act === "eliminar") {
				frappe.confirm(`¿Eliminar el borrador <strong>${esc(doc.name)}</strong>?`, () => this._trn_action("delete_transformacion", { name: doc.name }, d, "Borrador eliminado."));
				return;
			}
			if (act === "autorizar") {
				frappe.confirm(
					`¿Autorizar <strong>${esc(doc.name)}</strong>? Se descargarán los hijos y se dará ingreso a <strong>+${flt(doc.cantidad)} ${esc(doc.uom || "")}</strong> de ${esc(doc.item_padre)}.`,
					() => this._trn_action("autorizar_transformacion", { name: doc.name }, d, "Transformación autorizada."),
				);
				return;
			}
			if (act === "rechazar") {
				frappe.prompt(
					[{ fieldname: "motivo", fieldtype: "Small Text", label: "Motivo del rechazo", reqd: 1 }],
					(v) => this._trn_action("rechazar_transformacion", { name: doc.name, motivo: v.motivo }, d, "Transformación rechazada; se avisó al creador."),
					"Rechazar transformación", "Rechazar",
				);
				return;
			}
			if (act === "anular") {
				frappe.confirm(`¿Anular <strong>${esc(doc.name)}</strong>? Se revierte el movimiento ${esc(doc.stock_entry || "")}.`, () => this._trn_action("anular_transformacion", { name: doc.name }, d, "Transformación anulada."));
			}
		});
		d.show();
	}

	_trn_action(method, args, dialog, ok_msg) {
		frappe.call({
			method: `facex_multi.api.transformar.${method}`,
			args,
			freeze: true,
			callback: (r) => {
				if (!r.message) return;
				dialog.hide();
				frappe.show_alert({ message: ok_msg, indicator: "green" }, 6);
				if (this.$body.find("#inv-trn-app").length) this._trn_load_tab();
				this._refresh_trn_badges();
			},
		});
	}

	_trn_edit(doc) {
		const infos = [doc.item_padre, ...(doc.items || []).map((h) => h.item_code)];
		Promise.all(infos.map((c) => this._trn_item_info(c))).then((res) => {
			const [padre, ...hijos] = res;
			this._trn_reset_form();
			const f = this._trn_form;
			Object.assign(f, {
				name: doc.name,
				item_padre: padre.item_code, item_name: padre.item_name, stock_uom: padre.stock_uom,
				uoms: padre.uoms || [], uom: doc.uom || padre.stock_uom, cantidad: flt(doc.cantidad),
				has_batch_no: cint(padre.has_batch_no), batch_no: doc.batch_no || "",
				comentario: doc.comentario || "", componentes: padre.componentes || [],
				almacen_destino: doc.almacen_destino,
			});
			f.items = (doc.items || []).map((h, i) => this._trn_new_row(hijos[i], {
				cantidad: flt(h.cantidad), uom: h.uom, almacen: h.almacen,
				batch_no: h.batch_no || "", serial_no: (h.serial_no || "").replace(/\n/g, ", "),
			}));
			this._trn_tab = "nuevo";
			this._render_transformar();
		});
	}

	// ──────────────────────────────────────────────
	// Reporte: Transformaciones (creador / autorizador)
	// ──────────────────────────────────────────────

	_open_rep_transformaciones() {
		const esc = frappe.utils.escape_html;
		const p = this.defaults.permissions || {};
		const users = this.defaults.report_users || [];
		const scope_all = p.alcance_inventario !== "Solo lo creado por mí";
		const user_select = (id, label) => `
<div>
  <label class="inv-label">${label}</label>
  <select id="${id}" class="inv-select" multiple size="1">
    ${users.map((u) => `<option value="${esc(u.name)}">${esc(u.full_name || u.name)}</option>`).join("")}
  </select>
</div>`;
		const filters = `
      <div><label class="inv-label">Desde</label><input type="date" id="inv-rt-from" class="inv-select" value="${frappe.datetime.month_start()}"></div>
      <div><label class="inv-label">Hasta</label><input type="date" id="inv-rt-to" class="inv-select" value="${frappe.datetime.month_end()}"></div>
      <div><label class="inv-label">Estado</label>
        <select id="inv-rt-estado" class="inv-select"><option value="">Todos</option><option>Borrador</option><option>Autorizado</option><option>Rechazado</option><option>Anulado</option></select></div>
      <div><label class="inv-label">Almacén</label>
        <select id="inv-rt-wh" class="inv-select"><option value="">Todos</option>${this._wh_options_html()}</select></div>
      ${this._report_item_filter("inv-rt-item", "inv-rt-item-code")}
      ${this._desc_filter_html("inv-rt-desc")}
      ${scope_all ? user_select("inv-rt-creadores", "Usuario Creador") + user_select("inv-rt-autorizadores", "Usuario Autorizador") : ""}`;
		const actions = `<button type="button" id="inv-rt-refresh" class="inv-btn inv-btn-primary">Filtrar</button>
      <button type="button" id="inv-rt-export" class="inv-btn inv-btn-secondary">Exportar a Excel</button>`;
		const body = `
  <div id="inv-rt-summary" style="margin:10px 0;font-size:13px;color:#495057;"></div>
  <div class="card" style="background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:12px 14px;overflow-x:auto;">
    <table class="inv-table" style="width:100%;min-width:900px;">
      <thead><tr><th>Documento</th><th>Estado</th><th>Producto Padre</th><th>Almacén</th><th>Hijos</th><th>Creado por</th><th>Autorizado / Rechazado por</th><th>Movimiento</th>${this._can_costs ? "<th>Valor</th>" : ""}</tr></thead>
      <tbody id="inv-rt-tbody"><tr><td colspan="9" style="text-align:center;color:#adb5bd;padding:20px;">Filtre para ver las transformaciones.</td></tr></tbody>
    </table>
  </div>`;
		this.$body.html(this._report_shell("Transformaciones", scope_all ? "" : "solo las que usted creó o resolvió", filters, actions, body));
		this.$body.off(); $(document).off(".facexInv");
		this._bind_filter_toggle();
		this._bind_report_item_filter("inv-rt-item", "inv-rt-item-code");
		this.$body.on("click", "#inv-back", () => this._render_shell());
		this.$body.on("click", "#inv-rt-refresh", () => this._load_rep_transformaciones());
		this.$body.on("click", "#inv-rt-export", () => window.open(this._export_url("facex_multi.api.transformar.export_transformaciones_excel", this._rep_trn_params()), "_blank"));
		this.$body.on("click", "[data-trn-view]", (e) => this._trn_view($(e.currentTarget).data("trn-view")));
		this._load_rep_transformaciones();
	}

	_rep_trn_params() {
		return {
			company: this.defaults.company,
			from_date: this.$body.find("#inv-rt-from").val(),
			to_date: this.$body.find("#inv-rt-to").val(),
			estado: this.$body.find("#inv-rt-estado").val(),
			warehouse: this.$body.find("#inv-rt-wh").val(),
			item_code: this.$body.find("#inv-rt-item-code").val(),
			item_name: this._desc_val("inv-rt-desc"),
			creadores: this.$body.find("#inv-rt-creadores").val() || [],
			autorizadores: this.$body.find("#inv-rt-autorizadores").val() || [],
		};
	}

	_load_rep_transformaciones() {
		const esc = frappe.utils.escape_html;
		const $tbody = this.$body.find("#inv-rt-tbody");
		$tbody.html(`<tr><td colspan="9" style="text-align:center;color:#adb5bd;padding:20px;">Cargando...</td></tr>`);
		frappe.call({
			method: "facex_multi.api.transformar.get_transformaciones_report",
			args: this._rep_trn_params(),
			callback: (r) => {
				const m = r.message || {};
				this._inv_corte(m, "#inv-rt-from");
				const rows = m.rows || [];
				const res = m.resumen || {};
				this.$body.find("#inv-rt-summary").html(
					`${rows.length} documento(s)` + Object.keys(res).map((k) => ` · ${esc(k)}: <strong>${res[k]}</strong>`).join("")
				);
				if (!rows.length) { $tbody.html(`<tr><td colspan="9" style="text-align:center;color:#adb5bd;padding:20px;">Sin transformaciones en el rango.</td></tr>`); return; }
				$tbody.html(rows.map((row) => `
<tr class="inv-mov-row" data-trn-view="${esc(row.name)}">
  <td><strong>${esc(row.name)}</strong></td>
  <td>${this._trn_estado_badge(row.estado)}</td>
  <td>${esc(row.item_padre)} <span style="color:#6c757d;">${esc(row.item_name || "")}</span><br><strong>+${flt(row.cantidad)} ${esc(row.uom || "")}</strong></td>
  <td>${esc(row.almacen_destino || "")}</td>
  <td>${cint(row.hijos)}</td>
  <td>${esc(row.creado_por_nombre || "")}<br><span style="color:#6c757d;font-size:11.5px;">${this._trn_fecha(row.fecha_creacion)}</span></td>
  <td>${esc(row.autorizado_por_nombre || "—")}<br><span style="color:#6c757d;font-size:11.5px;">${this._trn_fecha(row.fecha_autorizacion)}</span>${row.motivo_rechazo ? `<br><span style="color:#e03e2d;font-size:11.5px;">${esc(row.motivo_rechazo)}</span>` : ""}</td>
  <td>${esc(row.stock_entry || "")}</td>
  ${this._can_costs ? `<td>${row.estado === "Borrador" ? "—" : this._money(row.valor_total)}</td>` : ""}
</tr>`).join(""));
			},
		});
	}
}

// Modo Enfoque — mismo bloque genérico ya usado por FacEx y FacEx Screen
// (oculta navbar/sidebar/footer de Frappe Desk y expande el contenido a
// ancho completo). Cada página carga su propia copia porque cada una tiene
// su <style> propio, pero la clase de body (facex-fullscreen-mode) es la
// misma en las tres, así que basta con que UNA la agregue/quite.
const INV_TOPBAR_STYLES = `
body.facex-fullscreen-mode .navbar,
body.facex-fullscreen-mode .page-head,
body.facex-fullscreen-mode .layout-side-section,
body.facex-fullscreen-mode .standard-sidebar-wrapper,
body.facex-fullscreen-mode .standard-sidebar,
body.facex-fullscreen-mode .desk-sidebar,
body.facex-fullscreen-mode .sidebar-left,
body.facex-fullscreen-mode .left-sidebar,
body.facex-fullscreen-mode .sidebar,
body.facex-fullscreen-mode .page-sidebar,
body.facex-fullscreen-mode .body-sidebar-container,
body.facex-fullscreen-mode .body-sidebar,
body.facex-fullscreen-mode .footer {
  display: none !important;
  width: 0 !important;
  min-width: 0 !important;
  max-width: 0 !important;
  margin: 0 !important;
  padding: 0 !important;
}
body.facex-fullscreen-mode .layout-main-section,
body.facex-fullscreen-mode .page-content,
body.facex-fullscreen-mode .page-container,
body.facex-fullscreen-mode .layout-main,
body.facex-fullscreen-mode .page-body,
body.facex-fullscreen-mode .workspace-layout,
body.facex-fullscreen-mode .layout-container,
body.facex-fullscreen-mode #space-layout,
body.facex-fullscreen-mode .main-section {
  width: 100% !important;
  max-width: 100% !important;
  margin: 0 !important;
  padding: 0 !important;
  margin-left: 0 !important;
  margin-right: 0 !important;
  padding-left: 0 !important;
  padding-right: 0 !important;
  display: block !important;
}

.inv-topbar { display:flex;align-items:center;justify-content:space-between;background:#fff;border-bottom:1px solid #d1d8dd;padding:10px 20px; }
.inv-topbar-left, .inv-topbar-right { display:flex;align-items:center;gap:14px; }
.inv-topbar-logo { display:flex;align-items:center;gap:8px;font-weight:800;font-size:17px;color:#153375; }
.inv-topbar-sub { font-weight:600;font-size:13px;color:#6c757d; }
.inv-topbar-link { background:none;border:none;padding:6px 10px;border-radius:4px;font-size:13px;font-weight:500;color:#495057;cursor:pointer; }
.inv-topbar-link:hover { background:#f1f5f9;color:#153375; }

.inv-transporte-dropdown { position:relative;display:flex;align-items:center; }
.inv-transporte-btn { display:flex;align-items:center;gap:4px; }
.inv-transporte-menu { display:none;position:absolute;top:120%;left:0;background:#fff;border:1px solid #d1d8dd;box-shadow:0 10px 15px -3px rgba(0,0,0,.1);border-radius:10px;padding:6px;min-width:220px;max-width:90vw;max-height:calc(100vh - 80px);overflow-y:auto;z-index:1001; }
.inv-transporte-menu-item { display:block;width:100%;text-align:left;background:none;border:none;padding:9px 12px;border-radius:6px;font-size:13px;color:#333;cursor:pointer; }
.inv-transporte-menu-item:hover { background:#f1f5f9;color:#153375; }

.inv-user-dropdown { position:relative;display:flex;align-items:center; }
.inv-user-btn { padding:6px 10px;border-radius:20px;background:#f1f5f9;border:1px solid #cbd5e1;display:flex;align-items:center;gap:6px;cursor:pointer; }
.inv-user-btn:hover { background:#e2e8f0; }
.inv-user-menu { display:none;position:absolute;top:120%;right:0;background:#fff;border:1px solid #d1d8dd;box-shadow:0 10px 15px -3px rgba(0,0,0,.1);border-radius:10px;padding:14px;min-width:220px;max-width:90vw;max-height:calc(100vh - 80px);overflow-y:auto;z-index:1001; }
.inv-user-menu-label { font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:#6c757d;margin-bottom:4px; }
.inv-user-fullname { font-size:14px;font-weight:700;color:#0f172a;line-height:1.2; }
.inv-user-email { font-size:12px;color:#6c757d;margin-bottom:14px;word-break:break-all; }
.inv-company-select { width:100%;margin-bottom:8px; }
.inv-user-menu-btn { width:100%;margin-bottom:8px; }
.inv-user-menu-btn:last-child { margin-bottom:0; }

/* ── Celular (PWA) ─────────────────────────────────────────────── */
@media (max-width: 600px) {
  .inv-topbar { padding:8px 10px; flex-wrap:wrap; gap:6px; }
  .inv-topbar-right { gap:2px; flex-wrap:wrap; justify-content:flex-end; margin-left:auto; }
  .inv-topbar-sub { display:none; }
  .inv-topbar-link { padding:6px 7px; font-size:12px; }
  .inv-transporte-menu { left:auto; right:0; }
  .inv-e-search-card { display:block !important; padding:14px !important; }
  .inv-e-search-card > div { min-width:0 !important; }
  .inv-e-search-card #inv-e-paste-btn { margin-top:10px; width:100%; }
  .inv-e-search-card .inv-label { text-align:left; }
  #inv-e-tbody { display:block; }
  #inv-e-tbody tr.inv-e-row { display:grid; grid-template-columns:1fr 1fr; gap:6px 10px; padding:10px 6px; border-bottom:6px solid #f1f3f6; position:relative; }
  #inv-e-tbody tr.inv-e-row > td { display:block; padding:0 !important; border:0 !important; min-width:0; }
  #inv-e-tbody tr.inv-e-row > td.inv-e-prod { grid-column:1 / -1; padding-right:28px !important; }
  #inv-e-tbody tr.inv-e-row > td.inv-e-wide { grid-column:1 / -1; }
  #inv-e-tbody tr.inv-e-row > td.inv-e-na { display:none; }
  #inv-e-tbody tr.inv-e-row > td.inv-e-del { position:absolute; top:8px; right:6px; }
  #inv-e-tbody tr.inv-e-row > td[data-label]::before { content:attr(data-label); display:block; font-size:10px; font-weight:700; color:#6c757d; text-transform:uppercase; letter-spacing:.3px; margin-bottom:2px; }
  #inv-e-tbody tr.inv-e-row input, #inv-e-tbody tr.inv-e-row select { width:100% !important; }
  #inv-rt-tbody { display:block; }
  #inv-rt-tbody tr.inv-rt-row { display:grid; grid-template-columns:1fr 1fr 1fr; gap:6px 10px; padding:10px 6px; border-bottom:6px solid #f1f3f6; }
  #inv-rt-tbody tr.inv-rt-row > td { display:block; padding:0 !important; border:0 !important; min-width:0; }
  #inv-rt-tbody tr.inv-rt-row > td.inv-rt-prod { grid-column:1 / -1; }
  #inv-rt-tbody tr.inv-rt-row > td.inv-e-na { display:none; }
  #inv-rt-tbody tr.inv-rt-row > td[data-label="Resto"], #inv-rt-tbody tr.inv-rt-row > td[data-label="Motivo"] { grid-column:span 3; }
  #inv-rt-tbody tr.inv-rt-row > td[data-label]::before { content:attr(data-label); display:block; font-size:10px; font-weight:700; color:#6c757d; text-transform:uppercase; letter-spacing:.3px; margin-bottom:2px; }
  #inv-rt-tbody tr.inv-rt-row input, #inv-rt-tbody tr.inv-rt-row select { width:100% !important; }
  #inv-rt-tbody { }
  table:has(> #inv-rt-tbody) > thead { display:none; }
  .inv-e-grid-card table thead, #inv-e-grid-card table thead { display:none; }
}
`;

const INV_STYLES = `
.inv-filter-panel { background:#fff;border:1px solid #d1d8dd;border-radius:6px;margin-bottom:16px;overflow:visible; }
.inv-filter-header { display:flex;align-items:center;justify-content:space-between;padding:12px 20px;cursor:pointer;user-select:none; }
.inv-filter-header:hover { background:#fafbff; }
.inv-filter-title { font-size:13px;font-weight:600;color:#333; }
.inv-filter-chevron { color:#6c757d;font-size:12px;transition:transform .15s; }
.inv-filter-collapsed .inv-filter-chevron { transform:rotate(-90deg); }
.inv-filter-body { padding:4px 20px 18px; }
#inv-e-tab-movs .inv-filter-panel { overflow:visible; }
.inv-ms-btn { text-align:left;background:#fff;cursor:pointer;width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.inv-ms-panel { display:none;position:absolute;z-index:30;top:100%;left:0;max-height:320px;overflow:auto;background:#fff;border:1px solid #d1d8dd;border-radius:6px;box-shadow:0 4px 14px rgba(0,0,0,.12);padding:6px 0; }
.inv-ms-row { display:flex;gap:8px;align-items:center;padding:4px 10px;cursor:pointer;margin:0;font-weight:400;font-size:12.5px; }
.inv-ms-row:hover { background:#f0f4ff; }
.inv-ms-row input { width:auto;margin:0; }
.inv-k-compact td { padding:2px 8px !important;line-height:1.25 !important;white-space:nowrap;font-size:12px; }
.inv-k-tog { cursor:pointer;display:inline-block;width:14px;color:#5e64ff;user-select:none; }
.inv-k-compact th { padding:5px 8px;white-space:nowrap; }
.inv-filter-grid > div { min-width:0; }
.inv-filter-grid .inv-select { width:100%;box-sizing:border-box;min-width:0; }
.inv-chart-full { position:fixed;top:0;left:0;right:0;bottom:0;z-index:1040;margin:0;border-radius:0;overflow:auto;padding:24px 32px;background:#fff; }
.inv-filter-grid { display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:14px;text-align:left;align-items:end; }
.inv-filter-actions { margin-top:14px;text-align:left; }
.inv-chart-card { background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:18px 20px;margin-bottom:16px; }
.inv-chart-title { font-size:13px;font-weight:600;color:#333;margin-bottom:10px; }
.inv-tabs { display:flex;gap:4px;border-bottom:1px solid #d1d8dd;margin-bottom:16px; }
.inv-tab { padding:9px 16px;font-size:13px;font-weight:500;color:#6c757d;cursor:pointer;border-bottom:2px solid transparent;margin-bottom:-1px; }
.inv-tab:hover { color:#333; }
.inv-tab-active { color:#5e64ff;border-bottom-color:#5e64ff;font-weight:600; }
.inv-mov-row { cursor:pointer; }
.inv-mov-row:hover td { background:#f0f4ff; }
.inv-label { font-size:12px;font-weight:600;color:#6c757d;text-transform:uppercase;letter-spacing:.4px; }
.inv-select { padding:7px 10px;border:1px solid #d1d8dd;border-radius:4px;font-size:13px;background:#fff; }
.inv-select:focus { outline:none;border-color:#5e64ff;box-shadow:0 0 0 2px rgba(94,100,255,.15); }
.inv-card { background:#fff;border:1px solid #d1d8dd;border-radius:6px;padding:18px 20px;cursor:pointer;transition:box-shadow .15s,border-color .15s; }
.inv-card:hover { box-shadow:0 2px 10px rgba(0,0,0,.08);border-color:#5e64ff; }
.inv-card-title { font-size:14px;font-weight:600;color:#333;margin-bottom:4px; }
.inv-card-desc { font-size:12.5px;color:#6c757d;line-height:1.4; }
.inv-card-disabled { opacity:.5;cursor:not-allowed; }
.inv-card-disabled:hover { box-shadow:none;border-color:#d1d8dd; }
.inv-card-tag { display:inline-block;margin-top:10px;font-size:11px;font-weight:600;color:#5e64ff; }
.inv-btn { padding:7px 18px;border-radius:4px;border:none;cursor:pointer;font-size:13px;font-weight:500; }
.inv-btn:disabled { opacity:.5;cursor:not-allowed; }
.inv-btn-primary { background:#5e64ff;color:#fff; }
.inv-btn-primary:hover:not(:disabled) { background:#4b51e0; }
.inv-btn-secondary { background:#e9ecef;color:#495057; }
.inv-btn-secondary:hover:not(:disabled) { background:#dee2e6; }
.inv-btn-danger { background:#fff;color:#e03e2d;border:1px solid #e03e2d; }
.inv-btn-danger:hover:not(:disabled) { background:#fdeeee; }
.inv-autocomplete { position:absolute;top:100%;left:0;right:0;z-index:999;background:#fff;border:1px solid #d1d8dd;border-radius:4px;max-height:220px;overflow-y:auto;display:none;box-shadow:0 4px 12px rgba(0,0,0,.12); }
.inv-autocomplete div { padding:8px 12px;cursor:pointer;font-size:13px; }
.inv-autocomplete div:hover { background:#f0f4ff; }
.inv-table { width:100%;border-collapse:collapse;font-size:12.5px; }
.inv-table th { background:#f8f9fa;border-bottom:2px solid #dee2e6;padding:8px 10px;text-align:left;font-size:11px;color:#495057;text-transform:uppercase;letter-spacing:.4px;font-weight:600; }
.inv-table td { border-bottom:1px solid #f0f0f0;padding:6px 8px;vertical-align:middle; }
.inv-table input { width:100%;padding:5px 7px;border:1px solid #d1d8dd;border-radius:3px;font-size:12.5px;box-sizing:border-box; }
.inv-row-remove { cursor:pointer;color:#e03e2d;font-weight:700; }
.inv-row-info { cursor:pointer;color:#5e64ff;margin-right:4px; }
.inv-row-invalid > td { background:#fff5f5 !important; }
.inv-row-scan > td { background:#e8f7ee !important; transition:background .4s; }
.inv-abc-badge { display:inline-block;min-width:20px;text-align:center;padding:1px 6px;border-radius:10px;font-weight:700;font-size:11px;color:#fff; }
.inv-abc-A { background:#e03e2d; } .inv-abc-B { background:#ff9f43; } .inv-abc-C { background:#28a745; }
.inv-bucket-vencido { color:#e03e2d;font-weight:700; }
.inv-maint-editable { width:110px;text-align:right; }
.inv-trn-chip { display:inline-block;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600;background:#e9ecef;color:#495057; }
.inv-trn-chip-warn { background:#fff3cd;color:#8a6100; }
.inv-trn-chip-new { background:#5e64ff;color:#fff; }
.inv-trn-banner { display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px 16px;border-radius:6px;margin-bottom:10px;font-size:13px; }
.inv-trn-banner-warn { background:#fff8e6;border:1px solid #f5d27a;color:#6b4e00; }
.inv-trn-banner-new { background:#eef0ff;border:1px solid #c5c8ff;color:#2d3190; }
.inv-trn-row-new td { background:#f5f6ff; font-weight:500; }
.inv-trn-estado { display:inline-block;padding:2px 9px;border-radius:10px;font-size:11px;font-weight:700;white-space:nowrap; }
.inv-trn-estado-borrador { background:#fff3cd;color:#8a6100; }
.inv-trn-estado-autorizado { background:#d4edda;color:#1e6b33; }
.inv-trn-estado-rechazado { background:#f8d7da;color:#9b1c1c; }
.inv-trn-estado-anulado { background:#e9ecef;color:#6c757d;text-decoration:line-through; }
.inv-popover { position:absolute;z-index:1050;background:#fff;border:1px solid #d1d8dd;border-radius:6px;box-shadow:0 6px 20px rgba(0,0,0,.15);padding:12px 14px;min-width:260px;font-size:12.5px; }
`;
