/**
 * FacEx — Facturación Exprés (FacEx Multi)
 * Frappe v15 compatible | Sin dependencias externas
 * Toda la lógica fiscal/contable permanece en ERPNext core.
 */

const EF_MAINT_CUST_PAGE_LENGTH = 15;
const EF_MAINT_ITEM_PAGE_LENGTH = 15;
const EF_MAINT_SUPP_PAGE_LENGTH = 15;
const EF_MAINT_LM_PAGE_LENGTH = 15;

// ---------------------------------------------------------------------------
// Page lifecycle hooks
// ---------------------------------------------------------------------------

frappe.pages["facex"].on_page_load = function (wrapper) {
	const page = frappe.ui.make_app_page({
		parent: wrapper,
		title: "FacEx",
		single_column: true,
	});
	// Modo Enfoque es el único modo de esta pantalla (ya no hay botón para
	// alternarlo). Frappe Desk es un SPA — el <body> persiste entre rutas —
	// así que hay que quitar la clase apenas el usuario navega a OTRA
	// pantalla, o el resto de ERPNext se quedaría sin navbar/sidebar.
	$("body").addClass("facex-fullscreen-mode");
	frappe.router.on("change", () => {
		if (frappe.get_route()[0] !== "facex") {
			$("body").removeClass("facex-fullscreen-mode");
		}
	});
	// controls.bundle.js provides frappe.ui.form.make_control (Link, Date, etc.)
	// It is NOT included in desk.bundle.js, so must be required explicitly.
	frappe.require(["/assets/facex_multi/js/facex_transporte_module.js", "/assets/facex_multi/js/ef_guide.js", "controls.bundle.js"], function () {
		wrapper.efast = new EFastSalePage(page, wrapper);
		facex_multi.setup_back_guard({
			to: "/app",
			is_dirty: () => wrapper.efast._dirty,
			on_back: () => wrapper.efast._handle_internal_back(),
		});
	});
	// frappe.container.change_to dispara "hide" solo cuando se sale de la
	// página a otra ruta; on_page_show lo usa para distinguir una re-entrada
	// real (hay que recargar la factura) del "show" que provoca cada
	// frappe.set_route interno (_switch_view) estando ya en la página.
	$(wrapper).on("hide", function () {
		if (wrapper.efast) wrapper.efast._page_was_hidden = true;
	});
};

frappe.pages["facex"].on_page_show = function (wrapper) {
	$("body").addClass("facex-fullscreen-mode");
	if (!wrapper.efast) return;
	// Rearmar en cada re-entrada: on_page_load solo corre una vez por sesión
	// de pestaña (ver history_guard.js), así que sin esto el guard del botón
	// Atrás dejaría de funcionar después de la primera visita a esta página.
	facex_multi.setup_back_guard({
		to: "/app",
		is_dirty: () => wrapper.efast._dirty,
		on_back: () => wrapper.efast._handle_internal_back(),
	});
	const params = frappe.urllib.get_dict();
	if (params.invoice) {
		// Cada _switch_view("billing") hace set_route con ?invoice=… y eso
		// vuelve a disparar on_page_show: si esa factura ya es la cargada y
		// la página no se ocultó, la recarga es redundante y su respuesta
		// (a veces tardía) pisaba this.doc con datos viejos — p. ej. las
		// líneas de pago recién guardadas "desaparecían" hasta refrescar.
		const ef = wrapper.efast;
		const already = ef.doc && ef.doc.name === params.invoice && !ef._page_was_hidden;
		if (params.volver) { ef._capture_volver(params); ef._update_back_chip(); }
		if (!already) ef.load_invoice(params.invoice);
	} else if (wrapper.efast._page_was_hidden && params.view) {
		// Re-entrada real desde OTRA página (Inventario, POS, Cierre…): ahí sí
		// manda la URL. El guard de _page_was_hidden es lo que evita el ciclo
		// descrito abajo — un set_route interno nunca pasa por aquí.
		const ef = wrapper.efast;
		if (params.view !== ef._current_view && ef._can_access_view(params.view)) {
			ef._switch_view(params.view);
		}
	}
	wrapper.efast._page_was_hidden = false;
	// No forzar "home" aquí: cada _switch_view interno llama frappe.set_route
	// para reflejar la vista actual en la URL, y ese set_route puede volver a
	// disparar on_page_show antes de que window.location.href refleje el
	// query string recién puesto — leerlo aquí en ese instante ve params
	// desactualizados (vacíos) y rebota a "home" en medio de una navegación
	// normal a Reportes/Mantenimiento, causando un ciclo de renders y
	// llamadas que cuelga el navegador. El aterrizaje en Inicio en la carga
	// inicial ya lo cubre on_page_load/_load_defaults_then_init.
};

// ---------------------------------------------------------------------------
// Main Controller
// ---------------------------------------------------------------------------

class EFastSalePage {
	constructor(page, wrapper) {
		this.page = page;
		this.wrapper = wrapper;
		this.$body = $(page.body);
		this.doc = this._empty_doc();
		this.defaults = {};
		this.perms = this._full_perms();
		this.company_config = {};
		this.controls = {};
		this._loading = false;
		this._dirty = false;
		this._manualPayment = false;
		this._request_pending = false;
		this._nav_stack = [];

		this._inject_styles();
		this._render_html();
		this._setup_action_bar();
		this._load_defaults_then_init();
	}

	// -----------------------------------------------------------------------
	// Initialization
	// -----------------------------------------------------------------------

	_load_defaults_then_init() {
		frappe.call({
			method: "facex_multi.api.invoice.get_defaults",
			freeze: false,
			callback: (r) => {
				if (!r.exc && r.message) {
					this.defaults = r.message;
					this.perms = r.message.permissions || this._full_perms();
					this.company_config = r.message.company_config || {};
					// Multimoneda: base de reportes = moneda de la compañía.
					_FX_BASE = ((this.company_config.monedas || {}).compania) || "GTQ";
					// Permiso «Cambiar Mi Contraseña» (FacEx Settings): sin él no aparece la opción.
					if (this.perms.puede_cambiar_password === 0) this.$body.find("#ef-btn-change-password").hide();
					if (this.defaults.company) {
						this.$body.find("#ef-navbar-company-badge").css("display", "flex");
						this.$body.find("#ef-active-company-name").text(this.defaults.company);
					}
					this.$body.find("#ef-flete-toggle").css("display", this.company_config.item_flete ? "flex" : "none");
					this._setup_fraccion();
				}
				this._setup_header_controls();
				this._setup_item_table();
				this._setup_tabs();
				this._setup_payments_tab();
				this._bind_events();
				this._setup_invoice_search();
				this._setup_collapse_btn();
				this._setup_section_accordion();
				this._setup_header_stickiness();
				this._setup_section_rail();
				this._setup_invoice_peek();
				this._setup_cmdk();

				// Bind analytics button
				this.$body.find("#ef-btn-show-analytics").on("click", () => {
					this._show_customer_analytics_dialog();
				});

				this._setup_dashboard_controls();
				this._setup_maintenance();
				this._apply_perms();
				this._apply_column_visibility();

				this._apply_route_from_url();
			},
		});

		// Load warehouses for item grid dropdown
		this.warehouses = [];
		frappe.call({
			method: "facex_multi.api.invoice.get_warehouses",
			args: { operacion: "venta" },
			callback: (r) => {
				if (!r.exc && r.message) {
					this.warehouses = r.message;
				}
			}
		});
	}

	_empty_doc() {
		return {
			doctype: "Sales Invoice",
			name: "new",
			docstatus: 0,
			es_fiscal: 1,
			bfel_facex_multi: 1,
			naming_series: "",
			customer: "",
			customer_name: "",
			posting_date: frappe.datetime.get_today(),
			due_date: frappe.datetime.get_today(),
			payment_terms_template: "",
			terms: "",
			taxes_and_charges: "",
			sales_partner: "",
			bfel_nit: "",
			bfel_identificacion: "",
			bfel_nombre: "",
			bfel_status: "01 Enviar",
			bfel_escenario_exento: "",
			bfel_establecimiento: "",
			company: "",
			currency: "GTQ",
			items: [],
			taxes: [],
			facex_incluir_flete: 0,
			facex_flete_amount: 0,
			facex_recargo_total: 0,
			total: 0,
			total_taxes_and_charges: 0,
			discount_amount: 0,
			grand_total: 0,
			in_words: "",
			update_stock: 0,
			_taxes_template: null,
		};
	}

	_new_invoice() {
		this._dirty = false;
		this._manualPayment = false;
		// Documento nuevo: ninguna lectura previa con la que comparar (ver
		// _add_or_increment_item / _notify_row_merged).
		this._last_scan_item_code = null;
		// Entero/Fracción: cada documento nuevo arranca leyendo enteros.
		if (this._frac_mode === "fraccion") this._set_frac_mode("entero", false);
		this.doc = this._empty_doc();
		this.doc.company = this.defaults.company || "";
		// Multimoneda: arranca en la moneda por defecto de la compañía.
		this.doc.currency = this.defaults.currency || "GTQ";
		this.doc.conversion_rate = 1;
		this.doc.facex_tipo_cambio_manual = 0;
		this._customer_currency_rule = null;
		this.doc.naming_series = (this.defaults.naming_series || [])[0] || "SINV-.YYYY.-";
		this.doc.taxes_and_charges = "";
		this.doc.payment_terms_template = this.defaults.default_payment_terms_template || "";
		this.doc.sales_partner = this.defaults.default_sales_partner || "";
		// true mientras sales_partner venga de un default (usuario o cliente) y no
		// de una elección manual del cajero — permite que el default más específico
		// del Cliente (ver _on_customer_change) reemplace al default del usuario.
		this._sales_partner_is_default = true;
		// true cuando el vendedor actual lo puso el default del Cliente: si se
		// cambia a un cliente sin vendedor, no se arrastra el del anterior.
		this._sales_partner_from_customer = false;
		this.doc.bfel_status = this.defaults.bfel_status_default || "01 Enviar";
		this.doc.posting_date = frappe.datetime.get_today();
		this.doc.due_date = frappe.datetime.get_today();

		// Dejar en blanco originalmente para obligar a seleccionar manualmente
		this.doc.bfel_establecimiento = "";

		this._sync_ui_from_doc();
		this._update_action_bar_state();
		this.$body.find("#ef-status-badge").text("NUEVO").removeClass().addClass("ef-badge ef-badge-new");
		this.$body.find("#ef-doc-title").text("NUEVA PRE-FACTURA");
		this.$body.find("#ef-doc-name").text("");
		if (this.doc.taxes_and_charges) {
			this._fetch_tax_template(this.doc.taxes_and_charges);
		} else {
			this._update_local_footer();
		}
		this._focus_first_field();
		this._switch_view("billing", { silent: true });
	}

	// -----------------------------------------------------------------------
	// HTML Render
	// -----------------------------------------------------------------------

	_render_html() {
		this.$body.html(`
<div class="ef-main-layout" style="background: var(--ef-bg); min-height: 100vh;">

  <!-- ── NAV HEADER ────────────────────────────────────────────────── -->
  <div class="ef-navbar-top">
     <div class="ef-navbar-brand" style="display: flex; align-items: center; gap: 8px;">
       <svg class="ef-bolt" width="20" height="20" viewBox="0 0 24 24" fill="#153375"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
       <button id="ef-btn-guide" class="ef-btn" style="margin-left: 12px; font-size: 11px; padding: 4px 10px; border-radius: 6px; display: flex; align-items: center; gap: 5px; border: 1px solid var(--ef-border); background: var(--ef-card); color: var(--ef-text);" title="Guía paso a paso de esta pantalla">
         <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 2-3 4"/><path d="M12 17h.01"/></svg>
         <span>Guía</span>
       </button>
       <button id="ef-back-chip" class="ef-btn" style="display:none; margin-left:8px; font-size:11px; padding:4px 10px; border-radius:6px; align-items:center; gap:5px; border:1px solid var(--ef-border); background:var(--ef-card); color:var(--ef-text);" title="Volver a la pantalla anterior">
         <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="12" x2="5" y2="12"></line><polyline points="12 19 5 12 12 5"></polyline></svg>
         <span id="ef-back-chip-label">Volver</span>
       </button>
       <button id="ef-cmdk-trigger" class="ef-btn" style="margin-left:8px; font-size:11px; padding:4px 10px; border-radius:6px; display:flex; align-items:center; gap:6px; border:1px solid var(--ef-border); background:var(--ef-card); color:var(--ef-text-muted);" title="Buscar pantallas, reportes y facturas">
         <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
         <span>Buscar</span>
         <kbd class="ef-cmdk-kbd">Ctrl+M</kbd>
       </button>
     </div>

     <div id="ef-navbar-company-badge" style="display: none; align-items: center; gap: 6px; background: #eef2ff; color: #4361ee; padding: 6px 14px; border-radius: 20px; font-size: 13px; font-weight: 700; border: 1px solid #c7d2fe; box-shadow: 0 1px 2px rgba(0,0,0,0.05); text-transform: uppercase; letter-spacing: 0.5px; cursor: pointer;" title="Ir al menú principal">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18"></path><path d="M9 8h1"></path><path d="M9 12h1"></path><path d="M9 16h1"></path><path d="M14 8h1"></path><path d="M14 12h1"></path><path d="M14 16h1"></path><path d="M5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16"></path></svg>
        <span id="ef-active-company-name"></span>
     </div>

     <div class="ef-navbar-menu">
       <button class="ef-nav-btn ef-nav-active" data-view="home" title="Inicio">
         <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>
         <span>Inicio</span>
       </button>

       <div class="ef-main-menu" id="ef-main-menu">
         <button type="button" class="ef-menu-trigger" id="ef-btn-main-menu" title="Menú">
           <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="3" y1="6" x2="21" y2="6"></line><line x1="3" y1="12" x2="21" y2="12"></line><line x1="3" y1="18" x2="21" y2="18"></line></svg>
           <span id="ef-menu-trigger-label">Menú</span>
         </button>
         <div class="ef-menu-panel" id="ef-menu-panel" style="display:none;">
           <div class="ef-menu-group" data-group="ventas">
             <button type="button" class="ef-menu-group-header">
               <span class="ef-menu-group-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></span>
               <span class="ef-menu-group-label">Ventas</span>
               <svg class="ef-menu-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
             </button>
             <div class="ef-menu-group-items">
               <button type="button" class="ef-nav-btn ef-menu-item" data-view="billing" title="Facturador (FacEx)">
                 <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
                 <span class="ef-menu-item-label">Facturador (FacEx)</span>
               </button>
               <button type="button" class="ef-nav-btn ef-menu-item" data-view="pos" title="POS">
                 <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/><line x1="6" y1="14" x2="10" y2="14"/></svg>
                 <span class="ef-menu-item-label">POS</span>
               </button>
               <button type="button" class="ef-nav-btn ef-menu-item" data-view="cierre" id="ef-menu-cierre" title="Cierre Diario de Ventas" style="display:none;">
                 <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><polyline points="9 16 11 18 15 14"/></svg>
                 <span class="ef-menu-item-label">Cierre Diario <span class="ef-cierre-badge" id="ef-menu-cierre-badge" style="display:none;"></span></span>
               </button>
             </div>
           </div>
           <div class="ef-menu-group" data-group="reportes">
             <button type="button" class="ef-menu-group-header">
               <span class="ef-menu-group-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="9"/><rect x="14" y="3" width="7" height="5"/><rect x="14" y="12" width="7" height="9"/><rect x="3" y="16" width="7" height="5"/></svg></span>
               <span class="ef-menu-group-label">Tablero y Reportes</span>
               <svg class="ef-menu-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
             </button>
             <div class="ef-menu-group-items">
               <button type="button" class="ef-nav-btn ef-menu-item" data-view="dashboard" title="Tablero">
                 <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="3" y="3" width="7" height="9"/><rect x="14" y="3" width="7" height="5"/><rect x="14" y="12" width="7" height="9"/><rect x="3" y="16" width="7" height="5"/></svg>
                 <span class="ef-menu-item-label">Tablero</span>
               </button>
               <button type="button" class="ef-nav-btn ef-menu-item" data-view="reports" title="Reportes y Recibos">
                 <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/><path d="M3 20h18"/></svg>
                 <span class="ef-menu-item-label">Reportes y Recibos</span>
               </button>
             </div>
           </div>
           <div class="ef-menu-group" data-group="gestion">
             <button type="button" class="ef-menu-group-header">
               <span class="ef-menu-group-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/><circle cx="12" cy="12" r="3"/></svg></span>
               <span class="ef-menu-group-label">Gestión</span>
               <svg class="ef-menu-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
             </button>
             <div class="ef-menu-group-items">
               <button type="button" class="ef-nav-btn ef-menu-item" data-view="maintenance" title="Mantenimiento">
                 <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/><circle cx="12" cy="12" r="3"/></svg>
                 <span class="ef-menu-item-label">Mantenimiento</span>
               </button>
               <button type="button" class="ef-nav-btn ef-menu-item" data-view="purchase" title="Compras">
                 <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M6 2L3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>
                 <span class="ef-menu-item-label">Compras</span>
               </button>
               <button type="button" class="ef-nav-btn ef-menu-item" data-view="inventario" title="Inventario">
                 <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 8V21H3V8"/><path d="M1 3h22v5H1z"/><line x1="10" y1="12" x2="14" y2="12"/></svg>
                 <span class="ef-menu-item-label">Inventario</span>
               </button>
               <button type="button" class="ef-nav-btn ef-menu-item" data-view="seguridad" title="Seguridad" style="display:none;">
                 <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>
                 <span class="ef-menu-item-label">Seguridad</span>
               </button>
             </div>
           </div>
           <div class="ef-menu-group" data-group="transporte" id="ef-menu-group-transporte" style="display:none;">
             <button type="button" class="ef-menu-group-header">
               <span class="ef-menu-group-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="1" y="3" width="15" height="13"/><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg></span>
               <span class="ef-menu-group-label">Transporte</span>
               <svg class="ef-menu-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
             </button>
             <div class="ef-menu-group-items">
               <button type="button" class="ef-nav-btn ef-menu-item" data-view="transporte" data-transporte-section="transportistas" id="ef-menu-transporte-transportistas" title="Transportistas">
                 <span class="ef-menu-item-label">Transportistas</span>
               </button>
               <button type="button" class="ef-nav-btn ef-menu-item" data-view="transporte" data-transporte-section="pendientes" id="ef-menu-transporte-pendientes" title="Envíos Pendientes">
                 <span class="ef-menu-item-label">Envíos Pendientes</span>
               </button>
               <button type="button" class="ef-nav-btn ef-menu-item" data-view="transporte" data-transporte-section="guias" id="ef-menu-transporte-guias" title="Guías">
                 <span class="ef-menu-item-label">Guías</span>
               </button>
               <button type="button" class="ef-nav-btn ef-menu-item" data-view="transporte" data-transporte-section="liquidaciones" id="ef-menu-transporte-liquidaciones" title="Liquidaciones">
                 <span class="ef-menu-item-label">Liquidaciones</span>
               </button>
               <button type="button" class="ef-nav-btn ef-menu-item" data-view="transporte" data-transporte-section="reportes" id="ef-menu-transporte-reportes" title="Reportes de Transporte">
                 <span class="ef-menu-item-label">Reportes de Transporte</span>
               </button>
             </div>
           </div>
         </div>
       </div>

       <div class="ef-user-dropdown" style="position: relative; margin-left: 12px; display: flex; align-items: center;">
         <button id="ef-btn-user-profile" class="ef-nav-btn" style="padding: 6px 10px; border-radius: 20px; background: #f1f5f9; border: 1px solid #cbd5e1; display: flex; align-items: center; gap: 6px; cursor: pointer;" title="Perfil de Usuario">
           <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#475569" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg>
         </button>
         <div id="ef-user-dropdown-menu" style="display: none; position: absolute; top: 120%; right: 0; background: white; border: 1px solid var(--ef-border); box-shadow: 0 10px 15px -3px rgba(0,0,0,0.1); border-radius: 10px; padding: 14px; min-width: 200px; max-width: 90vw; max-height: calc(100vh - 80px); overflow-y: auto; z-index: 1001;">
            <div style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; color: #64748b; margin-bottom: 4px;">Usuario Conectado</div>
            <div id="ef-active-user-fullname" style="font-size: 14px; font-weight: 700; color: #0f172a; line-height: 1.2;"></div>
            <div id="ef-active-user-email" style="font-size: 12px; color: #64748b; margin-bottom: 14px; word-break: break-all;"></div>
            <div id="ef-company-switcher-section" style="display:none; margin-bottom: 12px;">
              <div style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; color: #64748b; margin-bottom: 6px;">Cambiar Compañía</div>
              <select id="ef-company-select" style="width: 100%; padding: 6px 8px; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 13px; margin-bottom: 8px; color: #0f172a; background: #f8fafc;"></select>
              <button id="ef-btn-switch-company" class="ef-btn" style="width: 100%; background: #f0fdf4; color: #15803d; border: 1px solid #bbf7d0; display: flex; align-items: center; justify-content: center; gap: 6px; border-radius: 6px; padding: 8px; margin-bottom: 8px; cursor: pointer; font-size: 13px; font-weight: 500;">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18"></path><path d="M9 8h1"></path><path d="M9 12h1"></path><path d="M9 16h1"></path><path d="M14 8h1"></path><path d="M14 12h1"></path><path d="M14 16h1"></path><path d="M5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16"></path></svg>
                Aplicar Compañía
              </button>
              <hr style="border: none; border-top: 1px solid #e2e8f0; margin-bottom: 10px;">
            </div>
            <button id="ef-btn-reload" class="ef-btn" style="width: 100%; background: #f1f5f9; color: #334155; border: 1px solid #cbd5e1; display: flex; align-items: center; justify-content: center; gap: 6px; border-radius: 6px; padding: 8px; margin-bottom: 8px; cursor: pointer; font-size: 13px; font-weight: 500;" title="Limpia la caché y recarga el sistema con la última versión (igual que Recargar en el escritorio)">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>
              Recargar
            </button>
            <button id="ef-btn-change-password" class="ef-btn" style="width: 100%; background: #e0f2fe; color: #0369a1; border: 1px solid #bae6fd; display: flex; align-items: center; justify-content: center; gap: 6px; border-radius: 6px; padding: 8px; margin-bottom: 8px; cursor: pointer; font-size: 13px; font-weight: 500;">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>
              Cambiar Contraseña
            </button>
            <button id="ef-btn-logout" class="ef-btn" style="width: 100%; background: #fee2e2; color: #dc2626; border: 1px solid #fca5a5; display: flex; align-items: center; justify-content: center; gap: 6px; border-radius: 6px; padding: 8px;">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path><polyline points="16 17 21 12 16 7"></polyline><line x1="21" y1="12" x2="9" y2="12"></line></svg>
              Cerrar Sesión
            </button>
         </div>
       </div>

     </div>
  </div>

  <!-- ── VIEW 0: INICIO (landing) ────────────────────────────────── -->
  <div id="ef-home-view" class="ef-view-content" style="display:none;">
    <div class="ef-home-wrap">
      <div class="ef-home-welcome">
        <div class="ef-home-greeting" id="ef-home-greeting">¡Bienvenido!</div>
        <div class="ef-home-datetime">
          <span id="ef-home-date"></span>
          <span class="ef-home-time-sep">·</span>
          <span id="ef-home-time"></span>
        </div>
        <div class="ef-home-session" id="ef-home-session"></div>
      </div>
      <div class="ef-home-quote" id="ef-home-quote"></div>
      <!-- Tarjetas de KPI: las arma el servidor según los permisos del usuario
           (ver facex_multi.api.home.get_home_kpis). Si no tiene ninguno, la
           fila simplemente no aparece. -->
      <div class="ef-home-kpis" id="ef-home-kpis" style="display:none;"></div>
      <div class="ef-home-cards" id="ef-home-cards"></div>
      <div class="ef-home-footer" id="ef-home-footer"></div>
    </div>
  </div>

  <!-- ── VIEW 1: DASHBOARD / TABLERO ──────────────────────────────── -->
  <div id="ef-dashboard-view" class="ef-view-content" style="display:none; padding: 24px; max-width: 1200px; margin: 0 auto; font-family: var(--ef-font);">
    
    <!-- Encabezado de Bienvenida -->
    <div class="ef-dashboard-welcome" style="background: linear-gradient(135deg, #153375, #4361ee); color: white; padding: 26px 30px; border-radius: 12px; margin-bottom: 24px; display: flex; justify-content: space-between; align-items: center; box-shadow: 0 10px 15px -3px rgba(21,51,117,0.2);">
      <div>
        <h1 style="margin:0; font-size: 24px; font-weight: 800; letter-spacing: -0.5px; color: #ffffff !important;">¡Bienvenido a FacEx!</h1>
        <p style="margin: 6px 0 0 0; opacity: 0.9; font-size: 13px; color: #ffffff !important;">Facturación Exprés rápida con certificación FEL y reportes dinámicos.</p>
      </div>
      <button id="ef-dash-btn-billing" class="ef-btn" style="background: white; color: #153375; font-weight: 700; border-radius: 6px; padding: 10px 18px; border: none; font-size: 13px;">
        Crear Factura Rápida
      </button>
    </div>

    <!-- Filtros del Dashboard -->
    <div class="ef-dashboard-filters" style="background: var(--ef-card); border: 1px solid var(--ef-border); border-radius: 12px; padding: 18px; margin-bottom: 24px; display: flex; flex-wrap: wrap; gap: 16px; align-items: center; box-shadow: var(--ef-shadow);">
      <div class="ef-filter-group" style="display:flex; flex-direction:column; gap:4px;">
        <label class="ef-label" style="font-weight: 700; font-size:10px;">Fecha Inicio</label>
        <input type="date" id="ef-dash-start-date" class="ef-input" style="width: 135px; padding: 5px 8px;" />
      </div>
      <div class="ef-filter-group" style="display:flex; flex-direction:column; gap:4px;">
        <label class="ef-label" style="font-weight: 700; font-size:10px;">Fecha Fin</label>
        <input type="date" id="ef-dash-end-date" class="ef-input" style="width: 135px; padding: 5px 8px;" />
      </div>
      <div class="ef-filter-group" style="display:flex; flex-direction:column; gap:4px; flex: 1; min-width: 180px;">
        <label class="ef-label" style="font-weight: 700; font-size:10px;">Cliente</label>
        <div id="ef-dash-customer-ctrl" class="ef-link-ctrl" style="min-height:30px;"></div>
      </div>
      <div class="ef-filter-group" style="align-self: flex-end; display:flex; gap:8px;">
        <button id="ef-dash-btn-apply" class="ef-btn ef-btn-primary" style="padding: 7px 14px; font-size:12px;">
          Filtrar
        </button>
        <button id="ef-dash-btn-clear" class="ef-btn ef-btn-secondary" style="padding: 7px 14px; font-size:12px;">
          Limpiar
        </button>
      </div>
    </div>

    <!-- Fila de KPIs -->
    <div class="ef-dashboard-kpis" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 18px; margin-bottom: 24px;">
      <!-- KPI 1 -->
      <div class="ef-stat-card" id="ef-kpi-card-today" style="border-left: 4px solid var(--ef-primary); text-align: left; box-shadow: var(--ef-shadow); display: flex; flex-direction: column; justify-content: center; min-height: 85px;">
        <div class="ef-stat-label">Ventas Hoy</div>
        <div id="ef-kpi-today-total" class="ef-stat-value" style="font-family:monospace; font-size: 22px;">Q 0.00</div>
        <div id="ef-kpi-today-count" style="font-size: 11px; color: var(--ef-text-muted); margin-top: 4px;">0 facturas</div>
      </div>
      <!-- KPI 2 -->
      <div class="ef-stat-card" id="ef-kpi-card-month" style="border-left: 4px solid var(--ef-success); text-align: left; box-shadow: var(--ef-shadow); display: flex; flex-direction: column; justify-content: center; min-height: 85px;">
        <div class="ef-stat-label">Ventas del Mes</div>
        <div id="ef-kpi-month-total" class="ef-stat-value" style="color: var(--ef-success); font-family:monospace; font-size: 22px;">Q 0.00</div>
        <div id="ef-kpi-month-count" style="font-size: 11px; color: var(--ef-text-muted); margin-top: 4px;">0 facturas</div>
      </div>
      <!-- KPI 3 -->
      <div class="ef-stat-card" id="ef-kpi-card-draft" style="border-left: 4px solid var(--ef-info); text-align: left; box-shadow: var(--ef-shadow); display: flex; flex-direction: column; justify-content: center; min-height: 85px;">
        <div class="ef-stat-label">Ventas Borrador/Cotización</div>
        <div id="ef-kpi-draft-total" class="ef-stat-value" style="color: var(--ef-info); font-family:monospace; font-size: 22px;">Q 0.00</div>
        <div id="ef-kpi-draft-count" style="font-size: 11px; color: var(--ef-text-muted); margin-top: 4px;">0 facturas</div>
      </div>
      <!-- KPI 4 -->
      <div class="ef-stat-card" id="ef-kpi-card-fel" style="border-left: 4px solid var(--ef-warning); text-align: left; box-shadow: var(--ef-shadow); display: flex; flex-direction: column; justify-content: center; min-height: 85px;">
        <div class="ef-stat-label">Facturas Certificadas FEL</div>
        <div id="ef-kpi-fel-processed" class="ef-stat-value" style="color: var(--ef-warning); font-size: 22px;">0</div>
        <div id="ef-kpi-fel-pending" style="font-size: 11px; color: var(--ef-text-muted); margin-top: 4px;">0 pendientes de envío</div>
      </div>
    </div>

    <!-- Contenido Analítico Inferior -->
    <div style="display: grid; grid-template-columns: 1.6fr 1fr; gap: 24px; align-items: start;">
      
      <!-- Listado de Facturas -->
      <div class="ef-analytics-card" style="box-shadow: var(--ef-shadow);">
        <div class="ef-analytics-card-title" style="display:flex; justify-content:space-between; align-items:center;">
          <span>Ventas Recientes</span>
          <span style="font-size:11px; color:var(--ef-text-muted); text-transform:none;">Últimas 50 facturas</span>
        </div>
        <div class="ef-table-wrapper" style="max-height: 400px; overflow-y: auto;">
          <table class="ef-table">
            <thead>
              <tr>
                <th class="ef-th">Factura</th>
                <th class="ef-th">Cliente</th>
                <th class="ef-th">Fecha</th>
                <th class="ef-th ef-td-num">Total</th>
                <th class="ef-th">FEL</th>
                <th class="ef-th" style="width: 50px;"></th>
              </tr>
            </thead>
            <tbody id="ef-dash-invoice-tbody">
              <!-- rows dynamically loaded -->
            </tbody>
          </table>
        </div>
      </div>

      <!-- Barra lateral: Productos y Cliente -->
      <div style="display: flex; flex-direction: column; gap: 24px;">
        
        <!-- Top Productos -->
        <div class="ef-analytics-card" style="box-shadow: var(--ef-shadow);">
          <div class="ef-analytics-card-title">Top 15 Productos Vendidos</div>
          <div style="padding: 16px; display:flex; flex-direction:column; gap:14px;" id="ef-dash-top-products">
            <!-- dynamic progress bars -->
          </div>
        </div>

        <!-- Estadísticas de Cliente Seleccionado -->
        <div id="ef-dash-customer-stats-card" class="ef-analytics-card" style="box-shadow: var(--ef-shadow); display:none;">
          <div class="ef-analytics-card-title" style="display:flex; justify-content:space-between; align-items:center;">
            <span>Análisis Cliente</span>
            <button id="ef-dash-btn-customer-analysis" class="ef-btn ef-btn-sm ef-btn-secondary" style="padding:2px 8px; font-size:10px;">
              Historial Detallado (F10)
            </button>
          </div>
          <div style="padding: 14px; display:flex; flex-direction:column; gap:10px;">
            <div style="display:flex; justify-content:space-between; font-size:12px; border-bottom:1px solid #f1f5f9; padding-bottom:6px;">
              <span>Total Compras:</span>
              <strong id="ef-dash-cust-sales" style="color:var(--ef-primary); font-family:monospace;">Q 0.00</strong>
            </div>
            <div style="display:flex; justify-content:space-between; font-size:12px; border-bottom:1px solid #f1f5f9; padding-bottom:6px;">
              <span>Facturas Emitidas:</span>
              <strong id="ef-dash-cust-invoices">0</strong>
            </div>
            <div style="display:flex; justify-content:space-between; font-size:12px; border-bottom:1px solid #f1f5f9; padding-bottom:6px;">
              <span>Límite de Crédito:</span>
              <strong id="ef-dash-cust-credit" style="font-family:monospace;">Q 0.00</strong>
            </div>
            <div style="display:flex; justify-content:space-between; font-size:12px; padding-bottom:2px;">
              <span>Saldo Pendiente:</span>
              <strong id="ef-dash-cust-outstanding" style="color:var(--ef-warning); font-family:monospace;">Q 0.00</strong>
            </div>
          </div>
        </div>

      </div>
    </div>

  </div>

  <!-- ── VIEW 2: BILLING INTERFACE ───────────────────────────────── -->
  <div id="ef-billing-view" class="ef-view-content" style="display:none;">

    <button type="button" class="ef-to-top" id="ef-to-top" title="Volver arriba">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"></line><polyline points="5 12 12 5 19 12"></polyline></svg>
    </button>

    <div class="ef-wrapper">

      <!-- ── HEADER (tira de identidad + tarjetas Cliente/Documento/FEL) ── -->
      <div class="ef-header">
        <div class="ef-header-top">
          <div class="ef-doc-info">
            <span id="ef-doc-title" class="ef-doc-title" style="font-weight: 700; color: var(--ef-text); margin-right: 8px;"></span>
            <span id="ef-status-badge" class="ef-badge ef-badge-new">NUEVO</span>
            <span id="ef-doc-name" class="ef-doc-name"></span>
          </div>
          <div class="ef-invoice-search">
            <div class="ef-search-wrapper">
              <svg class="ef-search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              <input id="ef-invoice-search" type="text" class="ef-search-input" placeholder="Buscar factura o cliente..." autocomplete="off" />
            </div>
          </div>
          <div class="ef-header-total">
            <span class="ef-header-total-label">Total</span>
            <span id="ef-header-grand-total" class="ef-header-total-value">Q 0.00</span>
          </div>
          <div class="ef-header-brand">
            <div class="ef-header-title">
              <div class="ef-title-main">
                <svg class="ef-bolt" width="20" height="20" viewBox="0 0 24 24" fill="#153375"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
                FacEx
              </div>
              <div class="ef-header-subtitle">Facturación Exprés</div>
            </div>
            <button id="ef-btn-collapse" class="ef-btn-collapse" title="Expandir / contraer encabezado">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="18 15 12 9 6 15"/></svg>
            </button>
          </div>
        </div>

        <!-- Tarjetas colapsables: Cliente / Documento / Facturación FEL.
             Solo una permanece abierta a la vez (ver _setup_section_accordion). -->
        <div class="ef-sections">

          <!-- CLIENTE -->
          <div class="ef-sec-card" id="ef-sec-cliente">
            <div class="ef-sec-head">
              <div class="ef-sec-icon"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg></div>
              <div class="ef-sec-titlewrap">
                <div class="ef-sec-title">Cliente</div>
                <div class="ef-sec-summary" id="ef-sec-cliente-summary">Sin cliente seleccionado</div>
              </div>
              <svg class="ef-sec-chev" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><polyline points="6 9 12 15 18 9"/></svg>
            </div>
            <div class="ef-sec-body">
              <div class="ef-field-group">
                <label class="ef-label">Cliente <span class="ef-req">*</span></label>
                <div style="display:flex;gap:4px">
                  <div data-ctrl="customer" class="ef-link-ctrl" style="flex:1" tabindex="1"></div>
                  <button id="ef-btn-show-analytics" class="ef-btn ef-btn-secondary" style="padding:6px 9px;" title="Ver Análisis de Ventas" tabindex="2">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>
                  </button>
                </div>
              </div>
              <div class="ef-field-group">
                <label class="ef-label">Nombre para Factura</label>
                <input id="ef-bfel-nombre" type="text" class="ef-input" placeholder="Nombre en factura..." maxlength="100" tabindex="3" />
              </div>
              <div class="ef-field-row2">
                <div class="ef-field-group">
                  <label class="ef-label">NIT / Identificación (FEL)</label>
                  <select id="ef-bfel-identificacion" class="ef-input" tabindex="4">
                    <option value="">-- Seleccione --</option>
                    <option value="NIT">NIT</option>
                    <option value="CUI">CUI</option>
                    <option value="PASAPORTE">PASAPORTE</option>
                    <option value="CF">CF</option>
                  </select>
                </div>
                <div class="ef-field-group">
                  <label class="ef-label">Número de NIT</label>
                  <input id="ef-bfel-nit" type="text" class="ef-input" placeholder="CF" maxlength="20" tabindex="5" />
                </div>
              </div>
            </div>
          </div>

          <!-- DOCUMENTO -->
          <div class="ef-sec-card" id="ef-sec-documento">
            <div class="ef-sec-head">
              <div class="ef-sec-icon"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></div>
              <div class="ef-sec-titlewrap">
                <div class="ef-sec-title">Documento</div>
                <div class="ef-sec-summary" id="ef-sec-documento-summary">Sin datos de documento</div>
              </div>
              <svg class="ef-sec-chev" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><polyline points="6 9 12 15 18 9"/></svg>
            </div>
            <div class="ef-sec-body">
              <div class="ef-field-row2">
                <div class="ef-field-group">
                  <label class="ef-label">Establecimiento <span class="ef-req">*</span></label>
                  <select id="ef-establecimiento" class="ef-select" tabindex="6"></select>
                </div>
                <div class="ef-field-group">
                  <label class="ef-label">Serie <span class="ef-req">*</span></label>
                  <select id="ef-naming-series" class="ef-select" tabindex="7"></select>
                </div>
              </div>
              <div class="ef-field-row2">
                <div class="ef-field-group">
                  <label class="ef-label">F. Emisión <span class="ef-req">*</span></label>
                  <input id="ef-posting-date" type="date" class="ef-input" tabindex="8" />
                </div>
                <div class="ef-field-group">
                  <label class="ef-label">F. Vencimiento</label>
                  <input id="ef-due-date" type="date" class="ef-input" tabindex="9" />
                </div>
              </div>
              <div class="ef-field-group">
                <label class="ef-label">Condición de Pago</label>
                <div data-ctrl="payment_terms_template" class="ef-link-ctrl" tabindex="10"></div>
              </div>
              <div class="ef-field-row2">
                <div class="ef-field-group">
                  <label class="ef-label">Plantilla Impuestos</label>
                  <div data-ctrl="taxes_and_charges" class="ef-link-ctrl" tabindex="11"></div>
                </div>
                <div class="ef-field-group">
                  <label class="ef-label">Vendedor</label>
                  <div data-ctrl="sales_partner" class="ef-link-ctrl" tabindex="12"></div>
                </div>
              </div>
              <div class="ef-field-row2" id="ef-moneda-group" style="display:none;">
                <div class="ef-field-group">
                  <label class="ef-label">Moneda</label>
                  <select id="ef-currency" class="ef-select" tabindex="12"></select>
                </div>
                <div class="ef-field-group">
                  <label class="ef-label">Tipo de Cambio <span id="ef-tc-fuente" style="font-weight:400;color:var(--ef-text-muted);"></span></label>
                  <input id="ef-conversion-rate" type="number" step="0.00001" min="0" class="ef-input" tabindex="12" readonly />
                </div>
              </div>
              <div class="ef-field-group" id="ef-price-list-group" style="display:none;">
                <label class="ef-label">Lista de Precios</label>
                <select id="ef-price-list" class="ef-select" tabindex="12"></select>
              </div>
              <div class="ef-field-group">
                <label class="ef-label">Términos y Condiciones</label>
                <textarea id="ef-terms" class="ef-textarea ef-textarea-sm" rows="2" placeholder="Términos..." tabindex="13"></textarea>
              </div>
            </div>
          </div>

          <!-- FACTURACIÓN FEL -->
          <div class="ef-sec-card ef-sec-open ef-sec-locked" id="ef-sec-fel">
            <div class="ef-sec-head">
              <div class="ef-sec-icon"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><path d="M9 12l2 2 4-4"/><circle cx="12" cy="12" r="10"/></svg></div>
              <div class="ef-sec-titlewrap">
                <div class="ef-sec-title">Facturación FEL</div>
                <div class="ef-sec-summary" id="ef-sec-fel-summary">Pendiente de envío a SAT</div>
              </div>
              <svg class="ef-sec-chev" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><polyline points="6 9 12 15 18 9"/></svg>
            </div>
            <div class="ef-sec-body">
              <div class="ef-field-group">
                <label class="ef-label" style="color:var(--ef-primary); font-weight:600;">Estado FEL</label>
                <select id="ef-bfel-status" class="ef-select" style="border-color:var(--ef-primary); font-weight:600;" tabindex="14">
                  <option value="01 Enviar">01 Enviar</option>
                  <option value="00 No enviar">00 No enviar</option>
                </select>
              </div>

              <!-- Escenario Exento: visible solo si taxes_and_charges empieza con EXE -->
              <div id="ef-row-escenario" class="ef-field-group" style="display:none;">
                <label class="ef-label">Escenario Exento <span class="ef-req">*</span></label>
                <select id="ef-bfel-escenario-exento" class="ef-select" disabled>
                  <option value="">— seleccione escenario —</option>
                  <option value="01 Exportación">01 Exportación</option>
                  <option value="02 Art. 7 No. 4 Ley del IVA">02 Art. 7 No. 4 Ley del IVA</option>
                  <option value="03 Art. 7 No. 5 Ley del IVA">03 Art. 7 No. 5 Ley del IVA</option>
                  <option value="04 Art. 7 No. 9 Ley del IVA">04 Art. 7 No. 9 Ley del IVA</option>
                  <option value="05 Art. 7 No. 10 Ley del IVA">05 Art. 7 No. 10 Ley del IVA</option>
                  <option value="06 Art. 7 No. 13 Ley del IVA">06 Art. 7 No. 13 Ley del IVA</option>
                  <option value="07 Art. 7 No. 14 Ley del IVA">07 Art. 7 No. 14 Ley del IVA</option>
                  <option value="08 Art. 8 No. 1 Ley del IVA">08 Art. 8 No. 1 Ley del IVA</option>
                  <option value="09 Art. 7 No. 15 Ley del IVA">09 Art. 7 No. 15 Ley del IVA</option>
                  <option value="10 Art. 55 Ley del IVA">10 Art. 55 Ley del IVA</option>
                  <option value="11 Decreto 29-89 Ley de Maquila">11 Decreto 29-89 Ley de Maquila</option>
                  <option value="12 Decreto 65-89 Ley de Zonas Francas">12 Decreto 65-89 Ley de Zonas Francas</option>
                  <option value="22 Nota de Crédito / Débito Exportación">22 Nota de Crédito / Débito Exportación</option>
                </select>
              </div>

              <!-- Antes de certificar: sin campos vacíos, solo un mensaje -->
              <div class="ef-fel-pending" id="ef-fel-pending-msg">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>
                El UUID y número de autorización aparecerán aquí una vez certificada.
              </div>

              <!-- Después de certificar: aparecen los campos avanzados FEL (punto 6) -->
              <div class="ef-fel-cert" id="ef-fel-cert-block" style="display:none;">
                <div class="ef-field-group">
                  <label class="ef-label">UUID FEL</label>
                  <input id="ef-bfel-uuid" type="text" class="ef-input ef-input-readonly" readonly placeholder="—" style="font-size:11px;" />
                </div>
                <div class="ef-field-group" style="margin-top:8px;">
                  <label class="ef-label">No. Doc. FEL</label>
                  <input id="ef-bfel-docto-no" type="text" class="ef-input ef-input-readonly" readonly placeholder="—" style="font-size:11px;" />
                </div>
              </div>
            </div>
          </div>

        </div>
      </div>

      <!-- ── TABS NAVIGATION ───────────────────────────────────────────── -->
      <div class="ef-tabs-nav">
        <button class="ef-tab-btn ef-tab-active" data-tab="factura">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
          Factura
        </button>
        <button class="ef-tab-btn" data-tab="pagos">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/></svg>
          Pagos
        </button>
      </div>

      <!-- ── TAB: FACTURA ─────────────────────────────────────────────── -->
      <div class="ef-tab-content" id="ef-tab-factura">

      <!-- ── ITEMS TABLE ──────────────────────────────────────────────── -->
      <div class="ef-items-section">
        <div class="ef-items-header">
          <span class="ef-section-title">Detalle de Productos / Servicios</span>
          <div style="display:flex; gap:8px; align-items:center;">
            <label id="ef-flete-toggle" class="ef-flete-toggle" style="display:none; align-items:center; gap:6px; font-size:12px; font-weight:700; color:#153375; background:#eef2ff; border:1px solid #c7d2fe; border-radius:8px; padding:6px 10px; cursor:pointer; user-select:none;"
              title="El flete se registra como cargo del documento (no como línea de producto) con el precio del Ítem de Flete en la lista de precios de la factura.">
              <input id="ef-flete-check" type="checkbox" style="width:15px; height:15px; cursor:pointer;" />
              Incluir Flete
              <input id="ef-flete-amount" type="number" min="0" step="any" class="ef-input" readonly
                style="display:none; width:90px; padding:2px 6px; font-size:12px; text-align:right;" title="Monto del flete (precio de lista)" />
            </label>
            <input type="text" id="ef-barcode-scan" class="ef-input" style="width:220px;"
              placeholder="Escanear código de barras / QR..." autocomplete="off" title="Escanee un código de barras o QR para agregar el producto (o sumar cantidad si ya está en la lista)." />
            <span id="ef-frac-slot"></span>
            <button id="ef-add-row" class="ef-btn ef-btn-sm ef-btn-secondary">
              <span>+</span> Agregar Línea
            </button>
          </div>
        </div>

        <div class="ef-table-wrapper">
          <table class="ef-table" id="ef-items-table">
            <thead>
              <tr>
                <th class="ef-th ef-th-idx">#</th>
                <th class="ef-th ef-th-item">Código Item</th>
                <th class="ef-th ef-th-name">Descripción FEL</th>
                <th class="ef-th ef-th-wh ef-col-wh">Almacén</th>
                <th class="ef-th ef-th-qty">Cantidad</th>
                <th class="ef-th ef-th-uom ef-col-uom" style="width:120px;">UdM</th>
                <th class="ef-th ef-th-rate">Precio Unit.</th>
                <th class="ef-th ef-th-disc ef-col-disc">Desc %</th>
                <th class="ef-th ef-th-amount">Importe</th>
                <th class="ef-th ef-th-recargo ef-col-recargo" title="Recargo Contra Entrega: cantidad × piezas físicas de la UdM × Q por pieza de la lista de precios. Se paga al repartidor; va como cargo del documento, no como ingreso.">Recargo</th>
                <th class="ef-th ef-th-recargo ef-col-recargo" title="Importe + recargo (informativo)">Total c/rec.</th>
                <th class="ef-th ef-th-adenda ef-col-adenda">Adenda</th>
                <th class="ef-th ef-th-tipo ef-col-tipo">Tipo</th>
                <th class="ef-th ef-th-del"></th>
              </tr>
            </thead>
            <tbody id="ef-items-body">
              <!-- rows injected by JS -->
            </tbody>
          </table>
        </div>

        <div id="ef-items-empty" class="ef-empty-state" style="display:none">
          <p>Sin líneas. Haga clic en <strong>Agregar Línea</strong> o presione <kbd>F2</kbd>.</p>
        </div>
      </div>

      <!-- ── FOOTER TOTALES ───────────────────────────────────────────── -->
      <div class="ef-footer">
        <div class="ef-footer-inner">
          <div class="ef-footer-pay-status">
            <div class="ef-label" style="margin-bottom:6px">Estado de Pago</div>
            <div class="ef-pagado-toggle">
              <label class="ef-toggle">
                <input id="ef-pagado" type="checkbox" />
                <span class="ef-toggle-slider"></span>
              </label>
              <span id="ef-pagado-label" class="ef-pagado-status ef-pagado-pending">Pendiente</span>
            </div>
            <button id="ef-btn-manual-payment" class="ef-btn ef-btn-sm ef-btn-secondary" style="display:none;margin-top:8px;font-size:11px">
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
              Detalle manual de pago
            </button>
            <div id="ef-auto-pay-label" style="display:none;margin-top:6px;font-size:11px;color:#2dc653;font-weight:600">✓ Pago automático</div>
          </div>
          <div class="ef-totals">
            <div class="ef-total-row">
              <span class="ef-total-label">Subtotal</span>
              <span id="ef-subtotal" class="ef-total-value">Q 0.00</span>
            </div>
            <div class="ef-total-row">
              <span class="ef-total-label">Descuentos</span>
              <span id="ef-discounts" class="ef-total-value ef-total-discount">- Q 0.00</span>
            </div>
            <div class="ef-total-row">
              <span class="ef-total-label">Impuestos</span>
              <span id="ef-taxes" class="ef-total-value">Q 0.00</span>
            </div>
            <div class="ef-total-row" id="ef-recargo-row" style="display:none;" title="Recargo por entrega (listas Contra Entrega): se cobra al cliente y se paga al repartidor. No es ingreso.">
              <span class="ef-total-label">Recargo por entrega</span>
              <span id="ef-recargo-total" class="ef-total-value">Q 0.00</span>
            </div>
            <div class="ef-total-row" id="ef-flete-row" style="display:none;">
              <span class="ef-total-label">Flete</span>
              <span id="ef-flete-total" class="ef-total-value">Q 0.00</span>
            </div>
            <div class="ef-total-row ef-total-row--grand">
              <span class="ef-total-label">TOTAL</span>
              <span id="ef-grand-total" class="ef-total-value ef-grand">Q 0.00</span>
            </div>
            <div class="ef-words-row">
              <span id="ef-words" class="ef-words"></span>
            </div>
          </div>
        </div>
      </div>

      </div><!-- /ef-tab-factura -->

      <!-- ── TAB: PAGOS ───────────────────────────────────────────────── -->
      <div class="ef-tab-content" id="ef-tab-pagos" style="display:none">
        <div class="ef-payments-section">
          <div class="ef-payments-header">
            <div class="ef-pay-summary">
              <div class="ef-pay-row">
                <span>Total Factura:</span>
                <strong id="ef-pay-total">Q 0.00</strong>
              </div>
              <div class="ef-pay-row">
                <span>Total Pagado:</span>
                <strong id="ef-pay-paid">Q 0.00</strong>
              </div>
              <div class="ef-pay-row ef-pay-balance-row">
                <span>Saldo:</span>
                <strong id="ef-pay-balance">Q 0.00</strong>
              </div>
            </div>
          </div>
          <div class="ef-payments-table-wrap">
            <div class="ef-items-header">
              <span class="ef-section-title">Formas de Pago</span>
              <button id="ef-add-payment" class="ef-btn ef-btn-sm ef-btn-secondary">+ Agregar</button>
            </div>
            <div id="ef-pay-contra-entrega-note" class="ef-contra-entrega-note" style="display:none">
              Contra Entrega: el transportista cobra al entregar, esta línea no se contabiliza en bancos ahora. Se registrará un pago automático cuando se concilie la liquidación del transportista.
            </div>
            <div class="ef-table-wrapper">
              <table class="ef-table" id="ef-payments-table">
                <thead>
                  <tr>
                    <th class="ef-th">#</th>
                    <th class="ef-th">Forma de Pago</th>
                    <th class="ef-th">Fecha</th>
                    <th class="ef-th">Referencia</th>
                    <th class="ef-th ef-td-num">Monto</th>
                    <th class="ef-th"></th>
                  </tr>
                </thead>
                <tbody id="ef-payments-body"></tbody>
              </table>
            </div>
            <div id="ef-payments-empty" class="ef-empty-state" style="display:none">
              <p>Sin pagos registrados. Haga clic en <strong>Agregar</strong>.</p>
            </div>
          </div>
          <div class="ef-payments-actions">
            <button id="ef-btn-wa-pay" class="ef-btn ef-btn-wa" style="display:none" title="Enviar el recibo de pago por WhatsApp">${facex_multi.wa.ICON} Enviar recibo por WhatsApp</button>
            <button id="ef-btn-save-payments" class="ef-btn ef-btn-primary">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>
              Guardar Pagos
            </button>
          </div>
        </div>
      </div><!-- /ef-tab-pagos -->

      <!-- Spacer para que la accion bar no tape el footer -->
      <div style="height: 80px;"></div>

    </div><!-- ef-wrapper -->
  </div><!-- /ef-billing-view -->

  <!-- ── VIEW 3: REPORTS & RECEIPTS PORTAL ───────────────────────── -->
  <div id="ef-reports-view" class="ef-view-content" style="display:none; padding: 24px; max-width: 1300px; margin: 0 auto; font-family: var(--ef-font);">

    <!-- Vista rápida: panel lateral con el resumen de una factura, para
         mirarla sin perder el reporte ni sus filtros. El contenido lo arma
         el servidor (ver reports.get_invoice_peek), que además verifica que
         la factura esté al alcance del usuario. -->
    <div class="ef-peek-backdrop" id="ef-peek-backdrop" style="display:none;"></div>
    <aside class="ef-peek" id="ef-peek" style="display:none;" aria-label="Vista rápida de factura">
      <div class="ef-peek-head">
        <div>
          <div class="ef-peek-title" id="ef-peek-title">—</div>
          <div class="ef-peek-sub" id="ef-peek-sub"></div>
        </div>
        <button type="button" class="ef-peek-close" id="ef-peek-close" title="Cerrar (Esc)">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
        </button>
      </div>
      <div class="ef-peek-body" id="ef-peek-body"></div>
      <div class="ef-peek-foot">
        <button type="button" class="ef-btn ef-btn-secondary ef-btn-sm" id="ef-peek-open">Abrir en el facturador</button>
      </div>
    </aside>

    <div class="ef-rep-layout" style="display: grid; grid-template-columns: 280px 1fr; gap: 24px; min-height: 750px;">
      
      <!-- Left Sidebar Menu -->
      <div class="ef-rep-sidebar" style="background: var(--ef-card); border: 1px solid var(--ef-border); border-radius: 12px; padding: 14px; box-shadow: var(--ef-shadow); display: flex; flex-direction: column; gap: 2px; align-self: start;">
        <!-- Solo en móvil: el menú de reportes se pliega detrás de este botón
             para que la tabla no quede debajo de una columna de 11 opciones. -->
        <button type="button" class="ef-rep-picker" id="ef-rep-picker">
          <span class="ef-rep-picker-label">Reporte</span>
          <span class="ef-rep-picker-current" id="ef-rep-picker-current">—</span>
          <svg class="ef-rep-picker-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>
        </button>
        <div class="ef-rep-nav-list">
        <div class="ef-rep-nav-heading" style="font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.8px; color: var(--ef-text-muted); margin-bottom: 10px; padding-left: 8px;">
          <span class="ef-rep-nav-heading-text">Portal de Reportes</span>
          <!-- Comprimir/expandir el menú: comprimido queda solo la columna de
               íconos y el reporte usa el resto del ancho. -->
          <button type="button" class="ef-rep-collapse-btn" id="ef-rep-collapse-btn" title="Comprimir menú">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="11 17 6 12 11 7"/><polyline points="18 17 13 12 18 7"/></svg>
          </button>
        </div>

        <!-- Group: Ventas -->
        <div class="ef-report-group" data-group="ventas">
          <button class="ef-report-group-header" data-group="ventas">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="23 6 13.5 15.5 8.5 10.5 1 18"/><polyline points="17 6 23 6 23 12"/></svg>
            <span>Ventas</span>
            <svg class="ef-group-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>
          </button>
          <div class="ef-report-group-items" data-group-items="ventas">
            <button class="ef-report-nav-btn ef-report-nav-active" data-report="sales_by_date">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
              <span>Ventas por Fecha</span>
            </button>
            <button class="ef-report-nav-btn" data-report="sales_by_product">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>
              <span>Ventas por Producto</span>
            </button>
            <button class="ef-report-nav-btn" data-report="cancelled_invoices">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>
              <span>Facturas Canceladas</span>
            </button>
            <button class="ef-report-nav-btn" data-report="quotations_report">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>
              <span>Cotizaciones</span>
            </button>
            <button class="ef-report-nav-btn" data-report="sales_growth_analysis">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>
              <span>Crecimiento de Ventas</span>
            </button>
            <button class="ef-report-nav-btn" data-report="sales_by_seller">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><polyline points="16 11 18 13 22 9"/></svg>
              <span>Ventas por Vendedor</span>
            </button>
          </div>
        </div>

        <!-- Group: Clientes -->
        <div class="ef-report-group" data-group="clientes">
          <button class="ef-report-group-header" data-group="clientes">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
            <span>Clientes</span>
            <svg class="ef-group-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>
          </button>
          <div class="ef-report-group-items" data-group-items="clientes">
            <button class="ef-report-nav-btn" data-report="customer_statement">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><line x1="11" y1="9" x2="8" y2="9"/></svg>
              <span>Estado de Cuenta</span>
            </button>
            <button class="ef-report-nav-btn" data-report="aging_receivables">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
              <span>Antigüedad de Saldos</span>
            </button>
          </div>
        </div>

        <!-- Group: Bancos -->
        <div class="ef-report-group" data-group="bancos">
          <button class="ef-report-group-header" data-group="bancos">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/></svg>
            <span>Bancos</span>
            <svg class="ef-group-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>
          </button>
          <div class="ef-report-group-items" data-group-items="bancos">
            <button class="ef-report-nav-btn" data-report="payments_report">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>
              <span>Recibos y Pagos</span>
            </button>
          </div>
        </div>

        <!-- Los reportes de Transporte (Guías por Estado, Facturas por Guía,
             Control de Liquidaciones) se movieron al tab "Transporte" del
             nav principal, junto con Maestros y Documentos — ver
             #ef-transporte-view / FacexTransporteModule#showReportes. -->

        <!-- Group: Rentabilidad -->
        <div class="ef-report-group" data-group="rentabilidad">
          <button class="ef-report-group-header" data-group="rentabilidad">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>
            <span>Rentabilidad</span>
            <svg class="ef-group-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>
          </button>
          <div class="ef-report-group-items" data-group-items="rentabilidad">
            <button class="ef-report-nav-btn" data-report="utility_analysis">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="20" x2="12" y2="10"/><line x1="18" y1="20" x2="18" y2="4"/><line x1="6" y1="20" x2="6" y2="16"/></svg>
              <span>Análisis de Utilidad</span>
            </button>
          </div>
        </div>

        <!-- Group: Administración -->
        <div class="ef-report-group" data-group="administracion">
          <button class="ef-report-group-header" data-group="administracion">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>
            <span>Administración</span>
            <svg class="ef-group-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>
          </button>
          <div class="ef-report-group-items" data-group-items="administracion">
            <button class="ef-report-nav-btn" data-report="system_audit">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              <span>Auditoría de Sistema</span>
            </button>
            <button class="ef-report-nav-btn" data-report="inventory_trace">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="5" cy="6" r="2.5"/><circle cx="19" cy="18" r="2.5"/><path d="M7.5 6H15a3 3 0 0 1 0 6H9a3 3 0 0 0 0 6h7.5"/></svg>
              <span>Trazabilidad de Inventario</span>
            </button>
            <button class="ef-report-nav-btn" data-report="inventory_flow">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="2" y="9" width="5" height="6" rx="1"/><rect x="9.5" y="9" width="5" height="6" rx="1"/><rect x="17" y="9" width="5" height="6" rx="1"/><line x1="7" y1="12" x2="9.5" y2="12"/><line x1="14.5" y1="12" x2="17" y2="12"/></svg>
              <span>Trazabilidad General</span>
            </button>
            <button class="ef-report-nav-btn" data-report="inventory_new">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 22V12"/><path d="M12 12C12 7 8 4 3 4c0 5 4 8 9 8z"/><path d="M12 14c0-4 3-7 8-7 0 4-3 7-8 7z"/></svg>
              <span>Códigos Nuevos</span>
            </button>
          </div>
        </div>

        <div style="border-top: 1px solid var(--ef-border); margin: 8px 0;"></div>

        <button class="ef-report-nav-btn" data-report="print_receipt" style="color: var(--ef-warning);">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
          <span>Imprimir Recibo</span>
        </button>
        </div><!-- /ef-rep-nav-list -->
      </div>
      
      <!-- Right Main Panel -->
      <div class="ef-rep-main" style="display: flex; flex-direction: column; gap: 20px; min-width: 0;">
        
        <!-- Header Info -->
        <div class="ef-rep-header" style="background: var(--ef-card); border: 1px solid var(--ef-border); border-radius: 12px; padding: 20px; box-shadow: var(--ef-shadow); display: flex; justify-content: space-between; align-items: center;">
          <div>
            <h2 id="ef-report-title" style="margin: 0; font-size: 18px; font-weight: 800; color: #153375;"></h2>
            <p id="ef-report-desc" style="margin: 6px 0 0 0; font-size: 12px; color: var(--ef-text-muted);"></p>
          </div>
          <div class="ef-rep-header-actions" style="display: flex; gap: 8px;">
            <button id="ef-report-btn-export" class="ef-btn ef-btn-secondary" style="padding: 8px 14px; font-size: 12px; display: flex; align-items: center; gap: 6px;">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
              <span>Exportar CSV</span>
            </button>
            <button id="ef-report-btn-print-pdf" class="ef-btn ef-btn-primary" style="padding: 8px 14px; font-size: 12px; display: none; align-items: center; gap: 6px; background-color: #d9383a; border-color: #d9383a; color: white;">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
              <span>Imprimir PDF</span>
            </button>
          </div>
        </div>
        
        <!-- Solo en móvil: los filtros se pliegan; el botón resume los activos. -->
        <button type="button" class="ef-rep-filters-toggle" id="ef-rep-filters-toggle">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>
          <span class="ef-rep-filters-toggle-title">Filtros</span>
          <span class="ef-rep-filters-summary" id="ef-rep-filters-summary"></span>
          <svg class="ef-rep-filters-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>
        </button>

        <!-- Interactive Filter Bar -->
        <div id="ef-report-filters" style="background: var(--ef-card); border: 1px solid var(--ef-border); border-radius: 12px; padding: 18px; box-shadow: var(--ef-shadow); display: flex; flex-wrap: wrap; gap: 16px; align-items: flex-end;">
          <!-- date filters -->
          <div class="ef-rep-filter ef-filter-date" style="display: flex; flex-direction: column; gap: 4px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Fecha Inicio</label>
            <input type="date" id="ef-rep-start-date" class="ef-input" style="width: 140px; padding: 6px 10px;" />
          </div>
          <div class="ef-rep-filter ef-filter-date" style="display: flex; flex-direction: column; gap: 4px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Fecha Fin</label>
            <input type="date" id="ef-rep-end-date" class="ef-input" style="width: 140px; padding: 6px 10px;" />
          </div>
          
          <!-- company filter -->
          <div class="ef-rep-filter ef-filter-company" style="display: flex; flex-direction: column; gap: 4px; width: 200px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Compañía</label>
            <select id="ef-rep-company" class="ef-select" style="padding: 6px 10px;"></select>
          </div>

          <!-- establecimiento filter -->
          <div class="ef-rep-filter ef-filter-establecimiento" style="display: flex; flex-direction: column; gap: 4px; width: 220px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Establecimiento</label>
            <select id="ef-rep-establecimiento" class="ef-select" style="padding: 6px 10px;"></select>
          </div>
          
          <!-- customer filter -->
          <div class="ef-rep-filter ef-filter-customer" style="display: flex; flex-direction: column; gap: 4px; width: 220px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Cliente</label>
            <div id="ef-rep-customer-ctrl" class="ef-link-ctrl" style="min-height: 32px;"></div>
          </div>
          
          <!-- item filter -->
          <div class="ef-rep-filter ef-filter-item" style="display: flex; flex-direction: column; gap: 4px; width: 200px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Item / Producto</label>
            <div id="ef-rep-item-ctrl" class="ef-link-ctrl" style="min-height: 32px;"></div>
          </div>

          <!-- item group filter -->
          <div class="ef-rep-filter ef-filter-item-group" style="display: flex; flex-direction: column; gap: 4px; width: 150px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Grupo de Items</label>
            <div id="ef-rep-item-group-ctrl" class="ef-link-ctrl" style="min-height: 32px;"></div>
          </div>

          <!-- supplier filter (utility analysis) -->
          <div class="ef-rep-filter ef-filter-supplier" style="display: flex; flex-direction: column; gap: 4px; width: 200px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Proveedor</label>
            <div id="ef-rep-supplier-ctrl" class="ef-link-ctrl" style="min-height: 32px;"></div>
          </div>

          <!-- cost basis filter (utility analysis) -->
          <div class="ef-rep-filter ef-filter-cost-basis" style="display: flex; flex-direction: column; gap: 4px; width: 200px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Base de Costo</label>
            <select id="ef-rep-cost-basis" class="ef-select" style="padding: 6px 10px;">
              <option value="estandar">Costo Estándar (ficha)</option>
              <option value="ponderado">Promedio Ponderado (sistema)</option>
              <option value="ultima_compra">Último Precio de Compra</option>
            </select>
          </div>

          <!-- price list filter (utility analysis) -->
          <div class="ef-rep-filter ef-filter-price-list" style="display: flex; flex-direction: column; gap: 4px; width: 200px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Lista de Precios</label>
            <select id="ef-rep-price-list" class="ef-select" style="padding: 6px 10px;"></select>
          </div>

          <!-- solo con precio filter (utility analysis) -->
          <div class="ef-rep-filter ef-filter-solo-precio" style="display: flex; flex-direction: column; gap: 4px; justify-content: flex-end;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">&nbsp;</label>
            <label style="display: flex; align-items: center; gap: 7px; font-size: 12px; color: var(--ef-text); cursor: pointer; height: 32px; white-space: nowrap;">
              <input type="checkbox" id="ef-rep-solo-con-precio" style="margin: 0; width: 15px; height: 15px;" />
              Ver únicamente ítems con precio
            </label>
          </div>

          <!-- warehouse filter -->
          <div class="ef-rep-filter ef-filter-warehouse" style="display: flex; flex-direction: column; gap: 4px; width: 200px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Bodega / Almacén</label>
            <div id="ef-rep-warehouse-ctrl" class="ef-link-ctrl" style="min-height: 32px;"></div>
          </div>

          <!-- nombre / descripción del producto (contiene) -->
          <div class="ef-rep-filter ef-filter-item-name" style="display: flex; flex-direction: column; gap: 4px; width: 200px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Nombre (contiene)</label>
            <input type="text" id="ef-rep-item-name" class="ef-input" placeholder="p. ej. kuromi" style="padding: 6px 10px;" />
          </div>

          <!-- excluir códigos / palabras (informes de trazabilidad) -->
          <div class="ef-rep-filter ef-filter-excluir" style="display: flex; flex-direction: column; gap: 4px; width: 240px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;" title="Separe con comas. Cada término quita el código exacto o los productos que lo contengan en el nombre/descripción. También puede usar la ✕ junto a cada código del resultado.">No mostrar (códigos o palabras)</label>
            <input type="text" id="ef-rep-excluir" class="ef-input" placeholder="p. ej. KU-001, llavero" style="padding: 6px 10px;" />
          </div>

          <!-- vista de Trazabilidad General -->
          <div class="ef-rep-filter ef-filter-trz-vista" style="display: flex; flex-direction: column; gap: 4px; width: 190px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Vista</label>
            <select id="ef-rep-trz-vista" class="ef-select" style="padding: 6px 10px;">
              <option value="codigo">Por código (etapas)</option>
              <option value="bodega">Por código y bodega</option>
            </select>
          </div>

          <!-- conteo físico guardado (Trazabilidad de Inventario) -->
          <div class="ef-rep-filter ef-filter-conteo-guardado" style="display: flex; flex-direction: column; gap: 4px; width: 260px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Conteo físico guardado</label>
            <select id="ef-rep-conteo-guardado" class="ef-select" style="padding: 6px 10px;">
              <option value="">— Ninguno —</option>
            </select>
          </div>

          <!-- conteo físico (Trazabilidad de Inventario): CSV con código y conteo -->
          <div class="ef-rep-filter ef-filter-conteo" style="display: flex; flex-direction: column; gap: 4px; width: 260px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Conteo físico (CSV, opcional)</label>
            <div style="display:flex; gap:6px; align-items:center;">
              <label class="ef-btn ef-btn-secondary" style="padding: 6px 10px; font-size: 11px; margin:0; cursor:pointer; white-space:nowrap;">
                Cargar archivo
                <input type="file" id="ef-rep-conteo-file" accept=".csv,.txt,text/csv" style="display:none;" />
              </label>
              <span id="ef-rep-conteo-label" style="font-size: 11px; color: var(--ef-text-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1;">Sin conteo</span>
              <button type="button" id="ef-rep-conteo-clear" class="ef-btn ef-btn-secondary" style="padding: 4px 8px; font-size: 11px; display:none;" title="Quitar el conteo">✕</button>
            </div>
          </div>

          <!-- sales partner (vendedor) filter -->
          <div class="ef-rep-filter ef-filter-sales-partner" style="display: flex; flex-direction: column; gap: 4px; width: 220px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Vendedor</label>
            <div id="ef-rep-sales-partner-ctrl" class="ef-link-ctrl" style="min-height: 32px;"></div>
          </div>

          <!-- owners (usuario creador) filter -->
          <div class="ef-rep-filter ef-filter-owners" style="display: flex; flex-direction: column; gap: 4px; width: 220px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Usuario Creador</label>
            <div id="ef-rep-owner-ctrl" class="ef-link-ctrl" style="min-height: 32px;"></div>
          </div>

          <!-- payment method filter -->
          <div class="ef-rep-filter ef-filter-payment-method" style="display: flex; flex-direction: column; gap: 4px; width: 160px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Método de Pago</label>
            <select id="ef-rep-payment-method" class="ef-select" style="padding: 6px 10px;">
              <option value="">— Todos —</option>
              <option value="Efectivo">Efectivo</option>
              <option value="Tarjeta de Crédito">Tarjeta de Crédito</option>
              <option value="Tarjeta de Débito">Tarjeta de Débito</option>
              <option value="Transferencia Bancaria">Transferencia Bancaria</option>
              <option value="Cheque">Cheque</option>
              <option value="Crédito">Crédito</option>
              <option value="Otros">Otros</option>
            </select>
          </div>

          <!-- document type filter (customer statement) -->
          <div class="ef-rep-filter ef-filter-doc-type" style="display: flex; flex-direction: column; gap: 4px; width: 180px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Tipo de Documento</label>
            <select id="ef-rep-doc-type" class="ef-select" style="padding: 6px 10px;">
              <option value="">— Todos —</option>
              <option value="Facturas">Facturas (Excluyendo Devoluciones)</option>
              <option value="Notas de Crédito">Notas de Crédito</option>
              <option value="Notas de Débito">Notas de Débito</option>
            </select>
          </div>

          <!-- year filter -->
          <div class="ef-rep-filter ef-filter-year" style="display: flex; flex-direction: column; gap: 4px; width: 100px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Año</label>
            <select id="ef-rep-year" class="ef-select" style="padding: 6px 10px; font-weight: bold;"></select>
          </div>
          
          <!-- month filter -->
          <div class="ef-rep-filter ef-filter-month" style="display: flex; flex-direction: column; gap: 4px; width: 120px;">
            <label class="ef-label" style="font-weight: 700; font-size: 10px;">Mes</label>
            <select id="ef-rep-month" class="ef-select" style="padding: 6px 10px; font-weight: bold;">
              <option value="1">Enero</option>
              <option value="2">Febrero</option>
              <option value="3">Marzo</option>
              <option value="4">Abril</option>
              <option value="5">Mayo</option>
              <option value="6">Junio</option>
              <option value="7">Julio</option>
              <option value="8">Agosto</option>
              <option value="9">Septiembre</option>
              <option value="10">Octubre</option>
              <option value="11">Noviembre</option>
              <option value="12">Diciembre</option>
            </select>
          </div>
          
          <!-- buttons -->
          <div class="ef-rep-filter-actions" style="display: flex; gap: 8px;">
            <button id="ef-rep-btn-apply" class="ef-btn ef-btn-primary" style="padding: 8px 16px; font-size: 12px; font-weight: 700;">
              Generar Reporte
            </button>
            <button id="ef-rep-btn-share" class="ef-btn ef-btn-secondary" style="padding: 8px 14px; font-size: 12px; font-weight: 700; display: flex; align-items: center; gap: 6px;"
              title="Copiar un link a este reporte con los filtros que tiene puestos">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>
              Copiar link
            </button>
          </div>
        </div>
        
        <!-- KPI Row -->
        <div id="ef-report-kpi-row" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px;">
          <!-- dynamic kpi cards go here -->
        </div>

        <!-- Sleek Locking Panel for Permissions -->
        <div id="ef-report-unauthorized" style="display: none; background: rgba(255, 255, 255, 0.8); backdrop-filter: blur(10px); border: 1px solid var(--ef-border); border-radius: 12px; padding: 60px 24px; text-align: center; box-shadow: var(--ef-shadow);">
          <div style="max-width: 400px; margin: 0 auto; display: flex; flex-direction: column; align-items: center; gap: 16px;">
            <div style="width: 64px; height: 64px; border-radius: 50%; background: #ffeef0; display: flex; align-items: center; justify-content: center; color: var(--ef-danger);">
              <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
            </div>
            <h3 style="margin: 0; font-size: 18px; font-weight: 800; color: #153375;">Acceso Restringido</h3>
            <p style="margin: 0; font-size: 13px; color: var(--ef-text-muted); line-height: 1.5;">
              No tiene habilitado ningún reporte en FacEx Settings. Solicite a su administrador que marque los reportes que necesita.
            </p>
            <button id="ef-rep-btn-go-back" class="ef-btn ef-btn-secondary" style="margin-top: 10px; width: 100%;">
              Volver al Tablero
            </button>
          </div>
        </div>
        
        <!-- Main Content Area -->
        <div id="ef-report-data-card" class="ef-analytics-card" style="box-shadow: var(--ef-shadow); margin-bottom: 30px;">
          
          <!-- Chart Container (only shown for sales growth) -->
          <div id="ef-report-chart-container" style="display: none; padding: 24px; border-bottom: 1px solid var(--ef-border); background: linear-gradient(180deg, #fafbfd 0%, #ffffff 100%);">
            <!-- stunning vanilla SVG chart injected here -->
          </div>

          <!-- Print Receipt UI (only shown for print receipt tab) -->
          <div id="ef-report-print-receipt-container" style="display: none; padding: 30px 24px;">
            <div style="max-width: 500px; margin: 0 auto; display: flex; flex-direction: column; gap: 20px; background: #fafbfe; padding: 24px; border-radius: 12px; border: 1px dashed var(--ef-border);">
              <h3 style="margin: 0; font-size: 14px; font-weight: 700; color: #153375; display: flex; align-items: center; gap: 8px;">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
                Imprimir Recibo de Pago FacEx
              </h3>
              <p style="margin: 0; font-size: 12px; color: var(--ef-text-muted);">
                Seleccione una factura validada para ver su desglose de abonos y generar su comprobante de pago personalizado en formato de ticket.
              </p>
              
              <div style="display: flex; flex-direction: column; gap: 6px;">
                <label class="ef-label" style="font-weight: 700;">Buscar Factura Validada</label>
                <div id="ef-print-invoice-link-ctrl" class="ef-link-ctrl" style="min-height: 32px;"></div>
              </div>
              
              <div id="ef-print-receipt-details" style="display: none; margin-top: 10px; border-top: 1px solid var(--ef-border); padding-top: 16px; display: flex; flex-direction: column; gap: 12px;">
                <div style="display: flex; justify-content: space-between; font-size: 12px;">
                  <span>Cliente:</span>
                  <strong id="ef-receipt-cust-name" style="color: var(--ef-text);"></strong>
                </div>
                <div style="display: flex; justify-content: space-between; font-size: 12px;">
                  <span>Total Factura:</span>
                  <strong id="ef-receipt-grand-total" style="font-family: monospace;"></strong>
                </div>
                <div style="display: flex; justify-content: space-between; font-size: 12px;">
                  <span>Total Recibido/Pagado:</span>
                  <strong id="ef-receipt-total-paid" style="color: var(--ef-success); font-family: monospace;"></strong>
                </div>
                <div style="display: flex; justify-content: space-between; font-size: 12px; border-bottom: 1px solid var(--ef-border); padding-bottom: 12px;">
                  <span>Saldo Restante:</span>
                  <strong id="ef-receipt-balance" style="color: var(--ef-danger); font-family: monospace;"></strong>
                </div>

                <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--ef-text-muted); margin-bottom: 4px;">Historial de Abonos</div>
                <div class="ef-table-wrapper" style="max-height: 150px; overflow-y: auto;">
                  <table class="ef-table" style="font-size: 11px;">
                    <thead>
                      <tr>
                        <th class="ef-th" style="padding: 4px 8px;">Método</th>
                        <th class="ef-th" style="padding: 4px 8px;">Fecha</th>
                        <th class="ef-th ef-td-num" style="padding: 4px 8px;">Monto</th>
                      </tr>
                    </thead>
                    <tbody id="ef-receipt-payments-tbody">
                      <!-- dynamic rows -->
                    </tbody>
                  </table>
                </div>

                <div style="display: flex; gap: 10px; margin-top: 8px;">
                  <button id="ef-btn-print-receipt-format" class="ef-btn ef-btn-primary" style="flex: 1; display: flex; align-items: center; justify-content: center; gap: 8px; font-weight: 700;">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
                    Imprimir Recibo (PDF)
                  </button>
                  <button id="ef-btn-wa-receipt" class="ef-btn ef-btn-wa" style="display:none; align-items:center; justify-content:center; gap:8px; font-weight:700;" title="Enviar el recibo de pago por WhatsApp">${facex_multi.wa.ICON} WhatsApp</button>
                </div>
              </div>
            </div>
          </div>
          
          <div id="ef-report-table-title" class="ef-analytics-card-title ef-rep-table-title">
            <span>Detalle de Registros</span>
            <!-- Solo en móvil: tarjetas (una fila = una tarjeta) o la tabla completa con scroll lateral. -->
            <div class="ef-rep-layout-switch" role="group" aria-label="Forma de ver el detalle">
              <button type="button" data-rep-layout="cards">Tarjetas</button>
              <button type="button" data-rep-layout="table">Tabla</button>
            </div>
          </div>
          
          <!-- Table -->
          <div class="ef-table-wrapper" id="ef-report-table-wrapper" style="max-height: 600px; overflow-y: auto; overflow-x: auto;">
            <table class="ef-table" id="ef-report-table">
              <thead id="ef-report-thead">
                <!-- dynamic headers -->
              </thead>
              <tbody id="ef-report-tbody">
                <!-- dynamic rows -->
              </tbody>
            </table>
          </div>
          
          <div id="ef-report-empty" class="ef-empty-state" style="display: none; padding: 40px 20px;">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="color: var(--ef-text-muted); margin-bottom: 12px;"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
            <p>No se encontraron registros coincidentes con los filtros seleccionados.</p>
          </div>

          <!-- Pie fijo de Trazabilidad de Inventario: recomendaciones de control. -->
          <div id="ef-report-trz-footer" class="ef-trz-footer" style="display: none;">
            <div class="ef-trz-footer-title">Recomendaciones de control de inventario</div>
            <ol>
              <li><b>Recepción ciega.</b> Que la tienda escriba lo que contó sin ver lo que se envió. Así se separa una falta de Bodega Central de una falta en la tienda; una recepción registrada a los pocos minutos del envío casi seguro no se contó.</li>
              <li><b>Conteos cíclicos semanales</b> de 20 a 30 códigos por tienda, para saber en qué semana empieza a faltar mercadería en lugar de acumular meses de diferencias.</li>
              <li><b>Pasar docenas a sueltas siempre con Transformación.</b> Nunca abrir docenas sin documento ni dejar la salida en borrador.</li>
              <li><b>Los conteos se cargan con Reajuste de Inventario, nunca como ingreso.</b> Un ingreso se suma a lo que el sistema ya tenía y lo cuenta dos veces.</li>
              <li><b>Limpiar borradores</b> (validarlos o eliminarlos) y quitar la venta desde bodegas de tránsito a los usuarios que todavía la tengan.</li>
            </ol>
          </div>
          
        </div>
        
      </div>
    </div>
  </div>

  <!-- ── VIEW 4: MAINTENANCE / MANTENIMIENTO ───────────────────────── -->
  <div id="ef-maintenance-view" class="ef-view-content" style="display:none; padding: 24px; max-width: 1600px; margin: 0 auto; font-family: var(--ef-font);">
    <div style="background: linear-gradient(135deg, #153375, #4361ee); color: white; padding: 20px 24px; border-radius: 12px; margin-bottom: 24px; box-shadow: 0 10px 15px -3px rgba(21,51,117,0.2);">
      <h1 style="margin:0; font-size: 20px; font-weight: 800; color: #ffffff !important;">Panel de Mantenimiento</h1>
      <p style="margin: 4px 0 0 0; opacity: 0.9; font-size: 12px; color: #ffffff !important;">Administra clientes, catálogo de productos y precios estándar de venta.</p>
    </div>

    <!-- Sub-navigation for Maintenance -->
    <div class="ef-tabs-nav" style="margin-bottom: 20px;">
      <button class="ef-tab-btn ef-maint-tab-btn ef-tab-active" data-maint-tab="clientes">
        Clientes
      </button>
      <button class="ef-tab-btn ef-maint-tab-btn" data-maint-tab="productos">
        Productos
      </button>
      <button class="ef-tab-btn ef-maint-tab-btn" data-maint-tab="listas-materiales">
        Listas de Materiales
      </button>
      <button class="ef-tab-btn ef-maint-tab-btn" data-maint-tab="precios">
        Precios
      </button>
      <button class="ef-tab-btn ef-maint-tab-btn" data-maint-tab="familias">
        Familias
      </button>
      <button class="ef-tab-btn ef-maint-tab-btn" data-maint-tab="grupo-items">
        Grupo de Ítems
      </button>
      <button class="ef-tab-btn ef-maint-tab-btn" data-maint-tab="asignacion-precios">
        Asignación de Precios
      </button>
      <button class="ef-tab-btn ef-maint-tab-btn" data-maint-tab="proveedores">
        Proveedores
      </button>
    </div>

    <!-- Maint Tab Content: Clientes -->
    <div class="ef-maint-tab-content" id="ef-maint-tab-clientes">
      <div style="display: grid; grid-template-columns: 320px 1fr; gap: 24px; align-items: start;">
        <div class="ef-analytics-card" style="box-shadow: var(--ef-shadow); padding:16px;">
          <div style="margin-bottom:10px;">
            <span class="ef-analytics-card-title" style="margin:0;">Buscar Cliente</span>
          </div>
          <div class="ef-field-group" style="margin-bottom:10px;">
            <label class="ef-label">Buscar por</label>
            <select id="ef-maint-cust-search-field" class="ef-input" style="width:100%;">
              <option value="nombre">Nombre</option>
              <option value="nit">NIT / Identificación</option>
              <option value="codigo">Código de cliente</option>
              <option value="grupo">Grupo de cliente</option>
            </select>
          </div>
          <div class="ef-field-group" style="margin-bottom:12px;">
            <label class="ef-label">Texto a buscar</label>
            <input type="text" id="ef-maint-cust-search" class="ef-input" placeholder="Escriba y presione Buscar..." style="width:100%;" />
          </div>
          <button id="ef-maint-cust-btn-search" class="ef-btn ef-btn-primary" style="width:100%; margin-bottom:8px;">Buscar</button>
          <button id="ef-maint-cust-btn-all" class="ef-btn ef-btn-sm ef-btn-secondary" style="width:100%; margin-bottom:8px;">Ver todos los clientes</button>
          <div id="ef-maint-cust-search-status" style="font-size:11px; color:#64748b; text-align:center; min-height:14px;"></div>
        </div>
        <div class="ef-analytics-card" style="box-shadow: var(--ef-shadow); padding:20px;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--ef-border); padding-bottom:10px;">
            <span style="font-weight:700; color:var(--ef-primary); font-size:16px;" id="ef-maint-cust-title">Búsqueda de clientes</span>
            <button id="ef-maint-cust-btn-new" class="ef-btn ef-btn-sm ef-btn-secondary">+ Crear</button>
          </div>
          <div style="display:grid; grid-template-columns: 1fr 1fr; gap: 16px;">
            <div class="ef-field-group">
              <label class="ef-label">Nombre del Cliente <span class="ef-req">*</span></label>
              <input type="text" id="ef-maint-cust-name" class="ef-input" style="width:100%" />
            </div>
            <div class="ef-field-group">
              <label class="ef-label">NIT / Identificación (FEL)</label>
              <select id="ef-maint-cust-ident" class="ef-input" style="width:100%">
                <option value="">-- Seleccione --</option>
                <option value="NIT">NIT</option>
                <option value="CUI">CUI</option>
                <option value="PASAPORTE">PASAPORTE</option>
                <option value="CF">CF</option>
              </select>
            </div>
            <div class="ef-field-group">
              <label class="ef-label">Número de NIT</label>
              <input type="text" id="ef-maint-cust-receptor" class="ef-input" style="width:100%" />
            </div>
            <div class="ef-field-group">
              <label class="ef-label">Grupo de cliente</label>
              <div id="ef-maint-cust-group-ctrl" class="ef-link-ctrl" style="min-height: 32px;"></div>
            </div>
            <div class="ef-field-group ef-maint-cust-moneda" style="display:none;">
              <label class="ef-label">Moneda de facturación <span style="color:#64748b; font-weight:400; font-size:11px;">(la lista de precios debe estar en esta moneda)</span></label>
              <select id="ef-maint-cust-moneda" class="ef-select" style="width:100%"></select>
            </div>
            <div class="ef-field-group ef-maint-cust-moneda" style="display:none;">
              <label class="ef-label">&nbsp;</label>
              <label style="display:flex; align-items:center; gap:6px; font-size:13px;">
                <input type="checkbox" id="ef-maint-cust-multimoneda" /> Multimoneda (puede facturarse en cualquier moneda permitida)
              </label>
            </div>
            <div class="ef-field-group" style="grid-column: span 2;">
              <details id="ef-maint-cust-contacto-section" style="border:1px solid var(--ef-border); border-radius:8px; padding:10px 14px;">
                <summary style="cursor:pointer; font-weight:700; color:var(--ef-primary); font-size:13px;">Contacto</summary>
                <div style="display:grid; grid-template-columns: 1fr 1fr; gap:16px; margin-top:14px;">
                  <div class="ef-field-group">
                    <label class="ef-label">Nombre</label>
                    <input type="text" id="ef-maint-cust-contact-nombre" class="ef-input" style="width:100%" />
                  </div>
                  <div class="ef-field-group">
                    <label class="ef-label">Apellido</label>
                    <input type="text" id="ef-maint-cust-contact-apellido" class="ef-input" style="width:100%" />
                  </div>
                  <div class="ef-field-group">
                    <label class="ef-label">Email</label>
                    <input type="email" id="ef-maint-cust-contact-email" class="ef-input" style="width:100%" />
                  </div>
                  <div class="ef-field-group">
                    <label class="ef-label">Teléfono</label>
                    <input type="text" id="ef-maint-cust-contact-telefono" class="ef-input" style="width:100%" />
                  </div>
                </div>
              </details>
            </div>
            <div class="ef-field-group" style="grid-column: span 2;">
              <details id="ef-maint-cust-direccion-section" style="border:1px solid var(--ef-border); border-radius:8px; padding:10px 14px;">
                <summary style="cursor:pointer; font-weight:700; color:var(--ef-primary); font-size:13px;">Dirección</summary>
                <div style="display:grid; grid-template-columns: 1fr 1fr; gap:16px; margin-top:14px;">
                  <div class="ef-field-group" style="grid-column: span 2;">
                    <label class="ef-label">Dirección</label>
                    <input type="text" id="ef-maint-cust-addr" class="ef-input" style="width:100%" />
                  </div>
                  <div class="ef-field-group">
                    <label class="ef-label">Departamento</label>
                    <input type="text" id="ef-maint-cust-dept" class="ef-input" style="width:100%" />
                  </div>
                </div>
              </details>
            </div>
            <div class="ef-field-group" style="grid-column: span 2;">
              <details id="ef-maint-cust-terminos-section" open style="border:1px solid var(--ef-border); border-radius:8px; padding:10px 14px;">
                <summary style="cursor:pointer; font-weight:700; color:var(--ef-primary); font-size:13px;">Términos y condiciones</summary>
                <div style="display:grid; grid-template-columns: 1fr 1fr; gap:16px; margin-top:14px;">
                  <div class="ef-field-group">
                    <label class="ef-label">Lista de precios</label>
                    <div id="ef-maint-cust-price-list-ctrl" class="ef-link-ctrl" style="min-height: 32px;"></div>
                  </div>
                  <div class="ef-field-group">
                    <label class="ef-label">Condiciones de pago</label>
                    <div id="ef-maint-cust-payment-terms-ctrl" class="ef-link-ctrl" style="min-height: 32px;"></div>
                  </div>
                  <div class="ef-field-group">
                    <label class="ef-label">Vendedor</label>
                    <div id="ef-maint-cust-sales-partner-ctrl" class="ef-link-ctrl" style="min-height: 32px;"></div>
                  </div>
                  <div class="ef-field-group">
                    <label class="ef-label">Límite de Crédito <span style="color:#64748b; font-weight:400; font-size:11px;">(para la compañía activa)</span></label>
                    <input type="number" id="ef-maint-cust-credit-limit" class="ef-input" style="width:100%" min="0" step="any" placeholder="0.00" />
                  </div>
                </div>
              </details>
            </div>
          </div>
          <div style="margin-top:20px; text-align:right;">
            <button id="ef-maint-cust-btn-delete" class="ef-btn" style="background:#ef4444; color:white; padding:8px 24px; display:none; margin-right:8px;">Eliminar Cliente</button>
            <button id="ef-maint-cust-btn-save" class="ef-btn ef-btn-primary" style="padding:8px 24px;">Guardar Cliente</button>
          </div>
        </div>
      </div>
    </div>

    <!-- Maint Tab Content: Productos -->
    <div class="ef-maint-tab-content" id="ef-maint-tab-productos" style="display:none;">
      <div style="display: grid; grid-template-columns: 320px 1fr; gap: 24px; align-items: start;">
        <div class="ef-analytics-card" style="box-shadow: var(--ef-shadow); padding:16px;">
          <div style="margin-bottom:10px;">
            <span class="ef-analytics-card-title" style="margin:0;">Buscar Producto</span>
          </div>
          <div class="ef-field-group" style="margin-bottom:10px;">
            <label class="ef-label">Buscar por</label>
            <select id="ef-maint-item-search-field" class="ef-input" style="width:100%;">
              <option value="nombre">Nombre</option>
              <option value="codigo">Código</option>
              <option value="grupo">Grupo de artículos</option>
            </select>
          </div>
          <div class="ef-field-group" style="margin-bottom:12px;">
            <label class="ef-label">Texto a buscar</label>
            <input type="text" id="ef-maint-item-search" class="ef-input" placeholder="Escriba y presione Buscar..." style="width:100%;" />
          </div>
          <button id="ef-maint-item-btn-search" class="ef-btn ef-btn-primary" style="width:100%; margin-bottom:8px;">Buscar</button>
          <button id="ef-maint-item-btn-all" class="ef-btn ef-btn-sm ef-btn-secondary" style="width:100%; margin-bottom:8px;">Ver todos los productos</button>
          <div id="ef-maint-item-search-status" style="font-size:11px; color:#64748b; text-align:center; min-height:14px;"></div>
        </div>
        <div class="ef-analytics-card" style="box-shadow: var(--ef-shadow); padding:20px;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--ef-border); padding-bottom:10px;">
            <span style="font-weight:700; color:var(--ef-primary); font-size:16px;" id="ef-maint-item-title">Búsqueda de productos</span>
            <button id="ef-maint-item-btn-new" class="ef-btn ef-btn-sm ef-btn-secondary">+ Crear</button>
          </div>
          <div style="display:grid; grid-template-columns: 1fr 1fr; gap: 16px;">
            <div class="ef-field-group" id="ef-maint-item-code-group">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
                <label class="ef-label" style="margin:0;">Código del Ítem <span class="ef-req">*</span></label>
                <label class="ef-label" style="margin:0; display:flex; align-items:center; gap:4px; font-weight:normal; cursor:pointer;" id="ef-maint-item-auto-code-label">
                  <input type="checkbox" id="ef-maint-item-auto-code" checked style="margin:0;" />
                  <span>Código Automático</span>
                </label>
              </div>
              <input type="text" id="ef-maint-item-code" class="ef-input" style="width:100%" placeholder="(Código Automático)" disabled />
            </div>
            <div class="ef-field-group">
              <label class="ef-label">Nombre del Ítem <span class="ef-req">*</span></label>
              <input type="text" id="ef-maint-item-name" class="ef-input" style="width:100%" />
            </div>
            <div class="ef-field-group">
              <label class="ef-label">Unidad de Medida (UOM) <span class="ef-req">*</span></label>
              <div id="ef-maint-item-uom-ctrl" class="ef-link-ctrl" style="min-height: 32px;"></div>
            </div>
            <div class="ef-field-group">
              <label class="ef-label">Grupo de Artículos</label>
              <div id="ef-maint-item-group-ctrl" class="ef-link-ctrl" style="min-height: 32px;"></div>
            </div>
            <div class="ef-field-group" id="ef-maint-item-familia-group">
              <label class="ef-label">Familia <span id="ef-maint-item-familia-req" style="color:#dc2626; display:none;">*</span> <span style="color:#64748b; font-weight:400; font-size:11px;">(precio y costo compartidos)</span></label>
              <div id="ef-maint-item-familia-ctrl" class="ef-link-ctrl" style="min-height: 32px;"></div>
            </div>
            <div class="ef-field-group" id="ef-maint-item-tipo-familia-group" style="display:none;">
              <label class="ef-label">Tipo (IVA) <span style="color:#64748b; font-weight:400; font-size:11px;">(genérico = exento de IVA)</span></label>
              <select id="ef-maint-item-tipo-familia" class="ef-input" style="width:100%">
                <option value="">— Sin clasificar —</option>
                <option value="GENERICO">GENÉRICO — exento de IVA</option>
                <option value="ETICO">ÉTICO — con IVA 12%</option>
              </select>
            </div>
            <div class="ef-field-group">
              <label class="ef-label">Gestionado por</label>
              <select id="ef-maint-item-gestionado-por" class="ef-input" style="width:100%">
                <option value="General">General</option>
                <option value="Serie">Serie (No. Serie)</option>
                <option value="Lote">Lote (Batch)</option>
              </select>
            </div>
            <div class="ef-field-group" style="display:flex; align-items:flex-end; padding-bottom:4px;">
              <label style="display:flex; align-items:center; gap:8px; cursor:pointer; font-size:13px; color:var(--ef-text); user-select:none;">
                <input type="checkbox" id="ef-maint-item-is-stock" style="width:16px; height:16px; margin:0; accent-color:var(--ef-primary);" />
                <span>Inventariable</span>
              </label>
            </div>
            <div class="ef-field-group">
              <label class="ef-label">Costo Estándar <span style="color:#64748b; font-weight:400; font-size:11px;">(usado por el Análisis de Utilidad)</span></label>
              <input type="number" id="ef-maint-item-costo-estandar" class="ef-input" style="width:100%" min="0" step="any" placeholder="0.00" />
            </div>
            <div class="ef-field-group" style="grid-column: span 2;">
              <label class="ef-label">Descripción FEL <span style="color:#64748b; font-weight:400; font-size:11px;">(max. 500 · se llena automáticamente desde el Nombre)</span></label>
              <textarea id="ef-maint-item-desc" class="ef-textarea" style="width:100%; height:80px;" maxlength="500" placeholder="Se completará automáticamente con el Nombre del ítem."></textarea>
            </div>
            <div class="ef-field-group" style="grid-column: span 2; border-top:1px solid var(--ef-border); padding-top:14px;">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                <label class="ef-label" style="margin:0;">Imágenes del Producto</label>
                <button id="ef-maint-item-images-add-btn" class="ef-btn ef-btn-sm ef-btn-secondary" style="display:none;">Agregar Imagen</button>
              </div>
              <div id="ef-maint-item-images-body"></div>
            </div>
            <div class="ef-field-group" style="grid-column: span 2; border-top:1px solid var(--ef-border); padding-top:14px;">
              <label class="ef-label">Palabras de Búsqueda / Referencias <span style="color:#64748b; font-weight:400; font-size:11px;">(alias, números de referencia u otros nombres — usados por la búsqueda F8)</span></label>
              <textarea id="ef-maint-item-keywords" class="ef-textarea" style="width:100%; height:70px;" placeholder="Ej: TRW-12345, disco freno delantero, repuesto genérico Toyota..."></textarea>
            </div>
            <div class="ef-field-group" id="ef-maint-item-relations-wrap" style="grid-column: span 2; border-top:1px solid var(--ef-border); padding-top:14px; display:none;">
              <div style="display:grid; grid-template-columns: 1fr 1fr; gap:24px;">
                <div>
                  <label class="ef-label" style="margin-bottom:8px; display:block;">Artículos en Par <span style="color:#64748b; font-weight:400; font-size:11px;">(se sugiere agregar el par automáticamente en la venta)</span></label>
                  <input type="text" id="ef-maint-item-par-search" class="ef-input" style="width:100%; margin-bottom:4px;" placeholder="Buscar producto para agregar como par..." autocomplete="off" />
                  <label style="display:flex; align-items:center; gap:6px; font-size:11px; color:var(--ef-text); margin-bottom:8px; cursor:pointer;">
                    <input type="checkbox" id="ef-maint-item-par-twoway" checked style="margin:0;" /> Bidireccional
                  </label>
                  <div class="ef-table-wrapper">
                    <table class="ef-table" style="width:100%;">
                      <thead><tr><th class="ef-th">Producto</th><th class="ef-th" style="width:90px; text-align:center;">Bidir.</th><th class="ef-th" style="width:36px;"></th></tr></thead>
                      <tbody id="ef-maint-item-par-tbody"><tr><td colspan="3" style="text-align:center; color:#94a3b8; padding:14px;">Sin pares configurados.</td></tr></tbody>
                    </table>
                  </div>
                </div>
                <div>
                  <label class="ef-label" style="margin-bottom:8px; display:block;">Artículos Alternativos <span style="color:#64748b; font-weight:400; font-size:11px;">(sustitutos equivalentes — acceso rápido F7 en la venta)</span></label>
                  <input type="text" id="ef-maint-item-alt-search" class="ef-input" style="width:100%; margin-bottom:4px;" placeholder="Buscar producto para agregar como alternativo..." autocomplete="off" />
                  <label style="display:flex; align-items:center; gap:6px; font-size:11px; color:var(--ef-text); margin-bottom:8px; cursor:pointer;">
                    <input type="checkbox" id="ef-maint-item-alt-twoway" checked style="margin:0;" /> Bidireccional
                  </label>
                  <div class="ef-table-wrapper">
                    <table class="ef-table" style="width:100%;">
                      <thead><tr><th class="ef-th">Producto</th><th class="ef-th" style="width:90px; text-align:center;">Bidir.</th><th class="ef-th" style="width:36px;"></th></tr></thead>
                      <tbody id="ef-maint-item-alt-tbody"><tr><td colspan="3" style="text-align:center; color:#94a3b8; padding:14px;">Sin alternativos configurados.</td></tr></tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div style="margin-top:20px; text-align:right;">
            <button id="ef-maint-item-btn-preview-label" class="ef-btn ef-btn-secondary" style="padding:8px 24px; display:none; margin-right:8px;" title="Ver cómo quedará impresa la etiqueta (eTIBA)">Vista previa etiqueta</button>
            <button id="ef-maint-item-btn-print-label" class="ef-btn ef-btn-secondary" style="padding:8px 24px; display:none; margin-right:8px;" title="Imprimir etiqueta del producto (eTIBA)">e-Imprimir</button>
            <button id="ef-maint-item-btn-delete" class="ef-btn" style="background:#ef4444; color:white; padding:8px 24px; display:none; margin-right:8px;">Eliminar Producto</button>
            <button id="ef-maint-item-btn-save" class="ef-btn ef-btn-primary" style="padding:8px 24px;">Guardar Producto</button>
          </div>
        </div>
      </div>
    </div>

    <!-- Maint Tab Content: Listas de Materiales -->
    <div class="ef-maint-tab-content" id="ef-maint-tab-listas-materiales" style="display:none;">
      <div style="display: grid; grid-template-columns: 320px 1fr; gap: 24px; align-items: start;">
        <div class="ef-analytics-card" style="box-shadow: var(--ef-shadow); padding:16px;">
          <div style="margin-bottom:10px;">
            <span class="ef-analytics-card-title" style="margin:0;">Buscar Lista de Materiales</span>
          </div>
          <div class="ef-field-group" style="margin-bottom:10px;">
            <label class="ef-label">Buscar por</label>
            <select id="ef-maint-lm-search-field" class="ef-input" style="width:100%;">
              <option value="nombre">Nombre</option>
              <option value="codigo">Código</option>
            </select>
          </div>
          <div class="ef-field-group" style="margin-bottom:12px;">
            <label class="ef-label">Texto a buscar</label>
            <input type="text" id="ef-maint-lm-search" class="ef-input" placeholder="Escriba y presione Buscar..." style="width:100%;" />
          </div>
          <button id="ef-maint-lm-btn-search" class="ef-btn ef-btn-primary" style="width:100%; margin-bottom:8px;">Buscar</button>
          <button id="ef-maint-lm-btn-all" class="ef-btn ef-btn-sm ef-btn-secondary" style="width:100%; margin-bottom:8px;">Ver todas las Listas de Materiales</button>
          <div id="ef-maint-lm-search-status" style="font-size:11px; color:#64748b; text-align:center; min-height:14px;"></div>
        </div>
        <div class="ef-analytics-card" style="box-shadow: var(--ef-shadow); padding:20px;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--ef-border); padding-bottom:10px;">
            <span style="font-weight:700; color:var(--ef-primary); font-size:16px;" id="ef-maint-lm-title">Búsqueda de Listas de Materiales</span>
            <button id="ef-maint-lm-btn-new" class="ef-btn ef-btn-sm ef-btn-secondary">+ Crear</button>
          </div>

          <div class="ef-field-group" id="ef-maint-lm-padre-group">
            <label class="ef-label">Producto Padre <span class="ef-req">*</span></label>
            <input type="text" id="ef-maint-lm-padre-search" class="ef-input" style="width:100%" placeholder="Buscar producto existente..." autocomplete="off" />
            <div style="font-size:11px; color:#64748b; margin-top:4px;">Debe ser un producto ya existente. Use la pestaña Productos para crear uno nuevo.</div>
          </div>

          <div class="ef-field-group" style="margin-top:16px;">
            <label class="ef-label">Manejo de Stock</label>
            <div style="display:flex; gap:20px; margin-top:8px; flex-wrap:wrap;">
              <label style="display:flex; gap:8px; align-items:flex-start; cursor:pointer; max-width:320px;">
                <input type="radio" name="ef-maint-lm-modo" value="Padre" style="margin-top:3px;">
                <span><strong>Padre lleva el stock</strong><br><span style="font-size:11px; color:#64748b;">El producto padre tiene existencia propia (se carga con Transformación, en Inventario).</span></span>
              </label>
              <label style="display:flex; gap:8px; align-items:flex-start; cursor:pointer; max-width:320px;">
                <input type="radio" name="ef-maint-lm-modo" value="Hijos" style="margin-top:3px;">
                <span><strong>Hijos llevan el stock</strong><br><span style="font-size:11px; color:#64748b;">El padre es solo agrupador; al venderlo se descuentan sus componentes automáticamente.</span></span>
              </label>
            </div>
          </div>

          <div class="ef-field-group" style="margin-top:16px;">
            <label class="ef-label">Agregar componente</label>
            <input type="text" id="ef-maint-lm-comp-search" class="ef-input" style="width:100%; max-width:420px;" placeholder="Código o nombre del producto..." autocomplete="off" />
          </div>

          <div class="ef-table-wrapper" style="margin-top:14px; max-height:280px; overflow-y:auto;">
            <table class="ef-table">
              <thead>
                <tr>
                  <th class="ef-th">Producto</th>
                  <th class="ef-th" style="width:170px;">Cantidad por unidad del padre</th>
                  <th class="ef-th" style="width:40px;"></th>
                </tr>
              </thead>
              <tbody id="ef-maint-lm-tbody">
                <tr><td colspan="3" style="text-align:center; color:#94a3b8; padding:14px;">Busque un producto arriba para agregarlo.</td></tr>
              </tbody>
            </table>
          </div>

          <div style="margin-top:20px; text-align:right;">
            <button id="ef-maint-lm-btn-delete" class="ef-btn" style="background:#ef4444; color:white; padding:8px 24px; display:none; margin-right:8px;">Quitar de Listas de Materiales</button>
            <button id="ef-maint-lm-btn-save" class="ef-btn ef-btn-primary" style="padding:8px 24px;">Guardar</button>
          </div>
        </div>
      </div>
    </div>

    <!-- Maint Tab Content: Proveedores -->
    <div class="ef-maint-tab-content" id="ef-maint-tab-proveedores" style="display:none;">
      <div style="display: grid; grid-template-columns: 320px 1fr; gap: 24px; align-items: start;">
        <div class="ef-analytics-card" style="box-shadow: var(--ef-shadow); padding:16px;">
          <div style="margin-bottom:10px;">
            <span class="ef-analytics-card-title" style="margin:0;">Buscar Proveedor</span>
          </div>
          <div class="ef-field-group" style="margin-bottom:10px;">
            <label class="ef-label">Buscar por</label>
            <select id="ef-maint-supp-search-field" class="ef-input" style="width:100%;">
              <option value="nombre">Nombre</option>
              <option value="codigo">Código</option>
              <option value="nit">NIT / ID Fiscal</option>
            </select>
          </div>
          <div class="ef-field-group" style="margin-bottom:12px;">
            <label class="ef-label">Texto a buscar</label>
            <input type="text" id="ef-maint-supp-search" class="ef-input" placeholder="Escriba y presione Buscar..." style="width:100%;" />
          </div>
          <button id="ef-maint-supp-btn-search" class="ef-btn ef-btn-primary" style="width:100%; margin-bottom:8px;">Buscar</button>
          <button id="ef-maint-supp-btn-all" class="ef-btn ef-btn-sm ef-btn-secondary" style="width:100%; margin-bottom:8px;">Ver todos los proveedores</button>
          <div id="ef-maint-supp-search-status" style="font-size:11px; color:#64748b; text-align:center; min-height:14px;"></div>
        </div>
        <div class="ef-analytics-card" style="box-shadow: var(--ef-shadow); padding:20px;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--ef-border); padding-bottom:10px;">
            <span id="ef-maint-supp-form-title" style="font-weight:700; color:var(--ef-primary); font-size:16px;">Búsqueda de proveedores</span>
            <button id="ef-maint-supp-btn-new" class="ef-btn ef-btn-sm ef-btn-secondary">+ Crear</button>
          </div>
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px;">
            <div style="grid-column:1/-1;">
              <label class="ef-label">Nombre del Proveedor <span class="ef-req">*</span></label>
              <input type="text" id="ef-maint-supp-name" class="ef-input" style="width:100%" placeholder="Nombre comercial o razón social"/>
            </div>
            <div>
              <label class="ef-label">NIT / ID Fiscal</label>
              <input type="text" id="ef-maint-supp-nit" class="ef-input" style="width:100%" placeholder="Ej: 12345678-9"/>
            </div>
            <div>
              <label class="ef-label">Teléfono</label>
              <input type="text" id="ef-maint-supp-phone" class="ef-input" style="width:100%" placeholder="Ej: 2222-3333"/>
            </div>
            <div style="grid-column:1/-1;">
              <label class="ef-label">Dirección</label>
              <input type="text" id="ef-maint-supp-address" class="ef-input" style="width:100%" placeholder="Dirección fiscal"/>
            </div>
            <div style="grid-column:1/-1;">
              <label class="ef-label">Condición de Pago</label>
              <select id="ef-maint-supp-terms" class="ef-input" style="width:100%"><option value="">Sin condición (contado)</option></select>
              <div style="font-size:11px; color:#64748b; margin-top:4px;">Los documentos de compra nuevos de este proveedor la traerán puesta y calcularán la fecha de vencimiento con sus días de crédito.</div>
            </div>
          </div>
          <div style="margin-top:20px; text-align:right;">
            <button id="ef-maint-supp-btn-delete" class="ef-btn" style="background:#ef4444; color:white; padding:8px 24px; display:none; margin-right:8px;">Eliminar Proveedor</button>
            <button id="ef-maint-supp-btn-save" class="ef-btn ef-btn-primary" style="padding:8px 24px;">Guardar Proveedor</button>
          </div>
        </div>
      </div>
    </div>

    <!-- Maint Tab Content: Precios -->
    <div class="ef-maint-tab-content" id="ef-maint-tab-precios" style="display:none;">
      <div class="ef-analytics-card" style="box-shadow: var(--ef-shadow); padding:20px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:12px;">
          <div style="display:flex; align-items:center; gap:8px;">
            <span style="font-weight:700; color:var(--ef-primary); font-size:16px;">Mantenimiento de Precios</span>
            <label for="ef-maint-price-list-select" style="margin:0 0 0 8px; font-size:12px; font-weight:600; color:#475569;">Lista de precios <span style="color:#dc2626;">*</span></label>
            <select id="ef-maint-price-list-select" class="ef-select ef-maint-price-list-required" style="width:280px; padding: 4px 8px; font-size: 13px;"></select>
          </div>
          <div id="ef-maint-prices-status" style="font-size:11px; color:#64748b;"></div>
        </div>
        <div id="ef-maint-prices-familia-bar" style="display:flex; align-items:flex-end; gap:10px; flex-wrap:wrap; background:#eef4ff; border:1px solid #b9d0ff; border-radius:8px; padding:10px 14px; margin-bottom:12px;">
          <div style="display:flex; flex-direction:column; gap:2px;">
            <label style="font-size:11px; color:#1b4b91; font-weight:600;">Familia</label>
            <select id="ef-maint-prices-f-familia" class="ef-select" style="min-width:220px; padding:4px 8px; font-size:13px;"><option value="">(todas)</option></select>
          </div>
          <div style="display:flex; flex-direction:column; gap:2px;">
            <label style="font-size:11px; color:#1b4b91; font-weight:600;">Precio para la familia</label>
            <input type="number" id="ef-maint-prices-familia-rate" class="ef-input ef-input-num" style="width:140px;" step="any" min="0" placeholder="0.00" />
          </div>
          <button id="ef-maint-prices-familia-apply" class="ef-btn ef-btn-sm ef-btn-primary" disabled>Aplicar a la familia</button>
          <span style="flex:1 1 auto; font-size:11px; color:#1b4b91;">Asigna el precio a <b>todos</b> los ítems de la familia en la lista seleccionada (se guarda de inmediato, con la UOM de la familia).</span>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; flex-wrap:wrap; gap:8px;">
          <div>
            <button id="ef-maint-prices-btn-mark-all" class="ef-btn ef-btn-sm ef-btn-secondary">Marcar todos</button>
            <button id="ef-maint-prices-btn-unmark-all" class="ef-btn ef-btn-sm ef-btn-secondary">Desmarcar todos</button>
          </div>
          <div style="display:flex; align-items:center; gap:10px;">
            <span id="ef-maint-prices-selected-count" style="font-size:12px; color:#64748b;">0 seleccionado(s)</span>
            <button id="ef-maint-prices-btn-export" class="ef-btn ef-btn-sm ef-btn-primary">Exportar seleccionados a Excel</button>
          </div>
        </div>
        <div class="ef-table-wrapper ef-maint-tw" style="overflow-y: auto;">
          <table class="ef-table">
            <thead>
              <tr>
                <th class="ef-th" style="width:36px; text-align:center;"><input type="checkbox" id="ef-maint-prices-select-all" title="Seleccionar todos" /></th>
                <th class="ef-th" style="width:150px;">Código</th>
                <th class="ef-th">Nombre Producto</th>
                <th class="ef-th" style="width:160px;">Grupo de Productos</th>
                <th class="ef-th" style="width:110px;">Familia</th>
                <th class="ef-th" style="width:100px;">UOM</th>
                <th class="ef-th" style="width:180px; text-align:right;">Precio Standard</th>
                <th class="ef-th" style="width:120px;"></th>
              </tr>
              <tr class="ef-cust-popup-filter-row">
                <td></td>
                <td><input type="text" id="ef-maint-prices-f-codigo" class="ef-input ef-maint-prices-filter" placeholder="Filtrar..." style="width:100%; font-size:11px; padding:3px 6px;" /></td>
                <td><input type="text" id="ef-maint-prices-f-nombre" class="ef-input ef-maint-prices-filter" placeholder="Filtrar..." style="width:100%; font-size:11px; padding:3px 6px;" /></td>
                <td><input type="text" id="ef-maint-prices-f-grupo" class="ef-input ef-maint-prices-filter" placeholder="Filtrar..." style="width:100%; font-size:11px; padding:3px 6px;" /></td>
                <td></td>
                <td></td>
                <td></td>
                <td></td>
              </tr>
            </thead>
            <tbody id="ef-maint-prices-tbody">
              <!-- Dynamically loaded -->
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- Maint Tab Content: Familias -->
    <div class="ef-maint-tab-content" id="ef-maint-tab-familias" style="display:none;">
      <div class="ef-analytics-card" style="box-shadow: var(--ef-shadow); padding:20px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:12px;">
          <div style="display:flex; align-items:center; gap:8px;">
            <span style="font-weight:700; color:var(--ef-primary); font-size:16px;">Familias de Precio</span>
            <input type="text" id="ef-fam-search" class="ef-input" placeholder="Buscar código o descripción..." style="width:260px; font-size:13px; padding:4px 8px;" />
          </div>
          <div style="display:flex; align-items:center; gap:10px;">
            <span id="ef-fam-status" style="font-size:11px; color:#64748b;"></span>
            <button id="ef-fam-btn-new" class="ef-btn ef-btn-sm ef-btn-primary">+ Nueva Familia</button>
          </div>
        </div>
        <div class="ef-table-wrapper ef-maint-tw" style="overflow-y: auto;">
          <table class="ef-table">
            <thead><tr>
              <th class="ef-th" style="width:150px;">Familia</th>
              <th class="ef-th">Descripción</th>
              <th class="ef-th" style="width:90px;">UOM</th>
              <th class="ef-th" style="width:150px;">Grupo</th>
              <th class="ef-th" style="width:70px; text-align:right;">Hijos</th>
              <th class="ef-th" style="width:70px; text-align:center;">Activa</th>
              <th class="ef-th" style="width:90px;"></th>
            </tr></thead>
            <tbody id="ef-fam-tbody"><tr><td colspan="7" style="text-align:center; padding:10px; color:#64748b;">Cargando...</td></tr></tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- Maint Tab Content: Grupo de Ítems -->
    <div class="ef-maint-tab-content" id="ef-maint-tab-grupo-items" style="display:none;">
      <div class="ef-analytics-card" style="box-shadow: var(--ef-shadow); padding:20px;">
        <div class="ef-ig-bar">
          <span style="font-weight:700; color:var(--ef-primary); font-size:16px;">Grupo de Ítems</span>
          <input type="text" id="ef-ig-search" class="ef-input" placeholder="Buscar grupo…" autocomplete="off" />
          <div class="ef-ig-bar-right">
            <button id="ef-ig-btn-expand" class="ef-btn ef-btn-sm ef-btn-secondary" title="Desplegar todo el árbol">Expandir</button>
            <button id="ef-ig-btn-collapse" class="ef-btn ef-btn-sm ef-btn-secondary" title="Contraer el árbol">Contraer</button>
            <button id="ef-ig-btn-new" class="ef-btn ef-btn-sm ef-btn-primary">+ Nuevo Grupo</button>
          </div>
        </div>
        <div class="ef-ml-chips" id="ef-ig-chips">
          <button type="button" class="ef-ml-chip ef-active" data-filtro="">Todos</button>
          <button type="button" class="ef-ml-chip" data-filtro="activos">Activos</button>
          <button type="button" class="ef-ml-chip" data-filtro="deshabilitados">Deshabilitados</button>
          <button type="button" class="ef-ml-chip" data-filtro="vacios">Sin ítems</button>
          <span id="ef-ig-status" style="font-size:11px; color:#64748b; margin-left:6px; align-self:center;"></span>
        </div>
        <div class="ef-table-wrapper ef-maint-tw" style="overflow-y: auto;">
          <table class="ef-table">
            <thead><tr>
              <th class="ef-th">Grupo</th>
              <th class="ef-th" style="width:150px; text-align:right;">Ítems</th>
              <th class="ef-th" style="width:110px; text-align:center;">Estado</th>
              <th class="ef-th" style="width:190px;"></th>
            </tr></thead>
            <tbody id="ef-ig-tbody"><tr><td colspan="4" style="text-align:center; padding:10px; color:#64748b;">Cargando...</td></tr></tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- Maint Tab Content: Asignación de Precios -->
    <div class="ef-maint-tab-content" id="ef-maint-tab-asignacion-precios" style="display:none;">
      <div class="ef-analytics-card" style="box-shadow: var(--ef-shadow); padding:20px; margin-bottom:16px;">
        <div style="display:flex; align-items:center; gap:8px; margin-bottom:6px;">
          <span style="font-weight:700; color:var(--ef-primary); font-size:16px;">Asignación de Precios por Utilidad</span>
        </div>
        <p style="margin:0 0 18px 0; font-size:12px; color:#64748b;">
          Calcula precios de venta a partir de un costo (estándar, promedio ponderado del sistema, último precio de compra o manual)
          y un % de utilidad sobre costo. La utilidad se calcula siempre sobre el neto; el precio con IVA puede redondearse a un paso comercial.
        </p>

        <!-- Bloque 1: Buscar productos -->
        <div style="border:1px solid var(--ef-border); border-radius:8px; padding:14px; margin-bottom:14px;">
          <div style="font-size:11px; font-weight:800; text-transform:uppercase; letter-spacing:.6px; color:var(--ef-text-muted); margin-bottom:10px;">1 · Buscar productos</div>
          <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap:14px; align-items:end;">
            <div class="ef-field-group">
              <label class="ef-label">Proveedor</label>
              <div id="ef-ap-supplier-ctrl" class="ef-link-ctrl" style="min-height:32px;"></div>
            </div>
            <div class="ef-field-group">
              <label class="ef-label">Grupo de Artículos</label>
              <div id="ef-ap-group-ctrl" class="ef-link-ctrl" style="min-height:32px;"></div>
            </div>
            <div class="ef-field-group">
              <label class="ef-label">Ítem</label>
              <div id="ef-ap-item-ctrl" class="ef-link-ctrl" style="min-height:32px;"></div>
            </div>
            <div class="ef-field-group">
              <button id="ef-ap-btn-search" class="ef-btn ef-btn-primary" style="width:100%;">Buscar</button>
            </div>
          </div>
        </div>

        <!-- Bloque 2: Parámetros de cálculo -->
        <div style="border:1px solid var(--ef-border); border-radius:8px; padding:14px;">
          <div style="font-size:11px; font-weight:800; text-transform:uppercase; letter-spacing:.6px; color:var(--ef-text-muted); margin-bottom:10px;">2 · Parámetros de cálculo</div>
          <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap:14px; align-items:end;">
            <div class="ef-field-group">
              <label class="ef-label">Lista de Precios</label>
              <select id="ef-ap-price-list" class="ef-input" style="width:100%;"></select>
            </div>
            <div class="ef-field-group">
              <label class="ef-label">Base de Costo</label>
              <select id="ef-ap-cost-basis" class="ef-input" style="width:100%;">
                <option value="estandar">Costo Estándar (ficha)</option>
                <option value="ponderado">Promedio Ponderado (sistema)</option>
                <option value="ultima_compra">Último Precio de Compra</option>
              </select>
            </div>
            <div class="ef-field-group">
              <label class="ef-label">% Utilidad (global)</label>
              <input type="number" id="ef-ap-util-global" class="ef-input" style="width:100%;" min="0" step="any" value="0" />
            </div>
            <div class="ef-field-group">
              <label class="ef-label">Tasa IVA % <span style="color:#94a3b8; font-weight:400; font-size:11px;">(según la compañía)</span></label>
              <input type="number" id="ef-ap-iva" class="ef-input" style="width:100%; background:#f1f5f9; color:#64748b;" readonly tabindex="-1" />
            </div>
            <div class="ef-field-group">
              <label class="ef-label">Redondear precio c/IVA a</label>
              <select id="ef-ap-round-step" class="ef-input" style="width:100%;">
                <option value="0">Ninguno (2 decimales)</option>
                <option value="0.05">0.05</option>
                <option value="0.10">0.10</option>
                <option value="0.25">0.25</option>
                <option value="0.50">0.50</option>
                <option value="1">1.00</option>
              </select>
            </div>
            <div class="ef-field-group">
              <label class="ef-label">Dirección de redondeo</label>
              <select id="ef-ap-round-mode" class="ef-input" style="width:100%;">
                <option value="up">Hacia arriba</option>
                <option value="nearest">Al más cercano</option>
                <option value="down">Hacia abajo</option>
              </select>
            </div>
          </div>
        </div>

        <div id="ef-ap-status" style="font-size:11px; color:#64748b; margin-top:12px; min-height:14px;"></div>
        <div id="ef-ap-store-hint" style="font-size:11.5px; margin-top:4px;"></div>
      </div>

      <div class="ef-analytics-card" style="box-shadow: var(--ef-shadow); padding:16px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; flex-wrap:wrap; gap:8px;">
          <div>
            <button id="ef-ap-mark-all" class="ef-btn ef-btn-sm ef-btn-secondary">Marcar todos</button>
            <button id="ef-ap-unmark-all" class="ef-btn ef-btn-sm ef-btn-secondary">Desmarcar todos</button>
            <button id="ef-ap-apply-util" class="ef-btn ef-btn-sm ef-btn-secondary" title="Reinicia 'Costo a usar' con la base de costo elegida y '% Util' con el % global, en todas las filas">Recalcular con % global</button>
          </div>
          <div style="display:flex; align-items:center; gap:12px;">
            <label style="display:flex; align-items:center; gap:6px; font-size:12px; color:var(--ef-text); cursor:pointer;">
              <input type="checkbox" id="ef-ap-save-cost" style="margin:0;" />
              Guardar costo usado como Costo Estándar del producto
            </label>
            <span id="ef-ap-selected-count" style="font-size:12px; color:#64748b;">0 seleccionado(s)</span>
            <button id="ef-ap-btn-apply" class="ef-btn ef-btn-sm ef-btn-primary">Aplicar precios seleccionados</button>
          </div>
        </div>
        <div class="ef-table-wrapper" style="max-height:620px; overflow-y:auto; overflow-x:auto;">
          <table class="ef-table">
            <thead>
              <tr>
                <th class="ef-th" rowspan="2" style="width:34px; text-align:center; vertical-align:bottom;"><input type="checkbox" id="ef-ap-select-all" /></th>
                <th class="ef-th" rowspan="2" style="width:130px; vertical-align:bottom;">Código</th>
                <th class="ef-th" rowspan="2" style="vertical-align:bottom;">Nombre</th>
                <th class="ef-th" colspan="3" style="text-align:center;">Costos de referencia</th>
                <th class="ef-th" colspan="4" style="text-align:center; background:#eef2ff;">Nuevo precio a asignar</th>
                <th class="ef-th" colspan="4" style="text-align:center; background:#f1f5f9;">Situación actual</th>
              </tr>
              <tr>
                <th class="ef-th ef-td-num" style="width:95px;">Estándar</th>
                <th class="ef-th ef-td-num" style="width:95px;">Ponderado</th>
                <th class="ef-th ef-td-num" style="width:95px;">Últ. compra</th>
                <th class="ef-th ef-td-num" style="width:110px; background:#eef2ff;">Costo a usar</th>
                <th class="ef-th ef-td-num" style="width:78px; background:#eef2ff;">% Util</th>
                <th class="ef-th ef-td-num" style="width:110px; background:#eef2ff;">Neto</th>
                <th class="ef-th ef-td-num" style="width:110px; background:#eef2ff;">c/IVA</th>
                <th class="ef-th ef-td-num" style="width:100px; background:#f1f5f9;">Precio actual (neto)</th>
                <th class="ef-th ef-td-num" style="width:100px; background:#f1f5f9;">Precio actual c/IVA</th>
                <th class="ef-th ef-td-num" style="width:95px; background:#f1f5f9;">Costo (base)</th>
                <th class="ef-th ef-td-num" style="width:95px; background:#f1f5f9;">Utilidad actual</th>
              </tr>
            </thead>
            <tbody id="ef-ap-tbody">
              <tr><td colspan="14" style="text-align:center; color:#94a3b8; padding:20px;">Filtre por proveedor, grupo de artículos o ítem y presione Buscar.</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- El mantenimiento de Transportistas se movió al tab "Transporte" del
         nav principal (Maestros → Transportistas) — ver #ef-transporte-view
         / FacexTransporteModule#showTransportistas. -->

  </div>

  <!-- ── VIEW 6: TRANSPORTE (Maestros, Documentos, Reportes, KPIs) ──── -->
  <!-- Contenido delegado por completo a FacexTransporteModule (compartido
       con FacEx Screen) — ver _switch_view("transporte") más abajo. -->
  <div id="ef-transporte-view" class="ef-view-content" style="display:none; padding: 24px; max-width: 1200px; margin: 0 auto; font-family: var(--ef-font);">
    <div id="ef-transporte-module-container"></div>
  </div>

  <!-- ── VIEW 7: SEGURIDAD (Permisos de Usuarios / Reiniciar Contraseña) ── -->
  <div id="ef-seguridad-view" class="ef-view-content" style="display:none; padding: 24px; max-width: 1100px; margin: 0 auto; font-family: var(--ef-font);">
    <div style="background:#fff3cd; border:1px solid #ffe69c; color:#664d03; border-radius:10px; padding:14px 18px; margin-bottom:20px; display:flex; gap:12px; align-items:flex-start;">
      <span style="font-size:20px; line-height:1;">⚠️</span>
      <div>
        <div style="font-weight:700; margin-bottom:2px;">Módulo de Seguridad</div>
        <div style="font-size:12.5px;">
          Aquí se editan los permisos de FacEx (FacEx Settings) de otros usuarios y se pueden reiniciar contraseñas.
          <b>Una mala configuración aquí puede tener consecuencias graves para la operación</b> (accesos indebidos, precios, inventario o facturación).
          Úselo con cuidado y solo con personal de confianza.
        </div>
      </div>
    </div>

    <div class="ef-analytics-card" style="box-shadow: var(--ef-shadow); padding:20px; margin-bottom:20px;" id="ef-sec-permisos-card">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:12px;">
        <div style="display:flex; align-items:center; gap:8px;">
          <span style="font-weight:700; color:var(--ef-primary); font-size:16px;">Permisos de Usuarios</span>
          <input type="text" id="ef-sec-user-search" class="ef-input" placeholder="Buscar usuario..." style="width:240px; font-size:13px; padding:4px 8px;" />
        </div>
        <span id="ef-sec-user-status" style="font-size:11px; color:#64748b;"></span>
      </div>
      <p style="margin:-8px 0 14px 0; font-size:11.5px; color:#64748b;">
        Solo se listan los permisos <b>por usuario</b>. La configuración a nivel de compañía (columnas visibles en el facturador, series DIGECAM, adendas, tipo de inventario, condiciones de pago, flete y políticas de catálogo) se edita en <a href="/app/facex-configuracion-compania" target="_blank"><b>FacEx Configuracion Compania</b></a>, no aquí.
      </p>
      <div class="ef-table-wrapper" style="max-height: 420px; overflow-y: auto;">
        <table class="ef-table">
          <thead><tr>
            <th class="ef-th">Usuario</th>
            <th class="ef-th" style="width:130px; text-align:center;">FacEx Settings</th>
            <th class="ef-th" style="width:100px;"></th>
          </tr></thead>
          <tbody id="ef-sec-user-tbody"><tr><td colspan="3" style="text-align:center; padding:10px; color:#64748b;">Cargando...</td></tr></tbody>
        </table>
      </div>
    </div>

    <div class="ef-analytics-card" style="box-shadow: var(--ef-shadow); padding:20px;" id="ef-sec-reset-card">
      <div style="font-weight:700; color:var(--ef-primary); font-size:16px; margin-bottom:6px;">Reiniciar Contraseña</div>
      <p style="margin:0 0 14px 0; font-size:12px; color:#64748b;">
        Solo se pueden reiniciar contraseñas de usuarios que NO tengan el rol System Manager. La contraseña se cambia de inmediato, sin enviar correo.
      </p>
      <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap:14px; align-items:end; max-width:760px;">
        <div class="ef-field-group">
          <label class="ef-label">Usuario</label>
          <div id="ef-sec-reset-user-ctrl" class="ef-link-ctrl" style="min-height:32px;"></div>
        </div>
        <div class="ef-field-group">
          <label class="ef-label">Nueva Contraseña</label>
          <input type="password" id="ef-sec-reset-pwd1" class="ef-input" style="width:100%;" />
        </div>
        <div class="ef-field-group">
          <label class="ef-label">Confirmar Contraseña</label>
          <input type="password" id="ef-sec-reset-pwd2" class="ef-input" style="width:100%;" />
        </div>
      </div>
      <div style="margin-top:12px; display:flex; align-items:center; gap:16px;">
        <label style="font-size:12.5px; display:flex; align-items:center; gap:6px;">
          <input type="checkbox" id="ef-sec-reset-logout" checked /> Cerrar todas sus sesiones activas
        </label>
        <button id="ef-sec-reset-btn" class="ef-btn ef-btn-primary">Reiniciar Contraseña</button>
      </div>
    </div>
  </div>

  <!-- Paleta de comandos (Ctrl+M). Vive en la raíz del layout, no dentro de
       una vista, porque se abre desde cualquier pantalla. Su contenido lo
       arma _cmdk_commands() con los mismos permisos que el menú. -->
  <div class="ef-cmdk-backdrop" id="ef-cmdk-backdrop" style="display:none;"></div>
  <div class="ef-cmdk" id="ef-cmdk" style="display:none;" role="dialog" aria-label="Buscar y navegar">
    <div class="ef-cmdk-inputwrap">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
      <input type="text" id="ef-cmdk-input" class="ef-cmdk-input" autocomplete="off" spellcheck="false"
        placeholder="Ir a una pantalla, un reporte o buscar una factura…" />
      <kbd class="ef-cmdk-kbd">Esc</kbd>
    </div>
    <div class="ef-cmdk-results" id="ef-cmdk-results"></div>
    <div class="ef-cmdk-foot">
      <span><kbd class="ef-cmdk-kbd">↑</kbd><kbd class="ef-cmdk-kbd">↓</kbd> moverse</span>
      <span><kbd class="ef-cmdk-kbd">Enter</kbd> abrir</span>
    </div>
  </div>

</div><!-- ef-main-layout -->
		`);

		// Bind navbar actions
		this.$body.on("click", ".ef-nav-btn", (e) => {
			const $el = $(e.currentTarget);
			const view = $el.attr("data-view");
			if (view === "pos") {
				// Navegación completa (no es un view interno de este page) —
				// recarga limpia de FacEx Screen, sin arrastrar estado de esta
				// sesión de FacEx clásico.
				window.location.href = "/app/facex-screen";
			} else if (view === "inventario") {
				window.location.href = "/app/facex-inventario";
			} else if (view === "cierre") {
				window.location.href = "/app/facex-cierre";
			} else if (view === "billing" && (!this.doc.name || this.doc.name === "new")) {
				this._action_new();
			} else {
				this._switch_view(view, { section: $el.attr("data-transporte-section") });
			}
		});

		// Icono de compañía (navbar): un click lleva siempre al menú principal.
		this.$body.find("#ef-navbar-company-badge").on("click", () => this._switch_view("home"));

		// Equivalente visible del botón Atrás, para quien navega con el mouse.
		this.$body.find("#ef-back-chip").on("click", () => this._handle_internal_back());

		this._bind_main_menu();
	}

	// Menú "Menú" agrupado del navbar — mismo patrón que #efs-menu-panel de
	// FacEx Screen (acordeón + click afuera cierra). Los ítems reutilizan
	// .ef-nav-btn con data-view, así que _switch_view/_apply_perms no
	// necesitan saber si un botón vive suelto en la barra o dentro del panel.
	_bind_main_menu() {
		const $panel = this.$body.find("#ef-menu-panel");

		this.$body.find("#ef-btn-main-menu").on("click", (e) => {
			e.stopPropagation();
			if ($panel.is(":hidden")) $panel.fadeIn(120);
			else $panel.fadeOut(120);
		});

		$panel.find(".ef-menu-group-header").not(".ef-menu-group-header-direct").on("click", (e) => {
			const $group = $(e.currentTarget).closest(".ef-menu-group");
			const wasOpen = $group.hasClass("ef-menu-group-open");
			$panel.find(".ef-menu-group").removeClass("ef-menu-group-open");
			if (!wasOpen) $group.addClass("ef-menu-group-open");
		});

		$(document).on("click.ef_main_menu", (e) => {
			if ($panel.length && !$(e.target).closest("#ef-main-menu").length) {
				$panel.fadeOut(120);
			}
		});
	}

	_switch_view(view, opts = {}) {
		// Único punto de paso de toda navegación interna (menú, tarjetas de
		// Inicio, paleta, botones como «Volver al Tablero», pila de Atrás…):
		// el permiso se revalida aquí para que ningún botón suelto lo salte.
		if (!this._can_access_view(view)) {
			if (!opts.silent) {
				frappe.show_alert({ message: `No tiene permiso para acceder a ${this._view_label(view, "esta pantalla")}.`, indicator: "red" });
			}
			if (view !== "home" && this._current_view !== "home") this._switch_view("home", { silent: true });
			return;
		}
		// Compras vive en su propia Page (FacEx Compras): menú, tarjeta de
		// Inicio, paleta y ?view=purchase llegan aquí y se navega de verdad.
		if (view === "purchase") {
			window.location.href = "/app/facex-compras";
			return;
		}
		// Antes de cambiar: recordar de dónde venimos, para que el botón Atrás
		// del navegador (y el chip "Volver") regresen a la pantalla anterior
		// en vez de abandonar FacEx. opts.from_history evita que al restaurar
		// una entrada de la pila se vuelva a apilar la misma vista.
		if (!opts.from_history && this._current_view && this._current_view !== view) {
			this._push_nav_history();
		}
		this._current_view = view;

		// Toggle buttons in navbar
		this.$body.find(".ef-nav-btn").removeClass("ef-nav-active");
		this.$body.find(`.ef-nav-btn[data-view="${view}"]`).addClass("ef-nav-active");

		// Cierra el menú "Menú" agrupado (si estaba abierto) y refleja la
		// vista actual en el trigger, para que siga siendo obvio dónde está
		// parado el usuario aunque los botones ya no estén sueltos en la barra.
		this.$body.find("#ef-menu-trigger-label").text(this._view_label(view));
		this.$body.find("#ef-menu-panel").hide();
		this.$body.find(".ef-menu-group").removeClass("ef-menu-group-open");

		// Show action bar ONLY for billing view
		if (view === "billing") {
			$(this.wrapper).find("#ef-action-bar").show();
		} else {
			$(this.wrapper).find("#ef-action-bar").hide();
		}

		// Oculta las vistas de nivel superior antes de mostrar la elegida —
		// única línea que necesita conocer #ef-transporte-view, para no tener
		// que repetir un .hide() nuevo en cada rama existente.
		this.$body.find(".ef-view-content").hide();

		// El reloj en vivo de Inicio solo debe correr mientras esa vista esté
		// visible — se detiene al salir, igual que el patrón ya usado en
		// facex_screen.js para su pantalla de bienvenida.
		if (view !== "home" && this._homeClockTimer) {
			clearInterval(this._homeClockTimer);
			this._homeClockTimer = null;
		}

		if (view === "home") {
			this.$body.find("#ef-home-view").show();
			frappe.set_route("facex");
			this._show_home();
		} else if (view === "dashboard") {
			this.$body.find("#ef-dashboard-view").show();
			// Clear URL query params
			frappe.set_route("facex");
			this._load_dashboard_data();
		} else if (view === "billing") {
			this.$body.find("#ef-billing-view").show();
			if (this.doc && this.doc.name && this.doc.name !== "new") {
				frappe.set_route("facex", "", { invoice: this.doc.name });
			} else {
				frappe.set_route("facex");
			}
			this._refresh_rail();
			this._focus_first_field();
		} else if (view === "reports") {
			this.$body.find("#ef-reports-view").show();
			frappe.set_route("facex", "", { view: "reports" });
			this._load_reports_view();
		} else if (view === "maintenance") {
			this.$body.find("#ef-maintenance-view").show();
			frappe.set_route("facex", "", { view: "maintenance" });
			this._load_maintenance_view();
		} else if (view === "transporte") {
			this.$body.find("#ef-transporte-view").show();
			frappe.set_route("facex", "", { view: "transporte" });
			// Ítems del acordeón "Transporte" del menú aéreo saltan directo a su
			// sección (data-transporte-section); sin sección (tarjeta de Inicio,
			// o el propio grupo del menú) cae al hub de tarjetas de siempre.
			const TRANSPORTE_SECTIONS = {
				transportistas: "showTransportistas",
				pendientes: "showPendingGuias",
				guias: "showGuias",
				liquidaciones: "showLiquidaciones",
				reportes: "showReportes",
			};
			const method = TRANSPORTE_SECTIONS[opts.section] || "showHub";
			this._transporte_module()[method]();
		} else if (view === "seguridad") {
			this.$body.find("#ef-seguridad-view").show();
			frappe.set_route("facex", "", { view: "seguridad" });
			this._load_seguridad_view();
		}

		this._update_back_chip();
	}

	// -----------------------------------------------------------------------
	// Navegación interna (pila de vistas + rutas)
	// -----------------------------------------------------------------------
	// FacEx clásico es una sola Page de Frappe con vistas que se muestran y
	// ocultan, así que el botón Atrás del navegador no distingue entre ellas:
	// sin esta pila, "Atrás" desde una factura abierta desde Reportes sacaba
	// al usuario de FacEx (ver setup_back_guard) en vez de devolverlo al
	// reporte que estaba consultando. Las vistas solo se ocultan (no se
	// destruyen), así que restaurar una es instantáneo y conserva sus filtros.

	_view_label(view, fallback = "Menú") {
		const VIEW_LABELS = {
			home: "Inicio", dashboard: "Tablero", billing: "Facturador", reports: "Reportes",
			maintenance: "Mantenimiento", purchase: "Compras", transporte: "Transporte",
			seguridad: "Seguridad",
		};
		return VIEW_LABELS[view] || fallback;
	}

	// Estado mínimo para volver a dejar una vista como estaba. El resto
	// (filtros, resultados, scroll) sobrevive solo, porque el DOM de la vista
	// nunca se destruye.
	_nav_snapshot() {
		const view = this._current_view;
		let label = this._view_label(view, "Anterior");
		if (view === "reports") {
			const report_title = (this.$body.find("#ef-report-title").text() || "").trim();
			if (report_title) label += " · " + report_title;
		}
		return { view, label, report: this._active_report || null };
	}

	_push_nav_history() {
		const snap = this._nav_snapshot();
		const top = this._nav_stack[this._nav_stack.length - 1];
		// Ir y venir entre dos vistas no debe acumular entradas repetidas.
		if (top && top.view === snap.view && top.report === snap.report) return;
		this._nav_stack.push(snap);
		// Tope defensivo: sesiones largas de reportes podrían crecer sin fin.
		if (this._nav_stack.length > 25) this._nav_stack.shift();
	}

	// Devuelve true si el Atrás se resolvió por dentro. false significa "ya no
	// hay a dónde volver": el back guard entonces aplica su comportamiento de
	// siempre (confirmar cambios sin guardar y salir a /app).
	_handle_internal_back() {
		if (!this._nav_stack.length && this._volver) {
			// Llegó desde otra página de FacEx (?volver=…): regresa allá.
			const go = () => { this._dirty = false; window.location.href = this._volver.url; };
			if (this._dirty) frappe.confirm("Hay cambios sin guardar. ¿Desea salir de todos modos?", go);
			else go();
			return true;
		}
		if (!this._nav_stack.length) return false;
		const snap = this._nav_stack.pop();
		if (snap.view === "reports" && snap.report) this._active_report = snap.report;
		this._switch_view(snap.view, { from_history: true });
		return true;
	}

	_update_back_chip() {
		const $chip = this.$body.find("#ef-back-chip");
		const top = this._nav_stack[this._nav_stack.length - 1] || this._volver;
		if (!top) {
			$chip.hide();
			return;
		}
		this.$body.find("#ef-back-chip-label").text("Volver a " + top.label);
		$chip.css("display", "inline-flex");
	}

	// Gate de las vistas alcanzables por URL. Es el único punto donde la
	// navegación viene de fuera (link compartido, pestaña nueva, F5), así que
	// aquí sí hay que revalidar el permiso: el resto de llamadas a
	// _switch_view salen de botones que _apply_perms ya filtró.
	// Deny-by-default y mismo criterio exacto que _apply_perms, para que un
	// permiso quitado en FacEx Settings no se pueda saltar con la URL.
	_can_access_view(view) {
		const p = this.perms || {};
		switch (view) {
			case "home":        return true;
			case "billing":     return !!p.puede_facturar;
			case "dashboard":   return !!p.puede_ver_tablero;
			case "purchase":    return !!p.puede_compras;
			case "maintenance": return true;
			case "reports":     return this._any_report_access();
			case "transporte":  return this._has_transporte_access();
			case "seguridad":   return !!(p.puede_ver_facex_settings || p.puede_resetear_password);
			default:            return false;
		}
	}

	// Deny-by-default: un reporte sin flag en _report_perm_map() no se corre ni
	// aparece en la paleta hasta que se le asigne uno.
	_can_run_report(report_id) {
		const flag = this._report_perm_map()[report_id];
		return !!(flag && (this.perms || {})[flag]);
	}

	// Los filtros activos viajan en la URL para poder pasarle a alguien el
	// reporte tal como uno lo está viendo. Sólo se serializa lo que tiene
	// valor, así el link no se llena de parámetros vacíos.
	// Compañía y lista de precios quedan fuera a propósito: sus <select> se
	// llenan con una llamada al servidor y al restaurar todavía no existen sus
	// opciones, así que el valor no pegaría.
	_report_url_params() {
		const val = (sel) => this.$body.find(sel).val() || "";
		const ctrl = (c) => (c && c.get_value ? c.get_value() : "");
		const list = (c) => { const v = ctrl(c); return Array.isArray(v) ? v.join(",") : (v || ""); };
		const params = {
			view: "reports",
			report: this._active_report || "",
			desde: val("#ef-rep-start-date"),
			hasta: val("#ef-rep-end-date"),
			est: val("#ef-rep-establecimiento"),
			metodo: val("#ef-rep-payment-method"),
			tipo: val("#ef-rep-doc-type"),
			anio: val("#ef-rep-year"),
			mes: val("#ef-rep-month"),
			costo: val("#ef-rep-cost-basis"),
			cliente: ctrl(this.rep_customer_ctrl),
			item: ctrl(this.rep_item_ctrl),
			grupo: ctrl(this.rep_item_group_ctrl),
			proveedor: ctrl(this.rep_supplier_ctrl),
			bodegas: list(this.rep_warehouse_ctrl),
			nombre: val("#ef-rep-item-name"),
			excluir: val("#ef-rep-excluir"),
			vista: val("#ef-rep-trz-vista"),
			usuarios: list(this.rep_owner_ctrl),
			vendedores: list(this.rep_sales_partner_ctrl),
		};
		Object.keys(params).forEach((k) => { if (!params[k]) delete params[k]; });
		return params;
	}

	// Restaura lo que traiga el link. Corre después de _setup_report_filters(),
	// que sólo pone fechas por defecto si están vacías, así que estos valores
	// mandan sobre las de por defecto.
	_apply_pending_report_filters() {
		const p = this._pending_report_filters;
		if (!p) return;
		this._pending_report_filters = null;

		const set = (sel, v) => { if (v) this.$body.find(sel).val(v); };
		const set_ctrl = (c, v) => { if (c && v) c.set_value(v); };
		const set_list = (c, v) => { if (c && v) c.set_value(String(v).split(",")); };

		set("#ef-rep-start-date", p.desde);
		set("#ef-rep-end-date", p.hasta);
		set("#ef-rep-establecimiento", p.est);
		set("#ef-rep-payment-method", p.metodo);
		set("#ef-rep-doc-type", p.tipo);
		set("#ef-rep-year", p.anio);
		set("#ef-rep-month", p.mes);
		set("#ef-rep-item-name", p.nombre);
		set("#ef-rep-excluir", p.excluir);
		set("#ef-rep-trz-vista", p.vista);
		set("#ef-rep-cost-basis", p.costo);
		set_ctrl(this.rep_customer_ctrl, p.cliente);
		set_ctrl(this.rep_item_ctrl, p.item);
		set_ctrl(this.rep_item_group_ctrl, p.grupo);
		set_ctrl(this.rep_supplier_ctrl, p.proveedor);
		set_list(this.rep_warehouse_ctrl, p.bodegas);
		set_list(this.rep_owner_ctrl, p.usuarios);
		set_list(this.rep_sales_partner_ctrl, p.vendedores);
	}

	// ?volver=/app/facex-live/… : la página que abrió esta pestaña (p. ej.
	// «Actualizar cotización» de Ventas por Live). Solo rutas internas de
	// páginas FacEx, para que el parámetro no sirva para mandar a otro sitio.
	_capture_volver(params) {
		const url = String(params.volver || "");
		if (!/^\/app\/facex-[a-z-]+(\/[^?#]*)?$/.test(url)) return;
		const LABELS = { "facex-live": "Ventas por Live", "facex-screen": "FacEx Screen" };
		const page = url.split("/")[2];
		this._volver = { url, label: LABELS[page] || "la página anterior" };
	}

	// Aterrizaje según la URL: ?invoice=… abre esa factura, ?view=… esa vista.
	// Permite compartir un link o abrir en pestaña nueva y caer en el mismo
	// lugar. Sin parámetros (o sin permiso) cae en Inicio, como siempre.
	_apply_route_from_url() {
		const params = frappe.urllib.get_dict();
		this._capture_volver(params);
		if (params.invoice) {
			this.load_invoice(params.invoice);
			this._update_back_chip();
			return;
		}
		// Link compartido de un reporte: el id viene de la URL, así que se
		// revalida el permiso antes de aceptarlo; los filtros se aplican
		// cuando la vista de Reportes ya creó sus controles.
		if (params.view === "reports" && this._can_run_report(params.report)) {
			this._active_report = params.report;
			if (params.report === "quotations_report" && !params.desde && !params.hasta) {
				Object.assign(params, this._quotations_default_range());
			}
			this._pending_report_filters = params;
		}
		this._new_invoice();
		this._switch_view(this._can_access_view(params.view) ? params.view : "home");
		// El aterrizaje inicial no es "navegación": _new_invoice() pasa por el
		// facturador antes de llegar aquí y no debe dejar un "Volver a
		// Facturador" a una pantalla que el usuario nunca visitó.
		this._nav_stack = [];
		this._update_back_chip();
	}

	// Transporte (Maestros, Documentos, Reportes, KPIs) vive por completo en
	// FacexTransporteModule (public/js/facex_transporte_module.js),
	// compartido con FacEx Screen — aquí solo se monta una vez dentro del
	// contenedor del tab y se mantiene sincronizado con perms/company.
	// Es un tab de nivel superior igual que Inventario o POS, así que no
	// se le pasa onBack (el módulo no dibuja botón de "volver" en el hub).
	_transporte_module() {
		if (!this._transporteModuleInstance) {
			this._transporteModuleInstance = new FacexTransporteModule({
				$container: this.$body.find("#ef-transporte-module-container"),
				perms: this.perms,
				company: this.defaults.company,
			});
		} else {
			this._transporteModuleInstance.setContext({ perms: this.perms, company: this.defaults.company });
		}
		return this._transporteModuleInstance;
	}

	// ── Seguridad (Permisos de Usuarios / Reiniciar Contraseña) ──
	// Ver FacEx Settings.puede_ver_facex_settings / puede_resetear_password.
	// Deny-by-default: solo se llega aquí si _apply_perms() mostró el botón
	// del menú (ver rama data-view="seguridad" allá).

	_load_seguridad_view() {
		const p = this.perms || {};
		this.$body.find("#ef-sec-permisos-card").toggle(!!p.puede_ver_facex_settings);
		this.$body.find("#ef-sec-reset-card").toggle(!!(p.puede_ver_facex_settings || p.puede_resetear_password));
		if (p.puede_ver_facex_settings) this._load_seguridad_users();
		this._setup_seguridad_reset_password();
	}

	_load_seguridad_users() {
		const $tbody = this.$body.find("#ef-sec-user-tbody");
		const $status = this.$body.find("#ef-sec-user-status");
		const company = this.doc.company || this.defaults.company || "";
		const txt = this.$body.find("#ef-sec-user-search").val() || "";

		if (!this._secUserSearchBound) {
			this._secUserSearchBound = true;
			let timer = null;
			this.$body.find("#ef-sec-user-search").on("input", () => {
				clearTimeout(timer);
				timer = setTimeout(() => this._load_seguridad_users(), 250);
			});
		}

		$tbody.html('<tr><td colspan="3" style="text-align:center; padding:10px; color:#64748b;">Cargando...</td></tr>');
		frappe.call({
			method: "facex_multi.api.security.list_users_for_security",
			args: { company, txt },
			callback: (r) => {
				const users = (r.message || {}).users || [];
				$status.text(users.length ? `${users.length} usuario(s).` : "Sin usuarios.");
				$tbody.empty();
				if (!users.length) {
					$tbody.html('<tr><td colspan="3" style="text-align:center; padding:10px; color:#64748b;">Sin usuarios.</td></tr>');
					return;
				}
				users.forEach((u) => {
					const $tr = $(`
						<tr class="ef-tr">
							<td class="ef-td"></td>
							<td class="ef-td" style="text-align:center;">${u.has_facex_settings ? "Configurado" : "Sin configurar (acceso total)"}</td>
							<td class="ef-td" style="text-align:center;">
								<button class="ef-btn ef-btn-sm ef-btn-secondary ef-sec-user-edit" style="padding:3px 10px; font-size:11px;">Editar</button>
							</td>
						</tr>`);
					$tr.children().eq(0).text(u.full_name ? `${u.full_name} (${u.name})` : u.name);
					$tr.find(".ef-sec-user-edit").on("click", () => this._seguridad_user_settings_dialog(u.name));
					$tbody.append($tr);
				});
			},
		});
	}

	// Diálogo de edición genérico: construye los campos directamente desde el
	// meta de FacEx Settings (así queda sincronizado automáticamente cuando se
	// agreguen nuevos permisos al DocType, sin duplicar 130+ campos a mano).
	// Se omiten las tablas hijas (Bodegas/Listas de Precios Habilitadas): esas
	// se siguen editando desde el formulario completo del DocType.
	// Elimina Section/Column Break que quedaron sin ningún campo real debajo
	// (p. ej. tras sacar los campos de configuración de compañía) — de lo
	// contrario el diálogo muestra encabezados de sección vacíos.
	_compact_dialog_breaks(fields) {
		const BREAKS = new Set(["Section Break", "Column Break"]);
		let changed = true;
		while (changed) {
			changed = false;
			for (let i = 0; i < fields.length; i++) {
				if (!BREAKS.has(fields[i].fieldtype)) continue;
				const next = fields[i + 1];
				if (!next || BREAKS.has(next.fieldtype)) {
					fields.splice(i, 1);
					changed = true;
					break;
				}
			}
		}
		return fields;
	}

	_seguridad_user_settings_dialog(user) {
		const company = this.doc.company || this.defaults.company || "";
		frappe.call({
			method: "facex_multi.api.security.get_company_config_fieldnames",
			callback: (cfgRes) => {
				const companyOnlyFields = new Set(cfgRes.message || []);
				// Opciones del grid «Series de Documentos» (por tipo).
				frappe.call({
					method: "facex_multi.api.series.get_series_options",
					args: { company },
					callback: (serRes) => {
						this._secSeriesOptions = serRes.message || {};
						this._seguridad_user_settings_dialog_step2(user, company, companyOnlyFields);
					},
				});
			},
		});
	}

	// Grid «Series de Documentos» del diálogo de Seguridad. Las opciones de
	// «Serie» son todas las válidas de la compañía; la regla tipo ↔ serie y
	// «una por defecto por tipo» las valida el servidor al guardar.
	_seguridad_series_table_df(df) {
		const opts = this._secSeriesOptions || {};
		const all = [...new Set(Object.values(opts).flat())];
		return {
			fieldtype: "Table",
			fieldname: "series_documentos",
			label: df.label,
			description: df.description,
			cannot_add_rows: false,
			in_place_edit: true,
			data: [],
			fields: [
				{ fieldtype: "Select", fieldname: "tipo_documento", label: "Tipo de Documento", in_list_view: 1, reqd: 1, columns: 3,
					options: ["Factura", "Nota de Crédito", "Nota de Débito", "Recibo de Pago"] },
				{ fieldtype: "Autocomplete", fieldname: "naming_series", label: "Serie", in_list_view: 1, reqd: 1, columns: 4, options: all },
				{ fieldtype: "Data", fieldname: "establecimiento", label: "Establecimiento", in_list_view: 1, columns: 1 },
				{ fieldtype: "Check", fieldname: "por_defecto", label: "Por Defecto", in_list_view: 1, columns: 1 },
			],
		};
	}

	_seguridad_user_settings_dialog_step2(user, company, companyOnlyFields) {
		frappe.call({
			method: "facex_multi.api.security.get_user_facex_settings",
			args: { user, company },
			callback: (r) => {
				const data = r.message || {};
				frappe.model.with_doctype("FacEx Settings", () => {
					const meta = frappe.get_meta("FacEx Settings");
					const SKIP_FIELDNAMES = new Set(["user", "bfel_company"]);
					const fields = this._compact_dialog_breaks(
						meta.fields
							.filter((df) => (df.fieldtype !== "Table" || df.fieldname === "series_documentos")
								&& !df.hidden
								&& !SKIP_FIELDNAMES.has(df.fieldname)
								&& !companyOnlyFields.has(df.fieldname))
							.map((df) => df.fieldname === "series_documentos"
								? this._seguridad_series_table_df(df)
								: {
									fieldtype: df.fieldtype,
									fieldname: df.fieldname,
									label: df.label,
									options: df.options,
									description: df.description,
								})
					);

					const d = new frappe.ui.Dialog({
						title: `Permisos FacEx — ${user}`,
						size: "extra-large",
						fields,
						primary_action_label: "Guardar",
						primary_action: (values) => {
							d.get_primary_btn().prop("disabled", true);
							frappe.call({
								method: "facex_multi.api.security.save_user_facex_settings",
								args: { user, company, data_json: JSON.stringify(values) },
								callback: (res) => {
									d.get_primary_btn().prop("disabled", false);
									if (res.exc) return;
									frappe.show_alert({ message: "Permisos guardados.", indicator: "green" });
									d.hide();
									this._load_seguridad_users();
								},
								error: () => d.get_primary_btn().prop("disabled", false),
							});
						},
					});

					if (d.fields_dict.bodega_por_defecto) {
						d.set_df_property("bodega_por_defecto", "get_query", () => ({ filters: { company } }));
					}
					if (d.fields_dict.transito_por_defecto) {
						d.set_df_property("transito_por_defecto", "get_query", () => ({ filters: { company } }));
					}
					if (d.fields_dict.lista_precios_por_defecto) {
						d.set_df_property("lista_precios_por_defecto", "get_query", () => ({ filters: { selling: 1 } }));
					}

					d.show();
					// El grid de series no se llena con set_values: se carga aparte.
					const seriesRows = data.series_documentos || [];
					delete data.series_documentos;
					if (d.fields_dict.series_documentos) {
						d.fields_dict.series_documentos.df.data = seriesRows.map((r) => ({
							tipo_documento: r.tipo_documento,
							naming_series: r.naming_series,
							establecimiento: r.establecimiento,
							por_defecto: r.por_defecto,
						}));
						d.fields_dict.series_documentos.grid.refresh();
					}
					Promise.resolve(d.set_values(data)).then(() => {
						// Perfil de Permisos: elegir otro precarga sus permisos; lo que
						// luego se marque distinto queda como excepción (ver api/perfiles.py).
						if (!d.fields_dict.perfil) return;
						const excepciones = data.excepciones || [];
						if (data.perfil) {
							d.set_df_property("perfil", "description", excepciones.length
								? `Excepciones a este perfil: ${excepciones.map((e) => frappe.utils.escape_html(e.etiqueta || e.permiso)).join(", ")}.`
								: "Sin excepciones: tiene exactamente los permisos del perfil.");
						}
						let loadedPerfil = data.perfil || "";
						d.fields_dict.perfil.df.onchange = () => {
							const perfil = d.get_value("perfil");
							if (!perfil || perfil === loadedPerfil) return;
							loadedPerfil = perfil;
							frappe.call({
								method: "facex_multi.api.perfiles.get_profile_values",
								args: { perfil },
								callback: (r) => {
									if (!r.message) return;
									d.set_values(r.message);
									d.set_df_property("perfil", "description", "Permisos cargados desde el perfil. Lo que marque distinto quedará como excepción.");
								},
							});
						};
					});
				});
			},
		});
	}

	_setup_seguridad_reset_password() {
		const company = this.doc.company || this.defaults.company || "";
		if (!this._secResetCtrl) {
			this._secResetCtrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-sec-reset-user-ctrl"),
				df: {
					fieldtype: "Link",
					fieldname: "reset_user",
					label: "Usuario",
					options: "User",
					get_query: () => ({
						query: "facex_multi.api.security.user_query_resettable",
						filters: { company },
					}),
				},
				render_input: true,
			});
			this._secResetCtrl.refresh();
		}

		if (!this._secResetBound) {
			this._secResetBound = true;
			this.$body.find("#ef-sec-reset-btn").on("click", () => {
				const user = this._secResetCtrl.get_value();
				const pwd1 = this.$body.find("#ef-sec-reset-pwd1").val();
				const pwd2 = this.$body.find("#ef-sec-reset-pwd2").val();
				const logout = this.$body.find("#ef-sec-reset-logout").is(":checked");
				const co = this.doc.company || this.defaults.company || "";
				if (!user) { frappe.msgprint("Seleccione un usuario."); return; }
				if (!pwd1 || pwd1.length < 8) { frappe.msgprint("La nueva contraseña debe tener al menos 8 caracteres."); return; }
				if (pwd1 !== pwd2) { frappe.msgprint("Las contraseñas no coinciden."); return; }
				frappe.confirm(`¿Reiniciar la contraseña de <b>${user}</b>? Esta acción es inmediata.`, () => {
					frappe.call({
						method: "facex_multi.api.security.reset_user_password",
						args: { user, new_password: pwd1, company: co, logout_all_sessions: logout ? 1 : 0 },
						callback: (res) => {
							if (res.exc) return;
							frappe.show_alert({ message: "Contraseña reiniciada.", indicator: "green" });
							this.$body.find("#ef-sec-reset-pwd1, #ef-sec-reset-pwd2").val("");
						},
					});
				});
			});
		}
	}

	// Mismas frases (y misma fórmula de "una por día") que _get_daily_motivational_message()
	// en facex_screen.js, para que el mensaje del día sea consistente entre
	// FacEx Clásico y FacEx Screen.
	_HOME_MOTIVATIONAL_MESSAGES = [
		"Cada cliente que atiendes hoy es una oportunidad de dejar una gran impresión.",
		"Un buen día empieza con una sonrisa — la tuya cuenta más de lo que crees.",
		"La constancia de hoy es el resultado de mañana.",
		"Gracias por hacer que cada venta sea una buena experiencia para alguien.",
		"Pequeños detalles, grandes resultados. ¡Vamos con todo hoy!",
		"Tu trabajo hace que esta empresa avance un paso más cada día.",
		"Hoy es una nueva oportunidad para superar el día de ayer.",
		"La actitud correcta convierte un día común en uno extraordinario.",
		"Cada factura bien hecha es un cliente satisfecho.",
		"El buen servicio se nota, y tú lo brindas todos los días.",
		"Un equipo que suma esfuerzos, multiplica resultados.",
		"La paciencia y la buena energía son tus mejores herramientas hoy.",
		"Celebra los pequeños logros del día — todos cuentan.",
		"Hoy puedes marcar la diferencia en la experiencia de alguien más.",
		"El esfuerzo constante siempre encuentra su recompensa.",
		"Buen ánimo, buen servicio, buenos resultados.",
		"Cada 'gracias' de un cliente es una señal de que vas por buen camino.",
		"La organización de hoy facilita el éxito de mañana.",
		"Trabajar con calidad es la mejor forma de dejar huella.",
		"Un problema resuelto a tiempo es una confianza ganada.",
		"Tu buena disposición hoy puede alegrar el día de alguien más.",
		"La excelencia es la suma de pequeños esfuerzos repetidos cada día.",
		"Hoy es un buen día para hacer bien las cosas.",
		"La confianza se construye con cada atención bien hecha.",
		"Ser puntual y claro con el cliente siempre suma.",
		"Cada día trae una nueva oportunidad de mejorar.",
		"El buen trabajo en equipo hace que todo fluya mejor.",
		"Tu esfuerzo de hoy es la base del éxito de mañana.",
		"Una actitud positiva es contagiosa — compártela hoy.",
		"Gracias por tu dedicación, se nota en cada detalle.",
		"La sonrisa que ofreces hoy puede ser el mejor regalo para un cliente.",
		"Cada reto de hoy es una oportunidad disfrazada de aprendizaje.",
		"Tu compromiso diario construye la reputación de la empresa.",
		"Un cliente bien atendido siempre regresa.",
		"La honestidad en cada venta genera clientes para toda la vida.",
		"Hoy es el día perfecto para superar tus propias expectativas.",
		"La disciplina de hoy es la libertad de mañana.",
		"Cada tarea bien hecha suma a un gran resultado.",
		"El buen humor multiplica la productividad del equipo.",
		"Escuchar al cliente es el primer paso para servirlo bien.",
		"La empatía transforma una transacción en una relación.",
		"Cada meta cumplida es un paso más cerca del éxito.",
		"Tu profesionalismo deja huella en cada interacción.",
		"La proactividad de hoy evita los problemas de mañana.",
		"Un 'buenos días' sincero puede cambiar el rumbo de un día difícil.",
		"La colaboración hace que los grandes proyectos parezcan sencillos.",
		"Cada minuto bien invertido hoy se multiplica mañana.",
		"La claridad en la comunicación evita malos entendidos.",
		"Aprender algo nuevo cada día te hace mejor profesional.",
		"El respeto mutuo es la base de un gran equipo.",
		"Cada cliente satisfecho es la mejor publicidad que existe.",
		"La perseverancia convierte los obstáculos en logros.",
		"Hoy tienes la oportunidad de hacer algo memorable.",
		"Un ambiente positivo se construye con actitudes positivas.",
		"La responsabilidad de hoy es el reconocimiento de mañana.",
		"Cada 'sí se puede' empieza con una decisión personal.",
		"El buen trato es gratis y su impacto es invaluable.",
		"La curiosidad de aprender más te acerca a la excelencia.",
		"Cada venta es una oportunidad de generar confianza duradera.",
		"Ser amable no cuesta nada y vale mucho.",
		"La gratitud diaria mejora el ambiente de todo el equipo.",
		"Cada día es una página en blanco para escribir un buen resultado.",
		"La energía positiva se contagia — repártela hoy.",
		"El buen ejemplo inspira más que cualquier discurso.",
		"Cada esfuerzo, por pequeño que sea, construye grandes logros.",
		"La confianza se gana con hechos, no con palabras.",
		"Un equipo unido supera cualquier desafío.",
		"Hoy es un buen día para aprender de los errores de ayer.",
		"La paciencia con un cliente difícil siempre da frutos.",
		"Cada detalle cuenta cuando se trata de dar un buen servicio.",
		"La actitud de servicio transforma cualquier trabajo en vocación.",
		"El compromiso con la calidad nunca pasa desapercibido.",
		"Cada meta compartida se logra más rápido en equipo.",
		"La puntualidad es una forma silenciosa de respeto.",
		"Hoy puedes ser la razón por la que alguien sonría.",
		"La resiliencia de hoy forja el carácter de mañana.",
		"Cada cliente merece tu mejor versión, no solo tu atención.",
		"El orden y la organización ahorran tiempo y energía.",
		"La buena comunicación evita el 90% de los problemas.",
		"Cada logro del equipo es motivo de celebración.",
		"Hoy es una nueva oportunidad de dar lo mejor de ti.",
		"La confianza en uno mismo abre puertas inesperadas.",
		"Cada palabra amable puede alegrar el día de otra persona.",
		"El trabajo bien hecho siempre encuentra su reconocimiento.",
		"La flexibilidad ante el cambio es una gran fortaleza.",
		"Cada cliente satisfecho refuerza la confianza en la marca.",
		"El esfuerzo silencioso también construye grandes resultados.",
		"Hoy es un buen momento para agradecer a quien te apoya.",
		"La iniciativa propia abre camino a nuevas oportunidades.",
		"Cada aprendizaje de hoy te prepara para el reto de mañana.",
		"La calidad en el detalle diferencia a los mejores equipos.",
		"Un problema resuelto con calma vale más que uno resuelto con prisa.",
		"Cada venta bien cerrada es el resultado de un buen proceso.",
		"La confianza del cliente se construye con cada interacción honesta.",
		"Hoy puedes marcar la diferencia con solo una buena actitud.",
		"El trabajo en equipo multiplica las capacidades individuales.",
		"Cada nueva idea puede mejorar la forma en que trabajamos.",
		"La constancia vence lo que la intensidad no logra sola.",
		"Un cliente escuchado es un cliente que confía.",
		"Hoy es el momento ideal para dar el siguiente paso.",
		"La calma frente a la presión es una habilidad que se entrena.",
		"Cada acierto de hoy suma experiencia para el futuro.",
		"El buen servicio empieza con una buena disposición.",
		"La transparencia genera confianza duradera.",
		"Cada día que mejoras un poco, te acercas a la excelencia.",
		"El buen ánimo es una decisión, no una casualidad.",
		"Hoy es un gran día para fortalecer una relación con un cliente.",
		"La organización de las tareas facilita alcanzar las metas.",
		"Cada pequeño avance cuenta en el camino al éxito.",
		"La empatía con el equipo fortalece la confianza mutua.",
		"Un buen trato genera clientes leales, no solo ventas.",
		"Hoy puedes convertir un problema en una oportunidad.",
		"La actitud con la que empiezas el día define cómo lo terminas.",
		"Cada esfuerzo consciente construye una mejor versión de ti mismo.",
		"El respeto al tiempo de los demás también es profesionalismo.",
		"La confianza del equipo se construye día a día.",
		"Cada cliente fiel es el resultado de un buen servicio constante.",
		"Hoy es un buen día para escuchar más y hablar menos.",
		"La determinación convierte los sueños en metas alcanzables.",
		"El buen humor en el trabajo hace más ligera cualquier carga.",
		"Cada decisión bien pensada evita muchos problemas después.",
		"La generosidad con el conocimiento hace crecer a todo el equipo.",
		"Hoy tienes la oportunidad de aprender algo que no sabías ayer.",
		"La calidad del servicio se refleja en los detalles más pequeños.",
		"Cada cliente satisfecho recomienda sin que se lo pidas.",
		"El buen liderazgo se demuestra con el ejemplo diario.",
		"Hoy es un buen momento para reconocer el esfuerzo de un compañero.",
		"La paciencia es una herramienta poderosa en la atención al cliente.",
		"Cada tarea cumplida a tiempo genera confianza en el equipo.",
		"El entusiasmo de hoy contagia el ánimo de mañana.",
		"Cada tropiezo es una lección disfrazada de dificultad.",
		"La buena actitud transforma el trabajo rutinario en algo especial.",
		"Hoy puedes ser el motivo por el que el equipo avance más rápido.",
		"La confianza se construye poco a poco, con cada acción correcta.",
		"Cada cliente que regresa confirma que vas por buen camino.",
		"El compromiso silencioso también deja huella.",
		"Hoy es un buen día para dar las gracias sin esperar nada a cambio.",
		"La calidad no es un accidente, es el resultado del esfuerzo diario.",
		"Cada meta lograda merece ser celebrada, aunque sea pequeña.",
		"La disposición a ayudar fortalece cualquier equipo de trabajo.",
		"Hoy puedes sorprender a alguien con un excelente servicio.",
		"La perseverancia es la diferencia entre intentarlo y lograrlo.",
		"Cada buena decisión de hoy facilita el trabajo de mañana.",
		"El respeto y la cortesía nunca pasan de moda.",
		"Hoy es un buen día para ser la mejor versión de ti mismo.",
		"La confianza mutua hace que el trabajo en equipo fluya mejor.",
		"Cada cliente merece sentirse escuchado y valorado.",
		"El esfuerzo constante siempre deja resultados visibles.",
		"Hoy puedes construir una relación de confianza con solo ser honesto.",
		"La buena energía se nota incluso en los días más ocupados.",
		"Cada logro individual fortalece al equipo completo.",
		"La responsabilidad con cada tarea construye una gran reputación.",
		"Hoy es un buen día para simplificar algo que era complicado.",
		"La cortesía en cada llamada o mensaje también es servicio.",
		"Cada aprendizaje compartido hace más fuerte al equipo.",
		"El buen trabajo no necesita anunciarse, se nota solo.",
		"Hoy puedes ser el ejemplo de una gran actitud de servicio.",
		"La confianza del cliente se gana con consistencia, no con promesas.",
		"Cada día trae la oportunidad de hacer las cosas un poco mejor.",
		"El entusiasmo por aprender abre muchas puertas.",
		"Hoy es un buen momento para revisar los detalles con calma.",
		"La generosidad con el tiempo de los demás también cuenta.",
		"Cada cliente atendido con calidez recordará esa experiencia.",
		"La responsabilidad compartida hace más liviana la carga.",
		"Hoy puedes dar un paso más hacia tu mejor versión profesional.",
		"La confianza se refuerza cumpliendo lo que se promete.",
		"Cada pequeño gesto de cortesía construye grandes relaciones.",
		"El buen ánimo del equipo se refleja en la atención al cliente.",
		"Hoy es un buen día para aprender de quienes tienen más experiencia.",
		"La calma y la claridad resuelven más que la prisa.",
		"Cada cliente bien atendido es una inversión en el futuro del negocio.",
		"La actitud de mejora continua nunca pasa de moda.",
		"Hoy puedes fortalecer la confianza de un cliente con solo cumplir tu palabra.",
		"El buen trabajo en equipo convierte metas difíciles en alcanzables.",
		"Cada día es una nueva oportunidad de superarte a ti mismo.",
		"La empatía y el buen servicio siempre van de la mano.",
		"Hoy es un buen momento para celebrar los avances, por pequeños que sean.",
		"La confianza se construye con acciones consistentes, día tras día.",
		"Cada cliente satisfecho es un embajador silencioso de tu trabajo.",
		"Hoy tienes todo lo necesario para hacer un gran trabajo.",
	];

	_get_daily_motivational_message() {
		const list = this._HOME_MOTIVATIONAL_MESSAGES;
		const now = new Date();
		const start = new Date(now.getFullYear(), 0, 0);
		const dayOfYear = Math.floor((now - start) / 86400000);
		return list[dayOfYear % list.length];
	}

	// Pantalla de aterrizaje ("Inicio"): saludo, reloj/fecha en vivo y
	// tarjetas de navegación filtradas por permiso — mismo patrón que
	// _show_home() en facex_screen.js, adaptado a los ef-* tokens y a las
	// vistas internas (_switch_view) de este page.
	_show_home() {
		const fullname = frappe.session.user_fullname || frappe.session.user;
		const company  = this.defaults.company || "";
		this.$body.find("#ef-home-greeting").text(`¡Bienvenido, ${fullname}!`);
		this.$body.find("#ef-home-session").html(
			`Conectado como <strong>${_esc(fullname)}</strong> (${_esc(frappe.session.user)})` +
			(company ? ` — Compañía: <strong>${_esc(company)}</strong>` : "")
		);
		this.$body.find("#ef-home-quote").text(this._get_daily_motivational_message());

		// Logo real de la compañía activa (BFEL Establecimientos.logo /
		// Company.company_logo, resuelto por get_defaults) + logo de CHAPPSA —
		// mismo dato y mismo asset estático que usa el pie de página de
		// facex_screen.js, aquí juntos en el footer en vez de repartidos entre
		// encabezado y esquina flotante.
		const establishments = this.defaults.establishments || [];
		const currentEst = establishments.find((e) => String(e.establecimiento_id) === String(this.doc.bfel_establecimiento)) || establishments[0];
		const companyLogoUrl = currentEst && currentEst.logo ? currentEst.logo : "";
		const currentYear = new Date().getFullYear();
		this.$body.find("#ef-home-footer").html(`
			<div class="ef-home-footer-brand">
				${companyLogoUrl
					? `<img class="ef-home-footer-logo" src="${_esc(companyLogoUrl)}" alt="${_esc(company)}" onerror="this.style.display='none'" />`
					: `<span class="ef-home-footer-logo-fallback">${_esc(company)}</span>`}
			</div>
			<div class="ef-home-footer-sep"></div>
			<div class="ef-home-footer-poweredby">
				<img src="/assets/facex_multi/images/chappsa-logo.png" alt="CHAPPSA" onerror="this.style.display='none'" />
				<span>© ${currentYear} CHAPPSA</span>
			</div>
		`);

		const tick = () => {
			const now = new Date();
			let dateStr = now.toLocaleDateString("es-GT", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
			dateStr = dateStr.charAt(0).toUpperCase() + dateStr.slice(1);
			const timeStr = now.toLocaleTimeString("es-GT", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
			this.$body.find("#ef-home-date").text(dateStr);
			this.$body.find("#ef-home-time").text(timeStr);
		};
		tick();
		clearInterval(this._homeClockTimer);
		this._homeClockTimer = setInterval(() => {
			if (this._current_view !== "home") { clearInterval(this._homeClockTimer); this._homeClockTimer = null; return; }
			tick();
		}, 1000);

		const p = this.perms || {};
		const icon = (paths) => `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;

		const cards = [
			p.puede_ver_tablero && {
				label: "Tablero",
				desc: "KPIs de ventas, facturas recientes y productos más vendidos.",
				icon: icon(`<rect x="3" y="3" width="7" height="9"/><rect x="14" y="3" width="7" height="5"/><rect x="14" y="12" width="7" height="9"/><rect x="3" y="16" width="7" height="5"/>`),
				action: () => this._switch_view("dashboard"),
			},
			p.puede_facturar && {
				label: "Facturar Rápida",
				desc: "Crear y validar facturas con certificación FEL.",
				icon: icon(`<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>`),
				action: () => {
					if (!this.doc.name || this.doc.name === "new") this._action_new();
					else this._switch_view("billing");
				},
			},
			// Mismo permiso que el botón «Cotizaciones» del panel de Reportes
			// (_report_perm_map); el servidor lo vuelve a exigir.
			p.reporte_cotizaciones && {
				label: "Cotizaciones",
				desc: "Cotizaciones y pre-facturas en borrador pendientes de validar.",
				icon: icon(`<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>`),
				action: () => {
					this._active_report = "quotations_report";
					this._set_quotations_default_dates("quotations_report");
					this._switch_view("reports");
				},
			},
			this._any_report_access() && {
				label: "Reportes",
				desc: "Ventas, cobros, cotizaciones y estados de cuenta.",
				icon: icon(`<line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/><path d="M3 20h18"/>`),
				action: () => this._switch_view("reports"),
			},
			this._has_cierre_access() && {
				label: "Cierre Diario",
				desc: "Cierre de ventas del día, cuadre de cobros y egresos.",
				icon: icon(`<rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><polyline points="9 16 11 18 15 14"/>`),
				badge_id: "ef-home-cierre-badge",
				action: () => { window.location.href = "/app/facex-cierre"; },
			},
			p.comisionador && {
				label: "Comisionador",
				desc: "Comisiones de vendedores sobre cobros y ventas del período.",
				icon: icon(`<line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>`),
				action: () => { window.location.href = "/app/facex-comisiones"; },
			},
			p.analitica && {
				label: "Analítica",
				desc: "Clientes que recompran o dejaron de comprar, horarios, productos, crédito y tickets.",
				icon: icon(`<path d="M3 3v18h18"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>`),
				action: () => { window.location.href = "/app/facex-analitica"; },
			},
			p.live_acceso && {
				label: "Ventas por Live",
				desc: "Pedidos «mío» del live por WhatsApp, cotizaciones y facturación en lote.",
				icon: icon(`<circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49"/><path d="M7.76 16.24a6 6 0 0 1 0-8.49"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M4.93 19.07a10 10 0 0 1 0-14.14"/>`),
				action: () => { window.location.href = "/app/facex-live"; },
			},
			p.pagina_web_acceso && {
				label: "Pedidos en línea",
				desc: `Pedidos de la página web${(this.company_config || {}).pagina_web_dominio ? " " + frappe.utils.escape_html(this.company_config.pagina_web_dominio) : ""}: llegan como cotización.`,
				icon: icon(`<circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>`),
				action: () => { window.location.href = "/app/facex-pedidos-web"; },
			},
			p.puede_ver_menu_inventario && {
				label: "Inventario",
				desc: "Entradas, salidas y transferencias de stock.",
				icon: icon(`<path d="M21 8V21H3V8"/><path d="M1 3h22v5H1z"/><line x1="10" y1="12" x2="14" y2="12"/>`),
				action: () => { window.location.href = "/app/facex-inventario"; },
			},
			p.puede_compras && {
				label: "Compras",
				desc: "Ciclo de compra: facturas de proveedores, inventario y cuentas por pagar.",
				icon: icon(`<path d="M6 2L3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 0 1-8 0"/>`),
				action: () => this._switch_view("purchase"),
			},
			this._has_transporte_access() && {
				label: "Transporte",
				desc: "Guías, transportistas y liquidaciones de envío.",
				icon: icon(`<rect x="1" y="3" width="15" height="13"/><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/>`),
				action: () => this._switch_view("transporte"),
			},
			p.puede_ver_pos && {
				label: "POS",
				desc: "Punto de venta rápido tipo caja.",
				icon: icon(`<rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/><line x1="6" y1="14" x2="10" y2="14"/>`),
				action: () => { window.location.href = "/app/facex-screen"; },
			},
			{
				label: "Mantenimiento",
				desc: "Clientes, productos, proveedores y precios.",
				icon: icon(`<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/><circle cx="12" cy="12" r="3"/>`),
				action: () => this._switch_view("maintenance"),
			},
		].filter(Boolean);

		const $cards = this.$body.find("#ef-home-cards");
		$cards.html(cards.map((c, i) => `
			<button class="ef-home-card" data-idx="${i}">
				<div class="ef-home-card-icon">${c.icon}</div>
				<div class="ef-home-card-label">${_esc(c.label)}${c.badge_id ? ` <span class="ef-cierre-badge" id="${c.badge_id}" style="display:none;"></span>` : ""}</div>
				<div class="ef-home-card-desc">${_esc(c.desc)}</div>
			</button>
		`).join(""));
		$cards.find(".ef-home-card").off("click").on("click", (e) => {
			const card = cards[$(e.currentTarget).data("idx")];
			if (card) card.action();
		});
		this._refresh_cierre_pending();
		this._load_home_kpis();
	}

	// KPIs de Inicio. El servidor manda sólo los que el usuario puede ver, así
	// que aquí no hay ninguna decisión de permisos: se dibuja lo que llegue.
	_load_home_kpis() {
		frappe.call({
			method: "facex_multi.api.home.get_home_kpis",
			args: { company: this.defaults.company || "" },
			callback: (r) => {
				const kpis = (r.message || {}).kpis || [];
				const $row = this.$body.find("#ef-home-kpis");
				if (!kpis.length) { $row.hide(); return; }

				$row.html(kpis.map((k, i) => `
					<div class="ef-home-kpi ef-home-kpi-${_esc(k.tone)}${k.report ? " ef-home-kpi-clickable" : ""}"
						data-idx="${i}"${k.report ? ` title="Ver el informe completo"` : ""}>
						<div class="ef-home-kpi-label">${_esc(k.label)}</div>
						<div class="ef-home-kpi-value">${k.format === "currency" ? _fmtCurrency(k.value, _FX_BASE) : _esc(String(k.value))}</div>
						<div class="ef-home-kpi-sub">${_esc(k.sub)}</div>
					</div>
				`).join("")).show();

				$row.find(".ef-home-kpi-clickable").off("click").on("click", (e) => {
					const kpi = kpis[$(e.currentTarget).data("idx")];
					if (!kpi || !kpi.report) return;
					this._active_report = kpi.report;
					this._set_quotations_default_dates(kpi.report);
					this._switch_view("reports");
				});
			},
		});
	}

	// -----------------------------------------------------------------------
	// Paleta de comandos (Ctrl+M)
	// -----------------------------------------------------------------------
	// Llegar a cualquier pantalla, reporte o factura escribiendo, sin recorrer
	// el menú. No inventa permisos: las pantallas pasan por _can_access_view()
	// y los reportes por el mismo flag que ya los oculta del panel lateral,
	// así que la paleta nunca ofrece algo que el menú esconde.

	_cmdk_commands() {
		const p = this.perms || {};
		const cmds = [];

		["home", "billing", "dashboard", "reports", "purchase", "transporte", "maintenance", "seguridad"]
			.filter((v) => this._can_access_view(v))
			.forEach((v) => cmds.push({
				group: "Pantallas",
				label: this._view_label(v, v),
				run: () => this._switch_view(v),
			}));

		// Pantallas que son otra Page de Frappe: se navega de verdad.
		if (p.puede_ver_pos) {
			cmds.push({ group: "Pantallas", label: "POS", run: () => { window.location.href = "/app/facex-screen"; } });
		}
		if (p.puede_ver_menu_inventario) {
			cmds.push({ group: "Pantallas", label: "Inventario", run: () => { window.location.href = "/app/facex-inventario"; } });
		}
		if (this._has_cierre_access()) {
			cmds.push({ group: "Pantallas", label: "Cierre Diario", run: () => { window.location.href = "/app/facex-cierre"; } });
		}
		if (p.comisionador) {
			cmds.push({ group: "Pantallas", label: "Comisionador", run: () => { window.location.href = "/app/facex-comisiones"; } });
		}
		if (p.analitica) {
			cmds.push({ group: "Pantallas", label: "Analítica", run: () => { window.location.href = "/app/facex-analitica"; } });
		}
		if (p.live_acceso) {
			cmds.push({ group: "Pantallas", label: "Ventas por Live", run: () => { window.location.href = "/app/facex-live"; } });
		}
		if (p.pagina_web_acceso) {
			cmds.push({ group: "Pantallas", label: "Pedidos en línea", run: () => { window.location.href = "/app/facex-pedidos-web"; } });
		}

		// Las etiquetas se leen de los botones del panel de Reportes para no
		// mantenerlas en dos lugares; el permiso lo decide _can_run_report().
		this.$body.find(".ef-report-nav-btn").each((_, el) => {
			const $el = $(el);
			const id = $el.data("report");
			if (!this._can_run_report(id)) return;
			cmds.push({
				group: "Reportes",
				label: ($el.text() || "").trim(),
				run: () => { this._active_report = id; this._set_quotations_default_dates(id); this._switch_view("reports"); },
			});
		});

		if (this._can_access_view("billing")) {
			cmds.push({ group: "Acciones", label: "Nueva factura", hint: "Ctrl+N", run: () => this._action_new() });
		}

		return cmds;
	}

	_setup_cmdk() {
		this.$body.find("#ef-cmdk-backdrop").on("click", () => this._close_cmdk());
		this.$body.find("#ef-cmdk-trigger").on("click", () => this._open_cmdk());

		const $input = this.$body.find("#ef-cmdk-input");
		$input.on("input", () => {
			clearTimeout(this._cmdk_timer);
			// Las facturas se buscan en el servidor; el resto filtra en memoria.
			this._cmdk_timer = setTimeout(() => this._cmdk_search($input.val() || ""), 180);
		});
		$input.on("keydown", (e) => {
			if (e.key === "ArrowDown") { e.preventDefault(); this._cmdk_move(1); }
			else if (e.key === "ArrowUp") { e.preventDefault(); this._cmdk_move(-1); }
			else if (e.key === "Enter") { e.preventDefault(); this._cmdk_run(this._cmdk_index); }
			else if (e.key === "Escape") { e.preventDefault(); this._close_cmdk(); }
		});

		this.$body.find("#ef-cmdk-results").on("click", ".ef-cmdk-item", (e) => {
			this._cmdk_run(Number($(e.currentTarget).data("idx")));
		});
	}

	_open_cmdk() {
		this._cmdk_open = true;
		this.$body.find("#ef-cmdk, #ef-cmdk-backdrop").show();
		const $input = this.$body.find("#ef-cmdk-input");
		$input.val("");
		this._cmdk_search("");
		$input.trigger("focus");
	}

	_close_cmdk() {
		this._cmdk_open = false;
		clearTimeout(this._cmdk_timer);
		this.$body.find("#ef-cmdk, #ef-cmdk-backdrop").hide();
	}

	_cmdk_search(txt) {
		const q = (txt || "").trim().toLowerCase();
		const matches = this._cmdk_commands().filter(
			(c) => !q || c.label.toLowerCase().includes(q)
		);
		this._cmdk_render(matches);

		// Con dos letras ya se puede estar tecleando un número de factura. La
		// búsqueda usa el search_link de Frappe, que respeta las condiciones de
		// permiso registradas para Sales Invoice: la paleta no ve más que el
		// buscador de facturas que ya existía.
		if (q.length < 2) return;
		frappe.call({
			method: "frappe.desk.search.search_link",
			args: { txt: q, doctype: "Sales Invoice", ignore_user_permissions: 0, reference_doctype: "Sales Invoice" },
			callback: (r) => {
				if (!this._cmdk_open) return;
				const current = (this.$body.find("#ef-cmdk-input").val() || "").trim().toLowerCase();
				if (current !== q) return;  // el usuario siguió escribiendo
				const found = (r.message || []).slice(0, 6).map((row) => ({
					group: "Facturas",
					label: row.value,
					hint: row.description || "",
					run: () => { this._switch_view("billing"); this._load_invoice_with_dirty_check(row.value); },
				}));
				this._cmdk_render(matches.concat(found));
			},
		});
	}

	_cmdk_render(items) {
		this._cmdk_items = items;
		this._cmdk_index = items.length ? 0 : -1;
		const $results = this.$body.find("#ef-cmdk-results");
		if (!items.length) {
			$results.html('<div class="ef-cmdk-empty">Sin resultados.</div>');
			return;
		}
		let html = "";
		let group = null;
		items.forEach((it, i) => {
			if (it.group !== group) {
				group = it.group;
				html += `<div class="ef-cmdk-group">${_esc(group)}</div>`;
			}
			html += `
				<div class="ef-cmdk-item${i === 0 ? " ef-cmdk-item-active" : ""}" data-idx="${i}">
					<span class="ef-cmdk-item-label">${_esc(it.label)}</span>
					${it.hint ? `<span class="ef-cmdk-item-hint">${_esc(it.hint)}</span>` : ""}
				</div>`;
		});
		$results.html(html);
	}

	_cmdk_move(delta) {
		if (!this._cmdk_items || !this._cmdk_items.length) return;
		const total = this._cmdk_items.length;
		this._cmdk_index = (this._cmdk_index + delta + total) % total;
		const $items = this.$body.find("#ef-cmdk-results .ef-cmdk-item");
		$items.removeClass("ef-cmdk-item-active");
		const $active = $items.filter(`[data-idx="${this._cmdk_index}"]`).addClass("ef-cmdk-item-active");
		if ($active.length) $active[0].scrollIntoView({ block: "nearest" });
	}

	_cmdk_run(idx) {
		const item = (this._cmdk_items || [])[idx];
		if (!item) return;
		this._close_cmdk();
		item.run();
	}

	// -----------------------------------------------------------------------
	// Vista rápida de factura (panel lateral de Reportes)
	// -----------------------------------------------------------------------
	// Mirar una factura sin abandonar el reporte: el caso frecuente es sólo
	// confirmar un monto o un pago, no editarla. Quien sí quiera abrirla tiene
	// el botón del pie. El alcance lo valida el servidor, no este panel.

	_setup_invoice_peek() {
		this.$body.on("click", ".ef-peek-btn", (e) => {
			e.preventDefault();
			e.stopPropagation();
			this._open_invoice_peek($(e.currentTarget).data("peek"));
		});
		this.$body.find("#ef-peek-close, #ef-peek-backdrop").on("click", () => this._close_invoice_peek());
		this.$body.find("#ef-peek-open").on("click", () => {
			const name = this._peek_invoice;
			if (!name) return;
			this._close_invoice_peek();
			this._switch_view("billing");
			this._load_invoice_with_dirty_check(name);
		});
		$(document).on("keydown.efPeek", (e) => {
			if (e.key === "Escape" && this._peek_invoice) this._close_invoice_peek();
		});
	}

	_close_invoice_peek() {
		this._peek_invoice = null;
		this.$body.find("#ef-peek, #ef-peek-backdrop").hide();
	}

	_open_invoice_peek(name) {
		if (!name) return;
		this._peek_invoice = name;
		this.$body.find("#ef-peek-title").text(name);
		this.$body.find("#ef-peek-sub").text("Cargando…");
		this.$body.find("#ef-peek-body").html('<div class="ef-peek-muted">Cargando…</div>');
		this.$body.find("#ef-peek, #ef-peek-backdrop").show();
		this.$body.find("#ef-peek-open").toggle(this._can_access_view("billing"));

		frappe.call({
			method: "facex_multi.api.reports.get_invoice_peek",
			args: { name: name, company: this.defaults.company || "" },
			callback: (r) => {
				// Si mientras llegaba la respuesta se abrió otra factura (o se
				// cerró el panel), esta ya no corresponde.
				if (!r.message || this._peek_invoice !== name) return;
				this._render_invoice_peek(r.message);
			},
			error: () => this._close_invoice_peek(),
		});
	}

	_peek_status_label(inv) {
		if (Number(inv.anulado) === 1 || Number(inv.docstatus) === 2) return "Anulada";
		if (Number(inv.docstatus) === 0) return "Borrador / cotización";
		return inv.bfel_uuid ? "Validada y certificada" : "Validada";
	}

	_render_invoice_peek(data) {
		const inv = data.invoice || {};
		const money = (n) => _fmtCurrency(n, inv.currency || "GTQ");
		const date = (d) => (d ? frappe.datetime.str_to_user(d) : "—");
		// label se escapa; label_html es marcado ya armado (y escapado) por quien llama.
		const row = (label, value, cls = "", label_html = null) =>
			`<div class="ef-peek-row ${cls}"><span class="ef-peek-row-label">${label_html !== null ? label_html : _esc(label)}</span><span class="ef-peek-row-value">${value}</span></div>`;

		this.$body.find("#ef-peek-sub").text(
			`${inv.customer_name || inv.customer || "—"} · ${date(inv.posting_date)} · ${this._peek_status_label(inv)}`
		);

		const fel = inv.bfel_uuid
			? row("UUID", `<span style="font-family:monospace; font-size:11px;">${_esc(inv.bfel_uuid)}</span>`) +
			  row("Documento", _esc([inv.bfel_docto_serie, inv.bfel_docto_no].filter(Boolean).join("-") || "—"))
			: row("Estado FEL", _esc(inv.bfel_status || "—"));

		const payments = data.can_see_payments
			? ((data.payments || []).length
				? data.payments.map((p) =>
					row(
						`${date(p.payment_date)} · ${p.payment_method || "—"}${p.reference ? " · " + p.reference : ""}`,
						money(p.amount)
					)
				).join("")
				: '<div class="ef-peek-muted">Sin pagos registrados.</div>')
			: '<div class="ef-peek-muted">No tiene permiso para ver el detalle de pagos.</div>';

		const items = (data.items || []);
		const shown = items.slice(0, 8);
		const items_html = shown.length
			? shown.map((it) =>
				row("", money(it.amount), "",
					`${_esc(it.qty)}${this.company_config.mostrar_uom && it.uom ? ` <b>${_esc(it.uom)}</b>` : ""} × ${_esc(it.item_name || it.item_code || "")}`)
			).join("") + (items.length > shown.length
				? `<div class="ef-peek-muted">y ${items.length - shown.length} línea(s) más…</div>`
				: "")
			: '<div class="ef-peek-muted">Sin líneas.</div>';

		this.$body.find("#ef-peek-body").html(`
			<div class="ef-peek-block">
				<div class="ef-peek-block-title">Documento</div>
				${row("Cliente", _esc(inv.customer_name || inv.customer || "—"))}
				${row("NIT", _esc(inv.bfel_nit || "—"))}
				${row("Establecimiento", _esc(inv.bfel_establecimiento || "—"))}
				${row("Vence", date(inv.due_date))}
				${row("Creada por", _esc(data.owner_name || "—"))}
			</div>
			<div class="ef-peek-block">
				<div class="ef-peek-block-title">Facturación FEL</div>
				${fel}
			</div>
			<div class="ef-peek-block">
				<div class="ef-peek-block-title">Montos</div>
				${row("Subtotal", money(inv.total))}
				${Number(inv.discount_amount) ? row("Descuento", money(inv.discount_amount)) : ""}
				${row("Impuestos", money(inv.total_taxes_and_charges))}
				${row("Total", money(inv.grand_total), "ef-peek-row-strong")}
				${row("Pagado", money(data.total_paid))}
				${row("Saldo", money(data.outstanding))}
			</div>
			<div class="ef-peek-block">
				<div class="ef-peek-block-title">Pagos</div>
				${payments}
			</div>
			<div class="ef-peek-block">
				<div class="ef-peek-block-title">Detalle (${data.item_count})</div>
				${items_html}
			</div>
		`);
	}

	// Cierre Diario: puede_crear_cierres (cierra sus propias ventas) o Gerencia
	// (rol_clasificacion: ve/reabre los cierres de todos).
	_has_cierre_access() {
		const p = this.perms || {};
		return !!(p.cierre_diario_instalado && (p.puede_crear_cierres || p.es_gerencia));
	}

	// Alerta de días con ventas sin cerrar: badge en la tarjeta de Inicio y en
	// el ítem del menú, más un aviso (una vez por sesión de pestaña).
	_refresh_cierre_pending() {
		if (!this._has_cierre_access()) return;
		// Control de cierre: días ya cerrados (aviso al elegir fecha) y, si la
		// compañía lo exige, bloqueo de facturas nuevas con cierres vencidos.
		frappe.call({
			method: "facex_multi.api.cierre.get_work_gate",
			callback: (r) => {
				const g = this._work_gate = r.message || {};
				if (!(g.pendientes || []).length) return;
				const dias = g.pendientes.map((x) => frappe.datetime.str_to_user(x.fecha)).join(", ");
				const bloquea = !!g.bloquea;
				if (bloquea) {
					frappe.msgprint({
						title: "Cierre Diario pendiente",
						indicator: "red",
						message: `Tiene ventas sin cerrar de: <b>${dias}</b>.<br>No podrá crear facturas nuevas hasta realizar su Cierre Diario.<br><br><a class="btn btn-primary btn-sm" href="/app/facex-cierre">Ir a Cierre Diario</a>`,
					});
				} else if (!window.__facex_gate_warned) {
					window.__facex_gate_warned = true;
					frappe.show_alert({ message: `<b>Cierre pendiente:</b> ${dias}. <a href="/app/facex-cierre">Cerrar ahora</a>`, indicator: "orange" }, 10);
				}
			},
		});
		frappe.call({
			method: "facex_multi.api.cierre.get_pending_closures",
			callback: (r) => {
				const pend = r.message || [];
				const $badges = this.$body.find("#ef-home-cierre-badge, #ef-menu-cierre-badge");
				if (!pend.length) { $badges.hide(); return; }
				$badges.text(pend.length).attr("title", `${pend.length} día(s) pendiente(s) de cierre`).show();
				if (!window.__facex_cierre_alerted) {
					window.__facex_cierre_alerted = true;
					frappe.show_alert({
						message: `<b>Cierres pendientes:</b> ${pend.length} día(s) con ventas sin cerrar. <a href="/app/facex-cierre">Ir a Cierre Diario</a>`,
						indicator: "orange",
					}, 10);
				}
			},
		});
	}

	_setup_dashboard_controls() {
		// Default dates
		const today = frappe.datetime.get_today();
		const start_of_month = frappe.datetime.month_start();
		this.$body.find("#ef-dash-start-date").val(start_of_month);
		this.$body.find("#ef-dash-end-date").val(today);

		// Customer search control
		const $container = this.$body.find("#ef-dash-customer-ctrl");
		if ($container.length && !this.dashboard_customer_ctrl) {
			const get_query_fn = () => {
				const comp = this.doc.company || this.defaults.company || "";
				return {
					or_filters: [
						["bfel_company", "=", comp],
						["bfel_company_null", "=", 0],
					],
				};
			};
			const ctrl = frappe.ui.form.make_control({
				parent: $container[0],
				df: {
					only_select: 1,
					label: "Cliente",
					fieldtype: "Link",
					fieldname: "dashboard_customer",
					options: "Customer",
					reqd: 0,
					only_input: 1,
					get_query: get_query_fn
				},
				render_input: true,
				only_input: false,
			});
			ctrl.get_query = get_query_fn;
			ctrl.refresh();
			this.dashboard_customer_ctrl = ctrl;

			// Handle change
			const _onCustomerChange = () => {
				setTimeout(() => {
					const customer = ctrl.get_value() || "";
					if (customer) {
						this._load_dashboard_data();
					} else {
						this.$body.find("#ef-dash-customer-stats-card").hide();
						this._load_dashboard_data();
					}
				}, 50);
			};
			if (ctrl && ctrl.$input) {
				ctrl.$input.on("change blur awesomplete-selectcomplete", _onCustomerChange);
			}
			ctrl.df.change = _onCustomerChange;
		}

		// Apply and Clear buttons
		this.$body.find("#ef-dash-btn-apply").off("click").on("click", () => {
			this._load_dashboard_data();
		});

		this.$body.find("#ef-dash-btn-clear").off("click").on("click", () => {
			this.$body.find("#ef-dash-start-date").val(start_of_month);
			this.$body.find("#ef-dash-end-date").val(today);
			if (this.dashboard_customer_ctrl) {
				this.dashboard_customer_ctrl.set_value("");
			}
			this.$body.find("#ef-dash-customer-stats-card").hide();
			this._load_dashboard_data();
		});

		this.$body.find("#ef-dash-btn-billing").off("click").on("click", () => {
			this._action_new();
		});

		// Bind the click on customer stat detail button
		this.$body.find("#ef-dash-btn-customer-analysis").off("click").on("click", () => {
			if (this.dashboard_customer_ctrl) {
				const cust = this.dashboard_customer_ctrl.get_value();
				if (cust) {
					this._show_customer_analytics_dialog(cust);
				}
			}
		});
	}

	_load_dashboard_data() {
		const start_date = this.$body.find("#ef-dash-start-date").val();
		const end_date = this.$body.find("#ef-dash-end-date").val();
		const customer = this.dashboard_customer_ctrl ? this.dashboard_customer_ctrl.get_value() : "";

		frappe.call({
			method: "facex_multi.api.invoice.get_dashboard_stats",
			args: {
				start_date: start_date,
				end_date: end_date,
				customer: customer,
				company: this.doc.company || this.defaults.company || ""
			},
			freeze: true,
			freeze_message: "Actualizando tablero...",
			callback: (r) => {
				if (!r.exc && r.message) {
					const data = r.message;
					
					// KPIs — las ventas son NETAS: el recargo por entrega y el flete en
					// modo pasarela los paga el cliente por el servicio de entrega y el
					// transportista los descuenta en su liquidación, así que no son
					// ingreso de la empresa. Se rotulan aparte para que el usuario vea
					// de dónde sale la diferencia contra lo que cobró.
					const _cargos_sub = (count, pasarela) => {
						const txt = `${count} facturas`;
						return pasarela > 0.009
							? `${txt} · + ${format_currency(pasarela, _FX_BASE)} cargos de terceros`
							: txt;
					};
					this.$body.find("#ef-kpi-today-total").text(format_currency(data.today_total, _FX_BASE));
					this.$body.find("#ef-kpi-today-count").text(_cargos_sub(data.today_count, data.today_pasarela));
					this.$body.find("#ef-kpi-month-total").text(format_currency(data.month_total, _FX_BASE));
					this.$body.find("#ef-kpi-month-count").text(_cargos_sub(data.month_count, data.month_pasarela));
					this.$body.find("#ef-kpi-draft-total").text(format_currency(data.draft_total, _FX_BASE));
					this.$body.find("#ef-kpi-draft-count").text(`${data.draft_count} facturas`);
					this.$body.find("#ef-kpi-fel-processed").text(data.fel_processed);
					this.$body.find("#ef-kpi-fel-pending").text(`${data.fel_pending} pendientes`);

					// Customer specific card
					if (customer && data.customer_stats && data.customer_stats.invoice_count !== undefined) {
						const stats = data.customer_stats;
						this.$body.find("#ef-dash-cust-sales").text(format_currency(stats.total_sales, _FX_BASE));
						this.$body.find("#ef-dash-cust-invoices").text(stats.invoice_count);
						this.$body.find("#ef-dash-cust-credit").text(format_currency(stats.credit_limit, _FX_BASE));
						this.$body.find("#ef-dash-cust-outstanding").text(format_currency(stats.outstanding_balance, _FX_BASE));
						this.$body.find("#ef-dash-customer-stats-card").show();
					} else {
						this.$body.find("#ef-dash-customer-stats-card").hide();
					}

					// Ventas Recientes Table
					const $tbody = this.$body.find("#ef-dash-invoice-tbody");
					$tbody.empty();
					if (data.invoices && data.invoices.length > 0) {
						data.invoices.forEach((inv) => {
							let bfel_badge = "";
							const status = inv.bfel_status || "";
							if (inv.docstatus === 2 || inv.bfel_documento_anulado === 1) {
								bfel_badge = `<span class="ef-badge ef-badge-cancelled" style="background:#fee2e2; color:#991b1b; font-weight: bold;">Anulado Fel</span>`;
							} else if (inv.docstatus === 1 && status === "00 No enviar") {
								bfel_badge = `<span class="ef-badge ef-badge-draft" style="background:#e2e8f0; color:#64748b; font-weight: bold;">Recibo</span>`;
							} else if (inv.docstatus === 1 && !inv.bfel_uuid) {
								bfel_badge = `<span class="ef-badge ef-badge-warning" style="background:#ffeaa7; color:#d63031; font-weight: bold;">X CERTIFICAR</span>`;
							} else if (status.includes("Procesada")) {
								bfel_badge = `<span class="ef-badge ef-badge-active" style="background:#d8f3dc; color:#2dc653;">Certificada</span>`;
							} else if (status.includes("Enviar")) {
								bfel_badge = `<span class="ef-badge ef-badge-new" style="background:#ffe3e0; color:#e63946;">Pendiente</span>`;
							} else {
								bfel_badge = `<span class="ef-badge ef-badge-draft" style="background:#e2e8f0; color:#64748b;">No Enviar</span>`;
							}

							const row_html = `
								<tr class="ef-tr-interactive" data-name="${_esc(inv.name)}" data-customer="${_esc(inv.customer)}">
									<td class="ef-td"><a class="ef-inv-link" href="#" style="color:var(--ef-primary); font-weight:700; text-decoration:underline;">${inv.name}</a></td>
									<td class="ef-td"><a class="ef-cust-link" href="#" style="color:var(--ef-primary); font-weight:500; text-decoration:underline;">${_esc(inv.customer_name || inv.customer)}</a></td>
									<td class="ef-td">${inv.posting_date}</td>
									<td class="ef-td ef-td-num" style="font-family:monospace; font-weight:700;">${format_currency(inv.grand_total, _FX_BASE)}${_fxOrig(inv)}</td>
									<td class="ef-td">${bfel_badge}</td>
									<td class="ef-td" style="text-align:right;">
										<button class="ef-btn ef-btn-sm ef-btn-secondary ef-dash-view-inv" data-name="${inv.name}" style="padding:2px 8px; font-size:10px;">Ver</button>
									</td>
								</tr>
							`;
							$tbody.append(row_html);
						});

						// Bind click on customer name to show analytics dialog
						$tbody.off("click", ".ef-cust-link").on("click", ".ef-cust-link", (e) => {
							e.preventDefault();
							e.stopPropagation();
							const customer = $(e.currentTarget).closest("tr").attr("data-customer");
							if (customer) {
								this._show_customer_analytics_dialog(customer);
							}
						});

						// Bind click on invoice name or view button to load invoice in biller
						$tbody.off("click", ".ef-inv-link, .ef-dash-view-inv").on("click", ".ef-inv-link, .ef-dash-view-inv", (e) => {
							e.preventDefault();
							e.stopPropagation();
							const name = $(e.currentTarget).closest("tr").attr("data-name");
							if (name) {
								this.load_invoice(name);
							}
						});
					} else {
						$tbody.append(`<tr><td colspan="6" style="text-align:center; padding:30px; color:var(--ef-text-muted);">No se encontraron facturas en este rango.</td></tr>`);
					}

					// Top Products
					const $products_wrap = this.$body.find("#ef-dash-top-products");
					$products_wrap.empty();
					if (data.items_summary && data.items_summary.length > 0) {
						const max_amount = Math.max(...data.items_summary.map(i => i.amount)) || 1;
						data.items_summary.slice(0, 15).forEach((item) => {
							const percent = Math.min(100, Math.max(8, (item.amount / max_amount) * 100));
							const item_html = `
								<div class="ef-item-progress" style="display:flex; flex-direction:column; gap:4px;">
									<div style="display:flex; justify-content:space-between; font-size:11px;">
										<span style="font-weight:600; color:var(--ef-text); max-width:200px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;" title="${_esc(item.item_name)}">${_esc(item.item_name)}</span>
										<span style="font-family:monospace; font-weight:700; color:var(--ef-primary);">${format_currency(item.amount, _FX_BASE)}</span>
									</div>
									<div style="background:#e2e8f0; height:6px; border-radius:3px; overflow:hidden; width:100%;">
										<div style="background:linear-gradient(90deg, #4361ee, #4cc9f0); width:${percent}%; height:100%; border-radius:3px;"></div>
									</div>
									<div style="font-size:9px; color:var(--ef-text-muted); text-align:right; margin-top:-2px;">${item.qty} uds.</div>
								</div>
							`;
							$products_wrap.append(item_html);
						});
					} else {
						$products_wrap.append(`<div style="text-align:center; padding:20px; color:var(--ef-text-muted); font-size:11px;">Sin datos de productos.</div>`);
					}
				}
			}
		});
	}

	// -----------------------------------------------------------------------
	// Styles (inline — no build step needed)
	// -----------------------------------------------------------------------

	_inject_styles() {
		if (document.getElementById("ef-styles")) return;
		const css = `
/* ── FacEx Styles ────────────────────────────────────────────────── */
:root {
  --ef-primary: #4361ee;
  --ef-primary-dark: #3a0ca3;
  --ef-success: #2dc653;
  --ef-warning: #f8961e;
  --ef-danger: #e63946;
  --ef-info: #4cc9f0;
  --ef-bg: #f8f9fb;
  --ef-card: #ffffff;
  --ef-border: #e2e8f0;
  --ef-text: #1e293b;
  --ef-text-muted: #64748b;
  --ef-radius: 8px;
  --ef-shadow: 0 1px 3px rgba(0,0,0,.08), 0 1px 2px rgba(0,0,0,.06);
  --ef-shadow-lg: 0 10px 25px rgba(0,0,0,.12);
  --ef-font: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}

/* Inicio (landing) */
#ef-home-view { flex: 1; display: flex; align-items: center; justify-content: center; min-height: calc(100vh - 48px); padding: 24px; }
.ef-home-wrap { width: 100%; max-width: 1000px; }
.ef-home-welcome { text-align: center; margin-bottom: 30px; }
.ef-home-greeting { font-size: 26px; font-weight: 800; color: var(--ef-text); letter-spacing: -.3px; }
.ef-home-datetime { margin-top: 8px; font-size: 15px; color: var(--ef-text-muted); font-weight: 600; text-transform: capitalize; }
.ef-home-time-sep { margin: 0 6px; }
.ef-home-session { margin-top: 6px; font-size: 12px; color: var(--ef-text-muted); }
.ef-home-quote {
  max-width: 640px; margin: 0 auto 28px; padding: 14px 20px; text-align: center; font-size: 14px; font-style: italic;
  color: var(--ef-primary); background: #eef2ff; border: 1px solid #c7d2fe; border-radius: var(--ef-radius);
  animation: ef-home-quote-fade .5s ease;
}
@keyframes ef-home-quote-fade { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: translateY(0); } }
.ef-home-kpis {
  display: flex; flex-wrap: wrap; justify-content: center;
  gap: 10px; margin: 0 0 22px;
}
.ef-home-kpi {
  min-width: 168px; text-align: left;
  padding: 11px 16px; border-radius: 12px;
  border: 1px solid var(--ef-border); background: var(--ef-card);
  box-shadow: var(--ef-shadow);
}
.ef-home-kpi-clickable { cursor: pointer; }
.ef-home-kpi-clickable:hover { border-color: var(--ef-primary); }
.ef-home-kpi-label {
  font-size: 10.5px; font-weight: 700; text-transform: uppercase;
  letter-spacing: .4px; color: var(--ef-text-muted);
}
.ef-home-kpi-value { font-size: 21px; font-weight: 800; line-height: 1.25; }
.ef-home-kpi-sub { font-size: 11px; color: var(--ef-text-muted); }
.ef-home-kpi-primary .ef-home-kpi-value { color: var(--ef-primary); }
.ef-home-kpi-warning .ef-home-kpi-value { color: #c2410c; }
.ef-home-kpi-danger  .ef-home-kpi-value { color: #b91c1c; }
.ef-home-kpi-success .ef-home-kpi-value { color: #15803d; }

.ef-home-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 18px; }
.ef-home-card {
  display: flex; flex-direction: column; align-items: flex-start; gap: 10px; text-align: left;
  padding: 24px 20px; border: 1px solid var(--ef-border); border-radius: var(--ef-radius); background: var(--ef-card);
  cursor: pointer; transition: border-color .15s, box-shadow .15s, transform .15s; box-shadow: var(--ef-shadow);
  font-family: var(--ef-font);
}
.ef-home-card:hover { border-color: var(--ef-primary); box-shadow: var(--ef-shadow-lg); transform: translateY(-2px); }
.ef-home-card-icon { color: var(--ef-primary); }
.ef-home-card-label { font-weight: 800; font-size: 16px; color: var(--ef-text); }
.ef-home-card-desc { font-size: 12.5px; color: var(--ef-text-muted); line-height: 1.4; }
.ef-cierre-badge { display: inline-block; min-width: 18px; padding: 1px 6px; border-radius: 10px; background: #e03e2d; color: #fff; font-size: 11px; font-weight: 700; text-align: center; vertical-align: middle; margin-left: 4px; }

.ef-home-footer {
  margin-top: 30px; padding-top: 18px; border-top: 1px solid var(--ef-border);
  display: flex; align-items: center; justify-content: center; gap: 16px; flex-wrap: wrap;
}
.ef-home-footer-brand { display: flex; align-items: center; }
.ef-home-footer-logo { max-height: 40px; width: auto; }
.ef-home-footer-logo-fallback { font-size: 15px; font-weight: 800; color: var(--ef-primary); letter-spacing: -.2px; }
.ef-home-footer-sep { width: 1px; height: 24px; background: var(--ef-border); }
.ef-home-footer-poweredby { display: flex; align-items: center; gap: 8px; }
.ef-home-footer-poweredby img { height: 20px; width: auto; }
.ef-home-footer-poweredby span { font-size: 11px; color: var(--ef-text-muted); font-weight: 600; white-space: nowrap; }

/* Fullscreen Focus Mode */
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

body.facex-fullscreen-mode .ef-main-layout {
  margin-top: 0 !important;
}

.ef-wrapper {
  font-family: var(--ef-font);
  background: var(--ef-bg);
  min-height: 100vh;
  color: var(--ef-text);
  font-size: 13px;
}

/* Header */
.ef-header {
  background: var(--ef-card);
  border-bottom: 1px solid var(--ef-border);
  padding: 16px 20px 12px;
  position: sticky;
  top: 0;
  z-index: 100;
  box-shadow: var(--ef-shadow);
}
.ef-header-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}
.ef-doc-info { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
.ef-doc-name { font-size: 15px; font-weight: 600; color: var(--ef-primary); }

/* Invoice search bar */
.ef-invoice-search { flex: 1; max-width: 360px; min-width: 0; }
.ef-search-wrapper { position: relative; }
.ef-search-icon {
  position: absolute;
  left: 8px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--ef-text-muted);
  pointer-events: none;
}
.ef-search-input {
  width: 100%;
  padding: 7px 10px 7px 30px;
  border: 1px solid var(--ef-border);
  border-radius: 6px;
  font-size: 13px;
  color: var(--ef-text);
  background: #f8f9fb;
  box-sizing: border-box;
  font-family: var(--ef-font);
  transition: border-color .15s, background .15s;
}
.ef-search-input:focus {
  outline: none;
  border-color: var(--ef-primary);
  background: #fff;
  box-shadow: 0 0 0 3px rgba(67,97,238,.12);
}
.ef-search-input::placeholder { color: var(--ef-text-muted); font-style: italic; }

/* Brand wrapper + collapse button */
.ef-header-collapsed .ef-btn-collapse svg { transform: rotate(180deg); }
.ef-header-collapsed .ef-hrow, .ef-header-collapsed .ef-sections { display: none !important; }
.ef-header-collapsed { padding-bottom: 10px !important; }
.ef-header-brand { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }

/* Total en la tira de identidad: visible siempre, sin bajar hasta el footer */
.ef-header-total { display: flex; flex-direction: column; align-items: flex-end; gap: 0; flex-shrink: 0; }
.ef-header-total-label { font-size: 9.5px; font-weight: 700; letter-spacing: .4px; text-transform: uppercase; color: var(--ef-text-muted); }
.ef-header-total-value { font-size: 17px; font-weight: 800; font-variant-numeric: tabular-nums; color: var(--ef-primary-dark); }

.ef-header-title {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 1px;
}

.ef-btn-collapse {
  background: none;
  border: 1px solid var(--ef-border);
  border-radius: 6px;
  padding: 5px 7px;
  cursor: pointer;
  color: var(--ef-text-muted);
  display: flex;
  align-items: center;
  transition: all .15s;
  flex-shrink: 0;
}
.ef-btn-collapse:hover { background: #f1f5f9; color: var(--ef-text); border-color: #cbd5e1; }
.ef-btn-collapse svg { transition: transform .25s; }
.ef-header-collapsed .ef-btn-collapse svg { transform: rotate(180deg); }

/* Collapsed state: oculta filas de campos, mantiene top (búsqueda + badge) */
.ef-header-collapsed .ef-hrow { display: none !important; }
.ef-header-collapsed { padding-bottom: 10px !important; }
.ef-title-main {
  font-size: 20px;
  font-weight: 800;
  color: #153375;
  letter-spacing: -0.5px;
  display: flex;
  align-items: center;
  gap: 5px;
}
.ef-bolt { flex-shrink: 0; }
.ef-header-subtitle {
  font-size: 10px;
  font-weight: 600;
  color: #153375;
  letter-spacing: .8px;
  text-transform: uppercase;
  opacity: .7;
}

/* Badge */
.ef-badge {
  display: inline-block;
  padding: 2px 10px;
  border-radius: 20px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: .5px;
  text-transform: uppercase;
}
.ef-badge-new      { background: #e2e8f0; color: #475569; }
.ef-badge-draft    { background: #dbeafe; color: #1d4ed8; }
.ef-badge-submitted{ background: #dcfce7; color: #166534; }
.ef-badge-certified{ background: #fef3c7; color: #92400e; }
.ef-badge-cancelled{ background: #fee2e2; color: #991b1b; }

/* Compact header rows */
.ef-hrow {
  display: grid;
  gap: 6px 14px;
  align-items: end;
  margin-bottom: 8px;
}
.ef-hrow:last-child { margin-bottom: 0; }

/* Tarjetas colapsables Cliente / Documento / Facturación FEL. Responsive:
   3 columnas en desktop, 2 en tablet, 1 en móvil (ver sección Responsive). */
.ef-sections {
  display: grid;
  grid-template-columns: 1fr 1fr 1fr;
  gap: 12px;
  align-items: start;
}
.ef-sec-card {
  background: var(--ef-card);
  border: 1px solid var(--ef-border);
  border-radius: var(--ef-radius);
  box-shadow: var(--ef-shadow);
  /* Sin overflow:hidden: recortaba la lista de resultados de Cliente,
     Condición de Pago, Plantilla y Vendedor al empezar a escribir. */
  overflow: visible;
  position: relative;
}
/* La tarjeta con el foco queda por encima de sus vecinas para que su lista
   de resultados no se dibuje debajo de la tarjeta de al lado / de abajo. */
.ef-sec-card:focus-within { z-index: 6; }
.ef-sec-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  cursor: pointer;
  user-select: none;
}
.ef-sec-icon {
  width: 24px; height: 24px; border-radius: 6px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
  background: var(--ef-bg); color: var(--ef-primary);
}
.ef-sec-titlewrap { min-width: 0; }
.ef-sec-title { font-size: 12px; font-weight: 700; color: var(--ef-text); }
.ef-sec-summary {
  font-size: 10.5px; color: var(--ef-text-muted); margin-top: 1px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.ef-sec-chev { margin-left: auto; flex-shrink: 0; color: var(--ef-text-muted); transition: transform .15s; }
.ef-sec-card.ef-sec-open .ef-sec-chev { transform: rotate(180deg); }
.ef-sec-body { display: none; padding: 2px 12px 12px; border-top: 1px solid var(--ef-border); }
.ef-sec-card.ef-sec-open .ef-sec-body { display: block; padding-top: 10px; }

/* Facturación FEL siempre desplegada: no es un acordeón, es informativa */
.ef-sec-locked .ef-sec-head { cursor: default; }
.ef-sec-locked .ef-sec-chev { display: none; }

/* Mensaje sin ruido antes de certificar FEL (punto 6: campos avanzados
   solo aparecen cuando existe certificación real) */
.ef-fel-pending {
  display: flex; align-items: center; gap: 8px; padding: 8px 10px;
  background: var(--ef-bg); border-radius: 6px; font-size: 11px; color: var(--ef-text-muted);
}
.ef-fel-pending svg { flex-shrink: 0; }

/* Empareja 2 campos afines en una sola fila para reducir la altura total
   del encabezado (ej. Establecimiento+Serie, Fechas, IDs FEL) */
.ef-field-row2 { display: flex; gap: 10px; }
.ef-field-row2 > .ef-field-group { flex: 1; min-width: 0; }

.ef-field-group { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.ef-field-check { display: flex; flex-direction: column; align-items: flex-start; }
/* Toggle switch */
.ef-toggle { display: inline-flex; align-items: center; cursor: pointer; margin-top: 3px; }
.ef-toggle input { display: none; }
.ef-toggle-slider {
  width: 36px; height: 20px; background: #cbd5e1;
  border-radius: 20px; position: relative; transition: background .2s;
}
.ef-toggle-slider::after {
  content: ''; position: absolute; left: 3px; top: 3px;
  width: 14px; height: 14px; background: #fff; border-radius: 50%;
  transition: transform .2s; box-shadow: 0 1px 3px rgba(0,0,0,.2);
}
.ef-toggle input:checked + .ef-toggle-slider { background: var(--ef-primary); }
.ef-toggle input:checked + .ef-toggle-slider::after { transform: translateX(16px); }

.ef-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--ef-text-muted);
  text-transform: uppercase;
  letter-spacing: .4px;
}
.ef-req { color: var(--ef-danger); }

.ef-input, .ef-select, .ef-textarea {
  width: 100%;
  border: 1px solid var(--ef-border);
  border-radius: 5px;
  padding: 6px 9px;
  font-size: 13px;
  color: var(--ef-text);
  background: #fff;
  transition: border-color .15s;
  font-family: var(--ef-font);
  box-sizing: border-box;
}
.ef-input:focus, .ef-select:focus, .ef-textarea:focus {
  outline: none;
  border-color: var(--ef-primary);
  box-shadow: 0 0 0 3px rgba(67,97,238,.12);
}
.ef-input:disabled, .ef-select:disabled, .ef-textarea:disabled {
  background: #f1f5f9 !important;
  color: var(--ef-text-muted) !important;
  cursor: not-allowed;
}
.ef-input-readonly {
  background: #f8f9fa !important;
  color: var(--ef-text-muted) !important;
  cursor: default;
}
.ef-textarea { resize: vertical; min-height: 80px; }
.ef-textarea-sm { min-height: 38px; }
.ef-select { cursor: pointer; }

/* Override Frappe control dentro del header */
.ef-link-ctrl .control-value,
.ef-link-ctrl .form-control,
.ef-link-ctrl input[data-fieldname] {
  border: 1px solid var(--ef-border) !important;
  border-radius: 5px !important;
  padding: 6px 9px !important;
  font-size: 13px !important;
  height: auto !important;
  box-shadow: none !important;
}
.ef-link-ctrl .control-label { display: none !important; }
.ef-link-ctrl .form-group { margin-bottom: 0 !important; }
.ef-link-ctrl .link-btn { top: 6px !important; }
.ef-link-ctrl .clearfix { display: none !important; }

/* Items section */
.ef-items-section {
  background: var(--ef-card);
  margin: 12px 0 0;
  border-top: 1px solid var(--ef-border);
  border-bottom: 1px solid var(--ef-border);
}
.ef-items-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 20px;
  border-bottom: 1px solid var(--ef-border);
}
.ef-section-title {
  font-size: 12px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: .5px;
  color: var(--ef-text-muted);
}

/* Table */
.ef-table-wrapper { overflow-x: auto; -webkit-overflow-scrolling: touch; }
.ef-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.ef-th {
  background: #f1f5f9;
  padding: 8px 10px;
  text-align: left;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: .4px;
  color: var(--ef-text-muted);
  border-bottom: 2px solid var(--ef-border);
  white-space: nowrap;
}
.ef-th-idx   { width: 36px; text-align: center; }
.ef-th-item  { width: 160px; }
.ef-th-name  { min-width: 180px; }
.ef-th-wh    { width: 130px; }
.ef-th-qty   { width: 70px; text-align: right; }
.ef-th-rate  { width: 100px; text-align: right; }
.ef-th-disc  { width: 70px; text-align: right; }
.ef-th-amount{ width: 110px; text-align: right; }
.ef-th-adenda{ width: 80px; text-align: center; }
.ef-th-tipo  { width: 58px; text-align: center; }
.ef-th-del   { width: 36px; }
.ef-td-tipo  { text-align: center; padding: 3px 4px; }

.ef-tr {
  border-bottom: 1px solid #f1f5f9;
  transition: background .1s;
}
.ef-tr:hover { background: #fafbff; }
.ef-tr.ef-tr-active { background: #eef2ff; }
.ef-tr.ef-tr-no-stock { border-left: 3px solid #f59e0b; background: rgba(251,191,36,0.07) !important; }
.ef-tr.ef-tr-no-stock.ef-tr-active { background: rgba(251,191,36,0.15) !important; }
/* Lectura acumulada sobre una línea anterior: destello de aviso */
@keyframes ef-merged-flash {
  0%   { background: #fde68a; }
  70%  { background: #fef3c7; }
  100% { background: transparent; }
}
.ef-tr.ef-tr-merged > td { animation: ef-merged-flash 1.6s ease-out; }
.ef-no-stock-badge { display: inline-block; font-size: 10px; font-weight: 700; color: #92400e; background: #fef3c7; border: 1px solid #f59e0b; border-radius: 3px; padding: 0 4px; margin-left: 4px; vertical-align: middle; white-space: nowrap; }
.ef-exe-badge { display: inline-block; font-size: 10px; font-weight: 700; color: #166534; background: #dcfce7; border: 1px solid #22c55e; border-radius: 3px; padding: 0 4px; margin-left: 4px; vertical-align: middle; white-space: nowrap; }

.ef-td {
  padding: 4px 6px;
  vertical-align: middle;
}
.ef-td-idx { text-align: center; color: var(--ef-text-muted); font-size: 11px; }
.ef-td-num { text-align: right; }

/* Cell inputs */
.ef-cell-input {
  width: 100%;
  border: 1px solid transparent;
  border-radius: 4px;
  padding: 4px 6px;
  font-size: 13px;
  color: var(--ef-text);
  background: transparent;
  font-family: var(--ef-font);
  box-sizing: border-box;
  transition: border-color .12s, background .12s;
}
.ef-cell-input:focus {
  outline: none;
  border-color: var(--ef-primary);
  background: #fff;
  box-shadow: 0 0 0 2px rgba(67,97,238,.12);
}
.ef-cell-input[readonly] {
  color: var(--ef-text-muted);
  cursor: default;
}
.ef-cell-input:disabled {
  color: var(--ef-text-muted);
  cursor: not-allowed;
  background: #f8f9fa;
}
.ef-cell-input.ef-input-num { text-align: right; }

/* Autocomplete dropdown */
.ef-autocomplete {
  position: absolute;
  background: #fff;
  border: 1px solid var(--ef-border);
  border-radius: 6px;
  box-shadow: var(--ef-shadow-lg);
  z-index: 9999;
  min-width: 220px;
  max-height: 240px;
  overflow-y: auto;
  font-size: 13px;
}
.ef-autocomplete-item {
  padding: 7px 12px;
  cursor: pointer;
  transition: background .1s;
  border-bottom: 1px solid #f8fafc;
}
.ef-autocomplete-item:hover,
.ef-autocomplete-item.ef-ac-active {
  background: #eef2ff;
  color: var(--ef-primary);
}
.ef-autocomplete-item .ef-ac-desc {
  font-size: 11px;
  color: var(--ef-text-muted);
  display: block;
}
.ef-autocomplete-item.ef-ac-empty {
  color: var(--ef-text-muted);
  cursor: default;
  font-style: italic;
}
/* Búsqueda de productos (Código Item y Descripción FEL): código + nombre en
   varias líneas, coincidencias resaltadas, nunca más ancha que la pantalla. */
.ef-autocomplete {
  max-width: calc(100vw - 16px);
  max-height: min(320px, 45vh);
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
}
.ef-autocomplete .ef-ac-head {
  position: sticky; top: 0; z-index: 1;
  padding: 5px 12px; font-size: 10.5px; font-weight: 600; letter-spacing: .3px;
  text-transform: uppercase; color: var(--ef-text-muted);
  background: #f8fafc; border-bottom: 1px solid var(--ef-border);
}
.ef-autocomplete-item { white-space: normal; overflow-wrap: anywhere; line-height: 1.3; }
.ef-autocomplete-item .ef-ac-code { font-weight: 700; font-size: 12.5px; }
.ef-autocomplete-item .ef-ac-uom {
  float: right; margin-left: 8px; font-size: 10.5px; font-weight: 600;
  color: var(--ef-text-muted); background: #f1f5f9; border-radius: 4px; padding: 0 5px;
}
.ef-autocomplete-item.ef-ac-name-first .ef-ac-desc { font-size: 12.5px; color: var(--ef-text); font-weight: 600; }
.ef-autocomplete-item.ef-ac-name-first .ef-ac-code { font-weight: 500; font-size: 11px; color: var(--ef-text-muted); display: block; }
.ef-autocomplete-item mark { background: #fef08a; color: inherit; padding: 0; border-radius: 2px; }
.ef-autocomplete-item.ef-ac-loading { color: var(--ef-text-muted); cursor: default; }

/* Delete button */
.ef-btn-del {
  background: none;
  border: none;
  color: #cbd5e1;
  cursor: pointer;
  font-size: 16px;
  padding: 2px 6px;
  border-radius: 4px;
  transition: color .15s, background .15s;
  line-height: 1;
}
.ef-btn-del:hover { color: var(--ef-danger); background: #fee2e2; }

/* Stock popover button */
.ef-btn-stock {
  position: absolute; right: 2px; top: 50%; transform: translateY(-50%);
  background: none; border: none; color: #94a3b8; cursor: pointer;
  font-size: 12px; padding: 1px 4px; border-radius: 3px; line-height: 1;
  transition: color .15s, background .15s; z-index: 1; tabindex: -1;
}
.ef-btn-stock:hover { color: var(--ef-primary); background: #eff6ff; }

/* Item images button */
.ef-btn-image {
  position: absolute; right: 20px; top: 50%; transform: translateY(-50%);
  background: none; border: none; color: #94a3b8; cursor: pointer;
  font-size: 12px; padding: 1px 4px; border-radius: 3px; line-height: 1;
  transition: color .15s, background .15s; z-index: 1; tabindex: -1;
}
.ef-btn-image:hover { color: var(--ef-primary); background: #eff6ff; }
.ef-item-code { padding-right: 58px !important; }

/* Lista de Materiales — botón acordeón */
.ef-btn-lm {
  position: absolute; right: 38px; top: 50%; transform: translateY(-50%);
  background: none; border: none; color: #94a3b8; cursor: pointer;
  font-size: 10px; padding: 1px 4px; border-radius: 3px; line-height: 1;
  transition: color .15s, background .15s, transform .15s; z-index: 1; tabindex: -1;
}
.ef-btn-lm:hover { color: var(--ef-primary); background: #eff6ff; }
.ef-btn-lm-open { color: var(--ef-primary); transform: translateY(-50%) rotate(90deg); }
.ef-tr-lm-detail td.ef-td-lm-detail { padding: 0; border-bottom: 1px solid var(--ef-border); }
.ef-lm-detail-wrap { padding: 10px 16px 12px 44px; background: #f8fafc; }
.ef-lm-detail-note { font-size: 11.5px; color: #64748b; margin-bottom: 6px; }
.ef-lm-detail-loading { padding: 10px 16px 12px 44px; background: #f8fafc; font-size: 12px; color: #94a3b8; }
.ef-lm-detail-table { width: 100%; max-width: 560px; border-collapse: collapse; font-size: 12px; }
.ef-lm-detail-table th { text-align: left; padding: 4px 8px; font-size: 10.5px; color: #64748b; border-bottom: 1px solid var(--ef-border); }
.ef-lm-detail-table td { padding: 4px 8px; border-bottom: 1px solid #eef2f7; }

/* Adenda DIGECAM button */
.ef-th-adenda { width: 80px; text-align: center; }
.ef-td-adenda { text-align: center; padding: 3px 4px; }
.ef-btn-adenda {
  font-size: 10px; font-weight: 600; padding: 2px 6px;
  border-radius: 10px; border: 1px solid; cursor: pointer;
  white-space: nowrap; transition: opacity .15s;
}
.ef-btn-adenda:hover { opacity: .8; }
.ef-adenda-ok {
  background: #dcfce7; color: #16a34a; border-color: #86efac;
}
.ef-adenda-pending {
  background: #fff7ed; color: #c2410c; border-color: #fdba74;
}

/* Stock popover panel */
.ef-stock-popover {
  position: fixed; z-index: 9999;
  background: #fff; border: 1px solid #e2e8f0; border-radius: 8px;
  box-shadow: 0 4px 24px rgba(0,0,0,.15);
  min-width: 280px; max-width: 420px; font-size: 12px;
}
.ef-stock-popover-header {
  display: flex; justify-content: space-between; align-items: center;
  padding: 8px 12px; border-bottom: 1px solid #f1f5f9;
  font-weight: 600; font-size: 13px; color: #334155;
}
.ef-stock-popover-title { display: flex; flex-direction: column; gap: 1px; }
.ef-stock-popover-title small { font-weight: 400; color: #64748b; font-size: 11px; }
.ef-stock-close {
  background: none; border: none; color: #94a3b8;
  cursor: pointer; font-size: 18px; line-height: 1; padding: 0 2px;
}
.ef-stock-close:hover { color: #ef4444; }
.ef-stock-popover-body { padding: 8px 4px; }
.ef-stock-loading, .ef-stock-empty {
  padding: 16px; text-align: center; color: #94a3b8; font-size: 12px;
}
.ef-stock-table { width: 100%; border-collapse: collapse; }
.ef-stock-table th {
  text-align: left; padding: 4px 10px;
  border-bottom: 1px solid #e2e8f0; color: #64748b;
  font-weight: 600; font-size: 11px; text-transform: uppercase;
}
.ef-stock-table th.ef-stock-qty-h { text-align: right; }
.ef-stock-table td { padding: 5px 10px; border-bottom: 1px solid #f8fafc; }
.ef-stock-qty-v { text-align: right; font-family: monospace; font-weight: 700; }
.ef-stock-row-sel td { background: #f0fdf4; color: #166534; }
.ef-stock-row-sel .ef-stock-qty-v { color: #16a34a; }
.ef-stock-row-warn td { background: #fef2f2; }
.ef-stock-row-warn .ef-stock-qty-v { color: #dc2626; }
.ef-stock-row-low .ef-stock-qty-v { color: #d97706; }
.ef-stock-svc { padding: 14px; text-align: center; color: #64748b; font-style: italic; }

/* Carrete de imágenes de producto */
.ef-img-carousel { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 6px 0; }
.ef-img-stage {
  position: relative; display: flex; align-items: center; justify-content: center;
  width: 100%; min-height: 320px; background: #0f172a0d; border-radius: 10px; padding: 10px;
}
.ef-img-main-link { display: block; max-width: 100%; }
.ef-img-main {
  max-width: 100%; max-height: 380px; object-fit: contain;
  border-radius: 8px; box-shadow: 0 2px 10px rgba(0,0,0,.12); background: #fff;
}
.ef-img-nav {
  position: absolute; top: 50%; transform: translateY(-50%);
  background: rgba(15,23,42,.55); color: #fff; border: none; width: 34px; height: 34px;
  border-radius: 50%; font-size: 15px; cursor: pointer; z-index: 2;
  display: flex; align-items: center; justify-content: center; transition: background .15s;
}
.ef-img-nav:hover { background: rgba(15,23,42,.8); }
.ef-img-prev { left: 8px; }
.ef-img-next { right: 8px; }
.ef-img-remove-main {
  position: absolute; top: 6px; right: 6px; width: 26px; height: 26px; border-radius: 50%;
  border: none; background: #ef4444; color: #fff; font-size: 14px; cursor: pointer;
  box-shadow: 0 1px 3px rgba(0,0,0,.3); z-index: 3;
}
.ef-img-caption { font-size: 12px; color: #64748b; text-align: center; }
.ef-img-thumbs {
  display: flex; gap: 8px; overflow-x: auto; max-width: 100%; padding: 4px 2px;
}
.ef-img-thumb {
  width: 56px; height: 56px; object-fit: cover; border-radius: 6px; cursor: pointer;
  border: 2px solid transparent; opacity: .65; transition: opacity .15s, border-color .15s; flex-shrink: 0;
}
.ef-img-thumb:hover { opacity: 1; }
.ef-img-thumb-active { opacity: 1; border-color: var(--ef-primary); }

/* Empty state */
.ef-empty-state {
  padding: 40px;
  text-align: center;
  color: var(--ef-text-muted);
}

/* Footer totals */
.ef-footer {
  background: var(--ef-card);
  border-top: 2px solid var(--ef-border);
  padding: 16px 20px;
}
.ef-footer-inner { display: flex; justify-content: space-between; align-items: flex-start; }
.ef-footer-pay-status {
  display: flex; flex-direction: column; gap: 6px;
  padding-right: 24px; border-right: 1px solid var(--ef-border);
  margin-right: 24px; min-width: 160px;
}
.ef-totals { min-width: 320px; }
.ef-total-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 5px 0;
  border-bottom: 1px solid #f1f5f9;
}
.ef-total-row--grand {
  border-bottom: 2px solid var(--ef-border);
  padding: 8px 0;
  margin-top: 2px;
}
.ef-total-label { color: var(--ef-text-muted); font-size: 12px; font-weight: 500; }
.ef-total-value { font-family: "SF Mono", "Consolas", monospace; font-size: 14px; }
.ef-total-discount { color: var(--ef-danger); }
.ef-grand { font-size: 22px; font-weight: 700; color: var(--ef-primary); }
.ef-total-row--grand .ef-total-label { font-size: 14px; font-weight: 700; color: var(--ef-text); }
.ef-words-row { margin-top: 6px; }
.ef-words { font-size: 11px; color: var(--ef-text-muted); font-style: italic; }

/* ── Action Bar ─────────────────────────── */
/* Paleta de comandos (Ctrl+M) */
.ef-cmdk-backdrop {
  position: fixed; inset: 0; z-index: 1000;
  background: rgba(15, 23, 42, .34);
}
.ef-cmdk {
  position: fixed; z-index: 1001;
  top: 12vh; left: 50%; transform: translateX(-50%);
  width: min(580px, 94vw);
  display: flex; flex-direction: column;
  max-height: 68vh;
  background: var(--ef-card);
  border: 1px solid var(--ef-border);
  border-radius: 12px;
  box-shadow: 0 18px 50px rgba(15, 23, 42, .28);
  overflow: hidden;
}
.ef-cmdk-inputwrap {
  display: flex; align-items: center; gap: 9px;
  padding: 12px 14px; border-bottom: 1px solid var(--ef-border);
  color: var(--ef-text-muted);
}
.ef-cmdk-input {
  flex: 1; border: 0; outline: 0; background: transparent;
  font-size: 14.5px; color: var(--ef-text); font-family: var(--ef-font);
}
.ef-cmdk-kbd {
  font-size: 10px; font-weight: 700; padding: 2px 5px;
  border: 1px solid var(--ef-border); border-radius: 4px;
  background: var(--ef-bg); color: var(--ef-text-muted);
}
.ef-cmdk-results { flex: 1; overflow-y: auto; padding: 6px; }
.ef-cmdk-group {
  font-size: 10px; font-weight: 700; text-transform: uppercase;
  letter-spacing: .4px; color: var(--ef-text-muted);
  padding: 8px 10px 4px;
}
.ef-cmdk-item {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 8px 10px; border-radius: 8px; cursor: pointer; font-size: 13px;
}
.ef-cmdk-item-active { background: var(--ef-bg); }
.ef-cmdk-item-active .ef-cmdk-item-label { color: var(--ef-primary); font-weight: 700; }
.ef-cmdk-item-hint { font-size: 11px; color: var(--ef-text-muted); white-space: nowrap; }
.ef-cmdk-empty { padding: 22px 12px; text-align: center; color: var(--ef-text-muted); font-size: 12.5px; }
.ef-cmdk-foot {
  display: flex; gap: 14px; padding: 8px 14px;
  border-top: 1px solid var(--ef-border);
  font-size: 11px; color: var(--ef-text-muted);
}

/* Vista rápida de factura (panel lateral de Reportes) */
.ef-peek-backdrop {
  position: fixed; inset: 0; z-index: 998;
  background: rgba(15, 23, 42, .28);
}
.ef-peek {
  position: fixed; top: 0; right: 0; bottom: 0; z-index: 999;
  width: min(430px, 92vw);
  display: flex; flex-direction: column;
  background: var(--ef-card);
  border-left: 1px solid var(--ef-border);
  box-shadow: -8px 0 28px rgba(15, 23, 42, .16);
}
.ef-peek-head {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
  padding: 14px 16px; border-bottom: 1px solid var(--ef-border);
}
.ef-peek-title { font-size: 15px; font-weight: 800; color: var(--ef-text); }
.ef-peek-sub { font-size: 11.5px; color: var(--ef-text-muted); margin-top: 2px; }
.ef-peek-close {
  border: 1px solid var(--ef-border); background: var(--ef-card);
  color: var(--ef-text-muted); border-radius: 6px; cursor: pointer;
  width: 28px; height: 28px; display: flex; align-items: center; justify-content: center;
  flex: 0 0 auto;
}
.ef-peek-close:hover { color: var(--ef-danger, #b91c1c); }
.ef-peek-body { flex: 1; overflow-y: auto; padding: 14px 16px; font-size: 12.5px; }
.ef-peek-foot { padding: 12px 16px; border-top: 1px solid var(--ef-border); }
.ef-peek-foot .ef-btn { width: 100%; justify-content: center; }
.ef-peek-block { margin-bottom: 16px; }
.ef-peek-block-title {
  font-size: 10.5px; font-weight: 700; text-transform: uppercase;
  letter-spacing: .4px; color: var(--ef-text-muted); margin-bottom: 6px;
}
.ef-peek-row {
  display: flex; justify-content: space-between; gap: 12px;
  padding: 3px 0; border-bottom: 1px dashed var(--ef-border);
}
.ef-peek-row:last-child { border-bottom: 0; }
.ef-peek-row-label { color: var(--ef-text-muted); }
.ef-peek-row-value { font-weight: 600; text-align: right; }
.ef-peek-row-strong .ef-peek-row-value { font-size: 15px; font-weight: 800; color: var(--ef-primary); }
.ef-peek-muted { color: var(--ef-text-muted); font-style: italic; }
.ef-peek-btn {
  border: 0; background: none; cursor: pointer; padding: 0 4px;
  color: var(--ef-text-muted); vertical-align: middle; line-height: 1;
}
.ef-peek-btn:hover { color: var(--ef-primary); }

/* Riel de secciones (mapa lateral) + volver arriba */
.ef-rail {
  position: fixed;
  right: 12px;
  top: 50%;
  transform: translateY(-50%);
  z-index: 40;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 7px;
}
.ef-rail-toggle {
  display: flex; align-items: center; justify-content: center;
  width: 24px; height: 24px; margin-bottom: 4px;
  border: 1px solid var(--ef-border); border-radius: 6px;
  background: var(--ef-card); color: var(--ef-text-muted);
  box-shadow: var(--ef-shadow); cursor: pointer;
}
.ef-rail-toggle:hover { color: var(--ef-primary); border-color: var(--ef-primary); }
.ef-rail-toggle.ef-rail-toggle-open svg { transform: rotate(180deg); }
.ef-rail-item {
  display: flex; align-items: center; gap: 8px;
  background: none; border: 0; padding: 2px; cursor: pointer;
}
.ef-rail-label {
  font-size: 11px; font-weight: 700; white-space: nowrap;
  background: var(--ef-card); color: var(--ef-text);
  border: 1px solid var(--ef-border); border-radius: 6px;
  padding: 3px 8px; box-shadow: var(--ef-shadow);
  opacity: 0; transform: translateX(6px);
  transition: opacity .15s ease, transform .15s ease;
  pointer-events: none;
}
.ef-rail-dot {
  width: 9px; height: 9px; border-radius: 50%; flex: 0 0 auto;
  background: var(--ef-border);
  transition: background .15s ease, transform .15s ease;
}
.ef-rail-item:hover .ef-rail-label,
.ef-rail-item.ef-rail-active .ef-rail-label { opacity: 1; transform: none; }
.ef-rail-item:hover .ef-rail-dot { background: var(--ef-primary); }
.ef-rail-item.ef-rail-active .ef-rail-dot { background: var(--ef-primary); transform: scale(1.4); }

.ef-to-top {
  position: fixed; right: 12px; bottom: 80px; z-index: 40;
  display: none; align-items: center; justify-content: center;
  width: 34px; height: 34px; border-radius: 50%;
  border: 1px solid var(--ef-border); background: var(--ef-card);
  color: var(--ef-text-muted); box-shadow: var(--ef-shadow); cursor: pointer;
}
.ef-to-top:hover { color: var(--ef-primary); border-color: var(--ef-primary); }

.ef-action-bar {
  position: fixed;
  bottom: 0;
  left: 0;
  right: 0;
  min-height: 64px;
  background: #fff;
  border-top: 1px solid var(--ef-border);
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 8px 20px;
  z-index: 1050;
  box-shadow: 0 -4px 20px rgba(0,0,0,.08);
  flex-wrap: wrap;
}

/* Buttons */
.ef-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: none;
  border-radius: 6px;
  padding: 9px 16px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: all .15s;
  font-family: var(--ef-font);
  white-space: nowrap;
}
.ef-btn:disabled {
  opacity: .38;
  cursor: not-allowed;
  pointer-events: none;
}
.ef-btn-sm { padding: 5px 12px; font-size: 12px; }

.ef-btn-primary   { background: var(--ef-primary); color: #fff; }
.ef-btn-primary:hover   { background: var(--ef-primary-dark); }

.ef-btn-success   { background: var(--ef-success); color: #fff; }
.ef-btn-success:hover   { background: #21a547; }

.ef-btn-warning   { background: var(--ef-warning); color: #fff; }
.ef-btn-warning:hover   { background: #e07e0c; }

.ef-btn-info      { background: var(--ef-info); color: #fff; }
.ef-btn-info:hover      { background: #29a8d4; }
.ef-btn-wa        { background: #25d366; color: #fff; border-color: #1ebe5b; }
.ef-btn-wa:hover  { background: #1ebe5b; }
.ef-btn-wa svg    { vertical-align: -2px; margin-right: 4px; }

.ef-btn-secondary { background: #f1f5f9; color: var(--ef-text); border: 1px solid var(--ef-border); }
.ef-btn-secondary:hover { background: #e2e8f0; }

.ef-btn-light     { background: #f8fafc; color: var(--ef-text); border: 1px solid var(--ef-border); }
.ef-btn-light:hover     { background: #e2e8f0; }

.ef-btn-danger    { background: var(--ef-danger); color: #fff; }
.ef-btn-danger:hover    { background: #c1121f; }

.ef-btn-teal      { background: #0d9488; color: #fff; }
.ef-btn-teal:hover      { background: #0b7a70; }

.ef-contra-entrega-note {
  background: #f0fdfa;
  border: 1px solid #99f6e4;
  color: #0f766e;
  font-size: 12px;
  padding: 8px 12px;
  border-radius: 6px;
  margin-bottom: 10px;
}

.ef-btn-link {
  background: none;
  border: none;
  color: var(--ef-primary);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  padding: 4px 0;
}
.ef-btn-link:hover { text-decoration: underline; }

.ef-empty-hint {
  padding: 14px;
  text-align: center;
  color: var(--ef-text-muted);
  font-size: 13px;
}

/* Diálogo "Guía de Transporte" — filas dinámicas */
.ef-guias-hint {
  font-size: 12px;
  color: var(--ef-text-muted);
  margin-bottom: 10px;
}
.ef-guias-rows { display: flex; flex-direction: column; gap: 8px; margin-bottom: 8px; }
.ef-guia-row {
  display: grid;
  grid-template-columns: 1.4fr 1fr .7fr 1.1fr 1fr auto;
  gap: 8px;
  align-items: center;
}
.ef-guia-row select,
.ef-guia-row input {
  padding: 7px 9px;
  border: 1px solid var(--ef-border);
  border-radius: 6px;
  font-size: 13px;
  font-family: var(--ef-font);
  width: 100%;
}
.ef-guia-row .ef-line-remove {
  background: none;
  border: none;
  color: var(--ef-danger);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  padding: 4px 8px;
}

/* Dirty pulse on save button */
@keyframes ef-pulse {
  from { box-shadow: 0 0 0 0 rgba(248,150,30,.5); }
  to   { box-shadow: 0 0 0 7px rgba(248,150,30,0); }
}
.ef-btn-save-dirty {
  background: var(--ef-warning) !important;
  animation: ef-pulse .9s ease-in-out infinite;
}

/* Keyboard shortcut badges inside buttons */
.ef-kbd {
  font-size: 10px;
  font-weight: 700;
  padding: 1px 5px;
  border-radius: 3px;
  background: rgba(0,0,0,0.18);
  color: inherit;
  font-family: monospace;
  letter-spacing: .5px;
  pointer-events: none;
  opacity: .9;
}

/* Spinner overlay */
.ef-loading-overlay {
  position: fixed;
  inset: 0;
  background: rgba(255,255,255,.5);
  z-index: 9998;
  display: flex;
  align-items: center;
  justify-content: center;
}

/* FEL info badge in footer */
.ef-fel-info {
  margin-top: 10px;
  padding: 8px 12px;
  background: #f0fdf4;
  border: 1px solid #bbf7d0;
  border-radius: 6px;
  font-size: 11px;
  color: #166534;
  display: none;
}
.ef-fel-info.ef-visible { display: block; }

/* Responsive */
@media (max-width: 1100px) {
  /* El riel le robaría ancho a la tabla; en pantallas angostas el scroll
     normal y el botón "volver arriba" bastan. */
  .ef-rail { display: none; }
}
@media (max-width: 900px) {
  .ef-hrow { grid-template-columns: repeat(2, 1fr) !important; }
  .ef-sections { grid-template-columns: 1fr 1fr; gap: 10px; }
  .ef-sec-card:nth-child(3) { grid-column: 1 / -1; }
  .ef-table { font-size: 12px; }
  .ef-totals { min-width: 280px; }
}
@media (max-width: 600px) {
  .ef-header { padding: 10px 12px 8px; }
  .ef-hrow { grid-template-columns: 1fr !important; gap: 8px 0; }
  .ef-sections { grid-template-columns: 1fr; gap: 8px; }
  .ef-sec-card:nth-child(3) { grid-column: auto; }
  .ef-field-row2 { gap: 8px; }
  .ef-header-total { order: 4; width: 100%; align-items: flex-start; margin-top: 4px; }
  .ef-items-header { padding: 8px 12px; }
  .ef-action-bar { gap: 5px; padding: 6px 8px; justify-content: center; }
  .ef-btn { padding: 8px 10px; font-size: 12px; gap: 4px; }
  .ef-btn .ef-btn-label { display: none; }
  .ef-btn .ef-kbd { display: none; }
  .ef-footer { padding: 12px; }
  .ef-footer-inner { justify-content: center; }
  .ef-totals { min-width: 100%; }
  .ef-grand { font-size: 18px; }
  /* Search bar baja a su propia fila en móvil */
  .ef-header-top { flex-wrap: wrap; }
  .ef-doc-info { flex: 1; }
  .ef-invoice-search { order: 3; flex: 0 0 100%; max-width: 100%; }
  .ef-header-brand { flex-shrink: 0; }
}
@media (max-width: 480px) {
  .ef-col-disc { display: none; }
  .ef-title-main { font-size: 16px; }
  /* En pantallas muy angostas, campos emparejados vuelven a apilarse
     (ej. fechas, IDs FEL) para que no queden ilegibles */
  .ef-field-row2 { flex-direction: column; gap: 6px; }
}

/* ── Tabs ──────────────────────────────────────────────────────── */
.ef-tabs-nav {
  display: flex;
  background: var(--ef-card);
  border-bottom: 2px solid var(--ef-border);
  padding: 0 20px;
  gap: 0;
  position: sticky;
  top: 0;
  z-index: 90;
}
.ef-tab-btn {
  background: none;
  border: none;
  border-bottom: 2px solid transparent;
  margin-bottom: -2px;
  padding: 10px 16px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ef-text-muted);
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 6px;
  transition: color .15s, border-color .15s;
  font-family: var(--ef-font);
}
.ef-tab-btn:hover { color: var(--ef-text); }
.ef-tab-btn.ef-tab-active {
  color: var(--ef-primary);
  border-bottom-color: var(--ef-primary);
}
.ef-tab-btn.ef-tab-disabled {
  color: #cbd5e1 !important;
  cursor: not-allowed;
  opacity: .45;
  pointer-events: none;
}
.ef-tab-content { display: block; }

/* ── Payments ──────────────────────────────────────────────────── */
.ef-payments-section { background: var(--ef-card); }
.ef-payments-header {
  display: flex;
  justify-content: flex-end;
  align-items: flex-start;
  padding: 16px 20px;
  border-bottom: 1px solid var(--ef-border);
  gap: 20px;
  flex-wrap: wrap;
  background: var(--ef-card);
}
.ef-pagado-toggle { display: flex; align-items: center; gap: 10px; }
.ef-pagado-status {
  font-size: 12px; font-weight: 700;
  padding: 2px 10px; border-radius: 20px;
}
.ef-pagado-pending { background: #fef3c7; color: #92400e; }
.ef-pagado-done    { background: #dcfce7; color: #166534; }
.ef-pay-summary { display: flex; flex-direction: column; gap: 4px; text-align: right; font-size: 13px; }
.ef-pay-row { display: flex; justify-content: flex-end; gap: 12px; }
.ef-pay-balance-row { font-size: 15px; font-weight: 700; margin-top: 4px; }
.ef-payments-table-wrap { padding: 0; }
.ef-payments-actions {
  padding: 16px 20px;
  border-top: 1px solid var(--ef-border);
  background: var(--ef-card);
}

/* ── Analytics ─────────────────────────────────────────────────── */
.ef-analytics-section { min-height: 300px; background: var(--ef-bg); }
.ef-analytics-placeholder {
  display: flex; flex-direction: column;
  align-items: center; justify-content: center;
  min-height: 300px; color: var(--ef-text-muted); gap: 12px; padding: 40px;
}
/* ── Trazabilidad de Inventario (Reportes > Administración) ───────────── */
.ef-trz-cuadres { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 10px; }
.ef-trz-cuadre { border: 1px solid var(--ef-border); border-left: 4px solid var(--ef-success); border-radius: 8px; padding: 10px 12px; background: var(--ef-card); }
.ef-trz-cuadre.ef-trz-alert { border-left-color: var(--ef-warning); }
.ef-trz-cuadre-head { display: flex; gap: 8px; align-items: flex-start; font-size: 12px; font-weight: 700; color: var(--ef-text); }
.ef-trz-badge { flex: 0 0 auto; font-size: 10px; font-weight: 800; padding: 2px 7px; border-radius: 10px; color: #fff; background: var(--ef-success); }
.ef-trz-alert .ef-trz-badge { background: var(--ef-warning); }
.ef-trz-cuadre-sum { font-size: 11.5px; color: var(--ef-text-muted); margin-top: 4px; line-height: 1.45; }
.ef-trz-cuadre details { margin-top: 6px; font-size: 11px; }
.ef-trz-cuadre summary { cursor: pointer; color: var(--ef-primary); font-weight: 600; }
.ef-trz-cuadre ul { margin: 6px 0 0; padding-left: 16px; max-height: 180px; overflow-y: auto; }
.ef-trz-cuadre li { margin-bottom: 3px; line-height: 1.4; }
.ef-trz-excl { background: none; border: 0; padding: 0 0 0 6px; color: #94a3b8; font-size: 11px; cursor: pointer; line-height: 1; }
.ef-trz-excl:hover { color: #dc2626; }
.ef-trz-code { color: var(--ef-primary); font-weight: 700; cursor: pointer; text-decoration: underline dotted; background: none; border: 0; padding: 0; font: inherit; }
.ef-trz-neg { color: var(--ef-danger); font-weight: 700; }
.ef-trz-pos { color: var(--ef-success); font-weight: 700; }
.ef-trz-flag { display: inline-block; margin-left: 4px; font-size: 10px; font-weight: 800; color: #fff; background: var(--ef-warning); border-radius: 8px; padding: 0 6px; cursor: help; }
.ef-trz-footer { margin: 0; padding: 16px 20px 20px; border-top: 1px solid var(--ef-border); background: #fafbfd; }
.ef-trz-footer-title { font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: .6px; color: var(--ef-text-muted); margin-bottom: 8px; }
.ef-trz-footer ol { margin: 0; padding-left: 20px; font-size: 12px; color: var(--ef-text); line-height: 1.55; }
.ef-trz-footer li { margin-bottom: 4px; }
.ef-trz-cuadres-wrap > summary { cursor: pointer; list-style: none; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ef-trz-cuadres-wrap > summary::-webkit-details-marker { display: none; }
.ef-trz-cuadres-wrap > summary::before { content: "▸"; color: var(--ef-primary); font-size: 13px; transition: transform .15s; }
.ef-trz-cuadres-wrap[open] > summary::before { transform: rotate(90deg); }
.ef-trz-cuadres-title { font-size: 13px; font-weight: 800; color: #153375; }
.ef-trz-cuadres-hint { font-size: 11px; color: var(--ef-text-muted); }
.ef-trz-cuadres-wrap[open] .ef-trz-cuadres-hint { display: none; }
/* Detalle tipo hoja de cálculo: cuadrícula, encabezado y primera columna congelados. */
#ef-report-table.ef-trz-grid { border-collapse: separate; border-spacing: 0; font-size: 11.5px; }
#ef-report-table.ef-trz-grid th.ef-th { position: sticky; top: 0; z-index: 3; background: #e8eef7; white-space: normal;
  line-height: 1.2; font-size: 10px; letter-spacing: .2px; padding: 6px 6px; vertical-align: bottom; text-align: center;
  border-right: 1px solid #d3dbe8; border-bottom: 2px solid #b9c6da; }
#ef-report-table.ef-trz-grid th.ef-th.ef-trz-group { background: #153375; color: #fff; border-bottom: 1px solid #0f2757; font-size: 10.5px; }
#ef-report-table.ef-trz-grid td.ef-td { padding: 4px 6px; border-right: 1px solid var(--ef-border); border-bottom: 1px solid var(--ef-border); }
#ef-report-table.ef-trz-grid td.ef-td-num { font-family: monospace; white-space: nowrap; }
#ef-report-table.ef-trz-grid tbody tr:nth-child(even) td { background: #f8fafc; }
#ef-report-table.ef-trz-grid tbody tr:hover td { background: #eef4ff; }
#ef-report-table.ef-trz-grid .ef-trz-stick { position: sticky; left: 0; z-index: 2; background: var(--ef-card); box-shadow: 1px 0 0 var(--ef-border); }
#ef-report-table.ef-trz-grid tbody tr:nth-child(even) td.ef-trz-stick { background: #f8fafc; }
#ef-report-table.ef-trz-grid th.ef-trz-stick { z-index: 4; background: #e8eef7; }
#ef-report-table.ef-trz-grid th.ef-trz-group.ef-trz-stick { background: #153375; }
#ef-report-table.ef-trz-grid .ef-trz-desc { min-width: 180px; max-width: 240px; white-space: normal; font-size: 11px; line-height: 1.3; }
#ef-report-table.ef-trz-grid td.ef-trz-sep, #ef-report-table.ef-trz-grid th.ef-trz-sep { border-left: 2px solid #b9c6da; }
#ef-report-table.ef-trz-grid tr.ef-trz-total td { font-weight: 700; background: #eef2f8 !important; border-top: 2px solid #b9c6da; }
#ef-report-table.ef-trz-grid td[data-c] { cursor: help; text-decoration: underline dotted #9fb0c8; text-underline-offset: 3px; }
#ef-report-table.ef-trz-grid td[data-c].ef-trz-cell-on { outline: 2px solid var(--ef-primary); outline-offset: -2px; }
.ef-trz-pop { position: fixed; z-index: 1060; width: 460px; max-width: calc(100vw - 24px); max-height: 380px; display: flex; flex-direction: column;
  background: var(--ef-card); border: 1px solid var(--ef-border); border-radius: 10px; box-shadow: 0 10px 30px rgba(15,23,42,.22); font-size: 11.5px; }
.ef-trz-pop-head { padding: 8px 12px; border-bottom: 1px solid var(--ef-border); display: flex; gap: 8px; align-items: baseline; }
.ef-trz-pop-head b { color: #153375; }
.ef-trz-pop-head .ef-trz-pop-x { margin-left: auto; border: 0; background: none; cursor: pointer; font-size: 14px; color: var(--ef-text-muted); }
.ef-trz-pop-body { overflow: auto; padding: 4px 0; }
.ef-trz-pop table { width: 100%; border-collapse: collapse; }
.ef-trz-pop td { padding: 4px 10px; border-bottom: 1px solid #eef1f5; vertical-align: top; }
.ef-trz-pop td.q { text-align: right; font-family: monospace; white-space: nowrap; font-weight: 700; }
.ef-trz-pop-foot { padding: 6px 12px; border-top: 1px solid var(--ef-border); color: var(--ef-text-muted); font-size: 10.5px; }
.ef-trz-ruta { width: 100%; border-collapse: collapse; font-size: 11.5px; }
.ef-trz-ruta th { text-align: left; font-size: 10px; text-transform: uppercase; color: var(--ef-text-muted); border-bottom: 1px solid var(--ef-border); padding: 6px; position: sticky; top: 0; background: var(--ef-card); }
.ef-trz-ruta td { border-bottom: 1px solid var(--ef-border); padding: 6px; vertical-align: top; }
.ef-trz-ruta td.num { text-align: right; font-family: monospace; white-space: nowrap; }
.ef-trz-stage { display: inline-block; font-size: 10px; font-weight: 700; padding: 1px 7px; border-radius: 9px; background: var(--ef-bg); border: 1px solid var(--ef-border); white-space: nowrap; }

.ef-stat-card {
  background: var(--ef-card); border: 1px solid var(--ef-border);
  border-radius: var(--ef-radius); padding: 16px; text-align: center;
}
.ef-stat-label {
  font-size: 11px; font-weight: 600; color: var(--ef-text-muted);
  text-transform: uppercase; letter-spacing: .4px; margin-bottom: 8px;
}
.ef-stat-value { font-size: 20px; font-weight: 800; color: var(--ef-primary); }
.ef-analytics-card {
  background: var(--ef-card); border: 1px solid var(--ef-border);
  border-radius: var(--ef-radius); overflow: hidden;
}
.ef-analytics-card-title {
  font-size: 12px; font-weight: 700; text-transform: uppercase;
  letter-spacing: .5px; color: var(--ef-text-muted);
  padding: 10px 12px; border-bottom: 1px solid var(--ef-border); background: #f8f9fb;
}
.ef-inv-row:hover { background: #f8f9fb; }

/* ── Customer dialog search ────────────────────────────────────── */
.ef-cust-result {
  padding: 6px 10px; cursor: pointer; border-radius: 4px;
  display: flex; justify-content: space-between; align-items: center;
  transition: background .1s;
}
.ef-cust-result:hover { background: #f1f5f9; }

/* ── Navbar superior ────────────────────────────────────────────── */
/* Solo quedan 2-3 elementos en la barra (Inicio, botón Menú, usuario) —
   las 8 vistas antes desplegadas en botones planos ahora viven agrupadas
   dentro de #ef-menu-panel (ver bloque "Menú principal agrupado" abajo).
   flex-wrap se conserva como red de seguridad ante nombres de compañía
   largos u otros elementos que empujen el ancho disponible. */
.ef-navbar-top {
  display: flex;
  flex-wrap: wrap;
  row-gap: 8px;
  justify-content: space-between;
  align-items: center;
  background: var(--ef-card);
  border-bottom: 1px solid var(--ef-border);
  padding: 10px 24px;
  position: sticky;
  top: 0;
  z-index: 1010;
  box-shadow: var(--ef-shadow);
}
.ef-navbar-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 18px;
  font-weight: 800;
  color: #153375;
  flex-shrink: 0;
}
.ef-navbar-menu {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 6px;
  justify-content: flex-end;
  align-items: center;
  flex: 1 1 auto;
  min-width: 0;
}
.ef-nav-btn {
  background: none;
  border: none;
  padding: 8px 14px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ef-text-muted);
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 6px;
  border-radius: 6px;
  white-space: nowrap;
  transition: all 0.15s;
}
.ef-nav-btn:hover {
  background: #f1f5f9;
  color: var(--ef-text);
}
.ef-nav-btn.ef-nav-active {
  background: #eef2ff;
  color: var(--ef-primary);
}
@media (max-width: 1150px) {
  .ef-navbar-top { justify-content: center; }
  .ef-navbar-menu { justify-content: center; width: 100%; }
}
@media (max-width: 620px) {
  .ef-nav-btn span { display: none; }
  .ef-nav-btn { padding: 8px 10px; }
}

/* ── Menú principal agrupado (mismo patrón que #efs-menu-panel de FacEx
   Screen) — acordeón con grupos, un solo trigger en vez de 8 botones
   planos que competían por ancho en la barra superior. ────────────── */
.ef-main-menu { position: relative; display: flex; align-items: center; }
.ef-menu-trigger {
  display: inline-flex; align-items: center; gap: 7px; background: none; border: 1px solid var(--ef-border);
  color: var(--ef-text); cursor: pointer; font-size: 13px; font-weight: 600; padding: 8px 14px; border-radius: 8px;
}
.ef-menu-trigger:hover { background: #f1f5f9; }
.ef-menu-panel {
  position: absolute; top: 120%; left: 0; background: var(--ef-card); border: 1px solid var(--ef-border);
  box-shadow: 0 10px 25px rgba(0,0,0,.15); border-radius: 10px; padding: 6px;
  min-width: 260px; max-width: 90vw; max-height: calc(100vh - 80px); overflow-y: auto; z-index: 1001;
}
.ef-menu-group + .ef-menu-group { border-top: 1px solid var(--ef-border); margin-top: 2px; padding-top: 2px; }
.ef-menu-group-header {
  width: 100%; display: flex; align-items: center; gap: 10px; background: none; border: none; cursor: pointer;
  padding: 10px 8px; border-radius: 6px; font-size: 13px; font-weight: 700; color: var(--ef-text); text-align: left;
}
.ef-menu-group-header:hover { background: #f1f5f9; }
.ef-menu-group-icon { display: inline-flex; color: var(--ef-primary); }
.ef-menu-group-label { flex: 1; }
.ef-menu-chevron { color: var(--ef-text-muted); transition: transform .15s; flex-shrink: 0; }
.ef-menu-group-open > .ef-menu-group-header .ef-menu-chevron { transform: rotate(180deg); }
.ef-menu-group-items { display: none; flex-direction: column; padding: 2px 4px 6px 30px; }
.ef-menu-group-open > .ef-menu-group-items { display: flex; }
.ef-menu-item {
  display: flex; align-items: center; gap: 8px; background: none; border: none; cursor: pointer;
  padding: 8px; border-radius: 6px; font-size: 13px; color: var(--ef-text); text-align: left; width: 100%;
}
.ef-menu-item:hover { background: #f1f5f9; }
.ef-menu-item.ef-nav-active { background: #eef2ff; color: var(--ef-primary); font-weight: 700; }
.ef-menu-item-label { flex: 1; }

/* ── Dashboard & Progress Bars ───────────────────────────────────── */
.ef-progress-bar-container {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 12px;
}
.ef-progress-bar-label {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
}
.ef-progress-bar-bg {
  height: 8px;
  background: #e2e8f0;
  border-radius: 4px;
  overflow: hidden;
}
.ef-progress-bar-fill {
  height: 100%;
  background: var(--ef-primary);
  border-radius: 4px;
  transition: width 0.3s ease;
}

/* Dashboard Styles */
.ef-stat-card {
  background: var(--ef-card);
  border: 1px solid var(--ef-border);
  border-radius: 12px;
  padding: 18px 24px;
  box-shadow: var(--ef-shadow);
  transition: transform 0.2s ease, box-shadow 0.2s ease;
  
}

.ef-stat-label {
  font-size: 11px;
  text-transform: uppercase;
  color: var(--ef-text-muted);
  font-weight: 700;
  letter-spacing: 0.5px;
}
.ef-stat-value {
  font-size: 24px;
  font-weight: 800;
  color: var(--ef-text);
  margin-top: 4px;
}
.ef-analytics-card {
  background: var(--ef-card);
  border: 1px solid var(--ef-border);
  border-radius: 12px;
  overflow: hidden;
  box-shadow: var(--ef-shadow);
}
.ef-analytics-card-title {
  padding: 16px 20px;
  background: #fafbfd;
  border-bottom: 1px solid var(--ef-border);
  font-size: 13px;
  font-weight: 700;
  color: var(--ef-text);
  text-transform: uppercase;
  letter-spacing: 0.4px;
}
.ef-tr-interactive {
  cursor: pointer;
  transition: background 0.15s ease;
}
.ef-tr-interactive:hover {
  background: #f8fafc;
}

/* ── Reports Portal Styles ────────────────────────────────────────── */
.ef-report-nav-btn {
  background: transparent;
  border: none;
  padding: 10px 14px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ef-text-muted);
  border-radius: 6px;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 10px;
  text-align: left;
  transition: all 0.2s ease;
  width: 100%;
}
.ef-report-nav-btn:hover {
  background: #f1f5f9;
  color: var(--ef-primary);
}
.ef-report-nav-btn.ef-report-nav-active {
  background: #eff6ff;
  color: var(--ef-primary);
  border-left: 3px solid var(--ef-primary);
  border-radius: 0 6px 6px 0;
  padding-left: 11px;
}
.ef-report-group {
  display: flex;
  flex-direction: column;
  gap: 0;
}
.ef-report-group-header {
  background: transparent;
  border: none;
  padding: 8px 10px;
  font-size: 11px;
  font-weight: 800;
  text-transform: uppercase;
  letter-spacing: 0.6px;
  color: var(--ef-text-muted);
  border-radius: 6px;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  transition: background 0.15s ease, color 0.15s ease;
  margin-top: 4px;
}
.ef-report-group-header:hover {
  background: #f1f5f9;
  color: var(--ef-primary);
}
.ef-report-group-header .ef-group-chevron {
  margin-left: auto;
  transition: transform 0.2s ease;
}
.ef-report-group-header.ef-group-collapsed .ef-group-chevron {
  transform: rotate(-90deg);
}
.ef-report-group-items {
  display: flex;
  flex-direction: column;
  gap: 1px;
  overflow: hidden;
  transition: max-height 0.2s ease;
}
.ef-report-group-items.ef-group-hidden {
  display: none;
}
.ef-report-group-items .ef-report-nav-btn {
  padding-left: 28px;
  font-size: 12px;
}

/* ── Reportes en móvil ──────────────────────────────────────────────
   En escritorio no cambia nada: el selector de reporte, el botón de
   filtros y el cambio Tarjetas/Tabla solo aparecen bajo 768px. Los
   !important vencen los estilos inline del HTML del portal. */
.ef-rep-picker, .ef-rep-filters-toggle, .ef-rep-layout-switch { display: none; }

/* Menú de reportes comprimido (escritorio/tablet): columna de íconos */
.ef-rep-layout { transition: grid-template-columns .2s ease; }
/* Filtros multi-selección de reportes (Usuario Creador, Vendedor, Bodega…): el
   control de Frappe traía márgenes/alto propios y el flex del contenedor lo
   comprimía; se les da ancho mínimo, caja visible y lista desplegable amplia. */
#ef-report-filters .ef-filter-owners, #ef-report-filters .ef-filter-sales-partner,
#ef-report-filters .ef-filter-warehouse, #ef-report-filters .ef-filter-customer { flex: 0 0 auto; min-width: 240px; }
#ef-report-filters .ef-link-ctrl { width: 100%; }
#ef-report-filters .ef-link-ctrl .form-group { margin: 0; width: 100%; }
#ef-report-filters .ef-link-ctrl .control-label, #ef-report-filters .ef-link-ctrl .help-box { display: none; }
#ef-report-filters .ef-link-ctrl .multiselect-list { position: relative; width: 100%; }
#ef-report-filters .ef-link-ctrl .multiselect-list .form-control,
#ef-report-filters .ef-link-ctrl .multiselect-list .status-text {
  display: block; width: 100%; min-height: 34px; height: auto; padding: 6px 10px; line-height: 1.4;
  white-space: normal; background: #fff; border: 1px solid var(--ef-border); border-radius: 6px; font-size: 13px;
}
#ef-report-filters .ef-link-ctrl .multiselect-list .dropdown-menu { min-width: 300px; max-height: 320px; overflow-y: auto; z-index: 1060; }
#ef-report-filters .ef-link-ctrl .multiselect-list .selectable-items { max-height: 260px; overflow-y: auto; }
.ef-rep-nav-heading { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.ef-rep-collapse-btn {
  flex: 0 0 auto; width: 26px; height: 26px; display: inline-flex; align-items: center; justify-content: center;
  background: var(--ef-card); border: 1px solid var(--ef-border); border-radius: 6px;
  color: var(--ef-text-muted); cursor: pointer; padding: 0;
}
.ef-rep-collapse-btn:hover { color: var(--ef-primary); background: #f1f5f9; }
.ef-rep-collapse-btn svg { transition: transform .2s ease; }
.ef-rep-layout.ef-rep-collapsed { grid-template-columns: 58px minmax(0, 1fr) !important; gap: 16px !important; }
.ef-rep-collapsed .ef-rep-sidebar { padding: 8px 6px !important; align-items: center; }
.ef-rep-collapsed .ef-rep-nav-heading { justify-content: center; padding-left: 0 !important; margin-bottom: 6px !important; }
.ef-rep-collapsed .ef-rep-nav-heading-text,
.ef-rep-collapsed .ef-report-nav-btn span,
.ef-rep-collapsed .ef-report-group-header span,
.ef-rep-collapsed .ef-report-group-header .ef-group-chevron { display: none; }
.ef-rep-collapsed .ef-rep-collapse-btn svg { transform: rotate(180deg); }
.ef-rep-collapsed .ef-rep-nav-list { align-items: center; }
/* Comprimido se muestran todos los íconos, aunque el grupo esté plegado */
.ef-rep-collapsed .ef-report-group-items.ef-group-hidden { display: flex; }
.ef-rep-collapsed .ef-report-group-header {
  justify-content: center; padding: 6px 0; margin-top: 6px; pointer-events: none;
  border-radius: 0; opacity: .55;
}
.ef-rep-collapsed .ef-report-group + .ef-report-group .ef-report-group-header { border-top: 1px solid var(--ef-border); }
.ef-rep-collapsed .ef-report-nav-btn,
.ef-rep-collapsed .ef-report-group-items .ef-report-nav-btn {
  justify-content: center; padding: 10px 0 !important; width: 44px; border-radius: 8px;
}
.ef-rep-collapsed .ef-report-nav-btn.ef-report-nav-active { border-left: none; border-radius: 8px; box-shadow: inset 0 0 0 2px var(--ef-primary); }
.ef-rep-collapsed .ef-report-nav-btn svg { width: 17px; height: 17px; }
.ef-rep-table-title { display: flex; align-items: center; justify-content: space-between; gap: 10px; }

@media (max-width: 768px) {
  #ef-reports-view { padding: 10px 10px 24px !important; }
  .ef-rep-layout { grid-template-columns: minmax(0, 1fr) !important; gap: 10px !important; min-height: 0 !important; }
  .ef-rep-main { gap: 10px !important; }

  /* Menú de reportes → desplegable */
  .ef-rep-sidebar { padding: 6px !important; }
  .ef-rep-picker {
    display: flex; align-items: center; gap: 8px; width: 100%;
    background: none; border: none; padding: 8px 10px; cursor: pointer;
    text-align: left; color: var(--ef-text); font-size: 14px; font-weight: 700;
  }
  .ef-rep-picker-label {
    font-size: 10px; font-weight: 800; text-transform: uppercase; letter-spacing: .6px;
    color: var(--ef-text-muted); flex: 0 0 auto;
  }
  .ef-rep-picker-current { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ef-primary); }
  .ef-rep-picker-chevron { flex: 0 0 auto; transition: transform .2s ease; }
  .ef-rep-sidebar .ef-rep-nav-list { display: none; }
  .ef-rep-sidebar.ef-rep-sidebar-open .ef-rep-nav-list {
    display: flex; flex-direction: column; gap: 2px;
    max-height: 65vh; overflow-y: auto; border-top: 1px solid var(--ef-border); padding-top: 6px; margin-top: 4px;
  }
  .ef-rep-sidebar.ef-rep-sidebar-open .ef-rep-picker-chevron { transform: rotate(180deg); }
  .ef-rep-nav-heading { display: none !important; }
  /* En móvil manda el desplegable: se ignora el modo comprimido */
  .ef-rep-layout.ef-rep-collapsed { grid-template-columns: minmax(0, 1fr) !important; gap: 10px !important; }
  .ef-rep-collapsed .ef-rep-sidebar { align-items: stretch; }
  .ef-rep-collapsed .ef-rep-nav-list { align-items: stretch; }
  .ef-rep-collapsed .ef-report-nav-btn span,
  .ef-rep-collapsed .ef-report-group-header span,
  .ef-rep-collapsed .ef-report-group-header .ef-group-chevron { display: inline; }
  .ef-rep-collapsed .ef-report-group-items.ef-group-hidden { display: none; }
  .ef-rep-collapsed .ef-report-group-header { justify-content: flex-start; padding: 8px 10px; pointer-events: auto; border-top: none; opacity: 1; }
  .ef-rep-collapsed .ef-report-nav-btn,
  .ef-rep-collapsed .ef-report-group-items .ef-report-nav-btn { justify-content: flex-start; width: 100%; padding: 12px 14px !important; }
  .ef-rep-collapsed .ef-report-group-items .ef-report-nav-btn { padding-left: 28px !important; }
  .ef-rep-collapsed .ef-report-nav-btn.ef-report-nav-active { box-shadow: none; border-left: 3px solid var(--ef-primary); border-radius: 0 6px 6px 0; }
  .ef-report-nav-btn { padding: 12px 14px; font-size: 14px; }
  .ef-report-group-items .ef-report-nav-btn { font-size: 13.5px; }

  /* Encabezado: título arriba, botones a lo ancho debajo */
  .ef-rep-header { flex-direction: column; align-items: stretch !important; gap: 10px; padding: 12px 14px !important; }
  #ef-report-title { font-size: 16px !important; }
  #ef-report-desc {
    font-size: 11.5px !important; line-height: 1.4;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  }
  .ef-rep-header-actions > .ef-btn { flex: 1; justify-content: center; }

  /* Filtros plegables */
  .ef-rep-filters-toggle {
    display: flex; align-items: center; gap: 8px; width: 100%;
    background: var(--ef-card); border: 1px solid var(--ef-border); border-radius: 12px;
    box-shadow: var(--ef-shadow); padding: 11px 14px; cursor: pointer;
    color: var(--ef-text); font-size: 13px; font-weight: 700; text-align: left;
  }
  .ef-rep-filters-summary {
    flex: 1; min-width: 0; font-weight: 500; font-size: 12px; color: var(--ef-text-muted);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .ef-rep-filters-chevron { flex: 0 0 auto; transition: transform .2s ease; }
  #ef-reports-view.ef-rep-filters-open .ef-rep-filters-chevron { transform: rotate(180deg); }
  #ef-reports-view:not(.ef-rep-filters-open) #ef-report-filters { display: none !important; }
  #ef-report-filters { gap: 10px !important; padding: 12px !important; margin-top: -4px; }
  #ef-report-filters .ef-rep-filter { width: calc(50% - 5px) !important; min-width: 0; }
  #ef-report-filters .ef-filter-company,
  #ef-report-filters .ef-filter-establecimiento,
  #ef-report-filters .ef-filter-customer,
  #ef-report-filters .ef-filter-item,
  #ef-report-filters .ef-filter-supplier,
  #ef-report-filters .ef-filter-warehouse,
  #ef-report-filters .ef-filter-conteo,
  #ef-report-filters .ef-filter-conteo-guardado,
  #ef-report-filters .ef-filter-item-name,
  #ef-report-filters .ef-filter-excluir,
  #ef-report-filters .ef-filter-owners,
  #ef-report-filters .ef-filter-price-list,
  #ef-report-filters .ef-filter-cost-basis,
  #ef-report-filters .ef-filter-solo-precio { width: 100% !important; }
  #ef-report-filters .ef-filter-solo-precio > .ef-label { display: none; }
  #ef-report-filters input.ef-input,
  #ef-report-filters select.ef-select { width: 100% !important; min-height: 38px; font-size: 16px; /* 16px evita el zoom de iOS */ }
  .ef-rep-filter-actions { width: 100%; }
  .ef-rep-filter-actions > .ef-btn { flex: 1; justify-content: center; min-height: 40px; }

  /* KPIs: dos por fila, compactos */
  #ef-report-kpi-row { grid-template-columns: repeat(2, minmax(0, 1fr)) !important; gap: 8px !important; }
  #ef-report-kpi-row .ef-stat-card { padding: 10px 12px !important; min-width: 0; }
  #ef-report-kpi-row .ef-stat-label { font-size: 9.5px; letter-spacing: .3px; }
  #ef-report-kpi-row .ef-stat-value { font-size: 15px !important; overflow-wrap: anywhere; }

  /* Gráfica y tarjeta de detalle */
  #ef-report-chart-container { padding: 12px 8px !important; }
  #ef-report-data-card { margin-bottom: 10px !important; }
  .ef-rep-table-title { padding: 10px 12px; font-size: 12px; }
  .ef-rep-layout-switch {
    display: inline-flex; border: 1px solid var(--ef-border); border-radius: 8px; overflow: hidden; flex: 0 0 auto;
  }
  .ef-rep-layout-switch button {
    background: var(--ef-card); border: none; padding: 5px 10px; font-size: 11px; font-weight: 700;
    color: var(--ef-text-muted); text-transform: none; letter-spacing: 0; cursor: pointer;
  }
  .ef-rep-layout-switch button.ef-active { background: var(--ef-primary); color: #fff; }
  /* Sin scroll anidado: la página es la que desplaza */
  #ef-report-table-wrapper { max-height: none !important; }
  #ef-report-print-receipt-container { padding: 12px !important; }
  #ef-report-print-receipt-container > div { padding: 14px !important; }

  /* Vista Tarjetas: cada fila del reporte se vuelve una tarjeta con
     "Etiqueta ........ valor" (las etiquetas las pone _rep_label_cells). */
  #ef-reports-view.ef-rep-cards #ef-report-table { min-width: 0 !important; width: 100%; }
  #ef-reports-view.ef-rep-cards #ef-report-thead { display: none; }
  #ef-reports-view.ef-rep-cards #ef-report-tbody > tr {
    display: block; padding: 10px 12px; border-bottom: 1px solid var(--ef-border);
  }
  #ef-reports-view.ef-rep-cards #ef-report-tbody > tr:nth-child(even) { background: #fafbfd; }
  #ef-reports-view.ef-rep-cards #ef-report-tbody > tr > td {
    display: flex; justify-content: space-between; align-items: baseline; gap: 12px;
    padding: 3px 0 !important; border: none !important; text-align: right !important;
    white-space: normal !important; min-width: 0 !important; width: auto !important; font-size: 13px;
    overflow-wrap: anywhere;
  }
  #ef-reports-view.ef-rep-cards #ef-report-tbody > tr > td::before {
    content: attr(data-label); flex: 0 0 auto; max-width: 48%;
    text-align: left; font-size: 11px; font-weight: 600; color: var(--ef-text-muted);
    text-transform: uppercase; letter-spacing: .3px;
  }
  /* La primera columna (factura, código, cliente…) hace de título de la tarjeta */
  #ef-reports-view.ef-rep-cards #ef-report-tbody > tr > td:first-child:not([colspan]) {
    font-size: 14px; font-weight: 700; padding-bottom: 5px !important;
  }
  #ef-reports-view.ef-rep-cards #ef-report-tbody > tr > td[data-label=""] { justify-content: flex-start; text-align: left !important; }
  #ef-reports-view.ef-rep-cards #ef-report-tbody > tr > td[data-label=""]::before,
  #ef-reports-view.ef-rep-cards #ef-report-tbody > tr > td:not([data-label])::before { display: none; }
  #ef-reports-view.ef-rep-cards #ef-report-tbody > tr > td:empty { display: none; }
  /* Celdas que ocupan toda la fila (detalle de Antigüedad, totales): bloque con scroll propio */
  #ef-reports-view.ef-rep-cards #ef-report-tbody > tr > td[colspan] {
    display: block; text-align: left !important; padding: 6px 0 !important; overflow-x: auto;
  }
  #ef-reports-view.ef-rep-cards #ef-report-tbody > tr > td[colspan]::before { display: none; }
  /* Antigüedad: la flecha de expandir va arriba a la izquierda */
  #ef-reports-view.ef-rep-cards #ef-report-tbody > tr.ef-aging-summary-row > td:first-child { justify-content: flex-start; padding: 0 !important; }
  #ef-reports-view.ef-rep-cards #ef-report-tbody > tr.ef-aging-summary-row > td:first-child::after {
    content: "Ver facturas"; margin-left: 6px; font-size: 11px; font-weight: 600; color: var(--ef-primary);
  }

  /* Vista Tabla: tabla completa con scroll lateral, un poco más compacta */
  #ef-reports-view:not(.ef-rep-cards) #ef-report-table { font-size: 12px; }
  #ef-reports-view:not(.ef-rep-cards) #ef-report-table .ef-th,
  #ef-reports-view:not(.ef-rep-cards) #ef-report-table .ef-td { white-space: nowrap; }
}

/* ── Mantenimiento de Clientes / Productos: lista en vivo + ficha por pestañas ── */
.ef-ml-grid { display: grid; grid-template-columns: 340px minmax(0, 1fr); gap: 24px; align-items: start; }
.ef-ml-side { box-shadow: var(--ef-shadow); padding: 16px; position: sticky; top: 64px; }
.ef-ml-main { box-shadow: var(--ef-shadow); padding: 20px; min-width: 0; }
.ef-ml-chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 4px 0 6px; }
.ef-ml-chip {
  border: 1px solid var(--ef-border); background: #fff; color: var(--ef-text-muted);
  border-radius: 14px; padding: 3px 11px; font-size: 11px; font-weight: 600; cursor: pointer;
}
.ef-ml-chip.ef-active { background: var(--ef-primary); border-color: var(--ef-primary); color: #fff; }
.ef-ml-list {
  margin-top: 8px; border: 1px solid var(--ef-border); border-radius: 8px; background: #fff;
  max-height: calc(100vh - 360px); min-height: 140px; overflow-y: auto; overscroll-behavior: contain;
}
.ef-ml-row { padding: 9px 12px; border-bottom: 1px solid #f1f5f9; cursor: pointer; border-left: 3px solid transparent; }
.ef-ml-row:last-child { border-bottom: none; }
.ef-ml-row:hover { background: #f8fafc; }
.ef-ml-row.ef-active { background: #eef2ff; border-left-color: var(--ef-primary); }
.ef-ml-title { font-size: 13px; font-weight: 600; color: var(--ef-text); overflow-wrap: anywhere; }
.ef-ml-sub { font-size: 11px; color: var(--ef-text-muted); overflow-wrap: anywhere; margin-top: 1px; }
.ef-ml-badge { display: inline-block; font-size: 10px; font-weight: 700; padding: 0 6px; border-radius: 8px; background: #e0e7ff; color: #3730a3; vertical-align: middle; }
.ef-ml-badge-off { background: #fee2e2; color: #b91c1c; }
.ef-ml-none { padding: 22px 14px; text-align: center; font-size: 12px; color: var(--ef-text-muted); }
.ef-ml-more { display: block; width: 100%; border: none; background: #f8fafc; padding: 10px; font-size: 12px; font-weight: 600; color: var(--ef-primary); cursor: pointer; }
.ef-ml-hdr { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
.ef-ml-hdr > span { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.ef-ml-back { display: none; }
.ef-ml-empty { text-align: center; color: var(--ef-text-muted); font-size: 13px; padding: 60px 16px; display: none; }
.ef-ml-tabs { display: flex; gap: 2px; border-bottom: 1px solid var(--ef-border); margin-bottom: 16px; overflow-x: auto; -webkit-overflow-scrolling: touch; }
.ef-ml-tab {
  position: relative; background: none; border: none; border-bottom: 2px solid transparent; margin-bottom: -1px;
  padding: 9px 14px; font-size: 13px; font-weight: 600; color: var(--ef-text-muted); cursor: pointer; white-space: nowrap;
}
.ef-ml-tab.ef-active { color: var(--ef-primary); border-bottom-color: var(--ef-primary); }
.ef-ml-dot { display: none; width: 7px; height: 7px; border-radius: 50%; background: #dc2626; margin-left: 5px; vertical-align: middle; }
.ef-ml-tab.ef-invalid-tab .ef-ml-dot { display: inline-block; }
.ef-ml-pane { display: none; grid-template-columns: 1fr 1fr; gap: 16px; }
.ef-ml-pane.ef-active { display: grid; }
.ef-ml-pane > * { min-width: 0; }
.ef-ml-h { grid-column: 1 / -1; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: .4px; color: var(--ef-primary); border-bottom: 1px solid var(--ef-border); padding-bottom: 4px; margin-top: 4px; }
.ef-ml-h:first-child { margin-top: 0; }
.ef-ml-pane > .ef-field-group[style*="span 2"] { grid-column: 1 / -1 !important; }
.ef-ml-invalid { border-color: #dc2626 !important; box-shadow: 0 0 0 3px rgba(220,38,38,.12) !important; }
.ef-ml-warn { font-size: 11.5px; color: #92400e; background: #fffbeb; border: 1px solid #fde68a; border-radius: 6px; padding: 5px 8px; margin-top: 4px; }
.ef-ml-note { display: none; grid-column: 1 / -1; padding: 22px 12px; text-align: center; color: var(--ef-text-muted); font-size: 12.5px; }
#ef-maint-item-relations-wrap[style*="display: none"] ~ .ef-ml-note { display: block; }
.ef-ml-actions { margin-top: 20px; text-align: right; }
@media (max-width: 900px) {
  #ef-maintenance-view { padding: 12px !important; }
  .ef-ml-grid { grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .ef-ml-side { position: static; }
  .ef-ml-list { max-height: 62vh; }
  .ef-ml-main { padding: 14px; }
  .ef-ml-grid:not(.ef-ml-form-on) .ef-ml-main { display: none; }
  .ef-ml-grid.ef-ml-form-on .ef-ml-side { display: none; }
  .ef-ml-back { display: inline-flex; }
  .ef-ml-body > div[style*="grid-template-columns"] { grid-template-columns: minmax(0, 1fr) !important; }
  .ef-ml-pane, .ef-ml-pane > div[style*="grid-template-columns"] { grid-template-columns: minmax(0, 1fr) !important; }
  #ef-maint-item-relations-wrap > div { grid-template-columns: minmax(0, 1fr) !important; gap: 18px !important; }
  .ef-ml-actions {
    position: sticky; bottom: 0; z-index: 5; background: var(--ef-card); margin: 16px -14px -14px; padding: 10px 14px;
    border-top: 1px solid var(--ef-border); display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end;
  }
  .ef-ml-actions .ef-btn { margin: 0 !important; flex: 1 1 auto; }
}

/* Mantenimiento: aprovecha el alto de la ventana, pestañas con scroll horizontal
   y encabezado fijo en la rejilla de Precios. */
#ef-maintenance-view .ef-maint-tw { max-height: max(380px, calc(100vh - 340px)); }
#ef-maintenance-view .ef-tabs-nav { overflow-x: auto; flex-wrap: nowrap; scrollbar-width: thin; }
#ef-maintenance-view .ef-tab-btn { white-space: nowrap; flex: 0 0 auto; }
#ef-maint-tab-precios thead tr:first-child th { position: sticky; top: 0; z-index: 3; height: 34px; background: var(--ef-card, #fff); box-shadow: 0 1px 0 var(--ef-border); }
#ef-maint-tab-precios thead .ef-cust-popup-filter-row td { position: sticky; top: 34px; z-index: 2; background: var(--ef-card, #fff); }
.ef-maint-price-list-required.ef-invalid { border-color: #dc2626 !important; box-shadow: 0 0 0 3px rgba(220,38,38,.12); }
.ef-price-empty { text-align: center; padding: 48px 16px !important; color: var(--ef-text-muted, #64748b); }
.ef-price-empty b { display: block; font-size: 15px; color: var(--ef-primary); margin-bottom: 4px; }
.ef-price-row-dirty > td { background: #fffbeb; }
.ef-price-row-saved > td { background: #ecfdf5; transition: background .6s; }
.ef-price-row-noprice .ef-price-input { border-color: #f59e0b; }
.ef-price-badge { display: inline-block; font-size: 10px; font-weight: 700; color: #b45309; background: #fef3c7; border-radius: 10px; padding: 1px 7px; margin-left: 6px; }
.ef-btn-save-price[disabled] { opacity: .35; cursor: default; }
.ef-fam-prices-list { width: 100%; border-collapse: collapse; font-size: 12.5px; margin-bottom: 8px; }
.ef-fam-prices-list td, .ef-fam-prices-list th { padding: 4px 8px; border-bottom: 1px solid var(--ef-border, #e2e8f0); text-align: left; }
.ef-fam-prices-list td:last-child, .ef-fam-prices-list th:last-child { text-align: right; }

/* Familias: productos (hijos) desplegados bajo cada familia */
.ef-fam-kids-btn {
  border: 1px solid #c7d2fe; background: #eef2ff; color: #3730a3; border-radius: 12px;
  padding: 1px 9px; font-size: 12px; font-weight: 700; cursor: pointer;
}
.ef-fam-kids-btn:hover { background: #e0e7ff; }
.ef-fam-kids-cell { background: #f8fafc; padding: 0 !important; }
.ef-fam-kids-box { padding: 10px 14px 12px; border-left: 3px solid var(--ef-primary); }
.ef-fam-kids-bar { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; flex-wrap: wrap; }
.ef-fam-kids-filter { max-width: 320px; font-size: 12px; padding: 4px 8px; }
.ef-fam-kids-count { font-size: 11px; color: var(--ef-text-muted); }
.ef-fam-kids-loading, .ef-fam-kids-hint { font-size: 11.5px; color: var(--ef-text-muted); padding: 6px 0; }
@media (max-width: 600px) { .ef-fam-kids-filter { max-width: none; width: 100%; } }

/* Grupo de Ítems: árbol */
.ef-ig-bar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 10px; }
.ef-ig-bar #ef-ig-search { flex: 1 1 220px; max-width: 320px; font-size: 13px; padding: 5px 9px; }
.ef-ig-bar-right { margin-left: auto; display: flex; gap: 8px; flex-wrap: wrap; }
.ef-ig-name { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ef-ig-name-group { font-weight: 700; color: var(--ef-text); }
.ef-ig-caret { width: 20px; height: 20px; line-height: 18px; text-align: center; border: none; background: #f1f5f9; border-radius: 4px; cursor: pointer; font-size: 12px; color: var(--ef-primary); padding: 0; flex: 0 0 20px; }
.ef-ig-caret:disabled { opacity: .4; cursor: default; }
.ef-ig-caret-none { background: transparent; cursor: default; }
.ef-ig-empty { font-size: 11px; color: #94a3b8; }
.ef-ig-row-off { opacity: .6; }
.ef-ig-inc { font-size: 12px; display: inline-flex; align-items: center; gap: 4px; margin: 0; cursor: pointer; }
@media (max-width: 600px) { .ef-ig-bar-right { margin-left: 0; width: 100%; } .ef-ig-bar #ef-ig-search { max-width: none; } }

/* Encabezado comprimido (ya hay detalle): resúmenes con etiquetas, en varias líneas si hace falta */
.ef-sum-k { font-size: 9.5px; font-weight: 700; text-transform: uppercase; letter-spacing: .3px; color: #94a3b8; }
.ef-sum-sep { color: #cbd5e1; }
.ef-sum-ok { color: #166534; font-weight: 700; }
.ef-header.ef-header-compact .ef-sec-summary { white-space: normal; overflow: visible; text-overflow: clip; font-size: 11.5px; line-height: 1.35; color: var(--ef-text); }
.ef-header.ef-header-compact .ef-sec-head { align-items: flex-start; padding: 7px 12px; }
.ef-header.ef-header-compact .ef-sec-title { font-size: 11px; text-transform: uppercase; letter-spacing: .4px; color: var(--ef-text-muted); }
.ef-header.ef-header-compact .ef-sections { gap: 8px; }
.ef-header.ef-header-compact .ef-sec-locked .ef-sec-chev { display: block; }
/* Fix long dropdown cut-off */
.awesomplete > ul, .awesomplete ul, .link-select-container ul {
  max-height: 250px !important;
  overflow-y: auto !important;
  z-index: 999999 !important;
}
/* Listas de resultados de los campos del encabezado (Cliente, Condición de
   Pago, Plantilla, Vendedor): al menos el ancho del campo, crecen hasta lo
   que necesite el nombre sin salirse de la pantalla y el texto largo se
   parte en líneas en vez de cortarse con "…". */
.ef-link-ctrl .awesomplete > ul {
  min-width: 100% !important;
  width: max-content !important;
  max-width: min(460px, calc(100vw - 32px)) !important;
  max-height: min(320px, 50vh) !important;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
}
.ef-link-ctrl .awesomplete > ul > li {
  white-space: normal !important;
  overflow-wrap: anywhere;
  line-height: 1.35;
}
.ef-link-ctrl .awesomplete > ul > li p { white-space: normal !important; }
/* Campo de la columna derecha de una fila doble (ej. Vendedor): la lista se
   alinea a la derecha para no salirse del borde de la pantalla. */
.ef-field-row2 > .ef-field-group:last-child .ef-link-ctrl .awesomplete > ul {
  left: auto !important; right: 0 !important;
}
@media (max-width: 480px) {
  .ef-field-row2 > .ef-field-group:last-child .ef-link-ctrl .awesomplete > ul { left: 0 !important; right: auto !important; }
}

/* Encabezado demasiado alto para quedar fijo (pantallas bajas / móvil): se
   desplaza con la página para que siempre se pueda ver completo (ver
   _setup_header_stickiness). */
.ef-header.ef-header-unstick { position: relative; }

/* ── Celular (PWA): líneas de la factura como tarjetas ─────────────
   Fila 1: descripción + quitar · Fila 2: código + almacén · Fila 3:
   cantidad, UdM, precio, importe. Las columnas ocultas por configuración
   siguen ocultas (display:none en línea). */
@media (max-width: 600px) {
  .ef-items-header { flex-wrap: wrap; gap: 8px; }
  .ef-items-header > div { flex-wrap: wrap; width: 100%; }
  #ef-barcode-scan { flex: 1 1 60%; width: auto !important; min-width: 0; }
  #ef-items-table thead { display: none; }
  #ef-items-table, #ef-items-table tbody { display: block; width: 100%; }
  #ef-items-body > tr.ef-tr {
    display: grid; grid-template-columns: 1fr 1fr 1fr 1fr; gap: 4px 8px;
    padding: 10px 12px; border-bottom: 6px solid #f1f5f9; position: relative;
  }
  #ef-items-body > tr.ef-tr > td { padding: 0; border: 0; min-width: 0; }
  #ef-items-body > tr.ef-tr > td:nth-child(1) { display: none; }
  #ef-items-body > tr.ef-tr > td:nth-child(3) { grid-column: 1 / 4; grid-row: 1; }
  #ef-items-body > tr.ef-tr > td:nth-child(3) .ef-item-desc { font-weight: 700; }
  #ef-items-body > tr.ef-tr > td:nth-child(14) { grid-column: 4; grid-row: 1; text-align: right; }
  #ef-items-body > tr.ef-tr > td:nth-child(2) { grid-column: 1 / 3; grid-row: 2; }
  #ef-items-body > tr.ef-tr > td:nth-child(4) { grid-column: 3 / 5; grid-row: 2; }
  #ef-items-body > tr.ef-tr > td:nth-child(5) { grid-column: 1; grid-row: 3; }
  #ef-items-body > tr.ef-tr > td:nth-child(6) { grid-column: 2; grid-row: 3; }
  #ef-items-body > tr.ef-tr > td:nth-child(7) { grid-column: 3; grid-row: 3; }
  #ef-items-body > tr.ef-tr > td:nth-child(9) { grid-column: 4; grid-row: 3; }
  #ef-items-body > tr.ef-tr > td:nth-child(8),
  #ef-items-body > tr.ef-tr > td:nth-child(n+10):not(:nth-child(14)) { grid-column: span 2; }
  #ef-items-body > tr.ef-tr > td:nth-child(5)::before { content: "Cant."; }
  #ef-items-body > tr.ef-tr > td:nth-child(6)::before { content: "UdM"; }
  #ef-items-body > tr.ef-tr > td:nth-child(7)::before { content: "Precio"; }
  #ef-items-body > tr.ef-tr > td:nth-child(8)::before { content: "Desc %"; }
  #ef-items-body > tr.ef-tr > td:nth-child(9)::before { content: "Importe"; }
  #ef-items-body > tr.ef-tr > td:nth-child(10)::before { content: "Recargo"; }
  #ef-items-body > tr.ef-tr > td:nth-child(11)::before { content: "Total c/rec."; }
  #ef-items-body > tr.ef-tr > td::before { display: block; font-size: 10px; font-weight: 700; color: var(--ef-text-muted); text-transform: uppercase; letter-spacing: .3px; text-align: left; }
  #ef-items-body > tr.ef-tr > td:nth-child(9) .ef-amount { font-weight: 800; color: #153375; }
  #ef-items-body > tr.ef-tr .fx-uom-sel, #ef-items-body > tr.ef-tr .fx-uom-tag { min-width: 0 !important; width: 100%; }
  #ef-items-body > tr.ef-tr-lm-detail { display: block; }
  #ef-payments-table { min-width: 0; }
  #ef-payments-table .ef-td:first-child, #ef-payments-table .ef-th:first-child { display: none; }
  .ef-payments-actions { flex-wrap: wrap; gap: 8px; }
  .ef-footer-inner { flex-wrap: wrap; }
  .ef-footer-inner > * { flex: 1 1 100%; min-width: 0 !important; max-width: 100%; }
  .ef-totals { min-width: 0 !important; width: 100%; }
  .ef-payments-actions .ef-btn { flex: 1 1 auto; justify-content: center; }
}

/* Móvil táctil: con letra < 16px iOS hace zoom al enfocar un campo y la
   página queda descuadrada. */
@media (max-width: 600px) and (pointer: coarse) {
  .ef-input, .ef-select, .ef-textarea, .ef-cell-input,
  .ef-link-ctrl input, .ef-search-input, #ef-barcode-scan { font-size: 16px !important; }
  .ef-autocomplete-item { padding: 10px 12px; }
}
		`;
		$("<style>").attr("id", "ef-styles").html(css).appendTo("head");
	}

	// -----------------------------------------------------------------------
	// Header Controls (Frappe ControlLink)
	// -----------------------------------------------------------------------

	_setup_header_controls() {
		// Establecimiento <select>
		const $est = this.$body.find("#ef-establecimiento");
		$est.empty();
		$est.append(`<option value="">-- Seleccionar Establecimiento --</option>`);
		const establishments = this.defaults.establishments || [];
		establishments.forEach((e) => {
			$est.append(`<option value="${e.establecimiento_id}">${e.establecimiento_id} - ${e.nombre_establecimiento}</option>`);
		});
		$est.on("change", () => {
			this.doc.bfel_establecimiento = $est.val();
			this._mark_dirty();
			this._load_naming_series_for_selected_establishment();
		});

		// Naming series <select>
		const $ns = this.$body.find("#ef-naming-series");
		$ns.on("change", () => {
			this.doc.naming_series = $ns.val();
			this._mark_dirty();
		});

		// Lista de Precios <select> — solo visible si el usuario puede elegir
		// entre varias (ver _load_price_list_selector). El cambio re-cotiza.
		this.$body.find("#ef-price-list").on("change", (e) => {
			this.doc.selling_price_list = e.target.value || "";
			this._mark_dirty();
			this._reprice_all_items();
			this._load_recargo_context();
			this._cod_sync_from_list(this.doc.selling_price_list);
		});
		this._load_price_list_selector();
		this._load_cod_links();
		this._setup_currency_controls();

		// Link fields vía Frappe ControlLink
		this._make_link_ctrl("customer", "Customer", true);
		this._make_link_ctrl("payment_terms_template", "Payment Terms Template", false);
		this._make_link_ctrl("taxes_and_charges", "Sales Taxes and Charges Template", false);
		this._make_link_ctrl("sales_partner", "Sales Partner", false);

		// Fecha de emisión
		this.$body.find("#ef-posting-date").on("change", (e) => {
			this.doc.posting_date = e.target.value;
			const g = this._work_gate || {};
			if ((g.cerrados || []).includes(e.target.value)
				|| ((g.cerrados_serie || {})[e.target.value] || []).includes(this.doc.naming_series)) {
				frappe.show_alert({
					message: `El día ${frappe.datetime.str_to_user(e.target.value)} ya tiene Cierre Diario cerrado: no se puede facturar con esa fecha. Pida a Gerencia que reabra el cierre.`,
					indicator: "red",
				}, 8);
			}
			if (this.doc.payment_terms_template) {
				this._on_payment_terms_change(this.doc.payment_terms_template);
			} else {
				if (this.doc.due_date && this.doc.due_date < this.doc.posting_date) {
					this.doc.due_date = this.doc.posting_date;
					this.$body.find("#ef-due-date").val(this.doc.due_date);
				}
			}
			this._mark_dirty();
		});

		// Fecha vencimiento
		this.$body.find("#ef-due-date").on("change", (e) => {
			const val = e.target.value;
			if (val && this.doc.posting_date && val < this.doc.posting_date) {
				frappe.show_alert({
					message: "La fecha de vencimiento no puede ser anterior a la fecha de emisión.",
					indicator: "orange"
				});
				this.doc.due_date = this.doc.posting_date;
				this.$body.find("#ef-due-date").val(this.doc.due_date);
			} else {
				this.doc.due_date = val;
			}
			this._mark_dirty();
		});

		// Identificación (FEL): NIT / CUI / PASAPORTE / CF
		this.$body.find("#ef-bfel-identificacion").on("change", (e) => {
			this.doc.bfel_identificacion = e.target.value;
			this._mark_dirty();
			this._lookup_bfel_identificacion_name(this.$body.find("#ef-bfel-nit").val());
		});

		// ID Receptor (FEL)
		this.$body.find("#ef-bfel-nit").on("change input", (e) => {
			this.doc.bfel_nit = e.target.value;
			this._mark_dirty();
		});
		this.$body.find("#ef-bfel-nit").on("change", (e) => {
			this._lookup_bfel_identificacion_name(e.target.value);
		});

		// Nombre para factura
		this.$body.find("#ef-bfel-nombre").on("change input", (e) => {
			this.doc.bfel_nombre = e.target.value;
			this._mark_dirty();
		});
		// Nunca en blanco: mismo default que el servidor (cliente_generico.default_bfel_nombre).
		this.$body.find("#ef-bfel-nombre").on("blur", (e) => {
			if (e.target.value.trim()) return;
			const nit = (this.$body.find("#ef-bfel-nit").val() || "").trim().toUpperCase();
			const nombre = (!nit || nit === "CF" || nit === "C/F") ? "Consumidor Final" : (this.doc.customer_name || "Consumidor Final");
			e.target.value = nombre;
			this.doc.bfel_nombre = nombre;
			this._mark_dirty();
		});

		// bfel_status
		this.$body.find("#ef-bfel-status").on("change", (e) => {
			this.doc.bfel_status = e.target.value;
			this._mark_dirty();
		});

		// bfel_escenario_exento
		this.$body.find("#ef-bfel-escenario-exento").on("change", (e) => {
			this.doc.bfel_escenario_exento = e.target.value;
			this._mark_dirty();
		});

		// Terms
		this.$body.find("#ef-terms").on("change input", (e) => {
			this.doc.terms = e.target.value;
			this._mark_dirty();
		});

	}

	_load_naming_series_for_selected_establishment(callback) {
		const comp = this.doc.company || this.defaults.company || "";
		const est = this.$body.find("#ef-establecimiento").val();
		if (!comp || !est) {
			const $ns = this.$body.find("#ef-naming-series");
			$ns.empty();
			this.doc.naming_series = "";
			if (callback) callback();
			return;
		}

		frappe.call({
			method: "facex_multi.api.invoice.get_compatible_series",
			args: { company: comp, establecimiento: est },
			callback: (r) => {
				const series = r.message || [];
				const $ns = this.$body.find("#ef-naming-series");
				$ns.empty();
				series.forEach((s) => $ns.append(`<option value="${s}">${s}</option>`));
				
				// Mantener la serie actual si es válida para este establecimiento, sino elegir la primera
				if (this.doc.naming_series && series.includes(this.doc.naming_series)) {
					$ns.val(this.doc.naming_series);
				} else {
					const first_val = series[0] || "";
					$ns.val(first_val);
					this.doc.naming_series = first_val;
				}
				if (callback) callback();
			}
		});
	}

	// Pone en un Link el valor que trae el documento (nuevo, cargado, duplicado
	// o releído del servidor) SIN pasar por set_value. set_value valida el link
	// contra el servidor (asíncrono) y al terminar dispara el change → con una
	// cotización recuperada eso podía correr _on_customer_change y reemplazar
	// lista de precios, condición de pago y vendedor por los del cliente o del
	// usuario, o dejar en el control el valor del documento anterior (Frappe
	// ignora un set_value mientras otro está validando) y grabarlo después
	// (_build_save_payload lee el control). El valor ya viene validado del
	// servidor, así que basta con mostrarlo.
	_set_ctrl_from_doc(fieldname, value) {
		const ctrl = this.controls[fieldname];
		if (!ctrl) return;
		ctrl.inside_change_event = false;
		if (ctrl.set_input) ctrl.set_input(value);
		else ctrl.value = value;
		ctrl.last_value = value;
		if (ctrl.set_mandatory) ctrl.set_mandatory(value);
		if (ctrl.set_invalid) ctrl.set_invalid();
	}

	_make_link_ctrl(fieldname, options_doctype, required) {
		const $container = this.$body.find(`[data-ctrl="${fieldname}"]`);
		if (!$container.length) return;

		const get_query_fn = () => {
			const comp = this.doc.company || this.defaults.company || "";
			if (options_doctype === "Customer" || options_doctype === "Sales Partner") {
				return {
					or_filters: [
						["bfel_company", "=", comp],
						["bfel_company_null", "=", 0],
					],
				};
			} else if (options_doctype === "Sales Taxes and Charges Template") {
				return {
					filters: {
						company: comp
					}
				};
			} else if (options_doctype === "Warehouse") {
				return {
					filters: {
						company: comp
					}
				};
			}
			return {};
		};

		const ctrl = frappe.ui.form.make_control({
			parent: $container[0],
			df: {
					only_select: 1,
				label: fieldname,
				fieldtype: "Link",
				fieldname: fieldname,
				options: options_doctype,
				reqd: required ? 1 : 0,
				in_list_view: 0,
				only_input: options_doctype === "Customer" ? 1 : 0,
				get_query: get_query_fn
			},
			render_input: true,
			only_input: false,
		});
		ctrl.get_query = get_query_fn;
		ctrl.refresh();
		this.controls[fieldname] = ctrl;

		// Vendedor bloqueado: el usuario está limitado a un Socio de Ventas
		// (socio_venta_por_defecto en FacEx Settings) y no puede cambiarlo.
		if (fieldname === "sales_partner" && this.defaults && this.defaults.default_sales_partner_locked) {
			const fixed = this.defaults.default_sales_partner || "";
			this.doc.sales_partner = fixed;
			ctrl.set_value(fixed);
			ctrl.df.read_only = 1;
			if (ctrl.set_disp_area) ctrl.set_disp_area(fixed);
			ctrl.refresh();
			if (ctrl.$input) ctrl.$input.prop("readonly", true).css("background", "#f8fafc");
		}

		const _onCtrlChange = () => {
			setTimeout(() => {
				const val = ctrl.get_value() || "";
				if (this.doc[fieldname] === val) return;
				this.doc[fieldname] = val;
				if (fieldname === "customer") this._on_customer_change(val);
				if (fieldname === "payment_terms_template") this._on_payment_terms_change(val);
				if (fieldname === "taxes_and_charges") this._on_taxes_change(val);
				if (fieldname === "sales_partner") {
					this._sales_partner_is_default = false;
					this._sales_partner_from_customer = false;
				}
				this._mark_dirty();
			}, 50);
		};
		if (ctrl && ctrl.$input) {
			ctrl.$input.on("change blur awesomplete-selectcomplete", _onCtrlChange);
		}
		ctrl.df.change = _onCtrlChange;
	}

	// Consulta el nombre registrado para el ID Receptor ingresado (BFEL Settings ->
	// url_retorna_cliente para NIT, url_retorna_cui para CUI; solo aplica si el
	// certificador es Grupo CDS) y lo asigna automáticamente en "Nombre para Factura".
	// PASAPORTE y CF no tienen consulta automática.
	_lookup_bfel_identificacion_name(identificacion) {
		identificacion = (identificacion || "").trim();
		const tipo = this.$body.find("#ef-bfel-identificacion").val();
		if (!identificacion || (tipo !== "NIT" && tipo !== "CUI")) return;

		frappe.call({
			method: "facex_multi.api.customer.lookup_identificacion_name",
			args: { identificacion, tipo, company: this.doc.company || this.defaults.company || "" },
			callback: (r) => {
				const res = r.message || {};
				if (res.found && res.customer_name) {
					this.doc.bfel_nombre = res.customer_name;
					this.$body.find("#ef-bfel-nombre").val(res.customer_name);
					this._mark_dirty();
				}
			}
		});
	}

	// Vendedor al elegir cliente. Con vendedor bloqueado no se toca. Si el
	// cliente trae Socio de Ventas y el actual es un default (no elegido a
	// mano), se toma el del cliente. Si no trae y el actual venía del cliente
	// anterior, se vuelve al default del usuario (o vacío, y la validación
	// obliga a elegirlo) en lugar de arrastrar el vendedor de otro cliente.
	_apply_customer_sales_partner(customer_sp) {
		if (this.defaults && this.defaults.default_sales_partner_locked) return;
		let next = null;
		if (customer_sp) {
			if (!this.doc.sales_partner || this._sales_partner_is_default) {
				next = customer_sp;
				this._sales_partner_from_customer = true;
			}
		} else if (this._sales_partner_is_default && this._sales_partner_from_customer) {
			next = (this.defaults && this.defaults.default_sales_partner) || "";
			this._sales_partner_from_customer = false;
		}
		if (next === null) return;
		this.doc.sales_partner = next;
		this._sales_partner_is_default = true;
		if (this.controls.sales_partner) this.controls.sales_partner.set_value(next);
	}

	// Documento cargado o duplicado: el vendedor guardado es una elección y no
	// se reemplaza al cambiar de cliente; sin vendedor, se acepta el del cliente.
	_reset_sales_partner_origin() {
		this._sales_partner_is_default = !this.doc.sales_partner;
		this._sales_partner_from_customer = false;
	}

	_on_customer_change(customer) {

		if (!customer) {
			// El vendedor NO se borra: vaciar el cliente para escribir o crear
			// otro dejaba la venta sin vendedor (FACT-NEKO-BC-A-0173). Al elegir
			// el cliente nuevo se decide en la rama de abajo.
			this.doc.customer_name = "";
			this.doc.bfel_nombre = "";
			this.doc.bfel_identificacion = "";
			this.$body.find("#ef-customer-name").val("");
			this.$body.find("#ef-bfel-nombre").val("");
			this.$body.find("#ef-bfel-identificacion").val("");
			this._update_header_sections();
			return;
		}
		frappe.call({
			method: "frappe.client.get_value",
			args: {
				doctype: "Customer",
				filters: { name: customer },
				fieldname: ["tax_id", "bfel_id_receptor", "bfel_identificacion", "payment_terms", "customer_name", "default_sales_partner", "default_price_list"],
			},
			callback: (r) => {
				if (!r.exc && r.message) {
					const cname = r.message.customer_name || customer;
					this.doc.customer_name = cname;

					// Actualizar siempre "Nombre para Factura" al cambiar/seleccionar cliente
					this.doc.bfel_nombre = cname;
					this.$body.find("#ef-bfel-nombre").val(cname);

					// Al cambiar de cliente se hereda su lista; si no tiene, la
					// lista por defecto del usuario (FacEx Settings) y, si
					// tampoco, se deja la actual. Después de heredarla el
					// usuario puede cambiarla a mano y esa elección es la que
					// se factura (ver save_invoice).
					const _prevList = this.doc.selling_price_list || "";
					this._customer_price_list = r.message.default_price_list || "";
					this.doc.selling_price_list =
						r.message.default_price_list
						|| this.defaults.default_price_list
						|| this.doc.selling_price_list
						|| "";
					this._sync_price_list_selector();
					if ((this.doc.selling_price_list || "") !== _prevList) {
						this._reprice_all_items();
						this._load_recargo_context();
						this._cod_sync_from_list(this.doc.selling_price_list);
					}
					// Multimoneda: moneda del cliente (fija o la suya por defecto).
					this._apply_customer_currency(customer);

					this.doc.bfel_identificacion = r.message.bfel_identificacion || "";
					this.$body.find("#ef-bfel-identificacion").val(this.doc.bfel_identificacion);

					const nit = r.message.bfel_id_receptor || r.message.tax_id;
					if (nit) {
						this.doc.bfel_nit = nit;
						this.$body.find("#ef-bfel-nit").val(nit);
					}

					if (r.message.payment_terms && !this.doc.payment_terms_template) {
						this.doc.payment_terms_template = r.message.payment_terms;
						if (this.controls.payment_terms_template) {
							this.controls.payment_terms_template.set_value(r.message.payment_terms);
						}
						this._on_payment_terms_change(r.message.payment_terms);
					}

					this._apply_customer_sales_partner(r.message.default_sales_partner || "");

					if (!this.doc.taxes_and_charges && this.defaults.default_taxes_and_charges) {
						this.doc.taxes_and_charges = this.defaults.default_taxes_and_charges;
						if (this.controls.taxes_and_charges) {
							this.controls.taxes_and_charges.set_value(this.defaults.default_taxes_and_charges);
						}
						this._fetch_tax_template(this.doc.taxes_and_charges);
					}
					this._maybe_autoselect_establecimiento();
					this._update_header_sections();
				}
			},
		});
	}

	// Si la compañía activa solo tiene un Establecimiento configurado en
	// BFEL Settings > Datos Empresa > Establecimientos, lo selecciona de una
	// vez al elegir cliente para que el usuario no tenga que marcarlo a mano.
	// Si hay más de uno, se deja la selección manual como hasta ahora.
	_maybe_autoselect_establecimiento() {
		const establishments = this.defaults.establishments || [];
		if (establishments.length !== 1) return;

		const $est = this.$body.find("#ef-establecimiento");
		if ($est.val()) return; // ya tiene uno seleccionado, no lo pisamos

		const only = establishments[0].establecimiento_id;
		$est.val(only);
		this.doc.bfel_establecimiento = only;
		this._load_naming_series_for_selected_establishment(() => {
			this._update_header_sections();
		});
		this._mark_dirty();
	}

	_on_payment_terms_change(tpl_name) {
		this.doc.payment_terms_template = tpl_name;
		this._cod_sync_from_terms(tpl_name);
		if (!tpl_name) {
			this.doc.due_date = this.doc.posting_date || frappe.datetime.get_today();
			this.$body.find("#ef-due-date").val(this.doc.due_date);
			return;
		}
		frappe.call({
			method: "frappe.client.get",
			args: { doctype: "Payment Terms Template", name: tpl_name },
			callback: (r) => {
				if (r.message && r.message.terms && r.message.terms.length > 0) {
					const lastTerm = r.message.terms[r.message.terms.length - 1];
					const creditDays = parseInt(lastTerm.credit_days || 0);
					const posting = this.doc.posting_date || frappe.datetime.get_today();
					const due = frappe.datetime.add_days(posting, creditDays);
					this.doc.due_date = due;
					this.$body.find("#ef-due-date").val(due);
				}
			},
		});
	}


	// ── Contra Entrega: Condición de Pago ⇄ Lista de Precios ───────────────
	// Elegir la condición marcada "Es Condición de Pago Contra Entrega" cambia
	// la lista a la marcada "Es Lista de Contra Entrega" (vínculo explícito en
	// Payment Terms Template.custom_lista_precios_contra_entrega) y al revés.
	// Al salir de una de las dos se restaura el valor anterior no-COD para no
	// dejar estados mezclados (condición COD con lista normal o viceversa).
	_load_cod_links() {
		frappe.call({
			method: "facex_multi.api.invoice.get_contra_entrega_links",
			args: { company: this.doc.company || this.defaults.company || "" },
			callback: (r) => { this._cod_links = r.message || { terms: [], lists: [], map: {} }; },
		});
	}

	_cod_is_terms(t) { return !!t && !!this._cod_links && (this._cod_links.terms || []).indexOf(t) !== -1; }
	_cod_is_list(l) { return !!l && !!this._cod_links && (this._cod_links.lists || []).indexOf(l) !== -1; }

	_cod_list_for_terms(t) {
		const L = this._cod_links || {};
		if (L.map && L.map[t]) return L.map[t];
		const lists = L.lists || [];
		if (lists.length === 1) return lists[0];
		if (lists.length > 1) {
			frappe.show_alert({
				message: __("Hay varias listas Contra Entrega: configure \"Lista de Precios Contra Entrega\" en la condición de pago {0}.", [t]),
				indicator: "orange",
			}, 7);
		}
		return "";
	}

	_cod_terms_for_list(l) {
		const L = this._cod_links || {};
		const explicit = Object.keys(L.map || {}).find((t) => L.map[t] === l);
		return explicit || (L.terms || [])[0] || "";
	}

	_cod_sync_from_terms(tpl) {
		tpl = tpl || "";
		if (this._cod_syncing || !this._cod_links || tpl === (this._cod_last_terms || "")) return;
		this._cod_last_terms = tpl;
		const cur = this.doc.selling_price_list || "";
		if (this._cod_is_terms(tpl)) {
			if (this._cod_is_list(cur)) return;
			const target = this._cod_list_for_terms(tpl);
			if (!target) return;
			this._cod_prev_list = cur;
			this._cod_set_price_list(target, __("Lista de precios cambiada a {0} (condición Contra Entrega).", [target]));
		} else if (this._cod_is_list(cur)) {
			const back = this._cod_prev_list || this._customer_price_list || this.defaults.default_price_list || "";
			if (back && back !== cur && !this._cod_is_list(back)) {
				this._cod_set_price_list(back, __("Lista de precios restaurada a {0}.", [back]));
			}
		}
	}

	_cod_sync_from_list(list) {
		list = list || "";
		if (this._cod_syncing || !this._cod_links || list === (this._cod_last_list || "")) return;
		this._cod_last_list = list;
		const cur = this.doc.payment_terms_template || "";
		if (this._cod_is_list(list)) {
			if (this._cod_is_terms(cur)) return;
			const target = this._cod_terms_for_list(list);
			if (!target) return;
			this._cod_prev_terms = cur;
			this._cod_set_terms(target, __("Condición de pago cambiada a {0} (lista Contra Entrega).", [target]));
		} else if (this._cod_is_terms(cur)) {
			const back = this._cod_prev_terms !== undefined ? this._cod_prev_terms : (this.defaults.default_payment_terms_template || "");
			if (back !== cur && !this._cod_is_terms(back)) {
				this._cod_set_terms(back, back ? __("Condición de pago restaurada a {0}.", [back]) : __("Condición de pago Contra Entrega quitada."));
			}
		}
	}

	_cod_set_price_list(name, msg) {
		this._cod_syncing = true;
		try {
			this.doc.selling_price_list = name;
			this._cod_last_list = name;
			this._sync_price_list_selector();
			this._reprice_all_items();
			this._load_recargo_context();
			this._mark_dirty();
			if (msg) frappe.show_alert({ message: msg, indicator: "blue" }, 5);
		} finally {
			this._cod_syncing = false;
		}
	}

	_cod_set_terms(name, msg) {
		this._cod_syncing = true;
		try {
			this.doc.payment_terms_template = name;
			this._cod_last_terms = name;
			if (this.controls.payment_terms_template) this.controls.payment_terms_template.set_value(name);
			this._on_payment_terms_change(name);
			this._mark_dirty();
			if (msg) frappe.show_alert({ message: msg, indicator: "blue" }, 5);
		} finally {
			this._cod_syncing = false;
		}
	}

	_on_taxes_change(tpl_name) {
		this.doc.taxes_and_charges = tpl_name;
		this._toggle_escenario_exento(tpl_name);
		this._fetch_tax_template(tpl_name);
	}

	_fetch_tax_template(tpl_name) {
		if (!tpl_name) {
			this.doc._taxes_template = null;
			this._update_local_footer();
			return;
		}
		frappe.call({
			method: "frappe.client.get",
			args: { doctype: "Sales Taxes and Charges Template", name: tpl_name },
			callback: (r) => {
				this.doc._taxes_template = (r.message && r.message.taxes) ? r.message.taxes : [];
				this._update_local_footer();
			},
		});
	}

	_toggle_escenario_exento(tpl_name) {
		const isExe = (tpl_name || "").substring(0, 3).toUpperCase() === "EXE";
		const $row = this.$body.find("#ef-row-escenario");
		const $sel = this.$body.find("#ef-bfel-escenario-exento");
		if (isExe) {
			$row.css("display", "flex");
			$sel.prop("disabled", false);
		} else {
			$row.css("display", "none");
			$sel.val("").prop("disabled", true);
			this.doc.bfel_escenario_exento = "";
		}
	}

	// -----------------------------------------------------------------------
	// Dirty state tracking
	// -----------------------------------------------------------------------

	_mark_dirty() {
		this._dirty = true;
		this._update_action_bar_state();
		this._update_header_sections();
	}

	// -----------------------------------------------------------------------
	// Items Table
	// -----------------------------------------------------------------------

	_setup_item_table() {
		this.$body.find("#ef-add-row").on("click", () => this._add_item_row());

		this.$body.find("#ef-flete-check").on("change", (e) => this._toggle_flete(e.target.checked));
		this.$body.find("#ef-flete-amount").on("change input", (e) => {
			if (!this._recargo_ctx || !this._recargo_ctx.puede_editar_flete) return;
			this.doc.facex_flete_amount = parseFloat(e.target.value) || 0;
			// Editado a mano: no re-cotizar al cambiar de lista (el servidor lo audita)
			this._flete_manual = Math.abs(this.doc.facex_flete_amount - (parseFloat(this._recargo_ctx.flete_rate) || 0)) > 0.005;
			this._mark_dirty();
			this._update_local_footer();
		});

		// Cámara del celular (PWA): lee el código y lo manda por el mismo camino del lector.
		facex_multi.scanner.attach(this.$body.find("#ef-barcode-scan"));

		// Escaneo de código de barras / QR: agrega la línea automáticamente,
		// o suma 1 a la cantidad si el producto ya está en la lista.
		this.$body.find("#ef-barcode-scan").on("keydown", (e) => {
			if (e.key !== "Enter") return;
			e.preventDefault();
			const $input = this.$body.find("#ef-barcode-scan");
			const code = $input.val().trim();
			if (!code) return;
			// QR de modo Entero / Fracción: cambia el modo, no busca producto.
			const ctl = facex_multi.fraccion.control_code(this._frac_cfg(), code);
			if (ctl) {
				this._set_frac_mode(ctl, true);
				this._focus_barcode_scan();
				return;
			}
			$input.prop("disabled", true);
			frappe.call({
				method: "facex_multi.api.item.find_item_by_code",
				args: { txt: code, company: this.doc.company || this.defaults.company || "" },
				callback: (r) => {
					$input.prop("disabled", false);
					if (!r.message) {
						this._focus_barcode_scan();
						frappe.show_alert({ message: __("Producto no encontrado para el código {0}.", [code]), indicator: "orange" });
						return;
					}
					this._add_or_increment_item(r.message, { from_scan: true });
				},
				error: () => {
					// Falló la consulta: se conserva el código y se deja seleccionado
					// para que una nueva lectura lo sobrescriba.
					$input.prop("disabled", false);
					this._focus_barcode_scan({ clear: false });
				},
			});
		});

		// Lectura continua: si un diálogo (serie, adenda, artículo en par) se
		// quedó con el foco, el cursor vuelve al campo de escaneo al cerrarse.
		$(document).off("hidden.bs.modal.efscan").on("hidden.bs.modal.efscan", () => {
			if (!this._scan_refocus_pending) return;
			this._focus_barcode_scan({ delay: 180 });
		});
	}

	// Devuelve el cursor al campo de escaneo para dejarlo listo para la
	// siguiente lectura. Si en ese momento hay un diálogo abierto (serie,
	// adenda, artículo en par) se marca pendiente y se reintenta al cerrarse.
	_focus_barcode_scan(opts = {}) {
		const $input = this.$body.find("#ef-barcode-scan");
		if (!$input.length) return;
		if (opts.clear !== false) $input.val("");
		const apply = () => {
			if ($(".modal:visible").length) {
				this._scan_refocus_pending = true;
				return;
			}
			this._scan_refocus_pending = false;
			const el = this.$body.find("#ef-barcode-scan")[0];
			if (!el || !$(el).is(":visible") || el.disabled) return;
			el.focus();
			try { el.select(); } catch (err) { /* algunos navegadores no permiten select() */ }
		};
		// Inmediato para no perder ninguna tecla, y una reafirmación diferida
		// por si un render posterior o un diálogo se llevó el foco.
		apply();
		clearTimeout(this._scan_focus_timer);
		this._scan_focus_timer = setTimeout(apply, opts.delay !== undefined ? opts.delay : 60);
	}

	// Aviso de que la lectura se acumuló en una línea que ya existía: mensaje
	// con el número de línea y la cantidad nueva, destello en la fila y la trae
	// a la vista — sin quitarle el cursor al lector.
	_notify_row_merged(idx, row, movedFrom = -1) {
		const nombre = row.item_name || row.item_code || "";
		const qty = Math.round((parseFloat(row.qty) || 0) * 1000) / 1000;
		frappe.show_alert(
			{
				message: movedFrom > 0
					? __("{0} subió de la línea {1} a la 1 — cantidad: {2}", [nombre, movedFrom + 1, qty])
					: __("{0} ya estaba en la línea {1} — cantidad: {2}", [nombre, idx + 1, qty]),
				indicator: "blue",
			},
			5
		);
		const $tr = this.$body.find(`#ef-row-${idx}`);
		if (!$tr.length) return;
		$tr.removeClass("ef-tr-merged");
		void $tr[0].offsetWidth; // reinicia la animación si el aviso se repite
		$tr.addClass("ef-tr-merged");
		clearTimeout(this._merged_flash_timer);
		this._merged_flash_timer = setTimeout(() => $tr.removeClass("ef-tr-merged"), 1700);
		if ($tr[0].scrollIntoView) $tr[0].scrollIntoView({ block: "nearest", behavior: "smooth" });
	}

	// Agrega una nueva línea para el ítem escaneado, o suma 1 a la cantidad
	// si ya existe en la lista (salvo que maneje número de serie). Cuando
	// viene de una lectura, el cursor regresa al campo de escaneo en vez de
	// quedarse en la fila, para poder escanear el siguiente producto de una.
	_add_or_increment_item(it, opts = {}) {
		const from_scan = !!opts.from_scan;
		// Entero/Fracción: en modo fracción el producto entra en su unidad de
		// fracción (ej. Media Docena) y la llave de la línea es (código, fracción):
		// nunca suma a la línea de enteros del mismo código.
		const F = facex_multi.fraccion;
		const cfg = this._frac_cfg();
		let wantFrac = false;
		if (this._frac_mode === "fraccion" && F.on(cfg)) {
			if (F.admite(cfg, it.stock_uom)) wantFrac = true;
			else frappe.show_alert({ message: `${_esc(it.item_name || it.item_code)} (${_esc(it.stock_uom || "")}) no admite ${_esc(cfg.uom)}: se agregó entero.`, indicator: "orange" }, 5);
		}
		if (!it.has_serial_no) {
			let idx = this.doc.items.findIndex((row) => row.item_code === it.item_code && F.is_frac(cfg, row) === wantFrac);
			if (idx !== -1) {
				const row = this.doc.items[idx];
				row.qty = (parseFloat(row.qty) || 0) + 1;
				// «Líneas nuevas al inicio» (Configuración de Compañía): la línea
				// re-escaneada sube a la primera posición para ubicarla sin scroll.
				const movedFrom = (this._lines_on_top() && idx > 0) ? idx : -1;
				if (movedFrom > 0) {
					this.doc.items.splice(idx, 1);
					this.doc.items.unshift(row);
				}
				if (movedFrom > 0) idx = 0;
				this._render_items();
				this._update_local_footer();
				this._mark_dirty();
				if (from_scan) {
					// Lecturas seguidas del mismo código = conteo normal, en
					// silencio. El aviso es para cuando la lectura regresa a una
					// línea anterior después de haber pasado por otros productos:
					// esa línea puede estar fuera de la vista y el operador no
					// tiene forma de saber que su lectura sí entró.
					const repite = this._last_scan_item_code === it.item_code;
					this._last_scan_item_code = it.item_code;
					if (!repite || movedFrom > 0) this._notify_row_merged(idx, row, movedFrom);
					this._focus_barcode_scan();
				} else {
					this.$body.find(`#ef-row-${idx} .ef-qty`).trigger("focus");
				}
				return;
			}
		}
		if (from_scan) this._last_scan_item_code = it.item_code;
		const newIdx = this._add_item_row(
			{ item_code: it.item_code, uom: wantFrac ? cfg.uom : "", _stock_uom: it.stock_uom || "" },
			{ focus: !from_scan }
		);
		this._fetch_item_details(newIdx, it.item_code, { from_scan });
	}

	_render_items() {
		this._apply_header_compact();
		const $tbody = this.$body.find("#ef-items-body");
		$tbody.empty();

		if (!this.doc.items || this.doc.items.length === 0) {
			this.$body.find("#ef-items-empty").show();
			return;
		}
		this.$body.find("#ef-items-empty").hide();

		this.doc.items.forEach((item, idx) => {
			$tbody.append(this._item_row_html(idx, item));
			this._bind_row_events(idx);
		});
		this._apply_column_visibility();
	}

	_item_row_html(idx, item) {
		const base_rate = item.price_list_rate !== undefined && item.price_list_rate !== null && parseFloat(item.price_list_rate) > 0 ? parseFloat(item.price_list_rate) : (parseFloat(item.rate) || 0);
		const amount = this._calc_amount(item.qty, base_rate, item.discount_percentage);
		const _recargo = this._row_recargo(item);
		const _no_stock = item.is_stock_item && (item._no_stock || !item.warehouse);
		const _no_stock_cls = _no_stock ? " ef-tr-no-stock" : "";
		const _no_stock_badge = _no_stock
			? `<span class="ef-no-stock-badge">${!item.warehouse ? "Sin bodega" : "Sin stock"}</span>`
			: "";
		const _exe_badge = this._row_is_tax_exempt(item)
			? `<span class="ef-exe-badge" title="Exento de IVA según la ficha del producto (familia GENERICO): no se calcula impuesto en esta fila">EXE</span>`
			: "";

		// Botón adenda DIGECAM — solo para ARMAS y MUNICIÓN
		const _grupo = item._item_group || item.item_group || "";
		let _adenda_td = '<td class="ef-td ef-td-adenda ef-col-adenda"></td>';
		if (_grupo === "ARMAS" || _grupo === "MUNICIÓN") {
			const _ok = _grupo === "ARMAS"
				? !!(item.tenencia_1 && item.tenencia_2 && item.codigo && item.oficio && item.expediente && item.serial_no)
				: !!(item.custom_tenencia_municion && item.custom_codigo_cliente_municion && item.lote && item.licencia && item.autorizacion);
			const _cls   = _ok ? "ef-adenda-ok" : "ef-adenda-pending";
			const _lbl   = _ok ? "&#10003;&nbsp;Adenda" : "&#9888;&nbsp;Adenda";
			const _title = _ok ? "Editar adenda DIGECAM" : "Completar adenda DIGECAM (obligatorio)";
			_adenda_td = `<td class="ef-td ef-td-adenda ef-col-adenda"><button class="ef-btn-adenda ${_cls}" data-idx="${idx}" title="${_title}">${_lbl}</button></td>`;
		}
		const _tipo_val = item.bfel_multi_tipo || "";
		const _tipo_td = `<td class="ef-td ef-td-tipo ef-col-tipo">
  <select class="ef-cell-input ef-tipo" data-idx="${idx}" style="width:100%; font-size:12px; text-align:center;">
    <option value=""  ${_tipo_val === ""  ? "selected" : ""}>-</option>
    <option value="B" ${_tipo_val === "B" ? "selected" : ""}>B</option>
    <option value="S" ${_tipo_val === "S" ? "selected" : ""}>S</option>
  </select>
</td>`;

		const _lm_btn = item._is_lista_materiales
			? `<button class="ef-btn-lm${item._lm_expanded ? " ef-btn-lm-open" : ""}" data-idx="${idx}" tabindex="-1" title="Ver detalle de Lista de Materiales">▶</button>`
			: "";
		const _lm_row = item._is_lista_materiales
			? `<tr class="ef-tr-lm-detail" id="ef-row-lm-${idx}" style="display:${item._lm_expanded ? "" : "none"};">
  <td class="ef-td-lm-detail" colspan="14">${this._lm_detail_html(item)}</td>
</tr>`
			: "";

		return `
<tr class="ef-tr${_no_stock_cls}" data-idx="${idx}" id="ef-row-${idx}">
  <td class="ef-td ef-td-idx">${idx + 1}</td>
  <td class="ef-td">
    <div class="ef-ac-wrapper" style="position:relative">
      <input type="text" class="ef-cell-input ef-item-code"
        data-field="item_code" data-idx="${idx}"
        value="${_esc(item.item_code || "")}"
        placeholder="Código..." autocomplete="off" />
      <button class="ef-btn-image" data-idx="${idx}" tabindex="-1" title="Ver imágenes del producto">▦</button>
      <button class="ef-btn-stock" data-idx="${idx}" tabindex="-1" title="Ver saldos por bodega">≡</button>
      ${_lm_btn}
      ${_exe_badge}
    </div>
  </td>
  <td class="ef-td">
    <input type="text" class="ef-cell-input ef-item-desc"
      data-field="description" data-idx="${idx}"
      value="${_esc(item.description || item.item_name || "")}"
      placeholder="Descripción FEL (max. 500 caracteres)"
      maxlength="500" />
  </td>
  <td class="ef-td ef-col-wh">
    <select class="ef-cell-input ef-warehouse" data-field="warehouse" data-idx="${idx}" style="width:100%; font-size:12px;">
      <option value="">(Almacén)</option>
      ${(this.warehouses || []).map(w => `<option value="${_esc(w)}"${item.warehouse === w ? ' selected' : ''}>${_esc(w)}</option>`).join('')}
    </select>
    ${_no_stock_badge}
  </td>
  <td class="ef-td ef-td-num">
    <input type="number" class="ef-cell-input ef-input-num ef-qty${this._frac_row(item) ? " fx-uom-frac" : ""}"
      data-field="qty" data-idx="${idx}"
      value="${item.qty || 1}" min="0" step="any" />
  </td>
  <td class="ef-td ef-td-uom ef-col-uom">${this._frac_uom_cell(item, idx)}</td>
  <td class="ef-td ef-td-num">
    <input type="number" class="ef-cell-input ef-input-num ef-rate"
      data-field="rate" data-idx="${idx}"
      value="${base_rate || 0}" min="0" step="any"
      ${(this.perms && this.perms.puede_editar_precio) ? "" : "readonly title=\"El precio se toma de la lista de precios. No tiene permiso para editarlo.\""} />
  </td>
  <td class="ef-td ef-td-num ef-col-disc">
    <input type="number" class="ef-cell-input ef-input-num ef-disc"
      data-field="discount_percentage" data-idx="${idx}"
      value="${item.discount_percentage || 0}" min="0" max="100" step="any" />
  </td>
  <td class="ef-td ef-td-num">
    <input type="text" class="ef-cell-input ef-input-num ef-amount"
      data-field="amount" data-idx="${idx}"
      value="${_fmt(amount)}" readonly />
  </td>
  <td class="ef-td ef-td-num ef-col-recargo">
    <input type="text" class="ef-cell-input ef-input-num ef-recargo" value="${_fmt(_recargo)}" readonly tabindex="-1" />
  </td>
  <td class="ef-td ef-td-num ef-col-recargo">
    <input type="text" class="ef-cell-input ef-input-num ef-recargo" value="${_fmt(_recargo ? amount + _recargo : 0)}" readonly tabindex="-1" />
  </td>
  ${_adenda_td}
  ${_tipo_td}
  <td class="ef-td">
    <button class="ef-btn-del ef-del-row" data-idx="${idx}" title="Eliminar fila">×</button>
  </td>
</tr>${_lm_row}`;
	}

	_bind_row_events(idx) {
		const $row = this.$body.find(`#ef-row-${idx}`);

		// item_code → autocomplete
		const $itemCode = $row.find(".ef-item-code");
		this._setup_ac($itemCode, "Item", (value) => {
			this.doc.items[idx].item_code = value;
			this._fetch_item_details(idx, value);
		});
		$itemCode.on("keydown", (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				setTimeout(() => {
					const typed = $itemCode.val().trim();
					if (typed) {
						this.doc.items[idx].item_code = typed;
						this._fetch_item_details(idx, typed);
					}
				}, 50);
			}
		});
		$itemCode.on("blur", () => {
			const typed = $itemCode.val().trim();
			if (typed && typed !== (this.doc.items[idx].item_code || "")) {
				this.doc.items[idx].item_code = typed;
				this._fetch_item_details(idx, typed);
			}
		});
		$itemCode.on("input change", () => this._mark_dirty());

		// Descripción: en una fila SIN producto funciona como buscador por
		// nombre (resultados mientras escribe). Con producto ya elegido es
		// texto libre para la FEL, como siempre: no se busca ni se reemplaza.
		const $desc = $row.find(".ef-item-desc");
		this._setup_ac($desc, "Item", (value) => {
			this.doc.items[idx].item_code = value;
			$itemCode.val(value);
			this._mark_dirty();
			this._fetch_item_details(idx, value, { focus_field: "ef-qty" });
		}, {
			minChars: 2,
			fillInput: false,
			nameFirst: true,
			shouldSearch: () => !(this.doc.items[idx] && this.doc.items[idx].item_code),
		});
		if (!this.doc.items[idx].item_code) {
			$desc.attr("placeholder", "Escriba para buscar el producto por nombre…");
		}

		// description editable en FEL (sustituye item_name en la UI del Facturador)
		$desc.on("change input", (e) => {
			this.doc.items[idx].description = e.target.value;
			this._mark_dirty();
		});

		// warehouse select
		$row.find(".ef-warehouse").on("change", (e) => {
			this.doc.items[idx].warehouse = e.target.value;
			this._mark_dirty();
			this._update_row_stock_flag(idx);
		});

		// tipo FEL select
		$row.find(".ef-tipo").on("change", (e) => {
			this.doc.items[idx].bfel_multi_tipo = e.target.value;
			this._mark_dirty();
		});

		// Entero/Fracción: valor previo de la cantidad (para revertir) y regla
		// 0.5 / 2.5 al terminar de escribir; selector de UdM de la línea.
		$row.find('[data-field="qty"]').on("focus", () => {
			this.doc.items[idx]._qty_prev = parseFloat(this.doc.items[idx].qty) || 1;
		});
		$row.find(".fx-uom-sel").on("change", (e) => {
			const row = this.doc.items[idx];
			facex_multi.fraccion.apply_uom_change(this._frac_cfg(), row, e.target.value,
				row._stock_uom || row.stock_uom, ["rate", "price_list_rate"]);
			row.amount = this._calc_amount(row.qty, row.rate, row.discount_percentage);
			this._render_items();
			this._update_local_footer();
			this._mark_dirty();
		});

		// qty / rate / discount → recalcular amount local
		["qty", "rate", "discount_percentage"].forEach((field) => {
			$row.find(`[data-field="${field}"]`).on("input change", (e) => {
				// Sin permiso puede_editar_precio, el precio no se edita a mano:
				// lo resuelve la lista de precios en el backend.
				if (field === "rate" && !(this.perms && this.perms.puede_editar_precio)) {
					return;
				}
				const val = parseFloat(e.target.value) || 0;
				this.doc.items[idx][field] = val;
				if (field === "rate") {
					this.doc.items[idx].price_list_rate = val;
				}
				this._update_row_amount(idx);
				this._mark_dirty();
			});
		});

		// Después del manejador genérico (que ya copió la cantidad a la fila).
		$row.find('[data-field="qty"]').on("change", () => this._frac_qty_check(idx));

		// Adenda DIGECAM button (editar o completar)
		$row.find(".ef-btn-adenda").on("click", (e) => {
			e.stopPropagation();
			const row = this.doc.items[idx];
			const grupo = row._item_group || row.item_group || "";
			if (grupo === "ARMAS") {
				this._show_adenda_dialog(idx, "arma");
			} else if (grupo === "MUNICIÓN") {
				this._show_adenda_dialog(idx, "municion");
			}
		});

		// Stock popover button
		$row.find(".ef-btn-stock").on("click", (e) => {
			e.stopPropagation();
			const item_code = this.doc.items[idx].item_code;
			if (!item_code) {
				frappe.show_alert({ message: "Seleccione un producto primero.", indicator: "orange" });
				return;
			}
			const warehouse = this.doc.items[idx].warehouse || "";
			const qty       = parseFloat(this.doc.items[idx].qty) || 0;
			this._show_stock_popover(e.currentTarget, item_code, warehouse, qty);
		});

		// Imágenes del producto
		$row.find(".ef-btn-image").on("click", (e) => {
			e.stopPropagation();
			const item_code = this.doc.items[idx].item_code;
			if (!item_code) {
				frappe.show_alert({ message: "Seleccione un producto primero.", indicator: "orange" });
				return;
			}
			this._show_item_images_dialog(item_code);
		});

		// Lista de Materiales — acordeón bajo demanda (no automático)
		$row.find(".ef-btn-lm").on("click", (e) => {
			e.stopPropagation();
			this._toggle_lista_materiales_row(idx);
		});

		// Delete row
		$row.find(".ef-del-row").on("click", () => this._remove_item_row(idx));

		// Highlight active row
		$row.on("focusin", () => {
			this.$body.find(".ef-tr").removeClass("ef-tr-active");
			$row.addClass("ef-tr-active");
		});

		// Tab en última celda editable → nueva fila
		$row.find("input:last").on("keydown", (e) => {
			if (e.key === "Tab" && !e.shiftKey && idx === this.doc.items.length - 1) {
				e.preventDefault();
				this._add_item_row();
			}
		});
	}

	_lines_on_top() {
		return !!(this.company_config || {}).lineas_nuevas_al_inicio;
	}

	// ── Entero / Fracción (ver public/js/fraccion.js) ─────────────────────

	_frac_cfg() {
		return facex_multi.fraccion.cfg(this.company_config);
	}

	_frac_row(item) {
		return facex_multi.fraccion.is_frac(this._frac_cfg(), item);
	}

	_setup_fraccion() {
		const F = facex_multi.fraccion;
		const cfg = this._frac_cfg();
		this._frac_mode = "entero";
		const $slot = this.$body.find("#ef-frac-slot");
		if (!F.on(cfg)) { $slot.empty(); return; }
		$slot.html(F.toggle_html(cfg, "ef-frac"));
		$slot.find("[data-fxmode]").on("click", (e) => {
			this._set_frac_mode($(e.currentTarget).data("fxmode"), true);
			this._focus_barcode_scan();
		});
		$slot.find("#ef-frac-qr").on("click", () => F.show_qr_sheet(this.doc.company || this.defaults.company));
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
		facex_multi.fraccion.paint_toggle(this.$body, "ef-frac", this._frac_mode || "entero", this.$body.find("#ef-barcode-scan"));
	}

	// Celda de la columna UdM: siempre un valor; selector Entero/Fracción si la
	// unidad base del ítem admite fracción (la de fracción se ve en ámbar).
	_frac_uom_cell(item, idx) {
		const F = facex_multi.fraccion;
		const cfg = this._frac_cfg();
		const stock_uom = item._stock_uom || item.stock_uom || "";
		if (!item.item_code) return "";
		if (F.admite(cfg, stock_uom)) return F.uom_select_html(cfg, item, stock_uom, `data-idx="${idx}"`);
		const u = item.uom || stock_uom;
		return u ? `<span class="fx-uom-tag${F.is_frac(cfg, item) ? " fx-uom-frac" : ""}">${_esc(u)}</span>` : "";
	}

	// Cantidad escrita a mano en una línea que admite fracción:
	//  · entero con decimal de fracción (0.5) → la línea pasa a 1 Media Docena;
	//  · 2.5 → la línea queda en 2 y se agrega 1 Media Docena (con confirmación);
	//  · en una línea de fracción la cantidad debe ser entera.
	_frac_qty_check(idx) {
		const F = facex_multi.fraccion;
		const cfg = this._frac_cfg();
		const row = this.doc.items[idx];
		if (!row || !row.item_code || !F.on(cfg)) return;
		const stock_uom = row._stock_uom || row.stock_uom || "";
		if (!F.admite(cfg, stock_uom)) return;
		const qty = parseFloat(row.qty) || 0;
		const prev = row._qty_prev != null ? row._qty_prev : 1;
		const refresh = () => {
			row.amount = this._calc_amount(row.qty, row.rate, row.discount_percentage);
			this._render_items();
			this._update_local_footer();
			this._mark_dirty();
		};
		if (F.is_frac(cfg, row)) {
			if (Math.abs(qty - Math.round(qty)) > 1e-9) {
				frappe.show_alert({ message: `La cantidad en ${_esc(cfg.uom)} debe ser entera.`, indicator: "orange" });
				row.qty = prev;
				refresh();
			}
			return;
		}
		const sp = F.split(cfg, qty);
		if (!sp) return;
		if (sp.enteros === 0) {
			F.apply_uom_change(cfg, row, cfg.uom, stock_uom, ["rate", "price_list_rate"]);
			row.qty = sp.fracciones;
			frappe.show_alert({ message: `Se registró como <b>${sp.fracciones} ${_esc(cfg.uom)}</b>.`, indicator: "orange" });
			refresh();
			return;
		}
		F.ask_split(cfg, stock_uom, sp, () => {
			row.qty = sp.enteros;
			const at = this.doc.items.indexOf(row);
			const existing = this.doc.items.find((r) => r !== row && r.item_code === row.item_code && F.is_frac(cfg, r));
			if (existing) {
				existing.qty = (parseFloat(existing.qty) || 0) + sp.fracciones;
				existing.amount = this._calc_amount(existing.qty, existing.rate, existing.discount_percentage);
			} else {
				const fr = { ...row, qty: sp.fracciones };
				delete fr.name;
				F.apply_uom_change(cfg, fr, cfg.uom, stock_uom, ["rate", "price_list_rate"]);
				fr.amount = this._calc_amount(fr.qty, fr.rate, fr.discount_percentage);
				this.doc.items.splice(at + 1, 0, fr);
			}
			refresh();
		}, () => {
			row.qty = prev;
			refresh();
		});
	}

	_add_item_row(item = {}, opts = {}) {
		const defaults = this.defaults;
		const row = {
			item_code: item.item_code || "",
			item_name: item.item_name || "",
			warehouse: item.warehouse || defaults.default_pos_warehouse || defaults.default_warehouse || "",
			qty: item.qty || 1,
			uom: item.uom || "",
			_stock_uom: item._stock_uom || "",
			rate: item.rate || 0,
			discount_percentage: item.discount_percentage || 0,
			amount: item.amount || 0,
			cost_center: item.cost_center || defaults.default_cost_center || "",
			description: item.description || "",
		};
		// Con «Líneas nuevas al inicio» el producto nuevo entra de primero; las
		// filas en blanco (+, F2, Tab) siguen yendo al final.
		const top = !!row.item_code && opts.top !== false && this._lines_on_top();
		if (top) this.doc.items.unshift(row);
		else this.doc.items.push(row);
		this._render_items();
		const newIdx = top ? 0 : this.doc.items.length - 1;
		// La fila agregada por escaneo no roba el foco: el cursor se queda en
		// el campo de lectura (ver _add_or_increment_item).
		if (opts.focus !== false) this.$body.find(`#ef-row-${newIdx} .ef-item-code`).focus();
		this._update_local_footer();
		this._mark_dirty();

		// REFUERZO: Recargar template de impuestos si no está cargado pero hay taxes_and_charges seleccionado
		if (this.doc.taxes_and_charges && !this.doc._taxes_template) {
			this._fetch_tax_template(this.doc.taxes_and_charges);
		}
		// Índice de la fila nueva (0 con «Líneas nuevas al inicio»): los llamadores
		// lo usan para cargar los datos del producto.
		return newIdx;
	}

	_remove_item_row(idx) {
		this.doc.items.splice(idx, 1);
		this._render_items();
		this._update_local_footer();
		this._mark_dirty();
	}

	// ── Flete como cargo del documento (Ítem de Flete en FacEx Settings) ───
	// Ya no agrega una línea de producto: marca facex_incluir_flete y el monto
	// (precio del ítem de flete en la lista de la factura). El servidor lo
	// convierte en una fila "Flete" de cargos (facex_multi.api.recargo).
	_toggle_flete(checked) {
		const fleteCode = (this.company_config || {}).item_flete;
		if (!fleteCode) return;
		this.doc.facex_incluir_flete = checked ? 1 : 0;
		if (checked) {
			const ctx = this._recargo_ctx || {};
			this.doc.facex_flete_amount = parseFloat(ctx.flete_rate) || 0;
			if (!this.doc.facex_flete_amount && !ctx.puede_editar_flete) {
				frappe.show_alert({
					message: __("El Ítem de Flete no tiene precio en la lista '{0}'.", [this.doc.selling_price_list || "-"]),
					indicator: "orange",
				}, 6);
			}
		} else {
			this.doc.facex_flete_amount = 0;
		}
		this._sync_flete_ui();
		this._mark_dirty();
		this._update_local_footer();
	}

	_sync_flete_ui() {
		const on = !!(this.doc && this.doc.facex_incluir_flete);
		const ctx = this._recargo_ctx || {};
		this.$body.find("#ef-flete-check").prop("checked", on);
		const $amt = this.$body.find("#ef-flete-amount");
		$amt.css("display", on ? "" : "none")
			.val(on ? (parseFloat(this.doc.facex_flete_amount) || 0).toFixed(2) : "")
			.prop("readonly", !ctx.puede_editar_flete)
			.attr("title", ctx.puede_editar_flete
				? "Monto del flete (editable: queda registrado en el historial de la factura)"
				: "Monto del flete según la lista de precios. No tiene permiso para editarlo.");
	}

	// Contexto Recargo Contra Entrega para la lista de precios actual:
	// Q/pieza de la lista, piezas físicas por UdM, precio del flete y permiso.
	_load_recargo_context() {
		const pl = this.doc.selling_price_list || "";
		frappe.call({
			method: "facex_multi.api.recargo.get_recargo_context",
			args: { company: this.doc.company || this.defaults.company || "", price_list: pl },
			callback: (r) => {
				if (r.exc || !r.message) return;
				if ((this.doc.selling_price_list || "") !== pl) return; // respuesta vieja
				this._recargo_ctx = r.message;
				// Flete ya marcado y no editado a mano → re-cotizar con la lista nueva
				if (this.doc.facex_incluir_flete && !this._flete_manual) {
					this.doc.facex_flete_amount = parseFloat(r.message.flete_rate) || 0;
				}
				this._sync_flete_ui();
				this._render_items();
				this._update_local_footer();
			},
		});
	}

	_row_recargo(item) {
		const ctx = this._recargo_ctx;
		if (!ctx || !(parseFloat(ctx.recargo_por_pieza) > 0)) return 0;
		if (ctx.flete_item && item.item_code === ctx.flete_item) return 0;
		const piezas = (ctx.piezas || {})[item.uom] || item._piezas_fisicas || 0;
		return (parseFloat(item.qty) || 0) * piezas * parseFloat(ctx.recargo_por_pieza);
	}

	_recargo_total_local() {
		return (this.doc.items || []).reduce((sum, r) => sum + this._row_recargo(r), 0);
	}

	_fetch_item_details(idx, item_code, opts = {}) {
		if (!item_code) return;
		// Los índices se desplazan si entra otra línea arriba mientras responde
		// el servidor: se sigue a la fila por referencia.
		const rowRef = this.doc.items[idx];
		frappe.call({
			method: "facex_multi.api.invoice.get_item_details",
			args: {
				item_code: item_code,
				company: this.doc.company || this.defaults.company || "",
				customer: this.doc.customer || "",
				warehouse: this.defaults.default_pos_warehouse || this.defaults.default_warehouse || "",
				price_list: this.doc.selling_price_list || "",
			},
			callback: (r) => {
				if (!r.exc && r.message) {
					const d = r.message;
					if (rowRef) {
						const live = this.doc.items.indexOf(rowRef);
						if (live !== -1) idx = live;
					}
					const row = this.doc.items[idx];
					if (row) {
						row.item_name = d.item_name || row.item_name;
						// Entero/Fracción: la línea en fracción conserva su UdM y
						// cotiza el precio de la unidad base × factor.
						const _F = facex_multi.fraccion, _cfg = this._frac_cfg();
						const _frac = _F.is_frac(_cfg, row) && _F.admite(_cfg, d.stock_uom);
						if (_F.is_frac(_cfg, row) && !_frac) row.uom = "";
						row._stock_uom = d.stock_uom || row._stock_uom;
						row.rate = d.rate !== undefined ? (_frac ? d.rate * _F.factor(_cfg) : d.rate) : row.rate;
						if (!_frac) row.uom = d.uom || row.uom;
						row.description = d.description || "";
						if (d.warehouse) row.warehouse = d.warehouse;
						if (d.cost_center) row.cost_center = d.cost_center;
						// Guardar flags de serie/adenda en el row
						row._has_serial_no = d.has_serial_no || 0;
						row._custom_tiene_adenda = d.custom_tiene_adenda || 0;
						row._item_group = d.item_group || "";
						row.is_stock_item = d.is_stock_item || 0;
						// Exento de IVA según la ficha (familia GENERICO / EXE): el pie
						// local no estima impuesto sobre esta fila (ver _row_is_tax_exempt).
						row._tax_exempt = !!d.tax_exempt;
						row._piezas_fisicas = d.piezas_fisicas || 0;
						// Pre-llenar tipo FEL con default de configuración si no tiene valor
						if (!row.bfel_multi_tipo) {
							row.bfel_multi_tipo = (this.company_config || {}).tipo_x_defecto || "";
						}
						row.amount = this._calc_amount(row.qty, row.rate, row.discount_percentage);
						// Lista de Materiales: solo se guarda el flag — el detalle se consulta
						// bajo demanda con el botón ▶ de la fila (ver _toggle_lista_materiales_row),
						// no se muestra automáticamente al seleccionar el producto.
						row._is_lista_materiales = !!d.is_lista_materiales;
						row._modo_stock_lista = d.modo_stock_lista || "";
						if (!row._is_lista_materiales) {
							row._lm_expanded = false;
							row._lm_detail = null;
						}
						this._render_items();
						this._update_local_footer();
						// Elegido desde la búsqueda por Descripción: el siguiente
						// dato a capturar es la cantidad.
						if (opts.focus_field) {
							const $f = this.$body.find(`#ef-row-${idx} .${opts.focus_field}`);
							if ($f.length) { $f.trigger("focus"); try { $f[0].select(); } catch (e) { /* number input */ } }
						}
						this._handle_item_serial_adenda(idx, d, opts);
						this._update_row_stock_flag(idx);
						this._maybe_suggest_pair(item_code, opts);
					}
				}
			},
		});
	}

	// ── Lista de Precios: selector de encabezado + re-cotización ──────────

	_load_price_list_selector() {
		frappe.call({
			method: "facex_multi.api.item.get_selectable_price_lists",
			args: { company: this.doc.company || this.defaults.company || "" },
			callback: (r) => {
				this._all_selectable_price_lists = r.message || [];
				this._price_list_currency = {};
				this._all_selectable_price_lists.forEach((p) => { this._price_list_currency[p.name] = p.currency || ""; });
				this._render_price_list_options();
			},
		});
	}

	// Opciones del selector de listas. Multimoneda: solo las de la moneda del
	// documento (una lista por moneda, sin conversión — ver api/moneda.py).
	_render_price_list_options() {
		const all = this._all_selectable_price_lists || [];
		const cur = (this.doc && this.doc.currency) || this.defaults.currency || "";
		const multi = this._is_multimoneda();
		this._selectable_price_lists = all
			.filter((p) => !multi || !cur || (p.currency || "") === cur)
			.map((p) => p.name);
		const $grp = this.$body.find("#ef-price-list-group");
		const $sel = this.$body.find("#ef-price-list");
		// Solo se muestra si el usuario tiene más de una lista para elegir.
		if (this._selectable_price_lists.length < 2) {
			$grp.hide();
			return;
		}
		$sel.empty();
		this._selectable_price_lists.forEach((name) => {
			$sel.append(`<option value="${_esc(name)}">${_esc(name)}</option>`);
		});
		$grp.show();
		this._sync_price_list_selector();
	}

	// ── Multimoneda (ver facex_multi.api.moneda) ─────────────────────────

	_currency_cfg() {
		const m = (this.company_config || {}).monedas;
		if (m && Array.isArray(m.permitidas)) return m;
		const c = this.defaults.currency || "GTQ";
		return { compania: c, por_defecto: c, permitidas: [c], multimoneda: false };
	}

	_is_multimoneda() {
		return !!this._currency_cfg().multimoneda;
	}

	// Monedas que se pueden elegir para el documento en pantalla.
	_doc_allowed_currencies() {
		const cfg = this._currency_cfg();
		const regla = this._customer_currency_rule;
		if (regla && Array.isArray(regla.permitidas) && regla.permitidas.length) return regla.permitidas;
		return cfg.permitidas;
	}

	_setup_currency_controls() {
		this.$body.find("#ef-currency").on("change", (e) => {
			const val = e.target.value || "";
			if (!val || val === this.doc.currency) return;
			this._set_doc_currency(val);
		});
		this.$body.find("#ef-conversion-rate").on("change", (e) => {
			const v = parseFloat(e.target.value);
			if (!(v > 0)) {
				e.target.value = this.doc.conversion_rate || "";
				return;
			}
			this.doc.conversion_rate = v;
			this.doc.facex_tipo_cambio_manual = 1;
			this.$body.find("#ef-tc-fuente").text("(manual)");
			this._mark_dirty();
		});
	}

	// Cambia la moneda del documento: lista de precios en esa moneda (la del
	// cliente si coincide, si no la por defecto del usuario, si no la primera),
	// re-cotiza y trae el tipo de cambio.
	_set_doc_currency(cur, opts = {}) {
		const d = this.doc;
		if (!d || d.docstatus !== 0) return;
		d.currency = cur;
		d.facex_tipo_cambio_manual = 0;
		d.conversion_rate = cur === this._currency_cfg().compania ? 1 : 0;
		this._render_price_list_options();
		const plc = this._price_list_currency || {};
		const actual = d.selling_price_list || "";
		if (!actual || (plc[actual] !== undefined && plc[actual] !== cur)) {
			const porMoneda = (this._currency_cfg().listas || {})[cur];
			if (porMoneda) plc[porMoneda] = cur;
			const cands = [this._customer_price_list, this.defaults.default_price_list, porMoneda]
				.concat(this._selectable_price_lists || []);
			const next = cands.find((n) => n && plc[n] === cur) || "";
			if (!next) {
				frappe.show_alert({ message: __("No tiene una lista de precios en {0}.", [cur]), indicator: "orange" }, 7);
			}
			if (next !== actual) {
				d.selling_price_list = next;
				this._sync_price_list_selector();
				this._reprice_all_items();
				this._load_recargo_context();
				this._cod_sync_from_list(d.selling_price_list);
			}
		}
		this._sync_currency_ui();
		if (!opts.silent) this._mark_dirty();
		this._update_local_footer();
	}

	// Moneda del cliente (multimoneda): un cliente de moneda fija arrastra su
	// moneda; uno multimoneda arranca en la suya y se puede cambiar.
	_apply_customer_currency(customer) {
		this._customer_currency_rule = null;
		if (!this._is_multimoneda() || !customer) {
			this._sync_currency_ui();
			return;
		}
		frappe.call({
			method: "facex_multi.api.moneda.get_customer_currency",
			args: { customer, company: this.doc.company || this.defaults.company || "" },
			callback: (r) => {
				if (r.exc || !r.message || (this.doc.customer || "") !== customer) return;
				this._customer_currency_rule = r.message;
				if (r.message.lista && r.message.lista_moneda && this._price_list_currency) {
					this._price_list_currency[r.message.lista] = r.message.lista_moneda;
				}
				if ((this.doc.currency || "") !== r.message.moneda) {
					this._set_doc_currency(r.message.moneda);
				} else {
					this._sync_currency_ui();
				}
			},
		});
	}

	_sync_currency_ui() {
		const d = this.doc || {};
		const cfg = this._currency_cfg();
		const $grp = this.$body.find("#ef-moneda-group");
		const cur = d.currency || cfg.por_defecto;
		// Se muestra en compañías multimoneda o si el documento ya está en otra moneda.
		if (!cfg.multimoneda && cur === cfg.compania) {
			$grp.hide();
			return;
		}
		$grp.show();
		const editable = d.docstatus === 0 && !d.is_return && !d.return_against;
		const opciones = editable ? this._doc_allowed_currencies().slice() : [];
		if (opciones.indexOf(cur) === -1) opciones.push(cur);
		const $sel = this.$body.find("#ef-currency");
		$sel.empty();
		opciones.forEach((c) => $sel.append(`<option value="${_esc(c)}">${_esc(c)}</option>`));
		$sel.val(cur).prop("disabled", !editable || opciones.length < 2);

		const $tc = this.$body.find("#ef-conversion-rate");
		const $f = this.$body.find("#ef-tc-fuente");
		if (cur === cfg.compania) {
			$tc.val("1").prop("readonly", true);
			$f.text("");
			return;
		}
		const puedeEditar = editable && !!(this.perms || {}).edita_tipo_cambio;
		$tc.prop("readonly", !puedeEditar)
			.attr("title", puedeEditar
				? "Referencia Banguat del día. Puede escribir otro tipo de cambio (queda marcado como manual)."
				: "Referencia Banguat del día de la factura.");
		if (parseFloat(d.conversion_rate) > 0) $tc.val(parseFloat(d.conversion_rate));
		$f.text(d.facex_tipo_cambio_manual ? "(manual)" : "(Banguat)");
		// Borrador sin tipo de cambio manual: se muestra el de Banguat del día
		// (el servidor lo vuelve a fijar al grabar/validar).
		if (editable && !d.facex_tipo_cambio_manual) this._fetch_exchange_rate();
	}

	_fetch_exchange_rate() {
		const d = this.doc;
		const cur = d.currency;
		frappe.call({
			method: "facex_multi.api.moneda.get_tipo_cambio_venta",
			args: { company: d.company || this.defaults.company || "", moneda: cur },
			callback: (r) => {
				if (r.exc || !r.message || this.doc !== d || d.currency !== cur || d.facex_tipo_cambio_manual) return;
				const tc = parseFloat(r.message.tipo_cambio) || 0;
				if (!(tc > 0)) {
					this.$body.find("#ef-tc-fuente").text("(sin tipo de cambio)");
					return;
				}
				d.conversion_rate = tc;
				this.$body.find("#ef-conversion-rate").val(tc);
				this.$body.find("#ef-tc-fuente").text(`(${r.message.fuente} ${frappe.datetime.str_to_user(r.message.fecha)})`);
			},
		});
	}

	_sync_price_list_selector() {
		const $sel = this.$body.find("#ef-price-list");
		if (!$sel.length || !(this._selectable_price_lists || []).length) return;
		const cur = this.doc.selling_price_list || this.defaults.default_price_list || "";
		if (cur && this._selectable_price_lists.indexOf(cur) === -1) {
			// La lista del cliente no está entre las seleccionables: se hereda
			// igual (no es una elección del usuario) como opción fija.
			$sel.append(`<option value="${_esc(cur)}">${_esc(cur)} (del cliente)</option>`);
		}
		$sel.val(cur);
	}

	_reprice_all_items() {
		const rows = this.doc.items || [];
		rows.forEach((row, idx) => {
			if (!row.item_code) return;
			frappe.call({
				method: "facex_multi.api.invoice.get_item_details",
				args: {
					item_code: row.item_code,
					company: this.doc.company || this.defaults.company || "",
					customer: this.doc.customer || "",
					warehouse: row.warehouse || this.defaults.default_pos_warehouse || this.defaults.default_warehouse || "",
					price_list: this.doc.selling_price_list || "",
				},
				callback: (r) => {
					if (r.exc || !r.message) return;
					const d = r.message;
					const cur = this.doc.items[idx];
					if (!cur || cur.item_code !== row.item_code) return;
					if (d.rate !== undefined && d.rate !== null) {
						const _F = facex_multi.fraccion, _cfg = this._frac_cfg();
						const _r = _F.is_frac(_cfg, cur) ? d.rate * _F.factor(_cfg) : d.rate;
						cur.rate = _r;
						cur.price_list_rate = _r;
						cur.amount = this._calc_amount(cur.qty, cur.rate, cur.discount_percentage);
					}
					this._render_items();
					this._update_local_footer();
				},
			});
		});
	}

	// ── Artículos en Par / Alternativos / Búsqueda por Palabras Clave ──────

	_maybe_suggest_pair(item_code, opts = {}) {
		const from_scan = !!opts.from_scan;
		frappe.call({
			method: "facex_multi.api.item_relations.get_item_pair_suggestion",
			args: { item_code },
			callback: (r) => {
				const pair = r.message;
				if (!pair || !pair.item_code) return;
				const alreadyInCart = (this.doc.items || []).some((row) => row.item_code === pair.item_code);
				if (alreadyInCart) return;
				frappe.confirm(
					`<strong>${_esc(item_code)}</strong> tiene un artículo en par configurado: <strong>${_esc(pair.item_name || pair.item_code)}</strong>. ¿Agregarlo también a la factura?`,
					() => {
						const pairIdx = this._add_item_row({ item_code: pair.item_code }, { focus: !from_scan });
						this._fetch_item_details(pairIdx, pair.item_code, { from_scan });
					}
				);
				// La confirmación se lleva el foco: al cerrarla vuelve al lector.
				if (from_scan) this._scan_refocus_pending = true;
			},
		});
	}

	_show_alternatives_dialog() {
		const $focused = $(document.activeElement).closest("[data-idx]");
		const idx = $focused.length ? parseInt($focused.attr("data-idx")) : NaN;
		const row = !isNaN(idx) ? this.doc.items[idx] : null;
		if (!row || !row.item_code) {
			frappe.show_alert({ message: "Seleccione primero una fila con un artículo.", indicator: "orange" });
			return;
		}
		frappe.call({
			method: "facex_multi.api.item_relations.get_item_relations",
			args: { item_code: row.item_code, tipo: "Alternativo" },
			callback: (r) => {
				const options = r.message || [];
				if (!options.length) {
					frappe.show_alert({ message: `'${row.item_code}' no tiene artículos alternativos configurados.`, indicator: "orange" });
					return;
				}
				this._render_item_picker_dialog({
					title: `Alternativos de ${row.item_code}`,
					options,
					onPick: (item_code) => {
						this.doc.items[idx].item_code = item_code;
						this._fetch_item_details(idx, item_code);
					},
				});
			},
		});
	}

	_show_keyword_search_dialog() {
		const dlg = new frappe.ui.Dialog({
			title: "Buscar por Palabras Clave / Referencias (F8)",
			fields: [
				{ fieldname: "txt", fieldtype: "Data", label: "Buscar", description: "Alias, número de referencia, u otro nombre del producto" },
				{ fieldname: "results_html", fieldtype: "HTML" },
			],
		});
		const $results = () => dlg.fields_dict.results_html.$wrapper;
		$results().html('<div style="padding:16px; color:#94a3b8; text-align:center;">Escriba para buscar…</div>');

		let timer = null;
		dlg.fields_dict.txt.$input.on("input", () => {
			clearTimeout(timer);
			const txt = dlg.fields_dict.txt.get_value().trim();
			if (txt.length < 2) {
				$results().html('<div style="padding:16px; color:#94a3b8; text-align:center;">Escriba para buscar…</div>');
				return;
			}
			timer = setTimeout(() => {
				frappe.call({
					method: "facex_multi.api.item_relations.search_items_by_keywords",
					args: { txt, company: this.doc.company || this.defaults.company || "" },
					callback: (r) => {
						const rows = r.message || [];
						if (!rows.length) {
							$results().html('<div style="padding:16px; color:#94a3b8; text-align:center;">Sin resultados.</div>');
							return;
						}
						$results().html(rows.map((it) => `
							<div class="ef-cust-result" data-code="${_esc(it.item_code)}" style="cursor:pointer;">
								<strong>${_esc(it.item_code)}</strong> — ${_esc(it.item_name || "")}
								${it.matched_keywords ? `<br><span style="color:#64748b; font-size:11px;">${_esc(it.matched_keywords)}</span>` : ""}
							</div>`).join(""));
						$results().find(".ef-cust-result").on("click", (e) => {
							const item_code = $(e.currentTarget).data("code");
							dlg.hide();
							const kwIdx = this._add_item_row({ item_code });
							this._fetch_item_details(kwIdx, item_code);
						});
					},
				});
			}, 250);
		});

		dlg.show();
		setTimeout(() => dlg.fields_dict.txt.$input.trigger("focus"), 100);
	}

	_render_item_picker_dialog({ title, options, onPick }) {
		const dlg = new frappe.ui.Dialog({
			title,
			fields: [{ fieldname: "picker_html", fieldtype: "HTML" }],
		});
		const $wrap = dlg.fields_dict.picker_html.$wrapper;
		$wrap.html(options.map((it) => `
			<div class="ef-cust-result" data-code="${_esc(it.item_code)}" style="cursor:pointer;">
				<strong>${_esc(it.item_code)}</strong> — ${_esc(it.item_name || "")}
			</div>`).join(""));
		$wrap.find(".ef-cust-result").on("click", (e) => {
			const item_code = $(e.currentTarget).data("code");
			dlg.hide();
			onPick(item_code);
		});
		dlg.show();
	}

	_toggle_lista_materiales_row(idx) {
		const row = this.doc.items[idx];
		if (!row || !row._is_lista_materiales) return;

		row._lm_expanded = !row._lm_expanded;

		if (row._lm_expanded && !row._lm_detail && !row._lm_loading) {
			row._lm_loading = true;
			this._render_items();
			frappe.call({
				method: "facex_multi.api.item.get_lista_materiales_detail",
				args: { item_code: row.item_code },
				callback: (r) => {
					row._lm_loading = false;
					row._lm_detail = r.message || { items: [] };
					this._render_items();
				},
				error: () => {
					row._lm_loading = false;
					this._render_items();
				},
			});
		} else {
			this._render_items();
		}
	}

	_lm_detail_html(item) {
		if (item._lm_loading) {
			return `<div class="ef-lm-detail-loading">Cargando detalle…</div>`;
		}
		const detail = item._lm_detail;
		if (!detail) {
			return `<div class="ef-lm-detail-loading">—</div>`;
		}
		const modo_label = (detail.modo_stock || item._modo_stock_lista) === "Padre"
			? "El producto tiene stock propio."
			: "El stock proviene de sus componentes.";
		const rows = (detail.items || []).map((it) => `
			<tr>
				<td>${_esc(it.item_code)}</td>
				<td>${_esc(it.item_name || "")}</td>
				<td style="text-align:right;">${_fmt(it.qty)}</td>
				<td>${_esc(it.uom || "")}</td>
			</tr>`).join("");
		return `
			<div class="ef-lm-detail-wrap">
				<div class="ef-lm-detail-note">${_esc(modo_label)}</div>
				<table class="ef-lm-detail-table">
					<thead><tr><th>Código</th><th>Producto</th><th style="text-align:right;">Cantidad</th><th>UOM</th></tr></thead>
					<tbody>${rows || '<tr><td colspan="4" style="text-align:center;color:#adb5bd;">Sin componentes.</td></tr>'}</tbody>
				</table>
			</div>`;
	}

	_update_row_stock_flag(idx) {
		const row = this.doc.items[idx];
		if (!row || !row.item_code || !row.is_stock_item) {
			if (row) row._no_stock = false;
			this._apply_row_stock_class(idx);
			return;
		}
		if (!row.warehouse) {
			row._no_stock = true;
			this._apply_row_stock_class(idx);
			return;
		}
		frappe.call({
			method: "facex_multi.api.invoice.get_item_stock",
			args: { item_code: row.item_code, company: this.doc.company || this.defaults.company || "" },
			callback: (r) => {
				// La fila pudo moverse (líneas nuevas al inicio): se sigue por referencia.
				idx = this.doc.items.indexOf(row);
				if (idx === -1) return;
				const whRow = (r.message || []).find(wr => wr.warehouse === row.warehouse);
				row._no_stock = !whRow || parseFloat(whRow.actual_qty || 0) <= 0;
				this._apply_row_stock_class(idx);
			},
		});
	}

	_apply_row_stock_class(idx) {
		const row = this.doc.items[idx];
		const $row = this.$body.find(`#ef-row-${idx}`);
		if (!$row.length) return;
		const noStock = !!(row && row.is_stock_item && (row._no_stock || !row.warehouse));
		$row.toggleClass("ef-tr-no-stock", noStock);
		const $wh = $row.find(".ef-col-wh");
		$wh.find(".ef-no-stock-badge").remove();
		if (noStock) {
			const label = !row.warehouse ? "Sin bodega" : "Sin stock";
			$wh.append(`<span class="ef-no-stock-badge">${label}</span>`);
		}
	}

	_show_stock_popover(btn, item_code, selected_warehouse, requested_qty) {
		$(".ef-stock-popover").remove();
		$(document).off("click.ef-stock-popover");

		const $pop = $(`
			<div class="ef-stock-popover">
				<div class="ef-stock-popover-header">
					<div class="ef-stock-popover-title">
						<span>${_esc(item_code)}</span>
						<small>Saldos por bodega</small>
					</div>
					<button class="ef-stock-close" title="Cerrar">×</button>
				</div>
				<div class="ef-stock-popover-body">
					<div class="ef-stock-loading">Consultando inventario…</div>
				</div>
			</div>`);

		$("body").append($pop);

		// Posicionar junto al botón (debajo o arriba según espacio)
		const rect = btn.getBoundingClientRect();
		const popH = 220;
		const top  = (rect.bottom + popH > window.innerHeight)
			? rect.top - popH - 4
			: rect.bottom + 4;
		$pop.css({ top: Math.max(4, top), left: Math.max(4, rect.left) });

		$pop.find(".ef-stock-close").on("click", () => {
			$pop.remove();
			$(document).off("click.ef-stock-popover");
		});
		setTimeout(() => {
			$(document).on("click.ef-stock-popover", (ev) => {
				if (!$pop.is(ev.target) && $pop.has(ev.target).length === 0) {
					$pop.remove();
					$(document).off("click.ef-stock-popover");
				}
			});
		}, 50);

		frappe.call({
			method: "facex_multi.api.invoice.get_item_stock",
			args: { item_code, company: this.doc.company || this.defaults.company || "" },
			callback: (r) => {
				const $body = $pop.find(".ef-stock-popover-body");
				const rows  = r.message || [];

				if (!rows.length) {
					$body.html('<div class="ef-stock-empty">Sin registros de inventario para este producto.</div>');
					return;
				}

				// Producto de servicio (is_stock_item = 0)
				if (!rows[0].is_stock_item) {
					$body.html('<div class="ef-stock-svc">Producto de servicio — no maneja inventario.</div>');
					return;
				}

				const uom = rows[0].stock_uom || "";
				const fmt = (n) => parseFloat(n || 0).toLocaleString("es-GT", { minimumFractionDigits: 0, maximumFractionDigits: 2 });

				let html = `<table class="ef-stock-table">
					<thead><tr>
						<th>Bodega</th>
						<th class="ef-stock-qty-h">Disponible</th>
						<th class="ef-stock-qty-h">Proyectado</th>
					</tr></thead><tbody>`;

				rows.forEach(row => {
					const qty     = parseFloat(row.actual_qty || 0);
					const proj    = parseFloat(row.projected_qty || 0);
					const isSel   = row.warehouse === selected_warehouse;
					const isShort = requested_qty > 0 && qty < requested_qty;
					const cls     = isSel ? (isShort ? "ef-stock-row-warn" : "ef-stock-row-sel")
					                      : (isShort ? "ef-stock-row-low"  : "");
					const arrow   = isSel ? "▶ " : "";
					html += `<tr class="${cls}">
						<td>${arrow}${_esc(row.warehouse)}</td>
						<td class="ef-stock-qty-v">${fmt(qty)} ${_esc(uom)}</td>
						<td class="ef-stock-qty-v" style="color:#94a3b8;">${fmt(proj)}</td>
					</tr>`;
				});

				html += `</tbody></table>`;
				$body.html(html);

				// Ajustar posición real ahora que tenemos contenido
				const popRect = $pop[0].getBoundingClientRect();
				if (popRect.right > window.innerWidth - 4) {
					$pop.css("left", Math.max(4, window.innerWidth - popRect.width - 8));
				}
			},
		});
	}

	_show_item_images_dialog(item_code) {
		const d = new frappe.ui.Dialog({
			title: `Imágenes del producto: ${item_code}`,
			size: "large",
			fields: [{ fieldtype: "HTML", fieldname: "ef_gallery_html" }],
		});
		const $wrapper = d.fields_dict.ef_gallery_html.$wrapper;
		$wrapper.html('<div class="ef-stock-loading">Cargando imágenes…</div>');
		d.show();

		frappe.call({
			method: "facex_multi.api.item.get_item_images",
			args: { item_code },
			callback: (r) => {
				const images = r.message || [];
				if (!images.length) {
					$wrapper.html('<div class="ef-stock-empty">Este producto no tiene imágenes adjuntas.</div>');
					return;
				}
				this._render_image_carousel($wrapper, images);
			},
		});
	}

	_render_image_carousel($wrapper, images, opts = {}) {
		let idx = 0;
		const editable = !!opts.editable;

		const thumbs = images.map((img, i) => `
			<img class="ef-img-thumb" data-idx="${i}" src="${img.file_url}" title="${_esc(img.file_name || "")}">
		`).join("");

		$wrapper.html(`
			<div class="ef-img-carousel">
				<div class="ef-img-stage">
					<button class="ef-img-nav ef-img-prev" title="Anterior">&#10094;</button>
					<a class="ef-img-main-link" href="#" target="_blank">
						<img class="ef-img-main" src="">
					</a>
					${editable ? '<button class="ef-img-remove-main" title="Eliminar imagen">×</button>' : ""}
					<button class="ef-img-nav ef-img-next" title="Siguiente">&#10095;</button>
				</div>
				<div class="ef-img-caption"></div>
				${images.length > 1 ? `<div class="ef-img-thumbs">${thumbs}</div>` : ""}
			</div>
		`);

		const $main = $wrapper.find(".ef-img-main");
		const $mainLink = $wrapper.find(".ef-img-main-link");
		const $caption = $wrapper.find(".ef-img-caption");
		// Compañías con página web: marca y botón de imagen principal.
		const web = images.some((img) => img.web);
		const $principal = $('<div class="ef-img-principal" style="display:none; text-align:center; margin-top:4px;"></div>');
		if (web) $caption.after($principal);

		const render = () => {
			const img = images[idx];
			$main.attr("src", img.file_url);
			$mainLink.attr("href", img.file_url);
			$caption.text(`${img.file_name || ""} (${idx + 1}/${images.length})`);
			if (web) {
				$principal.show().html(img.es_principal
					? '<span style="display:inline-block; padding:2px 10px; border-radius:10px; background:#dcfce7; color:#166534; font-size:12px; font-weight:600;">★ Imagen principal · se publica en la página web</span>'
					: (editable && img.name ? '<button type="button" class="ef-btn ef-btn-sm ef-btn-secondary ef-img-set-main">Usar como principal</button>' : ""));
				$principal.find(".ef-img-set-main").on("click", () => {
					frappe.call({
						method: "facex_multi.api.item_imagenes.usar_como_principal",
						args: { item_code: opts.item_code, file_name: img.name },
						freeze: true,
						callback: (r) => {
							if (r.exc) return;
							frappe.show_alert({ message: "Imagen principal actualizada.", indicator: "green" });
							if (opts.onDeleted) opts.onDeleted();
						},
					});
				});
			}
			$wrapper.find(".ef-img-thumb").removeClass("ef-img-thumb-active")
				.filter(`[data-idx="${idx}"]`).addClass("ef-img-thumb-active");
			$wrapper.find(".ef-img-nav").toggle(images.length > 1);
		};

		$wrapper.find(".ef-img-prev").on("click", () => { idx = (idx - 1 + images.length) % images.length; render(); });
		$wrapper.find(".ef-img-next").on("click", () => { idx = (idx + 1) % images.length; render(); });
		$wrapper.find(".ef-img-thumb").on("click", (e) => { idx = parseInt($(e.currentTarget).attr("data-idx"), 10); render(); });

		if (editable) {
			$wrapper.find(".ef-img-remove-main").on("click", () => {
				frappe.confirm("¿Eliminar esta imagen del producto?", () => {
					frappe.call({
						method: "facex_multi.api.item.delete_item_image",
						args: { item_code: opts.item_code, file_name: images[idx].name || "" },
						callback: () => {
							frappe.show_alert({ message: "Imagen eliminada.", indicator: "green" });
							if (opts.onDeleted) opts.onDeleted();
						},
					});
				});
			});
		}

		render();
	}

	// -----------------------------------------------------------------------
	// Series y Adendas DIGECAM
	// -----------------------------------------------------------------------

	_handle_item_serial_adenda(idx, details, opts = {}) {
		const cfg = this.company_config || {};
		const has_serial = details.has_serial_no;
		const tiene_adenda = details.custom_tiene_adenda;
		const from_scan = !!opts.from_scan;
		// Fin del alta de la fila: por escaneo el cursor vuelve al lector; en
		// captura manual se queda en la cantidad como siempre.
		const _focus_next = () => {
			if (from_scan) this._focus_barcode_scan();
			else this.$body.find(`#ef-row-${idx} .ef-qty`).focus().select();
		};

		if (has_serial && cfg.maneja_series) {
			this._show_serial_picker(idx, () => {
				if (tiene_adenda && cfg.maneja_adendas) {
					this._show_adenda_dialog(idx, "arma");
					if (from_scan) this._scan_refocus_pending = true;
				} else {
					_focus_next();
				}
			});
			if (from_scan) this._scan_refocus_pending = true;
		} else if (tiene_adenda && cfg.maneja_adendas) {
			this._show_adenda_dialog(idx, "municion");
			if (from_scan) this._scan_refocus_pending = true;
		} else {
			_focus_next();
		}
	}

	_show_serial_picker(idx, callback) {
		const row = this.doc.items[idx];
		const warehouse = row.warehouse || this.defaults.default_pos_warehouse || this.defaults.default_warehouse || "";
		const item_code = row.item_code;

		const dlg = new frappe.ui.Dialog({
			title: __("Seleccionar Serie — {0}", [item_code]),
			fields: [
				{
					fieldname: "buscar",
					fieldtype: "Data",
					label: __("Buscar"),
					placeholder: __("Filtrar por número de serie…"),
				},
			],
		});

		// Panel de lista debajo del campo de búsqueda
		const $list = $(`
			<div id="ef-serial-list" style="
				margin-top:8px; max-height:320px; overflow-y:auto;
				border:1px solid #e0e0e0; border-radius:4px; background:#fff;
			">
				<div class="ef-serial-loading" style="padding:16px; color:#888; text-align:center;">
					Cargando series…
				</div>
			</div>`);
		dlg.$body.append($list);

		let all_series = [];

		const render = (filter) => {
			const q = (filter || "").toLowerCase();
			const visible = q ? all_series.filter(s => s.name.toLowerCase().includes(q)) : all_series;
			if (!visible.length) {
				$list.html(`<div style="padding:16px; color:#888; text-align:center;">Sin series disponibles en la bodega seleccionada.</div>`);
				return;
			}
			const html = visible.map(s => `
				<div class="ef-serial-row" data-serial="${frappe.utils.escape_html(s.name)}" style="
					padding:10px 14px; cursor:pointer; border-bottom:1px solid #f0f0f0;
					display:flex; justify-content:space-between; align-items:center;
				">
					<span style="font-weight:600; font-size:13px; font-family:monospace;">${frappe.utils.escape_html(s.name)}</span>
					<span style="color:#888; font-size:11px;">${frappe.utils.escape_html(s.warehouse || "")}</span>
				</div>`).join("");
			$list.html(html);

			$list.find(".ef-serial-row").on("mouseenter", function() {
				$(this).css("background", "#f0f7ff");
			}).on("mouseleave", function() {
				$(this).css("background", "");
			}).on("click", (ev) => {
				const serial = $(ev.currentTarget).data("serial");
				row.serial_no = serial;
				row.qty = 1;
				this._render_items();
				this._update_local_footer();
				this._mark_dirty();
				dlg.hide();
				if (callback) callback();
			});
		};

		frappe.call({
			method: "facex_multi.api.invoice.get_serial_nos_for_item",
			args: { item_code, warehouse },
			callback: (r) => {
				all_series = r.message || [];
				render("");
			},
		});

		dlg.fields_dict.buscar.$input.on("input", function() {
			render($(this).val().trim());
		});

		dlg.show();
	}

	_show_adenda_dialog(idx, tipo, on_success, on_cancel) {
		const row = this.doc.items[idx];
		const es_arma = tipo === "arma";
		let resolved = false;

		let fields;
		if (es_arma) {
			fields = [
				{
					fieldname: "serie_digecam", fieldtype: "Link", label: "Serie", reqd: 1,
					options: "Serial No",
					get_query: () => ({ filters: { item_code: row.item_code, status: "Active" } }),
				},
				{ fieldname: "sb0",        fieldtype: "Section Break" },
				{ fieldname: "color",      fieldtype: "Data", label: "Color" },
				{ fieldname: "cb1",        fieldtype: "Column Break" },
				{ fieldname: "largo",      fieldtype: "Data", label: "Largo del Cañón" },
				{ fieldname: "sb2",        fieldtype: "Section Break" },
				{ fieldname: "modelo",     fieldtype: "Data", label: "Modelo" },
				{ fieldname: "cb2",        fieldtype: "Column Break" },
				{ fieldname: "oficio",     fieldtype: "Data", label: "Oficio (Autorización DIGECAM)" },
				{ fieldname: "sb3",        fieldtype: "Section Break" },
				{ fieldname: "tenencia_1", fieldtype: "Data", label: "Tenencia 1", reqd: 1 },
				{ fieldname: "cb3",        fieldtype: "Column Break" },
				{ fieldname: "tenencia_2", fieldtype: "Data", label: "Tenencia 2", reqd: 1 },
				{ fieldname: "sb4",        fieldtype: "Section Break" },
				{ fieldname: "codigo",     fieldtype: "Data", label: "Código Cliente DIGECAM" },
				{ fieldname: "cb4",        fieldtype: "Column Break" },
				{ fieldname: "expediente", fieldtype: "Data", label: "Expediente" },
			];
		} else {
			fields = [
				{ fieldname: "licencia",                       fieldtype: "Data", label: "Licencia" },
				{ fieldname: "cb1",                            fieldtype: "Column Break" },
				{ fieldname: "autorizacion",                   fieldtype: "Data", label: "Autorización" },
				{ fieldname: "sb2",                            fieldtype: "Section Break" },
				{ fieldname: "lote",                           fieldtype: "Data", label: "Lote" },
				{ fieldname: "cb2",                            fieldtype: "Column Break" },
				{ fieldname: "custom_tenencia_municion",       fieldtype: "Data", label: "Tenencia", reqd: 1 },
				{ fieldname: "sb3",                            fieldtype: "Section Break" },
				{ fieldname: "custom_codigo_cliente_municion", fieldtype: "Data", label: "Código Cliente", reqd: 1 },
			];
		}

		const title = es_arma
			? __("Adenda DIGECAM — {0}", [row.item_name || row.item_code])
			: __("Adenda DIGECAM — {0}", [row.item_name || row.item_code]);

		const dlg = new frappe.ui.Dialog({
			title,
			fields,
			primary_action_label: __("Guardar Adenda"),
			primary_action: (values) => {
				Object.assign(row, values);
				// Para ARMA: mapear serie_digecam → serial_no real del item
				if (es_arma) {
					if (values.serie_digecam) {
						row.serial_no = values.serie_digecam;
						row.qty = 1;
					}
					delete row.serie_digecam;
				}
				row.tiene_adenda = 1;
				resolved = true;
				this._render_items();
				this._update_local_footer();
				this._mark_dirty();
				dlg.hide();
				if (on_success) {
					on_success();
				} else {
					this.$body.find(`#ef-row-${idx} .ef-qty`).focus().select();
				}
			},
			secondary_action_label: __("Cancelar"),
			secondary_action: () => { dlg.hide(); },
		});

		// Detectar cierre sin guardar (X, Escape, secondary_action)
		const _orig_hide = dlg.hide.bind(dlg);
		dlg.hide = () => {
			_orig_hide();
			if (!resolved && on_cancel) on_cancel();
		};

		// Pre-poblar con valores existentes en el row
		const SKIP = new Set(["cb1","cb2","cb3","cb4","sb0","sb2","sb3","sb4"]);
		const pre = {};
		fields.forEach(f => {
			if (f.fieldname && !SKIP.has(f.fieldname)) {
				// serie_digecam es el campo proxy para serial_no en el dialog
				pre[f.fieldname] = (f.fieldname === "serie_digecam")
					? (row.serial_no || "")
					: (row[f.fieldname] || "");
			}
		});
		dlg.set_values(pre);
		dlg.show();
	}

	// -----------------------------------------------------------------------
	// Adenda helpers y validación pre-submit
	// -----------------------------------------------------------------------

	_arma_completa(row) {
		return !!(row.tenencia_1 && row.tenencia_2 && row.codigo &&
		          row.oficio && row.expediente && row.serial_no);
	}

	_municion_completa(row) {
		return !!(row.custom_tenencia_municion && row.custom_codigo_cliente_municion &&
		          row.lote && row.licencia && row.autorizacion);
	}

	_adendas_pendientes() {
		return (this.doc.items || [])
			.map((row, idx) => ({ row, idx }))
			.filter(({ row }) => {
				const g = row._item_group || row.item_group || "";
				if (g === "ARMAS")    return !this._arma_completa(row);
				if (g === "MUNICIÓN") return !this._municion_completa(row);
				return false;
			});
	}

	_adenda_como_promise(idx, tipo) {
		return new Promise((resolve, reject) => {
			this._show_adenda_dialog(idx, tipo, resolve, reject);
		});
	}

	_guardar_antes_de_submit() {
		return new Promise((resolve, reject) => {
			frappe.call({
				method: "facex_multi.api.invoice.save_draft",
				args: { doc_json: JSON.stringify(this._build_save_payload()) },
				freeze: true,
				freeze_message: __("Guardando adendas..."),
				callback: (r) => {
					if (!r.exc && r.message) {
						const cachedTpl = this.doc._taxes_template;
						this._dirty = false;
						this.doc = r.message;
						this.doc._taxes_template = cachedTpl;
						this._sync_ui_from_doc();
						this._update_action_bar_state();
						resolve();
					} else {
						reject();
					}
				},
				error: () => reject(),
			});
		});
	}

	async _validar_adendas_pendientes() {
		const pendientes = this._adendas_pendientes();
		for (const { row, idx } of pendientes) {
			const tipo  = (row._item_group || row.item_group) === "ARMAS" ? "arma" : "municion";
			const label = row.item_name || row.item_code;
			frappe.show_alert({
				message: __("Complete la adenda para: {0}", [label]),
				indicator: "orange",
			}, 5);
			await this._adenda_como_promise(idx, tipo);
		}
	}

	// Permissions
	// -----------------------------------------------------------------------

	_full_perms() {
		return {
			puede_ver_tablero: 1, puede_facturar: 1,
			puede_guardar: 1, puede_validar: 1, puede_certificar: 1,
			puede_compras: 1, puede_validar_compras: 1, puede_cancelar_compras: 1,
			crea_clientes: 1, modifica_clientes: 1,
			crea_proveedores: 1, modifica_proveedores: 1,
			crea_items: 1, modifica_items: 1, actualiza_precios: 1, gestiona_listas_materiales: 1,
			asignacion_precios: 1,
			reporte_ventas_fecha: 1, reporte_ventas_producto: 1,
			reporte_facturas_canceladas: 1, reporte_estados_cuenta: 1,
			reporte_antiguedad_saldos: 1, reporte_cotizaciones: 1,
			reporte_recibos_pagos: 1, reporte_crecimiento_ventas: 1,
			reporte_imprimir_recibo: 1, reporte_analisis_utilidad: 1,
			reporte_auditoria_sistema: 1,
		};
	}

	// Únicos flags de permisos que gatean navegación de nivel superior
	// (nav bar Y tarjetas de Inicio, ver _show_home) — factorizados aquí para
	// no repetir el mismo criterio en dos lugares.
	_report_perm_map() {
		return {
			sales_by_date:         "reporte_ventas_fecha",
			sales_by_product:      "reporte_ventas_producto",
			cancelled_invoices:    "reporte_facturas_canceladas",
			customer_statement:    "reporte_estados_cuenta",
			aging_receivables:     "reporte_antiguedad_saldos",
			quotations_report:     "reporte_cotizaciones",
			payments_report:       "reporte_recibos_pagos",
			sales_growth_analysis: "reporte_crecimiento_ventas",
			print_receipt:         "reporte_imprimir_recibo",
			utility_analysis:      "reporte_analisis_utilidad",
			system_audit:          "reporte_auditoria_sistema",
			sales_by_seller:       "reporte_ventas_vendedor",
			inventory_trace:       "reporte_trazabilidad",
			inventory_flow:        "reporte_trazabilidad",
			inventory_new:         "reporte_trazabilidad",
		};
	}

	// Al entrar a «Cotizaciones» (Inicio, Screen, panel de Reportes, KPI,
	// Ctrl+M) el rango arranca en 1 de enero del año actual → hoy. Solo se
	// aplica al hacer clic: volver a Reportes desde una factura conserva lo que
	// el usuario haya ajustado, y un link con ?desde=/?hasta= manda.
	_quotations_default_range() {
		const today = frappe.datetime.get_today();
		return { desde: `${today.slice(0, 4)}-01-01`, hasta: today };
	}

	_set_quotations_default_dates(report_id) {
		if (report_id !== "quotations_report") return;
		const r = this._quotations_default_range();
		this.$body.find("#ef-rep-start-date").val(r.desde);
		this.$body.find("#ef-rep-end-date").val(r.hasta);
	}

	_any_report_access() {
		const p = this.perms || {};
		return Object.values(this._report_perm_map()).some((f) => p[f]);
	}

	_has_transporte_access() {
		const p = this.perms || {};
		return !!(p.puede_ver_menu_transporte && (
			p.puede_editar_guias_transporte || p.puede_administrar_transportistas
			|| p.puede_ver_reportes_transporte || p.puede_cargar_liquidaciones_transporte || p.puede_ver_kpis_transporte
		));
	}

	_apply_perms() {
		const p = this.perms;

		// --- Navegación principal ---
		// El criterio de cada vista vive en _can_access_view(), que es también
		// el que gatea la llegada por URL: un solo lugar que cambiar, así el
		// botón oculto y el link bloqueado nunca se contradicen.
		if (!this._can_access_view("dashboard")) this.$body.find(".ef-nav-btn[data-view='dashboard']").hide();
		if (!this._can_access_view("billing"))   this.$body.find(".ef-nav-btn[data-view='billing']").hide();
		if (!this._can_access_view("purchase"))  this.$body.find(".ef-nav-btn[data-view='purchase']").hide();
		// Deny-by-default: a diferencia de los anteriores (ON salvo que se
		// desactiven explícitamente), estos botones arrancan ocultos y solo
		// se muestran si el permiso viene explícitamente en 1.
		if (p.puede_ver_pos) this.$body.find(".ef-nav-btn[data-view='pos']").show();
		else this.$body.find(".ef-nav-btn[data-view='pos']").hide();
		if (p.puede_ver_menu_inventario) this.$body.find(".ef-nav-btn[data-view='inventario']").show();
		else this.$body.find(".ef-nav-btn[data-view='inventario']").hide();
		this.$body.find("#ef-menu-cierre").toggle(this._has_cierre_access());
		// Seguridad: visible con cualquiera de los dos permisos (ver módulo
		// completo, o solo el privilegio de reiniciar contraseñas).
		this.$body.find(".ef-nav-btn[data-view='seguridad']").toggle(this._can_access_view("seguridad"));
		// Transporte: el grupo del menú solo aparece si puede_ver_menu_transporte
		// está activo Y al menos un sub-permiso específico también lo está; cada
		// ítem del acordeón se muestra/oculta además según su propio permiso
		// (mismo criterio que ya usan las tarjetas del hub en FacexTransporteModule).
		const hasTransporteAccess = this._can_access_view("transporte");
		this.$body.find("#ef-menu-group-transporte").toggle(hasTransporteAccess);
		if (hasTransporteAccess) {
			this.$body.find("#ef-menu-transporte-transportistas").toggle(!!p.puede_administrar_transportistas);
			this.$body.find("#ef-menu-transporte-pendientes").toggle(!!p.puede_editar_guias_transporte);
			this.$body.find("#ef-menu-transporte-guias").toggle(!!p.puede_editar_guias_transporte);
			this.$body.find("#ef-menu-transporte-liquidaciones").toggle(!!p.puede_cargar_liquidaciones_transporte);
			this.$body.find("#ef-menu-transporte-reportes").toggle(!!p.puede_ver_reportes_transporte);
		}

		// --- Reportes: ocultar tabs no permitidos ---
		const REPORT_PERM = this._report_perm_map();
		this.$body.find(".ef-report-nav-btn").each((_, el) => {
			const report = $(el).data("report");
			const field  = REPORT_PERM[report];
			if (field && !p[field]) $(el).hide();
		});
		// Ocultar cabecera de grupo si todos sus reportes fueron ocultados explícitamente
		this.$body.find(".ef-report-group").each((_, grpEl) => {
			const $grp = $(grpEl);
			const allHidden = $grp.find(".ef-report-nav-btn").toArray().every(btn => btn.style.display === 'none');
			if (allHidden) $grp.hide();
		});
		// Si ningún reporte visible, ocultar tab Reportes del nav
		if (!this._can_access_view("reports")) this.$body.find(".ef-nav-btn[data-view='reports']").hide();

		// Si un grupo del menú agrupado (Ventas / Tablero y Reportes / Gestión)
		// se queda sin ningún ítem visible tras lo anterior, ocultar también
		// su encabezado — evita mostrar un grupo vacío que no despliega nada.
		this.$body.find("#ef-menu-panel > .ef-menu-group").not("[data-group='transporte']").each((_, grpEl) => {
			const $grp = $(grpEl);
			const $items = $grp.find(".ef-menu-item");
			const allHidden = $items.length > 0 && $items.toArray().every((btn) => btn.style.display === "none");
			$grp.toggle(!allHidden);
		});

		// --- Mantenimiento ---
		if (!p.crea_clientes)    this.$body.find("#ef-maint-cust-btn-new").hide();
		if (!p.modifica_clientes) {
			this.$body.find("#ef-maint-cust-btn-save").hide();
			this.$body.find("#ef-maint-cust-btn-delete").hide();
			// Campo de formulario de cliente en modo sólo lectura
			this.$body.find("#ef-maint-tab-clientes .ef-input, #ef-maint-tab-clientes .ef-link-ctrl input")
				.prop("readonly", true).css("background", "#f8fafc");
		}
		if (!p.crea_items)    this.$body.find("#ef-maint-item-btn-new").hide();
		if (!p.modifica_items) {
			this.$body.find("#ef-maint-item-btn-save").hide();
			this.$body.find("#ef-maint-item-btn-delete").hide();
			this.$body.find("#ef-maint-tab-productos .ef-input, #ef-maint-tab-productos .ef-link-ctrl input")
				.prop("readonly", true).css("background", "#f8fafc");
		}
		// Costo Estándar en la ficha de producto: solo con permiso "Ver Costos".
		if (!p.puede_ver_costos) {
			this.$body.find("#ef-maint-item-costo-estandar").closest(".ef-field-group").hide();
		}
		if (!p.actualiza_precios) {
			this.$body.find(".ef-maint-tab-btn[data-maint-tab='precios']").hide();
		}
		if (!p.asignacion_precios) {
			this.$body.find(".ef-maint-tab-btn[data-maint-tab='asignacion-precios']").hide();
		}
		if (!p.puede_consultar_familias && !p.puede_mantener_familias) {
			this.$body.find(".ef-maint-tab-btn[data-maint-tab='familias']").hide();
		}
		if (!p.puede_consultar_grupo_items && !p.puede_mantener_grupo_items) {
			this.$body.find(".ef-maint-tab-btn[data-maint-tab='grupo-items']").hide();
		}
		if (!p.gestiona_listas_materiales) {
			this.$body.find(".ef-maint-tab-btn[data-maint-tab='listas-materiales']").hide();
		}
		if (!p.crea_proveedores && !p.modifica_proveedores) {
			this.$body.find(".ef-maint-tab-btn[data-maint-tab='proveedores']").hide();
		}
		if (!p.crea_proveedores) {
			this.$body.find("#ef-maint-supp-btn-new").hide();
		}
		if (!p.modifica_proveedores) {
			this.$body.find("#ef-maint-supp-btn-save").hide();
			this.$body.find("#ef-maint-supp-btn-delete").hide();
			this.$body.find("#ef-maint-tab-proveedores .ef-input")
				.prop("readonly", true).css("background", "#f8fafc");
		}
		// Acciones del Facturador se aplican en _update_action_bar_state
		// (llamado por el estado de la factura actual)
		this._update_action_bar_state();
	}

	// -----------------------------------------------------------------------

	_update_row_amount(idx) {
		const row = this.doc.items[idx];
		if (!row) return;
		const base_rate = row.price_list_rate !== undefined && row.price_list_rate !== null && parseFloat(row.price_list_rate) > 0 ? parseFloat(row.price_list_rate) : (parseFloat(row.rate) || 0);
		row.amount = this._calc_amount(row.qty, base_rate, row.discount_percentage);
		this.$body.find(`#ef-row-${idx} .ef-amount`).val(_fmt(row.amount));
		this._update_local_footer();
	}

	_calc_amount(qty, rate, disc) {
		qty = parseFloat(qty) || 0;
		rate = parseFloat(rate) || 0;
		disc = parseFloat(disc) || 0;
		const base = qty * rate;
		return base - (base * disc) / 100;
	}

	// -----------------------------------------------------------------------
	// Lightweight Autocomplete
	// -----------------------------------------------------------------------

	// Autocompletado propio (Código Item, Descripción FEL, mantenimiento).
	// opts:
	//   shouldSearch() → false para no buscar (ej. Descripción de una fila que
	//                    ya tiene producto: ahí el texto se edita libremente).
	//   minChars       → caracteres mínimos para buscar (default 1).
	//   fillInput      → al elegir, escribe el código en el campo (default true).
	//   nameFirst      → muestra el nombre del producto como título (Descripción).
	// La lista se pega al body y se reubica con el scroll de la página o de la
	// tabla, nunca se sale de la pantalla y abre hacia arriba si abajo no cabe.
	_setup_ac($input, doctype, onSelect, opts = {}) {
		const minChars = opts.minChars || 1;
		const fillInput = opts.fillInput !== false;
		let $dropdown = null;
		let _timer = null;
		let _results = [];
		let _active = -1;
		let _seq = 0;        // descarta respuestas que llegan después de otra más nueva
		let _lastTxt = "";

		const reposition = () => {
			if (!$dropdown) return;
			const el = $input[0];
			if (!el || !document.body.contains(el)) { close(); return; }
			const rect = el.getBoundingClientRect();
			const vw = document.documentElement.clientWidth || window.innerWidth;
			const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
			const width = Math.min(Math.max(opts.minWidth || 280, rect.width), vw - 16);
			let left = rect.left;
			if (left + width > vw - 8) left = Math.max(8, vw - 8 - width);
			const below = vh - rect.bottom - 8;
			const above = rect.top - 8;
			const maxH = Math.min(320, Math.max(below, above) - 4);
			$dropdown.css({ width, maxHeight: Math.max(120, maxH) });
			const h = Math.min($dropdown[0].scrollHeight, Math.max(120, maxH));
			const openUp = below < Math.min(h, 200) && above > below;
			$dropdown.css({
				left: left + window.scrollX,
				top: (openUp ? rect.top - h - 2 : rect.bottom + 2) + window.scrollY,
			});
		};

		const _onScroll = () => reposition();
		const close = () => {
			if ($dropdown) { $dropdown.remove(); $dropdown = null; }
			_active = -1;
			window.removeEventListener("scroll", _onScroll, true);
			window.removeEventListener("resize", _onScroll);
		};

		const _hl = (text, txt) => {
			const safe = _esc(text || "");
			const terms = (txt || "").trim().split(/\s+/).filter((t) => t.length >= 1)
				.map((t) => _esc(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
			if (!terms.length) return safe;
			try {
				return safe.replace(new RegExp(`(${terms.join("|")})`, "gi"), "<mark>$1</mark>");
			} catch (e) { return safe; }
		};

		const _mount = ($el) => {
			const isNew = !$dropdown;
			if ($dropdown) $dropdown.remove();
			$dropdown = $el;
			$("body").append($dropdown);
			// mousedown + preventDefault: elegir no le quita el foco al campo
			// (en móvil evita que el teclado se cierre y la lista "salte").
			$dropdown.on("mousedown", (e) => e.preventDefault());
			$dropdown.on("click", ".ef-autocomplete-item[data-i]", (e) => {
				const r = _results[parseInt($(e.currentTarget).data("i"))];
				if (r) pick(r);
			});
			if (isNew) {
				window.addEventListener("scroll", _onScroll, true);
				window.addEventListener("resize", _onScroll);
			}
			reposition();
		};

		const pick = (r) => {
			if (fillInput) $input.val(r.value);
			close();
			onSelect(r.value, r.description || "");
		};

		const open = (results, txt) => {
			_active = -1;
			_results = results;
			let html;
			if (!results.length) {
				html = `<div class="ef-autocomplete-item ef-ac-empty">Sin resultados para “${_esc(txt)}”</div>`;
			} else {
				const head = opts.nameFirst
					? `<div class="ef-ac-head">${results.length >= 50 ? "Primeros 50 productos" : results.length + " producto" + (results.length === 1 ? "" : "s")} · elija uno</div>`
					: "";
				html = head + results.map((r, i) => opts.nameFirst
					? `<div class="ef-autocomplete-item ef-ac-name-first" data-i="${i}">
						${r.uom ? `<span class="ef-ac-uom">${_esc(r.uom)}</span>` : ""}
						<span class="ef-ac-desc">${_hl(r.description || r.value, txt)}</span>
						<span class="ef-ac-code">${_hl(r.value, txt)}</span>
					</div>`
					: `<div class="ef-autocomplete-item" data-i="${i}">
						${r.uom ? `<span class="ef-ac-uom">${_esc(r.uom)}</span>` : ""}
						<span class="ef-ac-code">${_hl(r.value, txt)}</span>
						${r.description ? `<span class="ef-ac-desc">${_hl(r.description, txt)}</span>` : ""}
					</div>`).join("");
			}
			_mount($(`<div class="ef-autocomplete">${html}</div>`));
		};

		const highlight = (dir) => {
			if (!$dropdown) return;
			const $items = $dropdown.find(".ef-autocomplete-item[data-i]");
			if (!$items.length) return;
			$items.removeClass("ef-ac-active");
			_active = Math.max(0, Math.min(_active + dir, $items.length - 1));
			const $cur = $items.eq(_active).addClass("ef-ac-active");
			if ($cur[0] && $cur[0].scrollIntoView) $cur[0].scrollIntoView({ block: "nearest" });
		};

		const search = (txt) => {
			const comp = this.doc.company || this.defaults.company || "";
			const seq = ++_seq;
			const done = (results) => {
				// Respuesta vieja, o el usuario ya salió del campo / borró el texto
				if (seq !== _seq || !document.activeElement || document.activeElement !== $input[0]) return;
				open(results, txt);
			};
			if (doctype === "Item") {
				frappe.call({
					method: "facex_multi.api.item.search_items",
					args: { txt, company: comp },
					callback: (r) => done((r.message || []).map((it) => ({
						value: it.name,
						description: it.item_name || "",
						uom: it.stock_uom || "",
					}))),
				});
			} else if (doctype === "Customer") {
				frappe.call({
					method: "facex_multi.api.item.get_customers_list",
					args: { txt, company: comp },
					callback: (r) => done((r.message || []).map((c) => ({
						value: c.name,
						description: c.customer_name || "",
					}))),
				});
			} else {
				frappe.call({
					method: "frappe.desk.search.search_link",
					args: {
						txt,
						doctype,
						ignore_user_permissions: 0,
						reference_doctype: "Sales Invoice",
						filters: {},
					},
					callback: (r) => {
						const results = r.results || r.message || [];
						done(Array.isArray(results) ? results : []);
					},
				});
			}
		};

		const trigger = () => {
			const txt = $input.val().trim();
			clearTimeout(_timer);
			if ((opts.shouldSearch && !opts.shouldSearch()) || txt.length < minChars) {
				_seq++;
				_lastTxt = "";
				close();
				return;
			}
			if (txt === _lastTxt && $dropdown) return;
			_lastTxt = txt;
			if (!$dropdown) _mount($(`<div class="ef-autocomplete"><div class="ef-autocomplete-item ef-ac-loading">Buscando…</div></div>`));
			_timer = setTimeout(() => search(txt), 200);
		};

		$input.on("input", trigger);

		$input.on("keydown", (e) => {
			if (!$dropdown) return;
			if (e.key === "ArrowDown") { e.preventDefault(); highlight(1); }
			else if (e.key === "ArrowUp") { e.preventDefault(); highlight(-1); }
			else if (e.key === "Enter") {
				const $active = $dropdown.find(".ef-ac-active");
				if ($active.length) {
					e.preventDefault();
					e.stopImmediatePropagation();
					const r = _results[parseInt($active.data("i"))];
					if (r) { pick(r); return; }
				}
				// Sin selección: en Código sigue el flujo de siempre (Enter
				// busca el código escrito); en Descripción no se interrumpe.
				if (opts.nameFirst) e.preventDefault();
				_seq++;
				close();
			} else if (e.key === "Escape") {
				e.preventDefault();
				_seq++;
				close();
			} else if (e.key === "Tab") {
				_seq++;
				close();
			}
		});

		$input.on("blur", () => setTimeout(() => {
			if (document.activeElement !== $input[0]) { _seq++; _lastTxt = ""; close(); }
		}, 150));
	}

	// -----------------------------------------------------------------------
	// Footer Totals
	// -----------------------------------------------------------------------

	// Fila exenta de IVA según la ficha del ítem (familia GENERICO / indicador
	// EXE): flag que trae get_item_details al agregar, o, en filas cargadas
	// desde ERPNext, un item_tax_rate cuyas tasas son todas 0 (Item Tax
	// Template exento). ERPNext ya calcula así al guardar; esto solo alinea la
	// estimación local del pie y el badge de la fila.
	_row_is_tax_exempt(row) {
		if (!row) return false;
		if (row._tax_exempt === true || row._tax_exempt === 1) return true;
		if (row._tax_exempt === false || row._tax_exempt === 0) return false;
		if (row.item_tax_rate) {
			try {
				const map = typeof row.item_tax_rate === "string" ? JSON.parse(row.item_tax_rate) : row.item_tax_rate;
				const rates = Object.values(map || {});
				if (rates.length && rates.every((v) => !(parseFloat(v) || 0))) return true;
			} catch (e) { /* item_tax_rate no es JSON: se ignora */ }
		}
		return false;
	}

	_update_local_footer() {
		// Calcular desde items: separar base bruta de los amounts netos.
		// Las filas exentas (GENERICO / EXE) suman al bruto pero NO a la base
		// gravable: sobre ellas no se estima IVA, igual que hace ERPNext con
		// su Item Tax Template al 0%.
		let grossBeforeDisc = 0;
		let gross = 0;
		let taxableGross = 0;
		(this.doc.items || []).forEach((r) => {
			const qty  = parseFloat(r.qty) || 0;
			const base_rate = r.price_list_rate !== undefined && r.price_list_rate !== null && parseFloat(r.price_list_rate) > 0 ? parseFloat(r.price_list_rate) : (parseFloat(r.rate) || 0);
			const disc = parseFloat(r.discount_percentage) || 0;
			const base = qty * base_rate;
			grossBeforeDisc += base;
			const net = base - base * disc / 100;
			gross += net;
			if (!this._row_is_tax_exempt(r)) taxableGross += net;
		});
		const itemDiscounts = grossBeforeDisc - gross;

		let taxes = 0;
		let anyIncluded = false;
		const taxRows = this.doc._taxes_template || [];
		taxRows.forEach((tx) => {
			const rate = parseFloat(tx.rate || 0);
			if (tx.charge_type === "On Net Total") {
				if (tx.included_in_print_rate) {
					// IVA embebido: extraer solo de la parte gravable
					anyIncluded = true;
					taxes += taxableGross * rate / (100 + rate);
				} else {
					taxes += taxableGross * rate / 100;
				}
			} else if (tx.charge_type === "Actual") {
				taxes += parseFloat(tx.tax_amount || 0);
			}
		});

		// Si el impuesto está embebido: subtotal = gross - tax; grand = gross
		// Si no está embebido: subtotal = gross; grand = gross + taxes
		const subtotal = anyIncluded ? (gross - taxes) : gross;
		// Recargo Contra Entrega + Flete van como cargos del documento (filas
		// "Actual" que el servidor agrega en before_validate): se suman al
		// total sin tocar subtotal ni el IVA estimado.
		const recargo = this._recargo_total_local();
		const flete = this.doc.facex_incluir_flete ? (parseFloat(this.doc.facex_flete_amount) || 0) : 0;
		const grand    = (anyIncluded ? gross : (gross + taxes)) + recargo + flete;
		this.$body.find("#ef-recargo-row").css("display", recargo ? "" : "none");
		this.$body.find("#ef-recargo-total").text(_fmtCurrency(recargo, this.doc.currency));
		this.$body.find("#ef-flete-row").css("display", flete ? "" : "none");
		this.$body.find("#ef-flete-total").text(_fmtCurrency(flete, this.doc.currency));

		this.$body.find("#ef-subtotal").text(_fmtCurrency(subtotal, this.doc.currency));
		this.$body.find("#ef-discounts").text("- " + _fmtCurrency(itemDiscounts, this.doc.currency));
		this.$body.find("#ef-taxes").text(_fmtCurrency(taxes, this.doc.currency));
		this.$body.find("#ef-grand-total").text(_fmtCurrency(grand, this.doc.currency));
		this.$body.find("#ef-header-grand-total").text(_fmtCurrency(grand, this.doc.currency));
	}

	_update_footer() {
		// Actualiza desde doc (post-save, datos reales de ERPNext)
		const d = this.doc;
		this.$body.find("#ef-subtotal").text(_fmtCurrency(d.total, d.currency));
		this.$body.find("#ef-discounts").text("- " + _fmtCurrency(d.discount_amount, d.currency));
		// Impuestos = filas de la plantilla; recargo/flete se muestran aparte.
		const _cargos = (d.taxes || []).filter((t) => t.facex_tipo_cargo);
		const _recargo = _cargos.filter((t) => t.facex_tipo_cargo.indexOf("Recargo") !== -1).reduce((a, t) => a + (parseFloat(t.tax_amount) || 0), 0);
		const _flete = _cargos.filter((t) => t.facex_tipo_cargo.indexOf("Flete") !== -1).reduce((a, t) => a + (parseFloat(t.tax_amount) || 0), 0);
		this.$body.find("#ef-taxes").text(_fmtCurrency((parseFloat(d.total_taxes_and_charges) || 0) - _recargo - _flete, d.currency));
		this.$body.find("#ef-recargo-row").css("display", _recargo ? "" : "none");
		this.$body.find("#ef-recargo-total").text(_fmtCurrency(_recargo, d.currency));
		this.$body.find("#ef-flete-row").css("display", _flete ? "" : "none");
		this.$body.find("#ef-flete-total").text(_fmtCurrency(_flete, d.currency));
		this.$body.find("#ef-grand-total").text(_fmtCurrency(d.grand_total, d.currency));
		this.$body.find("#ef-header-grand-total").text(_fmtCurrency(d.grand_total, d.currency));
		this.$body.find("#ef-words").text(d.in_words || "");
	}

	// -----------------------------------------------------------------------
	// Lock / Unlock fields (after submit)
	// -----------------------------------------------------------------------

	_lock_fields() {
		const $b = this.$body;
		$b.find(
			"#ef-establecimiento, #ef-naming-series, #ef-posting-date, #ef-due-date, " +
			"#ef-bfel-identificacion, #ef-bfel-nit, #ef-bfel-nombre, #ef-bfel-status, #ef-bfel-escenario-exento, #ef-terms"
		).prop("disabled", true);
		Object.values(this.controls).forEach((ctrl) => {
			if (ctrl && ctrl.$input) ctrl.$input.prop("disabled", true);
		});
		// Solo la pestaña Factura: las filas del desglose de pagos (pestaña
		// Pagos) tienen su propio bloqueo (PEs validados) y deben seguir
		// editables en una factura validada.
		$b.find("#ef-tab-factura .ef-cell-input:not([readonly])").prop("disabled", true);
		$b.find("#ef-flete-check, #ef-flete-amount").prop("disabled", true);
		$b.find("#ef-add-row").prop("disabled", true);
		$b.find("#ef-tab-factura .ef-btn-del").prop("disabled", true).css("visibility", "hidden");
	}

	_unlock_fields() {
		const $b = this.$body;
		$b.find(
			"#ef-establecimiento, #ef-naming-series, #ef-posting-date, #ef-due-date, " +
			"#ef-bfel-identificacion, #ef-bfel-nit, #ef-bfel-nombre, #ef-bfel-status, #ef-terms"
		).prop("disabled", false);
		// bfel_escenario_exento solo se habilita si la plantilla de impuestos empieza con EXE
		this._toggle_escenario_exento(this.doc.taxes_and_charges);
		Object.values(this.controls).forEach((ctrl) => {
			if (ctrl && ctrl.$input) ctrl.$input.prop("disabled", false);
		});
		$b.find("#ef-tab-factura .ef-cell-input:not([readonly])").prop("disabled", false);
		$b.find("#ef-flete-check, #ef-flete-amount").prop("disabled", false);
		$b.find("#ef-add-row").prop("disabled", false);
		$b.find("#ef-tab-factura .ef-btn-del").prop("disabled", false).css("visibility", "visible");
	}

	// -----------------------------------------------------------------------
	// Sync UI ← Doc
	// -----------------------------------------------------------------------

	_sync_ui_from_doc() {
		// El documento en pantalla cambió (nuevo, cargado, duplicado o releído
		// del servidor): la próxima lectura no tiene lectura previa con la que
		// compararse (ver _add_or_increment_item).
		this._last_scan_item_code = null;
		const d = this.doc;

		// Establecer valor de establecimiento
		this.$body.find("#ef-establecimiento").val(d.bfel_establecimiento || "");

		// Cargar series compatibles en base al establecimiento
		this._load_naming_series_for_selected_establishment();

		["customer", "payment_terms_template", "taxes_and_charges", "sales_partner"].forEach((f) => {
			this._set_ctrl_from_doc(f, d[f] || "");
		});

		this.$body.find("#ef-posting-date").val(d.posting_date || "");
		this.$body.find("#ef-due-date").val(d.due_date || "");
		this.$body.find("#ef-bfel-nombre").val(d.bfel_nombre || "");
		this.$body.find("#ef-bfel-identificacion").val(d.bfel_identificacion || "");
		this.$body.find("#ef-bfel-nit").val(d.bfel_nit || "");
		this.$body.find("#ef-bfel-status").val(d.bfel_status || "01 Enviar");
		this.$body.find("#ef-terms").val(d.terms || "");
		this._toggle_escenario_exento(d.taxes_and_charges);
		this.$body.find("#ef-bfel-escenario-exento").val(d.bfel_escenario_exento || "");

		// Flete / Recargo: la casilla y el monto viven en el doc
		// (facex_incluir_flete / facex_flete_amount); el contexto de recargo
		// depende de la lista de precios del doc — cubre _new_invoice y
		// load_invoice, que llaman a este método.
		this._flete_manual = !!(parseFloat(this.doc.facex_flete_amount_original) > 0);
		this._sync_flete_ui();
		this._load_recargo_context();
		// Contra Entrega: estado base (no sincronizar al cargar un doc existente)
		this._cod_last_terms = d.payment_terms_template || "";
		this._cod_last_list = d.selling_price_list || "";
		this._cod_prev_list = undefined;
		this._cod_prev_terms = undefined;
		this._customer_price_list = "";
		// El selector de lista debe mostrar la lista del documento cargado (antes
		// quedaba la del documento anterior / la del usuario).
		this._sync_price_list_selector();
		this._sync_currency_ui();

		this._render_items();
		this._update_footer();
		this._update_status_badge();
		this._update_fel_info();
		this._render_payments_tab();
		this._update_action_bar_state();

		// Bloquear campos si ya fue validada, cancelada, o si no es una factura FacEx
		const _isNew = d.name === "new" || !d.name;
		if (d.docstatus === 1 || d.docstatus === 2 || (!_isNew && d.es_fiscal === 0)) {
			setTimeout(() => this._lock_fields(), 60);
		} else {
			this._unlock_fields();
		}

		// Visibilidad de Pagos
		if (d.docstatus === 1) {
			this.$body.find('[data-tab="pagos"]').show();
			this.$body.find(".ef-footer-pay-status").show();
		} else {
			this.$body.find('[data-tab="pagos"]').hide();
			this.$body.find(".ef-footer-pay-status").hide();
			if (this.$body.find('[data-tab="pagos"]').hasClass("ef-tab-active")) {
				this._switch_tab("factura");
			}
		}
	}

	_update_status_badge() {
		const $badge = this.$body.find("#ef-status-badge");
		const $name = this.$body.find("#ef-doc-name");
		const $title = this.$body.find("#ef-doc-title");
		const d = this.doc;

		$name.text(d.name !== "new" ? d.name : "");

		let doc_title = "";
		if (d.name === "new" || !d.name) {
			doc_title = "NUEVA PRE-FACTURA";
			$badge.text("NUEVO").removeClass().addClass("ef-badge ef-badge-new");
		} else if (d.docstatus === 0) {
			doc_title = "PRE-FACTURA";
			$badge.text("BORRADOR").removeClass().addClass("ef-badge ef-badge-draft");
		} else if (d.docstatus === 1) {
			const fel = d.bfel_status;
			if (fel === "02 Procesada" || d.bfel_uuid) {
				doc_title = "FACTURA";
				$badge.text("CERTIFICADO").removeClass().addClass("ef-badge ef-badge-certified");
			} else if (fel === "01 Enviar") {
				doc_title = "FACTURA (Pendiente Certificar)";
				$badge.text("VALIDADO").removeClass().addClass("ef-badge ef-badge-submitted");
			} else if (fel === "00 No enviar") {
				doc_title = "FACTURA (interna)";
				$badge.text("VALIDADO").removeClass().addClass("ef-badge ef-badge-submitted");
			} else {
				doc_title = "FACTURA";
				$badge.text("VALIDADO").removeClass().addClass("ef-badge ef-badge-submitted");
			}
		} else if (d.docstatus === 2) {
			doc_title = "FACTURA (Cancelada)";
			$badge.text("CANCELADO").removeClass().addClass("ef-badge ef-badge-cancelled");
		}
		$title.text(doc_title);
	}

	_update_fel_info() {
		const d = this.doc;
		this.$body.find("#ef-bfel-uuid").val(d.bfel_uuid || "");
		this.$body.find("#ef-bfel-docto-no").val(d.bfel_docto_no || "");

		// Punto 6: los campos avanzados FEL (UUID, No. Doc.) solo se muestran
		// una vez que la factura tiene certificación real; antes, solo un aviso.
		const certified = !!d.bfel_uuid;
		this.$body.find("#ef-fel-cert-block").toggle(certified);
		this.$body.find("#ef-fel-pending-msg").toggle(!certified);

		this._update_header_sections();
	}

	// -----------------------------------------------------------------------
	// Action Bar
	// -----------------------------------------------------------------------

	_setup_action_bar() {
		const $bar = $(`
<div class="ef-action-bar" id="ef-action-bar">
  <button id="ef-btn-save" class="ef-btn ef-btn-primary" title="Guardar borrador (F3)">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>
    <span class="ef-btn-label">Guardar</span>
    <kbd class="ef-kbd">F3</kbd>
  </button>
  <button id="ef-btn-cancel-changes" class="ef-btn ef-btn-danger" title="Descartar cambios" style="display:none">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
    <span class="ef-btn-label">Cancelar</span>
  </button>
  <button id="ef-btn-submit" class="ef-btn ef-btn-success" title="Validar factura (F3)">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>
    <span class="ef-btn-label">Validar</span>
    <kbd class="ef-kbd">F3</kbd>
  </button>
  <button id="ef-btn-delete-draft" class="ef-btn ef-btn-danger" title="Eliminar borrador definitivamente" style="display:none">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
    <span class="ef-btn-label">Eliminar</span>
  </button>
  <button id="ef-btn-certify" class="ef-btn ef-btn-warning" title="Certificar FEL (F3)">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
    <span class="ef-btn-label">Certificar</span>
    <kbd class="ef-kbd">F3</kbd>
  </button>
  <button id="ef-btn-cancel-fel" class="ef-btn ef-btn-danger" title="Cancelar FEL" style="display:none">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>
    <span class="ef-btn-label">Cancelar FEL</span>
  </button>
  <button id="ef-btn-cancel-doc" class="ef-btn ef-btn-danger" title="Anular Factura ERPNext" style="display:none">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>
    <span class="ef-btn-label">Anular</span>
  </button>
  <button id="ef-btn-duplicate" class="ef-btn ef-btn-secondary" title="Duplicar como nueva pre-factura" style="display:none">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
    <span class="ef-btn-label">Duplicar</span>
  </button>
  <button id="ef-btn-guia-transporte" class="ef-btn ef-btn-teal" title="Guía de Transporte" style="display:none">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="1" y="3" width="15" height="13"></rect><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"></polygon><circle cx="5.5" cy="18.5" r="2.5"></circle><circle cx="18.5" cy="18.5" r="2.5"></circle></svg>
    <span class="ef-btn-label">Guía de Transporte</span>
  </button>
  <button id="ef-btn-print" class="ef-btn ef-btn-info" title="Imprimir (F4)">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
    <span class="ef-btn-label">Imprimir</span>
    <kbd class="ef-kbd">F4</kbd>
  </button>
  <button id="ef-btn-wa" class="ef-btn ef-btn-wa" title="Enviar por WhatsApp" style="display:none">${facex_multi.wa.ICON}<span class="ef-btn-label">WhatsApp</span></button>
  <button id="ef-btn-pdf" class="ef-btn ef-btn-danger" title="Descargar PDF" style="display:none">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>
    <span class="ef-btn-label">PDF</span>
  </button>
  <button id="ef-btn-xml" class="ef-btn ef-btn-secondary" title="Descargar XML certificado" style="display:none">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><polyline points="10 12 8 15 10 18"/><polyline points="14 12 16 15 14 18"/></svg>
    <span class="ef-btn-label">XML</span>
  </button>
  <button id="ef-btn-new" class="ef-btn ef-btn-light" title="Nueva Factura (F9)">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
    <span class="ef-btn-label">Nueva Fac</span>
    <kbd class="ef-kbd">F9</kbd>
  </button>
  <button id="ef-btn-customer" class="ef-btn ef-btn-secondary" title="Buscar / crear cliente (F10)">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
    <span class="ef-btn-label">Cliente</span>
    <kbd class="ef-kbd">F10</kbd>
  </button>
</div>`);
		$(this.wrapper).append($bar);
		$bar.hide();

		$bar.find("#ef-btn-save").on("click", () => this._action_save());
		$bar.find("#ef-btn-cancel-changes").on("click", () => this._action_cancel_changes());
		$bar.find("#ef-btn-submit").on("click", () => this._action_submit());
		$bar.find("#ef-btn-delete-draft").on("click", () => this._action_delete_draft());
		$bar.find("#ef-btn-certify").on("click", () => this._action_certify());
		$bar.find("#ef-btn-cancel-doc").on("click", () => this._action_cancel_doc());
		$bar.find("#ef-btn-cancel-fel").on("click", () => this._action_cancel_fel());
		$bar.find("#ef-btn-duplicate").on("click", () => this._action_duplicate());
		$bar.find("#ef-btn-guia-transporte").on("click", () => this._action_guias_transporte());
		$bar.find("#ef-btn-print").on("click", () => this._action_print());
		$bar.find("#ef-btn-wa").on("click", () => this._action_wa());
		$bar.find("#ef-btn-pdf").on("click", () => this._action_pdf());
		$bar.find("#ef-btn-xml").on("click", () => this._action_xml());
		$bar.find("#ef-btn-new").on("click", () => this._action_new());
		$bar.find("#ef-btn-customer").on("click", () => this._action_customer());

		this.$bar = $bar;
		this._update_action_bar_state();
	}

	_update_action_bar_state() {
		const d = this.doc;
		const isNew       = d.name === "new" || !d.name;
		const isDraft     = d.docstatus === 0;
		const isSubmitted = d.docstatus === 1;
		const isCancelled = d.docstatus === 2;
		const isCertified = isSubmitted && d.bfel_status === "02 Procesada";
		const isDirty     = this._dirty;
		const hasItems    = d.items && d.items.length > 0;

		const btn    = (id) => this.$bar && this.$bar.find(id);
		const show   = (id) => btn(id).show();
		const hide   = (id) => btn(id).hide();
		const enable = (id) => btn(id).prop("disabled", false);

		// Ocultar todo primero, luego mostrar solo lo necesario
		["#ef-btn-save", "#ef-btn-cancel-changes", "#ef-btn-submit", "#ef-btn-delete-draft",
		 "#ef-btn-certify", "#ef-btn-cancel-doc", "#ef-btn-cancel-fel", "#ef-btn-print", "#ef-btn-customer", "#ef-btn-pdf",
		 "#ef-btn-xml", "#ef-btn-duplicate", "#ef-btn-guia-transporte", "#ef-btn-wa"].forEach(hide);
		btn("#ef-btn-save").removeClass("ef-btn-save-dirty");

		// Siempre visibles: Nueva Fac
		show("#ef-btn-new"); enable("#ef-btn-new");

		if (isNew) {
			// caso 1: sin guardar → Guardar + Nueva Fac + Cliente
			show("#ef-btn-customer"); enable("#ef-btn-customer");
			show("#ef-btn-save"); btn("#ef-btn-save").prop("disabled", !hasItems);

		} else if (isDraft) {
			if (isDirty) {
				// borrador con cambios: Guardar pulsante + Cancelar
				show("#ef-btn-save"); btn("#ef-btn-save").prop("disabled", !hasItems);
				btn("#ef-btn-save").addClass("ef-btn-save-dirty");
				show("#ef-btn-cancel-changes"); enable("#ef-btn-cancel-changes");
			} else {
				// caso 2: borrador limpio → Validar + Imprimir
				show("#ef-btn-submit"); btn("#ef-btn-submit").prop("disabled", !hasItems);
				show("#ef-btn-print"); enable("#ef-btn-print");
			}
			// Eliminar borrador: mismo permiso que borrar Ventas en Espera en
			// FacEx Screen; el backend (delete_draft_invoice) lo vuelve a exigir.
			if (this.perms && this.perms.puede_eliminar_ventas_espera) {
				show("#ef-btn-delete-draft"); enable("#ef-btn-delete-draft");
			}

		} else if (isSubmitted) {
			show("#ef-btn-print"); enable("#ef-btn-print");
			show("#ef-btn-duplicate"); enable("#ef-btn-duplicate");
			// caso 3: pendiente de certificar FEL
			// puede_anular_facturas gatea Anular/Cancelar (acción destructiva e
			// irreversible) — mismo flag que ya exige el backend en
			// cancel_invoice()/cancel_certified_invoice_fel() (invoice.py);
			// antes el botón se mostraba siempre y solo fallaba al hacer click.
			const _canCancel = !!(this.perms && this.perms.puede_anular_facturas);
			if (!isCertified && d.bfel_status !== "00 No enviar") {
				show("#ef-btn-certify"); enable("#ef-btn-certify");
				if (_canCancel) { show("#ef-btn-cancel-doc"); enable("#ef-btn-cancel-doc"); } // Permitir anular desde ERPNext si aún no es FEL
			} else if (isCertified && d.bfel_uuid) {
				// También si ya está anulada en la SAT pero sigue validada en
				// ERPNext: el mismo botón completa la anulación.
				if (_canCancel) { show("#ef-btn-cancel-fel"); enable("#ef-btn-cancel-fel"); }
			} else if (!isCertified && d.bfel_status === "00 No enviar") {
				if (_canCancel) { show("#ef-btn-cancel-doc"); enable("#ef-btn-cancel-doc"); }
			}
			// Asociar Guía de Transporte: solo con factura ya validada y permiso
			// puede_editar_guias_transporte (mismo flag que gatea el botón
			// equivalente en facex_screen.js).
			if (this.perms && this.perms.puede_editar_guias_transporte) {
				show("#ef-btn-guia-transporte"); enable("#ef-btn-guia-transporte");
				this._refresh_guia_transporte_label();
			}

		} else if (isCancelled) {
			show("#ef-btn-print"); enable("#ef-btn-print");
			show("#ef-btn-duplicate"); enable("#ef-btn-duplicate");
		}

		// Factura no creada desde FacEx — vista limitada
		if (!isNew && d.es_fiscal === 0) {
			["#ef-btn-save", "#ef-btn-cancel-changes", "#ef-btn-submit", "#ef-btn-certify", "#ef-btn-duplicate"].forEach(hide);
			show("#ef-btn-print"); enable("#ef-btn-print");
		}

		// Botón PDF: si tiene bfel_uuid, chequear url_pdf con cache
		if (d.bfel_uuid) {
			const cacheKey = d.company;
			this._url_pdf_cache = this._url_pdf_cache || {};
			if (this._url_pdf_cache[cacheKey] !== undefined) {
				if (this._url_pdf_cache[cacheKey]) {
					show("#ef-btn-pdf"); enable("#ef-btn-pdf");
				} else {
					hide("#ef-btn-pdf");
				}
			} else {
				frappe.call({
					// Solo campos no sensibles (BFEL Settings guarda credenciales).
					method: "brainfel.api.public_settings.get_bfel_public_settings",
					args: { company: d.company },
					callback: (r) => {
						const url = r.message ? r.message.url_pdf : null;
						this._url_pdf_cache[cacheKey] = url || "";
						if (url) {
							if (this.doc && this.doc.bfel_uuid === d.bfel_uuid) {
								show("#ef-btn-pdf"); enable("#ef-btn-pdf");
							}
						} else {
							hide("#ef-btn-pdf");
						}
					}
				});
			}
		} else {
			hide("#ef-btn-pdf");
		}

		// Botón XML: el XML certificado solo existe si la factura se certificó.
		// Gateado por permite_descargar_xml (deny-by-default) — el backend
		// (download_fel_xml) lo vuelve a exigir.
		if (d.bfel_uuid && this.perms && this.perms.permite_descargar_xml) {
			show("#ef-btn-xml"); enable("#ef-btn-xml");
		} else {
			hide("#ef-btn-xml");
		}

		this._update_wa_buttons();

		// Permisos FacEx Settings — prevalecen sobre estado del documento
		const p = this.perms;
		if (!p.puede_guardar)    hide("#ef-btn-save");
		if (!p.puede_validar)    hide("#ef-btn-submit");
		if (!p.puede_certificar) hide("#ef-btn-certify");
		if (!p.puede_guardar)    hide("#ef-btn-duplicate");

		this._update_tabs_state();
	}

	// -----------------------------------------------------------------------
	// Actions
	// -----------------------------------------------------------------------

	_action_save(opts = {}) {
		if (this._request_pending) return;
		if (!this._validate_header()) return;
		// Entero/Fracción: resumen de fracciones antes de grabar.
		if (!opts.fraccion_ok && facex_multi.fraccion.summary(this._frac_cfg(), this.doc.items)) {
			facex_multi.fraccion.confirm_summary(this._frac_cfg(), this.doc.items, "Guardar", () => this._action_save({ ...opts, fraccion_ok: true }));
			return;
		}

		// REFUERZO: Validar que si hay taxes_and_charges se hayan calculado antes de guardar
		if (this.doc.taxes_and_charges && !this.doc._taxes_template) {
			frappe.show_alert({ message: "Calculando impuestos, por favor espere un momento e intente guardar de nuevo.", indicator: "orange" });
			this._fetch_tax_template(this.doc.taxes_and_charges);
			return;
		}

		this._request_pending = true;
		this.$body.find("#ef-btn-save").prop("disabled", true);

		frappe.call({
			method: "facex_multi.api.invoice.save_draft",
			args: { doc_json: JSON.stringify(this._build_save_payload()) },
			freeze: true,
			freeze_message: "Guardando factura...",
			callback: (r) => {
				this._request_pending = false;
				this.$body.find("#ef-btn-save").prop("disabled", false);
				if (!r.exc && r.message) {
					const cachedTpl = this.doc._taxes_template;
					this._dirty = false;
					this.doc = r.message;
					this.doc._taxes_template = cachedTpl;
					this._sync_ui_from_doc();
					this._update_action_bar_state();
					frappe.show_alert({
						message: `Guardado: <strong>${this.doc.name}</strong>`,
						indicator: "green",
					});
				}
			},
			error: () => {
				this._request_pending = false;
				this.$body.find("#ef-btn-save").prop("disabled", false);
			}
		});
	}

	_action_cancel_changes() {
		frappe.confirm(
			"¿Descartar cambios y regresar al último estado guardado?",
			() => {
				this._dirty = false;
				this.load_invoice(this.doc.name);
			}
		);
	}

	async _action_submit(opts = {}) {
		if (!this.doc.name || this.doc.name === "new") {
			frappe.show_alert({ message: "Primero guarde la factura.", indicator: "orange" });
			return;
		}
		if (this._request_pending) return;
		// Vendedor obligatorio (Configuración de Compañía «Exigir Vendedor»);
		// el servidor lo vuelve a exigir (validate_vendedor_obligatorio).
		if ((this.company_config || {}).exige_vendedor && !this.doc.is_return) {
			const sp = (this.controls.sales_partner && this.controls.sales_partner.get_value()) || this.doc.sales_partner;
			if (!sp) {
				frappe.show_alert({ message: "Seleccione un Vendedor antes de validar.", indicator: "orange" }, 5);
				if (this.controls.sales_partner && this.controls.sales_partner.$input) this.controls.sales_partner.$input.focus();
				return;
			}
		}
		// Entero/Fracción: resumen de fracciones antes de validar.
		if (!opts.fraccion_ok && facex_multi.fraccion.summary(this._frac_cfg(), this.doc.items)) {
			facex_multi.fraccion.confirm_summary(this._frac_cfg(), this.doc.items, "Validar", () => this._action_submit({ ...opts, fraccion_ok: true }));
			return;
		}

		// ── Pre-check 1: cliente genérico no puede comprar ARMAS ni MUNICIÓN ──
		const GRUPOS_RESTRINGIDOS = ["ARMAS", "MUNICIÓN"];
		const tiene_restringidos = (this.doc.items || [])
			.some(i => GRUPOS_RESTRINGIDOS.includes(i._item_group || i.item_group || ""));

		if (tiene_restringidos && this.doc.customer) {
			try {
				const cdata = await frappe.xcall("frappe.client.get_value", {
					doctype: "Customer",
					filters: { name: this.doc.customer },
					fieldname: ["custom_cliente_generico"],
				});
				if (cdata && cdata.custom_cliente_generico) {
					frappe.msgprint({
						title: __("Venta no permitida"),
						indicator: "red",
						message: __("No se puede facturar Armas o Munición a un cliente genérico."),
					});
					return;
				}
			} catch (_) { /* si falla la consulta, continuar — el servidor valida también */ }
		}

		// ── Pre-check 2: completar adendas DIGECAM pendientes ──
		try {
			await this._validar_adendas_pendientes();
		} catch (_) {
			frappe.show_alert({
				message: __("Complete todas las adendas DIGECAM antes de validar."),
				indicator: "orange",
			});
			return;
		}

		// ── Guardar adendas en BD antes de someter ──
		if (this._dirty) {
			try {
				await this._guardar_antes_de_submit();
			} catch (_) {
				frappe.show_alert({ message: __("Error al guardar adendas. Intente de nuevo."), indicator: "red" });
				return;
			}
		}

		// ── Confirmación y submit ──
		frappe.confirm(
			`¿Desea <strong>Validar</strong> la factura <strong>${this.doc.name}</strong>?<br>
			 Esta acción no se puede deshacer directamente.`,
			() => {
				if (this._request_pending) return;
				this._request_pending = true;
				this.$body.find("#ef-btn-submit").prop("disabled", true);

				frappe.call({
					method: "facex_multi.api.invoice.submit_invoice",
					args: { name: this.doc.name },
					freeze: true,
					freeze_message: "Validando factura...",
					callback: (r) => {
						this._request_pending = false;
						this.$body.find("#ef-btn-submit").prop("disabled", false);
						if (!r.exc && r.message) {
							this._dirty = false;
							this.load_invoice(this.doc.name);
							frappe.show_alert({
								message: `Factura <strong>${this.doc.name}</strong> validada.`,
								indicator: "green",
							});
						}
					},
					error: () => {
						this._request_pending = false;
						this.$body.find("#ef-btn-submit").prop("disabled", false);
					},
				});
			}
		);
	}

	_action_certify() {
		if (!this.doc.name || this.doc.docstatus !== 1) {
			frappe.show_alert({ message: "Solo se puede certificar una factura Validada.", indicator: "orange" });
			return;
		}
		if (this.doc.bfel_status === "02 Procesada") {
			frappe.show_alert({ message: "Esta factura ya fue certificada en FEL.", indicator: "blue" });
			return;
		}

		if (this._request_pending) return;
		this._request_pending = true;
		this.$body.find("#ef-btn-certify").prop("disabled", true);

		frappe.call({
			method: "brainfel.api.public_settings.get_bfel_public_settings",
			args: { company: this.doc.company },
			callback: (r) => {
				const settings = r.message || {};
				const certifier = settings.certifier || "Digifact";
				const testMode = settings.test_mode || "N";

				frappe.confirm(
					`¿Certificar <strong>${this.doc.name}</strong> en FEL (${certifier})?`,
					() => {
						frappe.call({
							method: "facex_multi.api.invoice.certify_invoice",
							args: { name: this.doc.name },
							freeze: true,
							freeze_message: "Certificando en FEL...",
							callback: (r) => {
								this._request_pending = false;
								this.$body.find("#ef-btn-certify").prop("disabled", false);
								if (!r.exc && r.message && r.message.success) {
									const res = r.message;
									const isTest = res.test_mode === true || res.test_mode === 1 || res.test_mode === "Y" || (res.test_mode === undefined && testMode === "Y");
									frappe.msgprint({
										title: "Certificación FEL Exitosa",
										indicator: "green",
										message: `UUID: <strong>${res.uuid || "-"}</strong><br>
										          Serie: ${res.serie || "-"} &nbsp; No.: ${res.numero || "-"}<br>
										          ${isTest ? "<em>(MODO PRUEBA)</em>" : ""}`,
									});
									this.load_invoice(this.doc.name);
								}
							},
							error: () => {
								this._request_pending = false;
								this.$body.find("#ef-btn-certify").prop("disabled", false);
							}
						});
					},
					() => {
						this._request_pending = false;
						this.$body.find("#ef-btn-certify").prop("disabled", false);
					}
				);
			},
			error: () => {
				this._request_pending = false;
				this.$body.find("#ef-btn-certify").prop("disabled", false);
			}
		});
	}

	_action_cancel_doc() {
		if (!this.doc.name || this.doc.docstatus !== 1) {
			frappe.show_alert({ message: "Solo se puede anular una factura Validada.", indicator: "orange" });
			return;
		}

		frappe.confirm(
			`¿Seguro que desea <strong>Anular</strong> la factura <strong>${this.doc.name}</strong> en ERPNext?<br><br>
			 <span style="color:red; font-weight:bold;">Nota: Dado que este documento aún no ha sido certificado en FEL (SAT), únicamente se anulará de forma local en ERPNext, revirtiendo asientos contables e inventario.</span><br><br>
			 <b>Su anulación se reflejará como devolución en el cierre diario de hoy del usuario que emitió la factura.</b>`,
			() => {
				frappe.call({
					method: "facex_multi.api.invoice.cancel_invoice",
					args: { name: this.doc.name },
					freeze: true,
					freeze_message: "Anulando factura...",
					callback: (r) => {
						if (!r.exc && r.message && r.message.success) {
							frappe.show_alert({ message: `Factura <strong>${this.doc.name}</strong> Anulada localmente con éxito (sin afectación FEL).<br>${frappe.utils.escape_html(r.message.message || "")}`, indicator: "green" }, 8);
							this.load_invoice(this.doc.name);
						}
					},
				});
			}
		);
	}

	_action_delete_draft() {
		if (this._request_pending) return;
		if (!this.doc.name || this.doc.name === "new" || this.doc.docstatus !== 0) {
			frappe.show_alert({ message: "Solo se puede eliminar una factura en Borrador.", indicator: "orange" });
			return;
		}
		const name = this.doc.name;
		frappe.confirm(
			`¿Eliminar definitivamente la factura en borrador <strong>${frappe.utils.escape_html(name)}</strong>?<br><br>
			 <span style="color:red; font-weight:bold;">Esta acción no se puede deshacer.</span>`,
			() => {
				this._request_pending = true;
				frappe.call({
					method: "facex_multi.api.invoice.delete_draft_invoice",
					args: { name },
					freeze: true,
					freeze_message: "Eliminando borrador...",
					callback: (r) => {
						this._request_pending = false;
						if (!r.exc && r.message && r.message.success) {
							frappe.show_alert({ message: `Borrador <strong>${frappe.utils.escape_html(name)}</strong> eliminado.`, indicator: "blue" });
							this._dirty = false;
							this._new_invoice();
						}
					},
					error: () => { this._request_pending = false; },
				});
			}
		);
	}

	_action_print() {
		if (!this.doc.name || this.doc.name === "new") return;

		// Si está validada (docstatus === 1) pero no ha sido certificada (y no es "00 No enviar")
		if (this.doc.docstatus === 1 && this.doc.bfel_status !== "02 Procesada" && this.doc.bfel_status !== "00 No enviar") {
			frappe.show_alert({
				message: "La factura está validada pero no ha sido certificada en FEL. No se puede imprimir.",
				indicator: "red"
			});
			return;
		}

		frappe.call({
			method: "facex_multi.api.invoice.get_print_formats",
			args: { company: this.doc.company || this.defaults.company || "" },
			callback: (r) => {
				const formats = r.message || [];
				let defaultFormat = "";

				if (this.doc.docstatus === 0) {
					// Guardada sin validar (Borrador) → buscar la que contenga "COTI"
					defaultFormat = formats.find(f => f.toUpperCase().includes("COTI")) || "";
				} else if (this.doc.docstatus === 1) {
					// Validada → buscar la que contenga "CERTIFI" o "FEL"
					defaultFormat = formats.find(f => f.toUpperCase().includes("CERTIFI")) || formats.find(f => f.toUpperCase().includes("FEL")) || "";
				}

				if (defaultFormat) {
					this._open_print(defaultFormat);
				} else {
					if (formats.length <= 1) {
						this._open_print(formats[0] || "");
					} else {
						this._show_print_format_dialog(formats);
					}
				}
			},
		});
	}

	// ── Enviar por WhatsApp (ver public/js/wa.js y api/whatsapp.py) ───────
	// Los botones solo existen para quien tiene el permiso: defaults.wa trae
	// únicamente los tipos que este usuario puede enviar.

	_wa_tipo_doc() {
		const d = this.doc;
		if (!d.name || d.name === "new" || d.bfel_documento_anulado) return "";
		return d.docstatus === 0 ? "cotizacion" : (d.docstatus === 1 ? "factura" : "");
	}

	_update_wa_buttons() {
		const wa = (this.defaults || {}).wa || {};
		const tipo = this._wa_tipo_doc();
		const ok = !!tipo && facex_multi.wa.can(wa, tipo);
		if (this.$bar) this.$bar.find("#ef-btn-wa").toggle(ok);
		const pays = (this.doc.custom_efast_payments || []).length;
		const okPay = this.doc.name && this.doc.name !== "new" && this.doc.docstatus < 2 && pays > 0 && facex_multi.wa.can(wa, "pago");
		this.$body.find("#ef-btn-wa-pay").toggle(!!okPay);
	}

	_action_wa(tipo) {
		tipo = tipo || this._wa_tipo_doc();
		if (!tipo || !this.doc.name || this.doc.name === "new") return;
		// Una factura validada no se edita: se envía tal como está guardada. Solo un
		// borrador (cotización) puede tener cambios pendientes — se avisa, sin bloquear.
		if (this._dirty && this.doc.docstatus === 0) {
			frappe.confirm(
				"La cotización tiene cambios sin guardar. Se enviará la última versión guardada. ¿Continuar?",
				() => facex_multi.wa.open(this.doc.name, tipo)
			);
			return;
		}
		facex_multi.wa.open(this.doc.name, tipo);
	}

	_action_pdf() {
		if (!this.doc.name || this.doc.name === "new") return;
		if (!this.doc.bfel_uuid) {
			frappe.show_alert({ message: "El documento debe estar certificado para descargar su PDF.", indicator: "orange" });
			return;
		}
		const url = frappe.urllib.get_full_url(`/api/method/facex_multi.api.invoice.preview_fel_pdf?invoice_name=${encodeURIComponent(this.doc.name)}`);
		window.open(url, "_blank");
	}

	_action_xml() {
		if (!this.doc.name || this.doc.name === "new") return;
		if (!this.doc.bfel_uuid) {
			frappe.show_alert({ message: "El documento debe estar certificado para descargar su XML.", indicator: "orange" });
			return;
		}
		const url = frappe.urllib.get_full_url(`/api/method/facex_multi.api.invoice.download_fel_xml?invoice_name=${encodeURIComponent(this.doc.name)}`);
		window.open(url, "_blank");
	}

	_open_print(format) {
		let url = `/printview?doctype=Sales+Invoice&name=${encodeURIComponent(this.doc.name)}&trigger_print=1`;
		if (format) url += `&format=${encodeURIComponent(format)}`;
		window.open(url, "_blank");
	}

	_show_print_format_dialog(formats) {
		const d = new frappe.ui.Dialog({
			title: "Seleccionar Formato de Impresión",
			fields: [{
				fieldtype: "Select",
				fieldname: "format",
				label: "Formato de Impresión",
				options: formats.join("\n"),
				default: formats[0],
			}],
			primary_action_label: "Imprimir",
			primary_action: (values) => {
				d.hide();
				this._open_print(values.format);
			},
		});
		d.show();
	}

	_action_new() {
		if (this.doc.docstatus === 0 && this.doc.name !== "new" && this.doc.name) {
			frappe.confirm(
				"¿Crear nueva factura? Los cambios no guardados se perderán.",
				() => this._new_invoice()
			);
		} else {
			this._new_invoice();
		}
	}

	_action_duplicate() {
		if (this._request_pending) return;
		if (!this.doc || !this.doc.name || this.doc.name === "new") return;

		frappe.confirm(
			`¿Duplicar la factura <strong>${this.doc.name}</strong> como una nueva pre-factura? ` +
			`No se copiarán los datos de certificación FEL (UUID, serie, número, fecha) ni los pagos ya aplicados; ` +
			`la copia quedará en estado "01 Enviar".`,
			() => {
				this._request_pending = true;
				frappe.call({
					method: "facex_multi.api.invoice.duplicate_invoice",
					args: { name: this.doc.name },
					freeze: true,
					freeze_message: "Duplicando factura...",
					callback: (r) => {
						this._request_pending = false;
						if (!r.exc && r.message) {
							this._dirty = false;
							this.doc = r.message;
							this.doc._taxes_template = null;
							this._reset_sales_partner_origin();
							this._sync_ui_from_doc();
							this._update_action_bar_state();
							if (this.doc.taxes_and_charges) {
								this._fetch_tax_template(this.doc.taxes_and_charges);
							}
							this._switch_view("billing");
							frappe.show_alert({
								message: "Factura duplicada. Revise los datos y presione Guardar.",
								indicator: "blue",
							});
						}
					},
					error: () => { this._request_pending = false; }
				});
			}
		);
	}

	_refresh_guia_transporte_label() {
		const count = (this.doc.bfel_guias_transportista || []).length;
		const $label = this.$bar && this.$bar.find("#ef-btn-guia-transporte .ef-btn-label");
		if ($label && $label.length) {
			$label.text(count ? __("Guía ({0})", [count]) : __("Guía de Transporte"));
		}
	}

	// Mismo flujo que el botón "Guía de Transporte" de facex_screen.js
	// (_open_confirm_guias_dialog): muestra en modo lectura lo ya guardado en
	// this.doc.bfel_guias_transportista y permite agregar más filas vía
	// save_guias_transporte (AGREGA, no reemplaza, así que las guías
	// existentes nunca se reenvían).
	_action_guias_transporte() {
		if (!this.doc || !this.doc.name || this.doc.name === "new" || this.doc.docstatus !== 1) return;

		const dlg = new frappe.ui.Dialog({
			title: __("Guía de Transporte — {0}", [this.doc.name]),
			fields: [{ fieldname: "html", fieldtype: "HTML" }],
		});

		const renderExisting = () => {
			const rows = this.doc.bfel_guias_transportista || [];
			dlg.fields_dict.html.$wrapper.html(`
				${rows.length ? `
					<table class="ef-table">
						<thead><tr><th>${__("Transportista")}</th><th>${__("Guía")}</th><th>${__("Piezas")}</th><th>${__("Destino")}</th><th>${__("Monto COD")}</th><th>${__("Estado")}</th></tr></thead>
						<tbody>
							${rows.map((r) => `
								<tr>
									<td>${_esc(r.transportista || "")}</td>
									<td>${_esc(r.numero_guia || "")}</td>
									<td>${r.piezas || 0}</td>
									<td>${_esc(r.destino || "")}</td>
									<td>Q ${_fmt(r.monto_cod)}</td>
									<td>${_esc(r.estado_entrega || "")}</td>
								</tr>
							`).join("")}
						</tbody>
					</table>
				` : `<div class="ef-empty-hint">${__("Todavía no tiene guías registradas.")}</div>`}
				<button type="button" class="ef-btn-link" id="ef-guia-add-more" style="margin-top:10px;">${__("+ Agregar guía")}</button>
			`);
			dlg.$wrapper.find("#ef-guia-add-more").on("click", () => {
				dlg.hide();
				this._show_guias_transporte_dialog({
					initialRows: [{}],
					onSave: (newRows) => {
						frappe.call({
							method: "facex_multi.api.invoice.save_guias_transporte",
							args: { invoice_name: this.doc.name, guias_json: JSON.stringify(newRows) },
							freeze: true,
							freeze_message: __("Guardando guía…"),
							callback: (r) => {
								this.doc.bfel_guias_transportista = (r.message && r.message.bfel_guias_transportista) || this.doc.bfel_guias_transportista;
								frappe.show_alert({ message: __("Guía registrada para {0}.", [this.doc.name]), indicator: "green" });
								this._refresh_guia_transporte_label();
							},
						});
					},
				});
			});
		};

		renderExisting();
		dlg.show();
	}

	// Diálogo con filas dinámicas (transportista/guía/piezas/destino/monto
	// COD) — mismo patrón que _show_guias_transporte_dialog en
	// facex_screen.js. "Guardar Guías" exige transportista + número de guía
	// por fila.
	_show_guias_transporte_dialog({ initialRows = [], onSave } = {}) {
		const openDialog = (transportistas) => {
			const options = transportistas.map((t) => `<option value="${_esc(t.name)}">${_esc(t.name)}</option>`).join("");
			const $rows = $('<div class="ef-guias-rows"></div>');
			const $addBtn = $(`<button class="ef-btn-link" type="button">${__("+ Agregar otra guía")}</button>`);

			const addRow = (data = {}) => {
				const $row = $(`
					<div class="ef-guia-row">
						<select class="ef-guia-transportista">
							<option value="">${__("Transportista…")}</option>
							${options}
						</select>
						<input type="text" class="ef-guia-numero" placeholder="${__("Número de guía")}" />
						<input type="number" class="ef-guia-piezas" placeholder="${__("Piezas")}" min="1" value="1" />
						<input type="text" class="ef-guia-destino" placeholder="${__("Destino")}" />
						<input type="number" class="ef-guia-monto" placeholder="${__("Monto COD")}" min="0" step="any" />
						<button class="ef-line-remove" type="button">×</button>
					</div>
				`);
				$row.find(".ef-guia-transportista").val(data.transportista || "");
				$row.find(".ef-guia-numero").val(data.numero_guia || "");
				$row.find(".ef-guia-piezas").val(data.piezas || 1);
				$row.find(".ef-guia-destino").val(data.destino || "");
				$row.find(".ef-guia-monto").val(data.monto_cod != null && data.monto_cod !== "" ? data.monto_cod : "");
				$row.find(".ef-line-remove").on("click", () => {
					if ($rows.children().length > 1) {
						$row.remove();
					} else {
						$row.find("input").val("");
						$row.find(".ef-guia-piezas").val(1);
						$row.find("select").val("");
					}
				});
				$rows.append($row);
			};

			(initialRows.length ? initialRows : [{}]).forEach((g) => addRow(g));
			$addBtn.on("click", () => addRow());

			const collectRows = () => {
				const out = [];
				$rows.find(".ef-guia-row").each((_, el) => {
					const $r = $(el);
					const transportista = $r.find(".ef-guia-transportista").val();
					const numero_guia = ($r.find(".ef-guia-numero").val() || "").trim();
					if (!transportista && !numero_guia) return; // fila vacía, se ignora
					out.push({
						transportista,
						numero_guia,
						piezas: parseInt($r.find(".ef-guia-piezas").val()) || 1,
						destino: $r.find(".ef-guia-destino").val() || "",
						monto_cod: parseFloat($r.find(".ef-guia-monto").val()) || 0,
					});
				});
				return out;
			};

			const dlg = new frappe.ui.Dialog({
				title: __("Envíos por Transporte"),
				size: "large",
				primary_action_label: __("Guardar Guías"),
				primary_action: () => {
					const rows = collectRows();
					const incompletas = rows.some((r) => !r.transportista || !r.numero_guia);
					if (incompletas) {
						frappe.show_alert({ message: __("Cada guía necesita Transportista y Número de Guía."), indicator: "orange" });
						return;
					}
					dlg.hide();
					if (onSave) onSave(rows);
				},
				secondary_action_label: __("Cancelar"),
				secondary_action: () => dlg.hide(),
			});

			dlg.$body.append(
				$('<div class="ef-guias-hint"></div>').text(__("Puede agregar varias guías si el envío se divide en varios paquetes o transportistas.")),
				$rows,
				$addBtn,
			);
			dlg.show();
		};

		if (this._transportistaOptions) {
			openDialog(this._transportistaOptions);
			return;
		}
		frappe.db.get_list("FacEx Transportista", {
			filters: { activo: 1 },
			fields: ["name"],
			order_by: "transportista_nombre asc",
			limit: 100,
		}).then((rows) => {
			this._transportistaOptions = rows || [];
			openDialog(this._transportistaOptions);
		});
	}

	// -----------------------------------------------------------------------
	// Load existing invoice
	// -----------------------------------------------------------------------

	load_invoice(name) {
		// Abrir una factura es entrar al Facturador (puede_facturar): se corta
		// antes de pedirla para no pisar this.doc con una vista que no se mostrará.
		if (!this._can_access_view("billing")) {
			frappe.show_alert({ message: "No tiene permiso para acceder al Facturador.", indicator: "red" });
			return;
		}
		// Guardia de secuencia: si mientras esta carga estaba en vuelo se
		// disparó otra (o se guardaron pagos y se aplicó su estado), una
		// respuesta vieja no debe pisar this.doc.
		const seq = (this._load_seq = (this._load_seq || 0) + 1);
		frappe.call({
			method: "facex_multi.api.invoice.get_invoice",
			args: { name: name },
			freeze: true,
			freeze_message: "Cargando factura...",
			callback: (r) => {
				if (seq !== this._load_seq) return;
				if (!r.exc && r.message) {
					this._dirty = false;
					this.doc = r.message;
					this.doc._taxes_template = null;
					this._reset_sales_partner_origin();
					this._redate_draft_on_open();
					this._sync_ui_from_doc();
					this._update_action_bar_state();
					if (this.doc.taxes_and_charges) {
						this._fetch_tax_template(this.doc.taxes_and_charges);
					}
					this._switch_view("billing");
					frappe.show_alert({
						message: `Cargado: <strong>${this.doc.name}</strong>`,
						indicator: "blue",
					});
				}
			},
		});
	}

	// Un borrador que se dejó pendiente y se rescata otro día sale con la fecha
	// de HOY al grabarlo o validarlo — la decide el servidor
	// (facex_multi.api.invoice._redate_draft_to_today). Aquí solo se refleja al
	// abrirlo, para que la fecha en pantalla sea la que va a quedar en el
	// documento. El vencimiento se recorre los mismos días de crédito.
	_redate_draft_on_open() {
		const d = this.doc;
		const hoy = frappe.datetime.get_today();
		if (!d || d.docstatus !== 0 || !d.posting_date) return;
		const anterior = String(d.posting_date).substring(0, 10);
		if (anterior >= hoy) return;

		if (d.due_date) {
			const dias = Math.max(frappe.datetime.get_day_diff(d.due_date, anterior), 0);
			d.due_date = frappe.datetime.add_days(hoy, dias).substring(0, 10);
		}
		d.posting_date = hoy;
		// Multimoneda: el tipo de cambio vuelve a ser el de Banguat de hoy.
		d.facex_tipo_cambio_manual = 0;
		frappe.show_alert({
			message: `Borrador del ${anterior}: la fecha del documento se actualizó a hoy (${hoy}).`,
			indicator: "orange",
		}, 7);
	}

	_show_change_password_dialog() {
		const dlg = new frappe.ui.Dialog({
			title: "Cambiar Contraseña",
			fields: [
				{
					fieldtype: "Password",
					fieldname: "old_password",
					label: "Contraseña Actual",
					reqd: 1,
				},
				{
					fieldtype: "Password",
					fieldname: "new_password",
					label: "Nueva Contraseña",
					reqd: 1,
				},
				{
					fieldtype: "Password",
					fieldname: "confirm_password",
					label: "Confirmar Nueva Contraseña",
					reqd: 1,
				}
			],
			primary_action_label: "Actualizar Contraseña",
			primary_action: (values) => {
				if (values.new_password !== values.confirm_password) {
					frappe.msgprint({
						title: "Error de Validación",
						message: "La nueva contraseña y la confirmación no coinciden.",
						indicator: "red"
					});
					return;
				}

				dlg.get_primary_btn().attr("disabled", true);

				frappe.call({
					method: "frappe.core.doctype.user.user.update_password",
					args: {
						old_password: values.old_password,
						new_password: values.new_password,
						logout_all_sessions: 0
					},
					callback: (r) => {
						dlg.get_primary_btn().attr("disabled", false);
						if (!r.exc) {
							frappe.show_alert({
								message: "Contraseña actualizada exitosamente.",
								indicator: "green"
							});
							dlg.hide();
						}
					},
					error: () => {
						dlg.get_primary_btn().attr("disabled", false);
					}
				});
			}
		});
		dlg.show();
	}

	// -----------------------------------------------------------------------
	// Keyboard Shortcuts
	// -----------------------------------------------------------------------

	_bind_events() {
		// User profile dropdown
		this.$body.find("#ef-btn-user-profile").on("click", (e) => {
			e.stopPropagation();
			const $menu = this.$body.find("#ef-user-dropdown-menu");
			if ($menu.is(":hidden")) {
				this.$body.find("#ef-active-user-fullname").text(frappe.session.user_fullname || "Usuario");
				this.$body.find("#ef-active-user-email").text(frappe.session.user);
				// Load companies for switcher
				frappe.call({
					method: "facex_multi.api.invoice.get_user_companies",
					callback: (r) => {
						if (!r.exc && r.message && r.message.length > 1) {
							const $sel = this.$body.find("#ef-company-select");
							const $sec = this.$body.find("#ef-company-switcher-section");
							const currentCompany = this.defaults.company || "";
							$sel.empty();
							r.message.forEach(c => {
								$sel.append(`<option value="${_esc(c)}"${c === currentCompany ? ' selected' : ''}>${_esc(c)}</option>`);
							});
							$sec.show();
						}
					}
				});
				$menu.fadeIn(150);
			} else {
				$menu.fadeOut(150);
			}
		});

		this.$body.find("#ef-btn-switch-company").on("click", (e) => {
			e.stopPropagation();
			const company = this.$body.find("#ef-company-select").val();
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
				}
			});
		});

		// Recargar: lo mismo que "Recargar" del menú del escritorio de Frappe
		// (borra la caché local y del servidor de la sesión y recarga la
		// página). Avisa antes si hay cambios sin guardar.
		this.$body.find("#ef-btn-reload").on("click", (e) => {
			e.stopPropagation();
			const doReload = () => {
				this.$body.find("#ef-user-dropdown-menu").fadeOut(150);
				this._dirty = false;
				if (frappe.ui.toolbar && frappe.ui.toolbar.clear_cache) {
					frappe.ui.toolbar.clear_cache();
				} else {
					try { frappe.assets.clear_local_storage(); } catch (err) { /* sin assets */ }
					frappe.xcall("frappe.sessions.clear")
						.then(() => location.reload(true))
						.catch(() => location.reload(true));
				}
			};
			if (this._dirty) {
				frappe.confirm("Hay cambios sin guardar que se perderán al recargar. ¿Recargar de todos modos?", doReload);
			} else {
				doReload();
			}
		});

		this.$body.on("change", "#ef-maint-cust-ident", (e) => {
			const $rec = this.$body.find("#ef-maint-cust-receptor");
			if (e.target.value === "CF") $rec.val("CF");
			else if (($rec.val() || "").toUpperCase() === "CF") $rec.val("");
		});

		this.$body.find("#ef-btn-logout").on("click", () => {
			frappe.app.logout();
		});

		this.$body.find("#ef-btn-change-password").on("click", (e) => {
			e.stopPropagation();
			this.$body.find("#ef-user-dropdown-menu").fadeOut(150);
			this._show_change_password_dialog();
		});

		$(document).on("click.ef_user_dropdown", (e) => {
			const $menu = this.$body.find("#ef-user-dropdown-menu");
			if (!$(e.target).closest('.ef-user-dropdown').length) {
				$menu.fadeOut(150);
			}
		});

		$(document).off("keydown.efast").on("keydown.efast", (e) => {
			// Bail if EFast page is not the active/visible page
			if (!$(this.wrapper).is(":visible")) return;
			// Bail if a modal or dialog is open
			if ($(".modal.show, .modal.in").length) return;
			// Con la paleta abierta las teclas son suyas: si no, escribir en ella
			// dispararía los atajos de función de atrás (F2 agrega una línea, etc.).
			if (this._cmdk_open && !((e.ctrlKey || e.metaKey) && e.key === "m")) return;

			if ((e.ctrlKey || e.metaKey) && e.key === "m") {
				e.preventDefault();
				if (this._cmdk_open) this._close_cmdk();
				else this._open_cmdk();
			} else if ((e.ctrlKey || e.metaKey) && e.key === "s") {
				e.preventDefault();
				this._action_save();
			} else if ((e.ctrlKey || e.metaKey) && e.key === "n") {
				e.preventDefault();
				this._action_new();
			} else if (e.key === "F2") {
				e.preventDefault();
				this._add_item_row();

			// ── F3: Guardar → Validar → Certificar (contextual) ───────────
			} else if (e.key === "F3") {
				e.preventDefault();
				const d = this.doc;
				const hasItems = d.items && d.items.length > 0;
				if (!d.name || d.name === "new" || this._dirty) {
					if (!hasItems) {
						frappe.show_alert({ message: "Agregue al menos un artículo antes de guardar.", indicator: "orange" });
					} else {
						this._action_save();
					}
				} else if (d.docstatus === 0) {
					if (!hasItems) {
						frappe.show_alert({ message: "Agregue al menos un artículo antes de validar.", indicator: "orange" });
					} else {
						this._action_submit();
					}
				} else if (d.docstatus === 1 && d.bfel_status !== "02 Procesada") {
					this._action_certify();
				}

			// ── F4: Imprimir ───────────────────────────────────────────────
			} else if (e.key === "F4") {
				e.preventDefault();
				this._action_print();

			// ── F9: Nuevo documento ────────────────────────────────────────
			} else if (e.key === "F9") {
				e.preventDefault();
				this._action_new();

			// ── F7: Artículos Alternativos (fila activa) ────────────────────
			} else if (e.key === "F7") {
				e.preventDefault();
				this._show_alternatives_dialog();

			// ── F8: Buscar por Palabras de Búsqueda ──────────────────────────
			} else if (e.key === "F8") {
				e.preventDefault();
				this._show_keyword_search_dialog();

			// ── F10: Buscar / crear cliente / Ver análisis ──────────────────
			} else if (e.key === "F10") {
				e.preventDefault();
				if (this._current_view === "dashboard") {
					if (this.dashboard_customer_ctrl) {
						const cust = this.dashboard_customer_ctrl.get_value();
						if (cust) this._show_customer_analytics_dialog(cust);
					}
				} else {
					if (!this.doc.name || this.doc.name === "new") {
						this._action_customer();
					}
				}
			}
		});

		// Guía paso a paso — tour contextual según la vista actual
		this.$body.find("#ef-btn-guide").on("click", (e) => {
			e.preventDefault();
			this._start_guide_tour();
		});
	}

	// -----------------------------------------------------------------------
	// Guía paso a paso (EFGuide) — un tour por vista/pestaña, disparado con
	// el botón "Guía" del navbar. No duplica lógica: solo señala en qué
	// campo hacer clic y qué significa, el usuario ejecuta la acción real.
	// -----------------------------------------------------------------------
	_start_guide_tour() {
		const view = this._current_view;
		if (view === "maintenance") {
			const tab = this.$body.find(".ef-maint-tab-btn.ef-tab-active").data("maint-tab") || "clientes";
			const builders = {
				clientes: () => this._guide_steps_maint_clientes(),
				productos: () => this._guide_steps_maint_productos(),
				precios: () => this._guide_steps_maint_precios(),
			};
			if (!builders[tab]) {
				frappe.show_alert({ message: __("No hay guía disponible para esta pestaña todavía."), indicator: "orange" });
				return;
			}
			EFGuide.startTour(builders[tab]());
		} else if (view === "billing") {
			EFGuide.startTour(this._guide_steps_billing());
		} else if (view === "dashboard") {
			EFGuide.startTour(this._guide_steps_dashboard());
		} else {
			frappe.show_alert({ message: __("La guía está disponible en Tablero, Facturador y Mantenimiento."), indicator: "orange" });
		}
	}

	_guide_steps_maint_clientes() {
		const goTo = () => {
			this._switch_view("maintenance");
			this.$body.find('.ef-maint-tab-btn[data-maint-tab="clientes"]').trigger("click");
		};
		return [
			{ before: goTo, selector: "#ef-maint-cust-btn-new", title: "Nuevo cliente",
				text: "Haz clic en '+ Nuevo' para limpiar el formulario y comenzar un cliente desde cero." },
			{ selector: "#ef-maint-cust-name", title: "Nombre",
				text: "Escribe el nombre completo o la razón social del cliente." },
			{ selector: "#ef-maint-cust-ident", title: "Identificación (FEL)",
				text: "Elige NIT si es contribuyente, CF si es Consumidor Final, o CUI/Pasaporte según el caso." },
			{ selector: "#ef-maint-cust-receptor", title: "No. de identificación",
				text: "Escribe el NIT o CUI. Si el NIT existe en SAT, el nombre se autocompleta al salir del campo." },
			{ selector: "#ef-maint-cust-price-list-ctrl", title: "Lista de precios (opcional)",
				text: "Asigna una lista de precios especial para este cliente, si aplica." },
			{ selector: "#ef-maint-cust-btn-save", title: "Guardar",
				text: "Haz clic en 'Guardar Cliente' para crearlo. Aparecerá de inmediato en el listado de la izquierda." },
		];
	}

	_guide_steps_maint_productos() {
		const goTo = () => {
			this._switch_view("maintenance");
			this.$body.find('.ef-maint-tab-btn[data-maint-tab="productos"]').trigger("click");
		};
		return [
			{ before: goTo, selector: "#ef-maint-item-btn-new", title: "Nuevo producto",
				text: "Haz clic en '+ Crear' para iniciar un producto desde cero." },
			{ selector: "#ef-maint-item-auto-code-label", title: "Código del ítem",
				text: "Deja 'Código Automático' activo para que el sistema lo asigne, o desactívalo para escribir uno propio." },
			{ selector: "#ef-maint-item-name", title: "Nombre",
				text: "Nombre del producto. También se usa para completar la Descripción FEL automáticamente." },
			{ selector: "#ef-maint-item-group-ctrl", title: "Grupo de artículos",
				text: "Selecciona la categoría a la que pertenece este producto." },
			{ selector: "#ef-maint-item-gestionado-por", title: "Gestionado por",
				text: "'Serie' si cada unidad tiene número único (ej. armas), 'Lote' si se maneja por lote, o 'General' para productos normales." },
			{ selector: "#ef-maint-item-is-stock", title: "Inventariable",
				text: "Actívalo si este producto controla existencias en bodega." },
			{ selector: "#ef-maint-item-btn-save", title: "Guardar",
				text: "Haz clic en 'Guardar Producto' para crearlo." },
		];
	}

	_guide_steps_maint_precios() {
		const goTo = () => {
			this._switch_view("maintenance");
			this.$body.find('.ef-maint-tab-btn[data-maint-tab="precios"]').trigger("click");
		};
		return [
			{ before: goTo, selector: "#ef-maint-price-list-select", title: "Lista de precios",
				text: "Elige la Lista de Precios que quieres revisar o editar." },
			{ selector: "#ef-maint-prices-f-nombre", title: "Buscar producto",
				text: "Filtra por código, nombre o grupo directamente desde los encabezados de la tabla para encontrar el producto más rápido." },
			{ selector: "#ef-maint-tab-precios .ef-table", title: "Editar precio",
				text: "Haz clic sobre el precio de un producto en la tabla para editarlo directamente; se guarda al confirmar." },
		];
	}

	_guide_steps_billing() {
		const openSection = (id) => {
			const $card = this.$body.find(`#${id}`);
			if (!$card.hasClass("ef-sec-open")) $card.find(".ef-sec-head").trigger("click");
		};
		return [
			{ before: () => { this._switch_view("billing"); openSection("ef-sec-cliente"); },
				selector: '[data-ctrl="customer"]', title: "Cliente",
				text: "Busca o crea el cliente al que le vas a facturar." },
			{ before: () => openSection("ef-sec-documento"), selector: "#ef-establecimiento", title: "Establecimiento",
				text: "Selecciona el establecimiento fiscal (punto de emisión ante SAT)." },
			{ selector: "#ef-naming-series", title: "Serie",
				text: "Elige la serie del documento (correlativo de facturación)." },
			{ selector: "#ef-add-row", title: "Agregar productos",
				text: "Haz clic aquí para agregar una línea por cada producto o servicio que vendes." },
			{ selector: "#ef-items-table", title: "Detalle de la factura",
				text: "Escribe o busca el código del producto y ajusta Cantidad y Precio Unitario; el Importe se calcula solo." },
			{ selector: "#ef-bfel-status", title: "Estado FEL",
				text: "Deja '01 Enviar' para certificar ante SAT al guardar, o '00 No enviar' si es un documento interno." },
			{ selector: ".ef-pagado-toggle", title: "Estado de pago",
				text: "Actívalo si el cliente ya pagó de contado; si no, la factura queda pendiente de cobro." },
			{ selector: "#ef-btn-save", title: "Guardar borrador",
				text: "Guarda como borrador (F3) para revisar antes de certificar." },
			{ selector: "#ef-btn-submit", title: "Validar factura",
				text: "Cuando todo esté listo, 'Validar factura' certifica y envía el documento a SAT." },
		];
	}

	_guide_steps_dashboard() {
		const goTo = () => this._switch_view("dashboard");
		return [
			{ before: goTo, selector: ".ef-dashboard-filters", title: "Filtros",
				text: "Filtra el tablero por rango de fechas y por cliente." },
			{ selector: "#ef-dash-btn-apply", title: "Aplicar filtro",
				text: "Haz clic en 'Filtrar' para aplicar el rango elegido a todo el tablero." },
			{ selector: "#ef-kpi-card-today", title: "KPIs en vivo",
				text: "Ventas de hoy, del mes, en borrador y facturas certificadas FEL, siempre actualizados." },
			{ selector: '.ef-analytics-card:contains("Ventas Recientes")', title: "Informe: Ventas Recientes",
				text: "Aquí ves las últimas 50 facturas del filtro aplicado. Haz clic en una fila para abrirla en el Facturador." },
			{ selector: "#ef-dash-top-products", title: "Top productos",
				text: "Los 15 productos más vendidos en el rango filtrado — útil para identificar qué se vende más." },
			{ selector: "#ef-dash-customer-ctrl", title: "Análisis por cliente",
				text: "Selecciona un cliente aquí para ver su tarjeta de Análisis: compras totales, facturas, crédito y saldo pendiente." },
		];
	}

	// -----------------------------------------------------------------------
	// Validation
	// -----------------------------------------------------------------------

	_validate_header() {
		if (this.controls.customer) {
			this.doc.customer = this.controls.customer.get_value() || this.doc.customer;
		}
		if (!this.doc.customer) {
			frappe.show_alert({ message: "El campo <strong>Cliente</strong> es obligatorio.", indicator: "red" });
			if (this.controls.customer && this.controls.customer.$input) this.controls.customer.$input.focus();
			return false;
		}
		if (!this.doc.bfel_establecimiento) {
			frappe.show_alert({ message: "El campo <strong>Establecimiento</strong> es obligatorio.", indicator: "red" });
			this.$body.find("#ef-establecimiento").focus();
			return false;
		}
		if (!this.doc.posting_date) {
			frappe.show_alert({ message: "La <strong>Fecha de Emisión</strong> es obligatoria.", indicator: "red" });
			this.$body.find("#ef-posting-date").focus();
			return false;
		}
		if (!this.doc.items || this.doc.items.length === 0) {
			frappe.show_alert({ message: "Agregue al menos un <strong>ítem</strong> a la factura.", indicator: "red" });
			this.$body.find("#ef-add-row").focus();
			return false;
		}
		return true;
	}

	// -----------------------------------------------------------------------
	// Build payload for save
	// -----------------------------------------------------------------------

	_apply_column_visibility() {
		const cfg = this.company_config || {};
		const map = [
			[".ef-col-wh",     cfg.mostrar_almacen  !== undefined ? cfg.mostrar_almacen  : 1],
			[".ef-col-disc",   cfg.mostrar_desc_pct !== undefined ? cfg.mostrar_desc_pct : 1],
			[".ef-col-adenda", cfg.mostrar_adenda   !== undefined ? cfg.mostrar_adenda   : 1],
			[".ef-col-tipo",   cfg.mostrar_tipo     !== undefined ? cfg.mostrar_tipo     : 1],
			// «Ver unidad de medida» (Configuración de Compañía): nace apagado.
			[".ef-col-uom",    cfg.mostrar_uom      ? 1 : 0],
			// Recargo Contra Entrega: solo si la lista de precios del doc lleva Q/pieza
			[".ef-col-recargo", (this._recargo_ctx && parseFloat(this._recargo_ctx.recargo_por_pieza) > 0) ? 1 : 0],
		];
		map.forEach(([sel, show]) => {
			this.$body.find(sel).css("display", show ? "" : "none");
		});
	}

	_build_save_payload() {
		const d = this.doc;
		if (this.controls.customer) d.customer = this.controls.customer.get_value() || d.customer;
		if (this.controls.payment_terms_template) d.payment_terms_template = this.controls.payment_terms_template.get_value() || d.payment_terms_template;
		if (this.controls.taxes_and_charges) d.taxes_and_charges = this.controls.taxes_and_charges.get_value() || d.taxes_and_charges;
		if (this.controls.sales_partner) d.sales_partner = this.controls.sales_partner.get_value() || d.sales_partner;

		const _update_stock = (d.items || []).some(r => r.is_stock_item) ? 1 : 0;

		const payload = {
			doctype: "Sales Invoice",
			name: d.name !== "new" ? d.name : undefined,
			es_fiscal: 1,
			update_stock: _update_stock,
			naming_series: (!d.name || d.name === "new") ? d.naming_series : undefined,
			customer: d.customer,
			company: d.company || this.defaults.company || "",
			posting_date: d.posting_date,
			due_date: d.due_date,
			payment_terms_template: d.payment_terms_template || "",
			terms: d.terms || "",
			taxes_and_charges: d.taxes_and_charges || "",
			sales_partner: d.sales_partner || "",
			bfel_nit: d.bfel_nit || "",
			bfel_identificacion: d.bfel_identificacion || "",
			bfel_nombre: d.bfel_nombre || "",
			bfel_status: d.bfel_status || "01 Enviar",
			bfel_escenario_exento: d.bfel_escenario_exento || "",
			selling_price_list: d.selling_price_list || "",
			bfel_establecimiento: d.bfel_establecimiento || "",
			// Multimoneda: el servidor fija el tipo de cambio (Banguat) salvo
			// que un usuario con «Editar Tipo de Cambio» lo haya escrito.
			currency: d.currency || this.defaults.currency || "GTQ",
			conversion_rate: parseFloat(d.conversion_rate) || 1,
			facex_tipo_cambio_manual: d.facex_tipo_cambio_manual ? 1 : 0,
			// Flete como cargo del documento (ver facex_multi.api.recargo)
			facex_incluir_flete: d.facex_incluir_flete ? 1 : 0,
			facex_flete_amount: d.facex_incluir_flete ? (parseFloat(d.facex_flete_amount) || 0) : 0,
			items: (d.items || []).map((r) => ({
				item_code: r.item_code,
				item_name: r.item_name || "",
				description: r.description || r.item_name || "",
				warehouse: r.warehouse || this.defaults.default_pos_warehouse || this.defaults.default_warehouse || "",
				qty: parseFloat(r.qty) || 1,
				uom: r.uom || "",
				rate: parseFloat(r.rate) || 0,
				discount_percentage: parseFloat(r.discount_percentage) || 0,
				cost_center: r.cost_center || this.defaults.default_cost_center || "",
				// Campos DIGECAM / adenda
				serial_no:                      r.serial_no || "",
				tiene_adenda:                   r.tiene_adenda || 0,
				tenencia_1:                     r.tenencia_1 || "",
				tenencia_2:                     r.tenencia_2 || "",
				codigo:                         r.codigo || "",
				oficio:                         r.oficio || "",
				expediente:                     r.expediente || "",
				color:                          r.color || "",
				largo:                          r.largo || "",
				modelo:                         r.modelo || "",
				licencia:                       r.licencia || "",
				autorizacion:                   r.autorizacion || "",
				lote:                           r.lote || "",
				custom_tenencia_municion:        r.custom_tenencia_municion || "",
				custom_codigo_cliente_municion:  r.custom_codigo_cliente_municion || "",
				bfel_multi_tipo:                 r.bfel_multi_tipo || "",
			})).filter((r) => r.item_code),
		};

		// Dejar que ERPNext (backend) construya la tabla de impuestos completa
		// con todas las configuraciones contables basado en la plantilla seleccionada.
		// Solo enviamos una tabla vacía si el usuario explícitamente quitó la plantilla.
		if (!d.taxes_and_charges) {
			payload.taxes = [];
		}

		return payload;
	}

	// -----------------------------------------------------------------------
	// Invoice search bar
	// -----------------------------------------------------------------------

	_setup_invoice_search() {
		const $input = this.$body.find("#ef-invoice-search");
		if (!$input.length) return;

		let $dropdown = null;
		let _timer = null;
		let _results = [];
		let _active = -1;

		const close = () => {
			if ($dropdown) { $dropdown.remove(); $dropdown = null; }
			_active = -1;
		};

		const open = (results) => {
			close();
			if (!results.length) {
				$dropdown = $(`<div class="ef-autocomplete"><div class="ef-autocomplete-item ef-ac-empty">Sin resultados</div></div>`);
			} else {
				_results = results;
				const items = results.map((r, i) => `<div class="ef-autocomplete-item" data-i="${i}">
					${_esc(r.value)}
					${r.description ? `<span class="ef-ac-desc">${_esc(r.description)}</span>` : ""}
				</div>`).join("");
				$dropdown = $(`<div class="ef-autocomplete">${items}</div>`);
			}
			const offset = $input.offset();
			$dropdown.css({
				top: offset.top + $input.outerHeight() + 2,
				left: offset.left,
				width: Math.max(300, $input.outerWidth()),
			});
			$("body").append($dropdown);

			$dropdown.on("mousedown", ".ef-autocomplete-item:not(.ef-ac-empty)", (e) => {
				const r = _results[parseInt($(e.currentTarget).data("i"))];
				$input.val("").blur();
				close();
				this._load_invoice_with_dirty_check(r.value);
			});
		};

		$input.on("input", () => {
			const txt = $input.val().trim();
			clearTimeout(_timer);
			if (txt.length < 1) { close(); return; }
			_timer = setTimeout(() => {
				frappe.call({
					method: "frappe.desk.search.search_link",
					args: { txt, doctype: "Sales Invoice", ignore_user_permissions: 0, reference_doctype: "Sales Invoice" },
					callback: (r) => {
						const results = r.results || r.message || [];
						open(Array.isArray(results) ? results : []);
					},
				});
			}, 200);
		});

		$input.on("keydown", (e) => {
			if (!$dropdown) return;
			const $items = $dropdown.find(".ef-autocomplete-item:not(.ef-ac-empty)");
			if (e.key === "ArrowDown") {
				e.preventDefault();
				$items.removeClass("ef-ac-active");
				_active = Math.min(_active + 1, $items.length - 1);
				$items.eq(_active).addClass("ef-ac-active");
			} else if (e.key === "ArrowUp") {
				e.preventDefault();
				$items.removeClass("ef-ac-active");
				_active = Math.max(_active - 1, 0);
				$items.eq(_active).addClass("ef-ac-active");
			} else if (e.key === "Enter") {
				e.preventDefault();
				const $a = $dropdown.find(".ef-ac-active");
				if ($a.length) {
					const r = _results[parseInt($a.data("i"))];
					$input.val("").blur();
					close();
					this._load_invoice_with_dirty_check(r.value);
				}
			} else if (e.key === "Escape") {
				close();
				$input.val("");
			}
		});

		$input.on("blur", () => setTimeout(close, 180));
	}

	_load_invoice_with_dirty_check(name) {
		if (this._dirty) {
			frappe.confirm(
				"Hay cambios sin guardar. ¿Descartar y abrir la factura seleccionada?",
				() => { this._dirty = false; this.load_invoice(name); }
			);
		} else {
			this.load_invoice(name);
		}
	}

	// -----------------------------------------------------------------------
	// Collapse / expand header
	// -----------------------------------------------------------------------

	_setup_collapse_btn() {
		const STORAGE_KEY = "ef_header_collapsed";
		const $header = this.$body.find(".ef-header");
		const $btn = this.$body.find("#ef-btn-collapse");

		const stored = localStorage.getItem(STORAGE_KEY);
		if (stored === "1") {
			$header.addClass("ef-header-collapsed");
		} else if (stored === null && window.innerWidth <= 600) {
			// Primera visita en un dispositivo móvil: arranca colapsado para
			// dejar más espacio a la tabla de items; el usuario puede expandirlo.
			$header.addClass("ef-header-collapsed");
		}

		$btn.on("click", () => {
			const collapsed = $header.toggleClass("ef-header-collapsed").hasClass("ef-header-collapsed");
			localStorage.setItem(STORAGE_KEY, collapsed ? "1" : "0");
		});
	}

	// El encabezado queda fijo arriba mientras se trabaja la tabla, pero solo si
	// cabe: con una tarjeta abierta en móvil o en pantallas bajas ocupaba toda
	// la pantalla y su parte de abajo (y las listas de resultados) nunca se
	// veía. En ese caso se desplaza con la página como cualquier contenido.
	_setup_header_stickiness() {
		const $header = this.$body.find(".ef-header");
		if (!$header.length) return;
		const check = () => {
			const el = $header[0];
			if (!el.offsetParent) return; // vista oculta
			const vh = window.innerHeight || 0;
			const tooTall = window.innerWidth <= 900 || el.offsetHeight > vh * 0.45;
			$header.toggleClass("ef-header-unstick", tooTall);
		};
		this._check_header_sticky = check;
		if (window.ResizeObserver) {
			try { new ResizeObserver(() => check()).observe($header[0]); } catch (e) { /* sin RO */ }
		}
		$(window).on("resize.efsticky orientationchange.efsticky", () => check());
		check();

		// Móvil: al enfocar un campo con búsqueda (Cliente, Condición de Pago,
		// Vendedor, Código / Descripción de la línea) se sube el campo hacia
		// arriba para que la lista de resultados quepa sobre el teclado.
		const coarse = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
		if (coarse) {
			this.$body.on("focus", ".ef-link-ctrl input, .ef-item-code, .ef-item-desc", (e) => {
				const el = e.currentTarget;
				setTimeout(() => {
					if (document.activeElement !== el || window.innerWidth > 900) return;
					const top = el.getBoundingClientRect().top;
					const navH = (this.$body.find(".ef-navbar-top:visible").outerHeight() || 0) + 12;
					if (top < navH || top > window.innerHeight * 0.35) {
						window.scrollBy({ top: top - navH, behavior: "smooth" });
					}
				}, 300);
			});
		}
	}

	// -----------------------------------------------------------------------
	// Tarjetas colapsables del encabezado (Cliente / Documento / Facturación FEL)
	// -----------------------------------------------------------------------

	_setup_section_accordion() {
		this.$body.on("click", ".ef-sec-head", (e) => {
			const $card = $(e.currentTarget).closest(".ef-sec-card");
			if ($card.hasClass("ef-sec-locked")) return; // Facturación FEL: siempre desplegada
			const wasOpen = $card.hasClass("ef-sec-open");
			this.$body.find(".ef-sec-card").not(".ef-sec-locked").removeClass("ef-sec-open");
			if (!wasOpen) $card.addClass("ef-sec-open");
		});

		// Resumen en vivo mientras se edita, sin esperar a guardar
		this.$body.on(
			"change input",
			"#ef-establecimiento, #ef-naming-series, #ef-due-date, #ef-posting-date, #ef-bfel-status, #ef-bfel-nombre, #ef-bfel-nit, #ef-bfel-identificacion",
			() => this._update_header_sections()
		);

		// Cliente abierta por defecto: es el primer dato que se captura en una venta
		this.$body.find("#ef-sec-cliente").addClass("ef-sec-open");
	}

	// Destinos del riel lateral. Se resuelven en vivo (y no una sola vez) porque
	// el tab de Pagos oculta Detalle y Totales.
	_rail_targets() {
		return {
			cliente:   "#ef-sec-cliente",
			documento: "#ef-sec-documento",
			fel:       "#ef-sec-fel",
			detalle:   ".ef-items-section",
			totales:   ".ef-footer",
		};
	}

	_setup_section_rail() {
		const TARGETS = this._rail_targets();
		const $rail = this.$body.find("#ef-section-rail");

		$rail.on("click", ".ef-rail-item", (e) => {
			const $target = this.$body.find(TARGETS[$(e.currentTarget).data("target")]);
			if (!$target.length) return;
			// Las tarjetas del encabezado son un acordeón: saltar a una también
			// la abre, si no el usuario aterriza sobre un título colapsado.
			if ($target.hasClass("ef-sec-card") && !$target.hasClass("ef-sec-open")) {
				$target.find(".ef-sec-head").trigger("click");
			}
			$target[0].scrollIntoView({ behavior: "smooth", block: "start" });
		});

		this.$body.find("#ef-rail-toggle-all").on("click", () => this._toggle_all_sections());

		// Scrollspy: se marca la sección con más presencia en pantalla.
		const ratios = new Map();
		const observer = new IntersectionObserver(
			(entries) => {
				entries.forEach((en) => {
					ratios.set(en.target.dataset.railKey, en.isIntersecting ? en.intersectionRatio : 0);
				});
				// Se recorre en el orden del documento, no el de los entries: en
				// escritorio las tres tarjetas del encabezado van lado a lado y
				// empatan, y así el resaltado no salta entre ellas.
				let best = null;
				let best_ratio = 0;
				Object.keys(TARGETS).forEach((key) => {
					const ratio = ratios.get(key) || 0;
					if (ratio > best_ratio) { best_ratio = ratio; best = key; }
				});
				$rail.find(".ef-rail-item").removeClass("ef-rail-active");
				if (best) $rail.find(`.ef-rail-item[data-target="${best}"]`).addClass("ef-rail-active");
			},
			{ threshold: [0, 0.2, 0.5, 0.8, 1] }
		);
		Object.entries(TARGETS).forEach(([key, sel]) => {
			const el = this.$body.find(sel)[0];
			if (!el) return;
			el.dataset.railKey = key;
			observer.observe(el);
		});

		const $to_top = this.$body.find("#ef-to-top");
		$to_top.on("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));
		$(window).on("scroll.efRail", () => {
			const show = this._current_view === "billing" && window.scrollY > 320;
			$to_top.css("display", show ? "flex" : "none");
		});

		if (localStorage.getItem("ef_sections_all_open") === "1") this._toggle_all_sections(true);
	}

	// Las tarjetas son un acordeón (una abierta a la vez), pero en escritorio van
	// en tres columnas: abrirlas todas cabe sin estorbar y hay quien prefiere ver
	// el encabezado completo. La elección se recuerda entre sesiones.
	_toggle_all_sections(force) {
		const $cards = this.$body.find(".ef-sec-card").not(".ef-sec-locked");
		const open = force === undefined ? $cards.filter(".ef-sec-open").length < $cards.length : force;
		$cards.toggleClass("ef-sec-open", open);
		this.$body.find("#ef-rail-toggle-all").toggleClass("ef-rail-toggle-open", open);
		localStorage.setItem("ef_sections_all_open", open ? "1" : "0");
	}

	_refresh_rail() {
		// Con el facturador oculto todos los destinos miden "no visible" y el
		// riel se vaciaría hasta el próximo cambio de tab.
		if (!this.$body.find("#ef-billing-view").is(":visible")) return;
		const TARGETS = this._rail_targets();
		this.$body.find("#ef-section-rail .ef-rail-item").each((_, el) => {
			$(el).toggle(this.$body.find(TARGETS[$(el).data("target")]).is(":visible"));
		});
	}

	_update_header_sections() {
		const d = this.doc;
		const $b = this.$body;
		const lbl = (k, v) => (v ? `<span class="ef-sum-k">${k}</span> ${_esc(v)}` : "");
		const join = (parts) => parts.filter(Boolean).join('<span class="ef-sum-sep"> · </span>');

		// Cliente: nombre + identificación (tipo y número)
		const custName = d.customer_name || d.customer || "";
		const nit = ($b.find("#ef-bfel-nit").val() || "").trim();
		const tipo = $b.find("#ef-bfel-identificacion").val() || "";
		const ident = [tipo, nit].filter(Boolean).join(" ");
		$b.find("#ef-sec-cliente-summary").html(
			custName ? join([`<b>${_esc(custName)}</b>`, ident ? `<span class="ef-sum-k">ID</span> ${_esc(ident)}` : ""]) : "Sin cliente seleccionado"
		);

		// Documento: establecimiento, serie, vencimiento, condición de pago y lista de precios
		const est = $b.find("#ef-establecimiento").val() || "";
		const serie = $b.find("#ef-naming-series").val() || "";
		const due = $b.find("#ef-due-date").val() || "";
		const terms = d.payment_terms_template || "";
		const plist = d.selling_price_list || $b.find("#ef-price-list").val() || "";
		const docParts = [
			est ? lbl("Est.", est) : "", lbl("Serie", serie), lbl("Vence", due),
			lbl("Pago", terms), lbl("Lista", plist),
		];
		$b.find("#ef-sec-documento-summary").html(
			docParts.some(Boolean) ? join(docParts) : "Sin datos de documento"
		);

		// Facturación FEL: estado a enviar y si ya fue certificada
		const felStatus = $b.find("#ef-bfel-status").val() || "";
		let cert;
		if (d.bfel_uuid) cert = `<span class="ef-sum-ok">✔ Certificada</span> <span class="ef-sum-k">UUID</span> ${_esc(String(d.bfel_uuid).slice(0, 8))}…`;
		else if (felStatus === "00 No enviar") cert = "No se enviará a SAT";
		else cert = "Aún sin certificar";
		$b.find("#ef-sec-fel-summary").html(join([felStatus ? lbl("Estado", felStatus) : "", cert]));
	}

	// Cuando el usuario ya empezó a capturar el detalle, el encabezado se comprime:
	// las tres tarjetas quedan cerradas mostrando solo su resumen (cliente + ID,
	// documento + serie / condición / lista, FEL + estado y certificación), y la
	// tabla de productos gana espacio. Se hace una sola vez al pasar de "sin
	// detalle" a "con detalle": si el usuario abre una tarjeta a mano no se le
	// vuelve a cerrar. Sin detalle (factura nueva) vuelve a su estado normal.
	_apply_header_compact() {
		const hasDetail = (this.doc.items || []).some((r) => r && r.item_code);
		if (hasDetail === !!this._hdr_compacted) return;
		this._hdr_compacted = hasDetail;
		const $hdr = this.$body.find(".ef-header");
		const $fel = this.$body.find("#ef-sec-fel");
		$hdr.toggleClass("ef-header-compact", hasDetail);
		if (hasDetail) {
			this.$body.find(".ef-sec-card").removeClass("ef-sec-open");
			$fel.removeClass("ef-sec-locked");
		} else {
			$fel.addClass("ef-sec-locked ef-sec-open");
			this.$body.find("#ef-sec-cliente").addClass("ef-sec-open");
		}
		this._update_header_sections();
	}

	// -----------------------------------------------------------------------
	// Focus helpers
	// -----------------------------------------------------------------------

	_focus_first_field() {
		setTimeout(() => {
			if (this.controls.customer && this.controls.customer.$input) {
				this.controls.customer.$input.focus();
			}
		}, 100);
	}

	// -----------------------------------------------------------------------
	// Tab navigation
	// -----------------------------------------------------------------------

	_setup_tabs() {
		this.$body.on("click", ".ef-tab-btn", (e) => {
			const tab = $(e.currentTarget).data("tab");
			this._switch_tab(tab);
		});

		// Analytics: click en fila de factura → cargar en FacEx
		this.$body.on("click", "[data-load-invoice]", (e) => {
			const name = $(e.currentTarget).data("load-invoice");
			if (!name) return;
			this._switch_tab("factura");
			this._load_invoice_with_dirty_check(name);
		});
	}

	_switch_tab(tabName) {
		const isNew    = this.doc.name === "new" || !this.doc.name;
		const isFiscal = this.doc.es_fiscal !== 0;

		if (tabName === "pagos") {
			if (isNew) {
				frappe.show_alert({ message: "Primero guarde la factura para acceder a Pagos.", indicator: "orange" });
				return;
			}
			if (!isFiscal) {
				frappe.show_alert({ message: "Los pagos solo están disponibles para facturas fiscales.", indicator: "orange" });
				return;
			}
			if (!this._can_access_payments()) {
				frappe.show_alert({ message: "No tiene permisos para acceder a Pagos.", indicator: "red" });
				return;
			}
		}
		if (tabName === "analisis" && !this._can_access_analytics()) {
			frappe.show_alert({ message: "No tiene permisos para ver el Análisis de Ventas.", indicator: "red" });
			return;
		}

		this.$body.find(".ef-tab-btn").removeClass("ef-tab-active");
		this.$body.find(`.ef-tab-btn[data-tab="${tabName}"]`).addClass("ef-tab-active");
		this.$body.find(".ef-tab-content").hide();
		this.$body.find(`#ef-tab-${tabName}`).show();
		this._refresh_rail();
	}

	_update_tabs_state() {
		const isNew    = this.doc.name === "new" || !this.doc.name;
		const isFiscal = this.doc.es_fiscal !== 0;

		// Pagos: requires saved + fiscal document + payment permission
		const canPay = !isNew && isFiscal && this._can_access_payments();
		this.$body.find('.ef-tab-btn[data-tab="pagos"]').toggleClass("ef-tab-disabled", !canPay);

		// Análisis: requires analytics permission
		const canAnal = this._can_access_analytics();
		this.$body.find('.ef-tab-btn[data-tab="analisis"]').toggleClass("ef-tab-disabled", !canAnal);
	}

	_can_access_payments() {
		const roles = frappe.user_roles || [];
		return ["Accounts User", "Accounts Manager", "System Manager"].some((r) => roles.includes(r));
	}

	_can_access_analytics() {
		const roles = frappe.user_roles || [];
		return ["Sales User", "Sales Manager", "Accounts User", "Accounts Manager", "System Manager"].some((r) => roles.includes(r));
	}

	// -----------------------------------------------------------------------
	// Customer dialog (F11)
	// -----------------------------------------------------------------------

	_action_customer() {
		this._show_customer_dialog();
	}

	_show_customer_dialog() {
		const hasCustomer = !!this.doc.customer;

		const dlg = new frappe.ui.Dialog({
			title: "Cliente",
			size: "large",
			fields: [
				{
					fieldtype: "HTML",
					fieldname: "mode_btns",
					options: `<div style="display:flex;gap:8px;align-items:center;margin-bottom:12px;padding-bottom:12px;border-bottom:1px solid #e2e8f0">
						<button id="ef-dlg-modificar" class="btn btn-secondary btn-sm" style="display:none">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:middle;margin-right:4px"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
							Modificar
						</button>
						<button id="ef-dlg-crear" class="btn btn-default btn-sm">
							<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:middle;margin-right:4px"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
							Crear Nuevo
						</button>
						<span id="ef-dlg-mode-label" style="margin-left:auto;font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:.3px"></span>
					</div>`,
				},
				{
					fieldtype: "HTML",
					fieldname: "search_html",
					options: `<div style="margin-bottom:14px">
						<label class="ef-label" style="display:block;margin-bottom:4px">Buscar cliente existente</label>
						<input id="ef-cust-search-input" type="text" class="ef-input"
							placeholder="Nombre, NIT o código..." style="width:100%" autocomplete="off" />
						<div id="ef-cust-search-results" style="margin-top:6px;max-height:180px;overflow-y:auto"></div>
					</div>`,
				},
				{ fieldtype: "Section Break", label: "General" },
				{ fieldname: "customer_name",       fieldtype: "Data", label: "Nombre Cliente", reqd: 1 },
				{ fieldname: "bfel_identificacion", fieldtype: "Select", label: "Identificación (FEL)", options: "\nNIT\nCUI\nPASAPORTE\nCF" },
				{ fieldname: "bfel_id_receptor",    fieldtype: "Data", label: "Número de NIT" },
				{ fieldtype: "Column Break" },
				{ fieldname: "custom_direccion",    fieldtype: "Data", label: "Dirección" },
				{ fieldname: "custom_departamento", fieldtype: "Data", label: "Departamento" },
				{ fieldname: "custom_telefono",     fieldtype: "Data", label: "Teléfono" },
				{ fieldtype: "Section Break", label: "Configuraciones", collapsible: 1, collapsed: 1 },
				{ fieldname: "payment_terms",         fieldtype: "Link", label: "Condición de Pago",  options: "Payment Terms Template" },
				{ fieldname: "default_price_list",    fieldtype: "Link", label: "Lista de Precios",   options: "Price List" },
				{ fieldtype: "Column Break" },
				{ fieldname: "default_sales_partner", fieldtype: "Link", label: "Socio de Ventas",    options: "Sales Partner" },
				// Multimoneda (solo compañías con más de una moneda permitida)
				{ fieldname: "facex_moneda", fieldtype: "Select", label: "Moneda de facturación",
				  options: ["", ...this._currency_cfg().permitidas].join("\n"), hidden: this._is_multimoneda() ? 0 : 1,
				  // Lista de precios por defecto de la moneda elegida (no al cargar un cliente).
				  onchange: () => {
					if (dlg._ef_loading) return;
					const c = this._currency_cfg();
					const lista = (c.listas || {})[dlg.get_value("facex_moneda") || c.por_defecto];
					if (lista) dlg.set_value("default_price_list", lista);
				  },
				  description: `En blanco = ${this._currency_cfg().por_defecto}. La Lista de Precios debe estar en esta moneda.` },
				{ fieldname: "facex_multimoneda", fieldtype: "Check", label: "Multimoneda (puede facturarse en cualquier moneda permitida)",
				  hidden: this._is_multimoneda() ? 0 : 1 },
			],
			primary_action_label: "Guardar",
			primary_action: (values) => this._save_customer_from_dialog(dlg, values),
		});

		dlg._ef_customer_name = "";
		dlg._ef_mode = "";
		dlg.show();

		// Usuario limitado a un Socio de Ventas: el cliente que cree/edite queda
		// asociado a su socio, campo fijo (el backend lo fuerza igualmente).
		if (this.defaults && this.defaults.default_sales_partner_locked && dlg.fields_dict.default_sales_partner) {
			dlg.set_value("default_sales_partner", this.defaults.default_sales_partner || "");
			dlg.set_df_property("default_sales_partner", "read_only", 1);
		}

		// Helper to get the dialog primary button reliably
		const _getPrimaryBtn = () =>
			dlg.get_primary_btn ? dlg.get_primary_btn() : dlg.$wrapper.find(".modal-footer .btn-primary");

		// Función para cambiar modo: "view" | "edit" | "create"
		const setMode = (mode) => {
			dlg._ef_mode = mode;
			const $modificar   = dlg.$wrapper.find("#ef-dlg-modificar");
			const $label       = dlg.$wrapper.find("#ef-dlg-mode-label");
			const $savePrimary = _getPrimaryBtn();

			if (mode === "view") {
				this._set_dialog_fields_readonly(dlg, true);
				$modificar.show();
				$label.text("Vista");
				$savePrimary.prop("disabled", true);
			} else if (mode === "edit") {
				this._set_dialog_fields_readonly(dlg, false);
				$modificar.hide();
				$label.text("Modificando");
				$savePrimary.prop("disabled", false);
			} else {
				// create
				this._clear_dialog_fields(dlg);
				this._set_dialog_fields_readonly(dlg, false);
				$modificar.hide();
				$label.text("Nuevo Cliente");
				$savePrimary.prop("disabled", false);
			}
		};

		dlg._ef_setMode = setMode;

		dlg.$wrapper.find("#ef-dlg-modificar").on("click", () => setMode("edit"));
		dlg.$wrapper.find("#ef-dlg-crear").on("click", () => setMode("create"));

		this._setup_customer_dialog_search(dlg);

		// Identificación = CF → el ID Receptor siempre es "CF" (consumidor final).
		// Al salir de CF se limpia solo si seguía en "CF" para no borrar un NIT escrito.
		const _identSel = dlg.fields_dict.bfel_identificacion;
		if (_identSel && _identSel.$input) {
			_identSel.$input.on("change", () => {
				if (dlg._ef_mode === "view") return;
				const tipo = _identSel.get_value();
				const rec = dlg.fields_dict.bfel_id_receptor;
				if (!rec) return;
				if (tipo === "CF") rec.set_value("CF");
				else if ((rec.get_value() || "").toUpperCase() === "CF") rec.set_value("");
			});
		}

		if (dlg.fields_dict.default_sales_partner) {
			dlg.fields_dict.default_sales_partner.get_query = () => {
				const comp = this.doc.company || this.defaults.company || "";
				return {
					or_filters: [
						["bfel_company", "=", comp],
						["bfel_company_null", "=", 0],
					],
				};
			};
		}

		// Use setTimeout so the dialog DOM (fields, footer) is fully rendered
		setTimeout(() => {
			if (hasCustomer) {
				setMode("view");
				this._load_customer_into_dialog(dlg, this.doc.customer);
			} else {
				setMode("create");
			}
		}, 80);
	}

	_setup_customer_dialog_search(dlg) {
		const $input   = dlg.$wrapper.find("#ef-cust-search-input");
		const $results = dlg.$wrapper.find("#ef-cust-search-results");
		let _timer = null;

		const render = (customers) => {
			if (!customers.length) {
				$results.html('<div style="color:#64748b;font-size:12px;padding:4px 0">Sin resultados.</div>');
				return;
			}
			const html = customers.map((c) => `
				<div class="ef-cust-result" data-name="${_esc(c.name)}"
					style="padding:6px 10px;cursor:pointer;border-radius:4px;display:flex;justify-content:space-between;align-items:center">
					<div>
						<strong>${_esc(c.customer_name || c.name)}</strong>
						<span style="color:#64748b;font-size:11px;margin-left:8px">${_esc(c.name)}</span>
					</div>
					${c.tax_id ? `<span style="font-size:11px;color:#64748b">${_esc(c.tax_id)}</span>` : ""}
				</div>`).join("");
			$results.html(html);
			$results.find(".ef-cust-result").on("click", (e) => {
				const name = $(e.currentTarget).data("name");
				$input.val("");
				$results.html("");
				if (dlg._ef_setMode) dlg._ef_setMode("view");
				this._load_customer_into_dialog(dlg, name);
			});
		};

		$input.on("input", () => {
			clearTimeout(_timer);
			const txt = $input.val().trim();
			if (txt.length < 2) { $results.html(""); return; }
			_timer = setTimeout(() => {
				frappe.call({
					method: "facex_multi.api.customer.search_customer",
					args: { txt, company: this.doc.company || this.defaults.company || "" },
					callback: (r) => render(r.message || []),
				});
			}, 250);
		});
	}

	_load_customer_into_dialog(dlg, name) {
		frappe.call({
			method: "facex_multi.api.customer.get_customer",
			args: { name, company: this.doc.company || this.defaults.company || "" },
			callback: (r) => {
				if (!r.exc && r.message) {
					const c = r.message;
					dlg._ef_customer_name = c.name;
					const fieldnames = [
						"customer_name", "bfel_identificacion", "bfel_id_receptor",
						"custom_direccion", "custom_departamento", "custom_telefono",
						"payment_terms", "default_price_list", "default_sales_partner",
						"facex_moneda", "facex_multimoneda",
					];
					dlg._ef_loading = true;
					fieldnames.forEach((f) => {
						if (dlg.fields_dict[f]) dlg.fields_dict[f].set_value(c[f] || (f === "facex_multimoneda" ? 0 : ""));
					});
					setTimeout(() => { dlg._ef_loading = false; }, 500);
					// Re-aplicar readonly si estamos en modo vista (los set_value pueden habilitar campos)
					if (dlg._ef_mode === "view") {
						this._set_dialog_fields_readonly(dlg, true);
						const $btn = dlg.get_primary_btn ? dlg.get_primary_btn() : dlg.$wrapper.find(".modal-footer .btn-primary");
						$btn.prop("disabled", true);
					}
					frappe.show_alert({ message: `Cargado: <strong>${_esc(c.customer_name)}</strong>`, indicator: "blue" });
				}
			},
		});
	}

	_save_customer_from_dialog(dlg, values) {
		const data = {
			name: dlg._ef_customer_name || "",
			customer_name: values.customer_name,
			bfel_identificacion: values.bfel_identificacion || "",
			bfel_id_receptor: values.bfel_id_receptor || "",
			custom_direccion: values.custom_direccion || "",
			custom_departamento: values.custom_departamento || "",
			custom_telefono: values.custom_telefono || "",
			payment_terms: values.payment_terms || "",
			default_price_list: values.default_price_list || "",
			default_sales_partner: values.default_sales_partner || "",
		};
		if (this._is_multimoneda()) {
			data.facex_moneda = values.facex_moneda || "";
			data.facex_multimoneda = values.facex_multimoneda ? 1 : 0;
		}
		frappe.call({
			method: "facex_multi.api.customer.create_or_update_customer",
			args: { 
				data_json: JSON.stringify(data),
				company: this.doc.company || this.defaults.company || ""
			},
			freeze: true,
			freeze_message: "Guardando cliente...",
			callback: (r) => {
				if (!r.exc && r.message) {
					const res = r.message;
					frappe.show_alert({ message: `Cliente guardado: <strong>${_esc(res.customer_name)}</strong>`, indicator: "green" });
					dlg.hide();
					if (this.controls.customer) {
						this.controls.customer.set_value(res.name);
						this.doc.customer = res.name;
						this._on_customer_change(res.name);
						this._mark_dirty();
					}
				}
			},
		});
	}

	_set_dialog_fields_readonly(dlg, readonly) {
		const fieldnames = [
			"customer_name", "bfel_identificacion", "bfel_id_receptor",
			"custom_direccion", "custom_departamento", "custom_telefono",
			"payment_terms", "default_price_list", "default_sales_partner",
			"facex_moneda", "facex_multimoneda",
		];
		fieldnames.forEach((f) => {
			const fd = dlg.fields_dict[f];
			if (!fd) return;
			// Frappe API (triggers re-render)
			try {
				dlg.set_df_property(f, "read_only", readonly ? 1 : 0);
				dlg.refresh_field(f);
			} catch (_) {}
			// Direct DOM fallback for immediate visual effect
			if (fd.$wrapper) {
				fd.$wrapper.find("input, textarea, select").prop("disabled", readonly);
				fd.$wrapper.find("input, textarea, select").css({
					"background": readonly ? "#f1f5f9" : "",
					"cursor": readonly ? "not-allowed" : "",
					"color": readonly ? "#64748b" : "",
				});
				// Hide/show link icon on Link fields
				if (readonly) {
					fd.$wrapper.find(".btn.btn-default.link-btn, .link-btn").hide();
					fd.$wrapper.find("input").prop("readonly", true);
				} else {
					fd.$wrapper.find(".btn.btn-default.link-btn, .link-btn").show();
					fd.$wrapper.find("input").prop("readonly", false).prop("disabled", false);
				}
			}
		});
	}

	_clear_dialog_fields(dlg) {
		const fieldnames = [
			"customer_name", "bfel_identificacion", "bfel_id_receptor",
			"custom_direccion", "custom_departamento", "custom_telefono",
			"payment_terms", "default_price_list", "default_sales_partner",
			"facex_moneda", "facex_multimoneda",
		];
		fieldnames.forEach((f) => {
			if (dlg.fields_dict[f]) dlg.fields_dict[f].set_value("");
		});
		dlg._ef_customer_name = "";
	}

	// -----------------------------------------------------------------------
	// Payments tab
	// -----------------------------------------------------------------------

	_setup_payments_tab() {
		this.$body.on("click", "#ef-add-payment", () => this._add_payment_row());

		this.$body.on("change", "#ef-pagado", (e) => {
			const checked = e.target.checked;
			// Solo permitir en facturas validadas
			if (this.doc.docstatus !== 1) {
				e.target.checked = !checked;
				frappe.show_alert({ message: "Solo se puede marcar como Pagada una factura <strong>Validada</strong>.", indicator: "orange" });
				return;
			}
			// Con un desglose de pago detallado el toggle no aplica: el pago
			// se administra (o se elimina) desde la pestaña Pagos, para no
			// pisar el detalle con un pago total automático.
			if (this._has_manual_payment_detail()) {
				e.target.checked = !checked;
				this._sync_pagado_ui();
				frappe.show_alert({
					message: "Esta factura tiene un <strong>desglose de pago detallado</strong>. Administre el pago desde la pestaña <strong>Pagos</strong>.",
					indicator: "orange",
				});
				return;
			}
			if (!checked) {
				// Desmarcar: eliminar todas las filas de pago y guardar
				this.doc.custom_pagado = 0;
				this.doc.custom_efast_payments = [];
				this._manualPayment = false;
				this._sync_pagado_ui();
				this._auto_save_pagado(0);
				return;
			}
			// Marcar: pre-confirmación antes de aplicar el pago total automático
			const currency = this.doc.currency || "GTQ";
			const monto    = _fmtCurrency(this._saldo_factura(), currency);
			const revert   = () => {
				e.target.checked = false;
				this._sync_pagado_ui();
			};
			frappe.confirm(
				`¿Está seguro de aplicar un <strong>pago total automático</strong> de <strong>${monto}</strong> ` +
				`(Efectivo) a la factura <strong>${this.doc.name}</strong>?<br><br>` +
				`<span style="color:#64748b;font-size:12px">Si el cliente pagó con varias formas de pago o en abonos, ` +
				`cancele y use <strong>Detalle manual de pago</strong>.</span>`,
				() => {
					this.doc.custom_pagado = 1;
					this.doc.custom_efast_payments = [{
						payment_method: "Efectivo",
						payment_date: this.doc.posting_date || frappe.datetime.get_today(),
						reference: "Automático x FacEx",
						// Usar outstanding_amount (no grand_total): cuando la factura
						// tiene redondeo (rounding_adjustment != 0), ERPNext valida el
						// Payment Entry contra el saldo pendiente real, no contra el
						// grand_total sin redondear.
						amount: this._saldo_factura(),
						// Multimoneda: se cobra en la moneda de la factura.
						moneda_pago: this.doc.currency || "",
						monto_recibido: this._saldo_factura(),
					}];
					this._manualPayment = false;
					this._sync_pagado_ui();
					this._auto_save_pagado(1);
				},
				revert,
			);
		});

		this.$body.on("click", "#ef-btn-manual-payment", () => {
			this._manualPayment = true;
			// Solo se limpia la fila automática de un toggle "Pagado" simple.
			// Si ya hay un desglose manual guardado (una consulta posterior
			// vuelve a entrar aquí), se respeta tal cual — antes se perdía
			// y el usuario tenía que reconstruirlo desde cero.
			const payments = this.doc.custom_efast_payments || [];
			const isAuto = payments.length === 1 && payments[0].reference === "Automático x FacEx";
			if (isAuto) this.doc.custom_efast_payments = [];
			this._sync_pagado_ui();
			this._render_payments_tab();
			this._switch_tab("pagos");
		});

		this.$body.on("click", "#ef-btn-save-payments", () => this._save_payments());
		this.$body.on("click", "#ef-btn-wa-pay", () => this._action_wa("pago"));
	}

	_sync_pagado_ui() {
		const checked         = !!this.doc.custom_pagado;
		const isSubmitted     = this.doc.docstatus === 1;
		const hasSubmittedPEs = !!(this.doc._payment_entries && this.doc._payment_entries.has_submitted);
		const hasManualDetail = this._has_manual_payment_detail();
		const canToggle       = isSubmitted && !hasSubmittedPEs && !hasManualDetail;
		const $chk = this.$body.find("#ef-pagado");
		$chk.prop("checked", checked).prop("disabled", !canToggle);
		$chk.closest(".ef-toggle")
			.css("opacity", canToggle ? "" : "0.5")
			.attr("title", hasSubmittedPEs
				? "Pagos validados en ERPNext: no se puede cambiar desde FacEx."
				: (hasManualDetail ? "Factura con desglose de pago detallado: administre el pago desde la pestaña Pagos." : ""));
		this.$body.find("#ef-pagado-label")
			.text(checked ? "Pagado" : "Pendiente")
			.removeClass("ef-pagado-pending ef-pagado-done")
			.addClass(checked ? "ef-pagado-done" : "ef-pagado-pending");
		const $manualBtn = this.$body.find("#ef-btn-manual-payment");
		const $autoLbl   = this.$body.find("#ef-auto-pay-label");
		if (checked && !hasSubmittedPEs) {
			$manualBtn.show();
			$autoLbl.toggle(!this._manualPayment);
		} else {
			$manualBtn.hide();
			$autoLbl.hide();
		}
	}

	// Un pago "con detalle" es cualquier desglose distinto de la única fila
	// automática que crea el toggle ("Automático x FacEx"), o bien estar
	// editando el detalle manual (filas aún sin guardar).
	_has_manual_payment_detail() {
		const payments = this.doc.custom_efast_payments || [];
		if (this.doc.docstatus !== 1) return false;
		if (this._manualPayment && this.doc.custom_pagado) return true;
		if (!payments.length) return false;
		const isAuto = payments.length === 1 && payments[0].reference === "Automático x FacEx";
		return !isAuto;
	}

	// Aplica de inmediato el estado que devuelve save_payments (mismo formato
	// que get_invoice) para que las líneas de pago y el footer se vean al
	// instante, sin depender de que la recarga completa llegue (o llegue en
	// orden). load_invoice después trae el resto del documento.
	_apply_payment_state(res) {
		if (!res || !this.doc || !this.doc.name || this.doc.name === "new") return;
		if (Array.isArray(res.custom_efast_payments)) {
			this.doc.custom_efast_payments = res.custom_efast_payments;
		}
		if (res.custom_pagado !== undefined) this.doc.custom_pagado = res.custom_pagado ? 1 : 0;
		if (res.outstanding_amount !== undefined) this.doc.outstanding_amount = res.outstanding_amount;
		if (res._payment_entries) this.doc._payment_entries = res._payment_entries;
		this._render_payments_tab();
	}

	_render_payments_tab() {
		if (!this.doc.custom_efast_payments) this.doc.custom_efast_payments = [];
		const pes             = this.doc._payment_entries || { submitted: [], draft: [], has_submitted: false };
		const hasSubmittedPEs = pes.has_submitted;
		const $tbody          = this.$body.find("#ef-payments-body");
		const $empty          = this.$body.find("#ef-payments-empty");
		const $addBtn         = this.$body.find("#ef-add-payment");
		const $saveBtn        = this.$body.find("#ef-btn-save-payments");
		$tbody.empty();

		if (hasSubmittedPEs) {
			// Mostrar PEs validados como filas de solo lectura
			$empty.hide();
			$addBtn.hide();
			$saveBtn.hide();
			if (this._abonosDoc !== this.doc.name) { this._abonos = []; this._abonosDoc = this.doc.name; }
			// Aviso en la parte superior de la tabla
			const $notice = $(`<tr><td colspan="6" style="padding:8px 10px;background:#f0fdf4;border-bottom:1px solid #bbf7d0;font-size:11px;color:#166534;">
				<strong>✓ Pagos validados en ERPNext.</strong> Para modificarlos gestione el Comprobante de Pago directamente en ERPNext.
			</td></tr>`);
			$tbody.append($notice);
			const autoVal = !!(this.company_config || {}).validar_pagos_automaticamente;
			pes.submitted.forEach((pe) => {
				const link = `/app/payment-entry/${encodeURIComponent(pe.name)}`;
				const row = `<tr class="ef-tr">
					<td class="ef-td ef-td-idx" style="color:#166534">✓</td>
					<td class="ef-td">${pe.mode_of_payment || ""}</td>
					<td class="ef-td">${pe.posting_date || ""}</td>
					<td class="ef-td"><a href="${link}" target="_blank" style="color:#2563eb;text-decoration:underline;font-size:11px">${pe.name}</a></td>
					<td class="ef-td ef-td-num">${_fmtCurrency(pe.received_amount !== undefined ? pe.received_amount : pe.paid_amount, pe.paid_to_account_currency || this.doc.currency || "GTQ")}</td>
					<td class="ef-td">${autoVal ? `<button class="ef-btn-del ef-del-pe" data-pe="${pe.name}" title="Anular este pago">×</button>` : ""}</td>
				</tr>`;
				$tbody.append(row);
			});
			(pes.draft || []).forEach((pe) => {
				const link = `/app/payment-entry/${encodeURIComponent(pe.name)}`;
				$tbody.append(`<tr class="ef-tr">
					<td class="ef-td ef-td-idx" style="color:#b45309" title="Borrador: falta validarlo en ERPNext">…</td>
					<td class="ef-td">${pe.mode_of_payment || ""}</td>
					<td class="ef-td">${pe.posting_date || ""}</td>
					<td class="ef-td"><a href="${link}" target="_blank" style="color:#2563eb;text-decoration:underline;font-size:11px">${pe.name}</a> (borrador)</td>
					<td class="ef-td ef-td-num">${_fmtCurrency(pe.received_amount !== undefined ? pe.received_amount : pe.paid_amount, pe.paid_to_account_currency || this.doc.currency || "GTQ")}</td>
					<td class="ef-td"><button class="ef-btn-del ef-del-pe" data-pe="${pe.name}" title="Borrar este borrador">×</button></td>
				</tr>`);
			});
			this.$body.find(".ef-del-pe").off("click").on("click", (e) => this._anular_abono($(e.currentTarget).data("pe")));
			this._render_abonos_nuevos($tbody);
		} else {
			const payments = this.doc.custom_efast_payments;
			$addBtn.show();
			$saveBtn.show();
			if (!payments.length) {
				$empty.show();
			} else {
				$empty.hide();
				payments.forEach((p, idx) => $tbody.append(this._payment_row_html(idx, p)));
				this._bind_payment_row_events();
			}
			this._update_payments_total();
			this._update_contra_entrega_note();

			// Detect manual vs auto mode from existing payments (sin arrastrar
			// el modo de la factura anterior cuando la actual tiene la fila
			// automática). Con pagado y sin filas se respeta el modo actual:
			// es el estado de "Detalle manual de pago" antes de guardar.
			const _isAuto = payments.length === 1 && payments[0].reference === "Automático x FacEx";
			if (this.doc.custom_pagado && payments.length > 0) {
				this._manualPayment = !_isAuto;
			} else if (!this.doc.custom_pagado) {
				this._manualPayment = false;
			}
		}

		// Sync footer pagado UI
		this._sync_pagado_ui();
	}

	// Factura con Payment Entry validado: los pagos existentes son de solo
	// lectura, pero mientras quede saldo se pueden agregar abonos nuevos. Su
	// fecha no puede caer en un día con Cierre Diario cerrado (lo valida el
	// servidor); por omisión se propone hoy.
	_abono_saldo() {
		const pes = this.doc._payment_entries || {};
		// Lo acreditado por los borradores (moneda de la cuenta por cobrar).
		const enBorrador = (pes.draft || []).reduce((s, pe) => s + (parseFloat(
			pe.allocated_amount !== undefined ? pe.allocated_amount : pe.paid_amount) || 0), 0);
		const abonos = (this._abonos || []).reduce((s, p) => s + (parseFloat(p.amount) || 0), 0);
		return this._saldo_factura((parseFloat(this.doc.outstanding_amount) || 0) - enBorrador) - abonos;
	}

	// ── Multimoneda en pagos (ver facex_multi.api.moneda) ─────────────────

	// Saldo en la moneda de la factura. ERPNext lo lleva en la moneda de la
	// cuenta por cobrar (la de la compañía) al tipo de cambio de la factura.
	_saldo_factura(outBase) {
		const d = this.doc || {};
		const o = outBase === undefined ? (parseFloat(d.outstanding_amount) || 0) : outBase;
		const comp = this._currency_cfg().compania;
		if (d.currency && d.currency !== comp && parseFloat(d.conversion_rate) > 0) {
			return Math.round((o / parseFloat(d.conversion_rate)) * 100) / 100;
		}
		return o;
	}

	_pay_multimoneda() {
		const comp = this._currency_cfg().compania;
		return this._is_multimoneda() || ((this.doc || {}).currency && this.doc.currency !== comp);
	}

	// Moneda extranjera involucrada en la fila (la del pago o la de la factura).
	_pay_foreign(p) {
		const comp = this._currency_cfg().compania;
		const m = p.moneda_pago || this.doc.currency || comp;
		if (m !== comp) return m;
		if ((this.doc.currency || comp) !== comp) return this.doc.currency;
		return "";
	}

	// Recalcula `amount` (moneda de la factura) desde lo recibido.
	_pay_recalc(p) {
		const comp = this._currency_cfg().compania;
		const inv = this.doc.currency || comp;
		const m = p.moneda_pago || inv;
		if (m === inv) {
			p.monto_recibido = parseFloat(p.amount) || 0;
			return;
		}
		const tc = parseFloat(p.tipo_cambio) || 0;
		if (!(tc > 0)) { p.amount = 0; return; }
		const aBase = (c) => (c === comp ? 1 : tc);
		p.amount = Math.round(((parseFloat(p.monto_recibido) || 0) * aBase(m) / aBase(inv)) * 100) / 100;
	}

	// Tipo de cambio Banguat del día del pago (en caché por fecha y moneda).
	_pay_load_rate(p, done) {
		const f = this._pay_foreign(p);
		if (!f) { p.tipo_cambio = 1; this._pay_recalc(p); done && done(); return; }
		if (p._tc_manual && parseFloat(p.tipo_cambio) > 0) { this._pay_recalc(p); done && done(); return; }
		const fecha = p.payment_date || frappe.datetime.get_today();
		const key = `${f}|${fecha}`;
		this._tc_cache = this._tc_cache || {};
		const apply = (tc) => { p.tipo_cambio = tc; this._pay_recalc(p); done && done(); };
		if (this._tc_cache[key]) { apply(this._tc_cache[key]); return; }
		frappe.call({
			method: "facex_multi.api.moneda.get_tipo_cambio_venta",
			args: { company: this.doc.company || this.defaults.company || "", moneda: f, fecha },
			callback: (r) => {
				const tc = parseFloat((r.message || {}).tipo_cambio) || 0;
				if (tc > 0) this._tc_cache[key] = tc;
				apply(tc);
			},
		});
	}

	// Celda de monto de una fila: moneda recibida + monto + equivalente.
	_pay_amount_cell(idx, p) {
		const inv = this.doc.currency || this._currency_cfg().compania;
		if (!this._pay_multimoneda()) {
			return `<input type="number" class="ef-cell-input ef-input-num ef-pay-amount" data-pay-idx="${idx}"
      value="${parseFloat(p.amount) || 0}" min="0" step="any" />`;
		}
		const m = p.moneda_pago || inv;
		const monedas = this._currency_cfg().permitidas.slice();
		[m, inv].forEach((c) => { if (monedas.indexOf(c) === -1) monedas.push(c); });
		const opts = monedas.map((c) => `<option value="${_esc(c)}"${c === m ? " selected" : ""}>${_esc(c)}</option>`).join("");
		const monto = m === inv ? (parseFloat(p.amount) || 0) : (parseFloat(p.monto_recibido) || 0);
		return `<div style="display:flex;gap:4px;align-items:center;justify-content:flex-end">
      <select class="ef-cell-input ef-pay-moneda" data-pay-idx="${idx}" style="width:72px">${opts}</select>
      <input type="number" class="ef-cell-input ef-input-num ef-pay-amount" data-pay-idx="${idx}"
        value="${monto}" min="0" step="any" />
    </div>
    <div class="ef-pay-equiv" style="font-size:10px;color:var(--ef-text-muted);text-align:right;margin-top:2px">${this._pay_equiv_html(p)}</div>`;
	}

	_pay_equiv_html(p) {
		const comp = this._currency_cfg().compania;
		const inv = this.doc.currency || comp;
		const m = p.moneda_pago || inv;
		const f = this._pay_foreign(p);
		if (!f) return "";
		const tc = parseFloat(p.tipo_cambio) || 0;
		const puede = !!(this.perms || {}).edita_tipo_cambio;
		const tcHtml = puede
			? `TC <input type="number" class="ef-pay-tc" step="0.00001" min="0" value="${tc || ""}" style="width:78px;font-size:10px;padding:0 2px" title="Referencia Banguat del día del pago. Puede escribir otro.">`
			: `TC ${tc ? tc : "…"}`;
		const eq = m !== inv ? `= ${_fmtCurrency(p.amount, inv)} · ` : "";
		return `${eq}${tcHtml}${p._tc_manual ? " (manual)" : ""}`;
	}

	// Eventos de moneda / tipo de cambio de una fila. `onChange` refresca totales.
	_bind_pay_currency($row, p, onChange) {
		const inv = this.doc.currency || this._currency_cfg().compania;
		const refresh = () => {
			$row.find(".ef-pay-equiv").html(this._pay_equiv_html(p));
			bindTc();
			onChange && onChange();
		};
		const bindTc = () => {
			$row.find(".ef-pay-tc").off("change").on("change", (e) => {
				const v = parseFloat(e.target.value);
				if (v > 0) { p.tipo_cambio = v; p._tc_manual = true; this._pay_recalc(p); }
				refresh();
			});
		};
		bindTc();
		$row.find(".ef-pay-moneda").off("change").on("change", (e) => {
			const prev = p.moneda_pago || inv;
			const val = parseFloat($row.find(".ef-pay-amount").val()) || 0;
			p.moneda_pago = e.target.value;
			if (p.moneda_pago === inv) { p.amount = val; }
			else { p.monto_recibido = val; }
			if (prev !== p.moneda_pago) p._tc_manual = false;
			this._pay_load_rate(p, refresh);
		});
		$row.find(".ef-pay-date").on("change", () => {
			p._tc_manual = false;
			this._pay_load_rate(p, refresh);
		});
		if (!(parseFloat(p.tipo_cambio) > 0) && this._pay_foreign(p)) this._pay_load_rate(p, refresh);
		return refresh;
	}

	_render_abonos_nuevos($tbody) {
		const cur = this.doc.currency || "GTQ";
		(this._abonos || []).forEach((p, i) => $tbody.append(this._payment_row_html(i, p)));
		const saldo = this._abono_saldo();
		const $bar = $(`<tr><td colspan="6" style="padding:8px 10px;font-size:12px;">
			<span>Saldo por abonar: <strong>${_fmtCurrency(Math.max(saldo, 0), cur)}</strong></span>
			${saldo > 0.01 ? `<button class="btn btn-xs btn-default" id="ef-abono-add" style="margin-left:10px">+ Agregar abono</button>` : ""}
			${(this._abonos || []).length ? `<button class="btn btn-xs btn-primary" id="ef-abono-save" style="margin-left:6px">Guardar abono(s)</button>` : ""}
		</td></tr>`);
		$tbody.append($bar);
		$bar.find("#ef-abono-add").on("click", () => {
			const saldoAb = Math.max(this._abono_saldo(), 0);
			this._abonos.push({
				payment_method: "Efectivo",
				payment_date: frappe.datetime.get_today(),
				reference: "",
				amount: saldoAb,
				moneda_pago: this.doc.currency || "",
				monto_recibido: saldoAb,
			});
			this._render_payments_tab();
		});
		$bar.find("#ef-abono-save").on("click", () => this._save_abonos());
		(this._abonos || []).forEach((p, i) => {
			const $row = this.$body.find(`#ef-pay-row-${i}`);
			$row.find(".ef-pay-method").on("change", (e) => { p.payment_method = e.target.value; });
			$row.find(".ef-pay-date").on("change", (e) => { p.payment_date = e.target.value; });
			$row.find(".ef-pay-ref").on("input", (e) => { p.reference = e.target.value; });
			const inv = this.doc.currency || this._currency_cfg().compania;
			$row.find(".ef-pay-amount").on("change", (e) => {
				const v = Math.max(parseFloat(e.target.value) || 0, 0);
				if ((p.moneda_pago || inv) === inv) p.amount = v; else p.monto_recibido = v;
				this._pay_load_rate(p, () => this._render_payments_tab());
			});
			if (this._pay_multimoneda()) this._bind_pay_currency($row, p, () => this._render_payments_tab());
			$row.find(".ef-del-payment").on("click", () => { this._abonos.splice(i, 1); this._render_payments_tab(); });
		});
	}

	_anular_abono(peName) {
		const invoiceName = this.doc.name;
		frappe.confirm(
			`¿Anular el pago <strong>${peName}</strong>? Se cancela su comprobante y la factura recupera ese saldo.`,
			() => frappe.call({
				method: "facex_multi.api.invoice.anular_abono",
				args: { invoice_name: invoiceName, payment_entry: peName },
				freeze: true,
				freeze_message: "Anulando pago...",
				callback: (r) => {
					if (r.exc || !r.message) return;
					frappe.show_alert({ message: "Pago anulado.", indicator: "green" });
					if (this.doc.name === invoiceName) this._apply_payment_state(r.message);
					this.load_invoice(invoiceName);
				},
			}),
		);
	}

	_save_abonos() {
		const invoiceName = this.doc.name;
		if (this._abono_saldo() < -0.01) {
			frappe.show_alert({ message: "Los abonos superan el saldo de la factura.", indicator: "red" });
			return;
		}
		frappe.call({
			method: "facex_multi.api.invoice.save_payments",
			args: { invoice_name: invoiceName, payments_json: JSON.stringify(this._abonos || []), pagado: 1 },
			freeze: true,
			freeze_message: "Guardando abono...",
			callback: (r) => {
				if (r.exc || !r.message) return;
				this._abonos = [];
				frappe.show_alert({ message: (this.company_config || {}).validar_pagos_automaticamente ? "Abono guardado y validado." : "Abono guardado. Valide el comprobante en ERPNext.", indicator: "green" });
				if (this.doc.name === invoiceName) this._apply_payment_state(r.message);
				this.load_invoice(invoiceName);
			},
		});
	}

	_update_contra_entrega_note() {
		const payments = this.doc.custom_efast_payments || [];
		const has = payments.some((p) => p.payment_method === "Contra Entrega");
		this.$body.find("#ef-pay-contra-entrega-note").toggle(has);
	}

	_can_offer_contra_entrega() {
		return !!((this.company_config || {}).permite_pago_contra_entrega && (this.perms || {}).puede_editar_guias_transporte);
	}

	_payment_row_html(idx, p) {
		const METHODS = ["Efectivo", "Tarjeta de Crédito", "Transferencia", "Depósito", "Cheque"];
		// "Contra Entrega" ya no es una forma de pago seleccionable aquí: ahora
		// se detecta únicamente por la lista de precios de la factura (ver
		// facex_multi.api.invoice.sync_contra_entrega_from_price_list). Se
		// conserva como opción de solo lectura en filas históricas que ya la
		// tengan, para no desfigurar datos existentes.
		if (p.payment_method === "Contra Entrega") METHODS.push("Contra Entrega");
		const opts = METHODS.map((m) =>
			`<option value="${m}"${p.payment_method === m ? " selected" : ""}>${m}</option>`
		).join("");
		return `<tr class="ef-tr" data-pay-idx="${idx}" id="ef-pay-row-${idx}">
  <td class="ef-td ef-td-idx">${idx + 1}</td>
  <td class="ef-td">
    <select class="ef-cell-input ef-pay-method" data-pay-idx="${idx}">${opts}</select>
  </td>
  <td class="ef-td">
    <input type="date" class="ef-cell-input ef-pay-date" data-pay-idx="${idx}"
      value="${p.payment_date || frappe.datetime.get_today()}" />
  </td>
  <td class="ef-td">
    <input type="text" class="ef-cell-input ef-pay-ref" data-pay-idx="${idx}"
      value="${_esc(p.reference || "")}" placeholder="Ref..." />
  </td>
  <td class="ef-td ef-td-num">
    ${this._pay_amount_cell(idx, p)}
  </td>
  <td class="ef-td">
    <button class="ef-btn-del ef-del-payment" data-pay-idx="${idx}" title="Eliminar">×</button>
  </td>
</tr>`;
	}

	_bind_payment_row_events() {
		const payments = this.doc.custom_efast_payments || [];
		payments.forEach((p, idx) => {
			const $row = this.$body.find(`#ef-pay-row-${idx}`);
			$row.find(".ef-pay-method").off("change").on("change", (e) => {
				payments[idx].payment_method = e.target.value;
				this._update_contra_entrega_note();
			});
			$row.find(".ef-pay-date").off("change").on("change", (e) => {
				payments[idx].payment_date = e.target.value;
			});
			$row.find(".ef-pay-ref").off("input").on("input", (e) => {
				payments[idx].reference = e.target.value;
			});
			const inv = this.doc.currency || this._currency_cfg().compania;
			$row.find(".ef-pay-amount").off("input change").on("input change", (e) => {
				let val = parseFloat(e.target.value) || 0;
				const p = payments[idx];
				if ((p.moneda_pago || inv) !== inv) {
					// Multimoneda: lo recibido en otra moneda; `amount` se
					// convierte al tipo de cambio del día (el servidor valida el saldo).
					p.monto_recibido = val;
					this._pay_recalc(p);
					$row.find(".ef-pay-equiv").html(this._pay_equiv_html(p));
					this._update_payments_total();
					return;
				}
				// Validar que no exceda el saldo de la factura (outstanding_amount,
				// que ya refleja el redondeo aplicado por ERPNext)
				const grandTotal = this._saldo_factura();
				const currentOthers = payments.reduce((s, p, i) => s + (i !== idx ? (parseFloat(p.amount) || 0) : 0), 0);
				const maxAllowed = grandTotal - currentOthers;
				if (val > maxAllowed) {
					val = maxAllowed;
					e.target.value = val;
				}
				p.amount = val;
				p.monto_recibido = val;
				this._update_payments_total();
			});
			if (this._pay_multimoneda()) this._bind_pay_currency($row, payments[idx], () => this._update_payments_total());
			$row.find(".ef-del-payment").off("click").on("click", () => {
				payments.splice(idx, 1);
				this._render_payments_tab();
			});
		});
	}

	_add_payment_row() {
		if (!this.doc.custom_efast_payments) this.doc.custom_efast_payments = [];
		const payments = this.doc.custom_efast_payments;
		const grandTotal = this._saldo_factura();
		const totalPaid = payments.reduce((s, p) => s + (parseFloat(p.amount) || 0), 0);
		let balance = grandTotal - totalPaid;
		if (balance < 0) balance = 0;
		balance = Math.round(balance * 100) / 100;

		this.doc.custom_efast_payments.push({
			payment_method: "Efectivo",
			payment_date: frappe.datetime.get_today(),
			reference: "",
			amount: balance,
			moneda_pago: this.doc.currency || "",
			monto_recibido: balance,
		});
		this._render_payments_tab();
	}

	_update_payments_total() {
		this._update_wa_buttons();
		const payments = this.doc.custom_efast_payments || [];
		const grandTotal = this._saldo_factura();
		const totalPaid  = payments.reduce((s, p) => s + (parseFloat(p.amount) || 0), 0);
		const balance    = grandTotal - totalPaid;
		const currency   = this.doc.currency || "GTQ";

		this.$body.find("#ef-pay-total").text(_fmtCurrency(grandTotal, currency));
		this.$body.find("#ef-pay-paid").text(_fmtCurrency(totalPaid, currency));
		this.$body.find("#ef-pay-balance")
			.text(_fmtCurrency(balance, currency))
			.css("color", Math.abs(balance) < 0.01 ? "#2dc653" : (balance < 0 ? "#e63946" : "#f8961e"));

		// Enable Guardar Pagos if totalPaid > 0 and totalPaid <= grandTotal and there's at least one payment row.
		// Sin filas también se permite cuando la factura ya está Pagada: es la
		// única vía para quitar un desglose detallado (el toggle queda
		// bloqueado en ese caso) y dejar la factura Pendiente.
		const isClearing = payments.length === 0 && !!this.doc.custom_pagado;
		const isValid = isClearing || (payments.length > 0 && totalPaid > 0 && totalPaid <= grandTotal + 0.005);
		const $btnSave = this.$body.find("#ef-btn-save-payments");
		if (isValid) {
			$btnSave.prop("disabled", false).removeClass("ef-btn-disabled");
			$btnSave.css({ opacity: 1, pointerEvents: 'auto' });
		} else {
			$btnSave.prop("disabled", true).addClass("ef-btn-disabled");
			$btnSave.css({ opacity: 0.5, pointerEvents: 'none' });
		}
	}

	_save_payments() {
		if (!this.doc.name || this.doc.name === "new") {
			frappe.show_alert({ message: "Primero guarde la factura antes de registrar pagos.", indicator: "orange" });
			return;
		}
		const payments   = this.doc.custom_efast_payments || [];
		// Sin filas: si la factura está Pagada se confirma que se quiere quitar
		// el pago (queda Pendiente); si no, no hay nada que guardar.
		if (!payments.length) {
			if (!this.doc.custom_pagado) {
				frappe.show_alert({ message: "Ingrese al menos una línea de pago en el desglose manual.", indicator: "red" });
				return;
			}
			if (!this._confirmedClear) {
				frappe.confirm(
					`¿Quitar <strong>todos los pagos</strong> de la factura <strong>${this.doc.name}</strong>?<br>` +
					`La factura quedará <strong>Pendiente</strong> de cobro y se eliminarán los comprobantes de pago en borrador.`,
					() => { this._confirmedClear = true; this._save_payments(); },
				);
				return;
			}
			this._confirmedClear = false;
		}
		// Si hay filas de pago, la factura se marca como pagada independientemente del toggle
		const pagado     = payments.length > 0 ? 1 : 0;
		const grandTotal = this._saldo_factura();
		const totalPaid  = payments.reduce((s, p) => s + (parseFloat(p.amount) || 0), 0);
		const diff       = Math.abs(grandTotal - totalPaid);
		const currency   = this.doc.currency || "GTQ";

		if (diff > 0.01) {
			const msg = totalPaid > grandTotal
				? `El total pagado (${_fmtCurrency(totalPaid, currency)}) supera el total de la factura.`
				: `Hay un saldo pendiente de ${_fmtCurrency(grandTotal - totalPaid, currency)}.`;
			frappe.show_alert({ message: msg, indicator: "orange" });
		}

		const hasContraEntrega = payments.some((p) => p.payment_method === "Contra Entrega");
		const invoiceName = this.doc.name;

		frappe.call({
			method: "facex_multi.api.invoice.save_payments",
			args: {
				invoice_name: this.doc.name,
				payments_json: JSON.stringify(payments),
				pagado: pagado,
			},
			freeze: true,
			freeze_message: "Guardando pagos...",
			callback: (r) => {
				if (!r.exc && r.message) {
					const msg = pagado ? "Pagos guardados correctamente." : "Pagos eliminados; la factura queda <strong>Pendiente</strong>.";
					frappe.show_alert({ message: msg, indicator: pagado ? "green" : "blue" });
					if (this.doc.name === invoiceName) {
						this._manualPayment = pagado ? this._manualPayment : false;
						this._apply_payment_state(r.message);
					}
					this.load_invoice(invoiceName);
					if (hasContraEntrega) {
						frappe.confirm(
							__("Esta factura quedó marcada como Contra Entrega. ¿Desea ingresar el detalle de la guía de transporte ahora?"),
							() => this._action_guias_transporte(),
							() => frappe.show_alert({
								message: __("Podrá completarla después desde el botón \"Guía de Transporte\" o desde Envíos Pendientes."),
								indicator: "blue",
							}),
						);
					}
				}
			},
		});
	}

	_auto_save_pagado(pagadoVal) {
		if (!this.doc.name || this.doc.name === "new") return;
		const payments    = this.doc.custom_efast_payments || [];
		const invoiceName = this.doc.name;
		frappe.call({
			method: "facex_multi.api.invoice.save_payments",
			args: {
				invoice_name: this.doc.name,
				payments_json: JSON.stringify(payments),
				pagado: pagadoVal,
			},
			freeze: true,
			freeze_message: "Guardando estado de pago...",
			callback: (r) => {
				if (!r.exc && r.message) {
					const msg = pagadoVal
						? "Factura marcada como <strong>Pagada</strong>."
						: "Pago <strong>eliminado</strong>.";
					frappe.show_alert({ message: msg, indicator: pagadoVal ? "green" : "blue" });
					if (this.doc.name === invoiceName) this._apply_payment_state(r.message);
					this.load_invoice(invoiceName);
				}
			},
			error: () => {
				// El servidor rechazó el cambio (p. ej. Cierre Diario): volver al
				// estado real en vez de dejar el toggle en el valor optimista.
				if (this.doc.name === invoiceName) this.load_invoice(invoiceName);
			},
		});
	}

	// -----------------------------------------------------------------------
	// Analytics tab
	// -----------------------------------------------------------------------

	_show_customer_analytics_dialog(customer) {
		customer = customer || this.doc.customer;
		if (!customer) {
			frappe.show_alert({ message: "Seleccione un cliente primero.", indicator: "orange" });
			return;
		}

		const dlg = new frappe.ui.Dialog({
			title: 'Análisis de Ventas - ' + customer,
			fields: [
				{ fieldtype: 'HTML', fieldname: 'analytics_html' }
			],
			size: 'large'
		});

		dlg.get_field('analytics_html').$wrapper.html('<div style="padding:40px;text-align:center;color:#64748b;font-size:13px">Cargando análisis...</div>');
		dlg.show();

		frappe.call({
			method: "facex_multi.api.analytics.get_customer_analytics",
			args: { customer, company: this.doc.company || this.defaults.company || "" },
			callback: (r) => {
				if (!r.exc && r.message) {
					const html = this._generate_analytics_html(r.message);
					dlg.get_field('analytics_html').$wrapper.html(html);

					// Bind click to open invoice
					dlg.get_field('analytics_html').$wrapper.find(".ef-inv-row").on("click", (e) => {
						const inv = $(e.currentTarget).attr("data-load-invoice");
						if (inv) {
							dlg.hide();
							this.load_invoice(inv);
						}
					});
				} else {
					dlg.get_field('analytics_html').$wrapper.html('<div style="padding:40px;text-align:center;color:#e63946;font-size:13px">Error al cargar datos.</div>');
				}
			},
		});
	}

	_generate_analytics_html(data) {
		const s        = data.stats_6m || {};
		const currency = _FX_BASE; // análisis del cliente: en la moneda de la compañía
		const months   = (data.monthly_chart || []).map((m) => m.month);
		const totals   = (data.monthly_chart || []).map((m) => parseFloat(m.total || 0));
		const maxTotal = Math.max(...totals, 1);

		const barsHtml = months.map((m, i) => {
			const pct = (totals[i] / maxTotal * 100).toFixed(0);
			return `<div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:3px">
				<div style="font-size:10px;color:#64748b">${_fmtCurrency(totals[i], currency)}</div>
				<div style="width:100%;background:#e2e8f0;border-radius:3px;height:80px;display:flex;align-items:flex-end">
					<div style="width:100%;background:var(--ef-primary);border-radius:3px;height:${pct}%;min-height:3px"></div>
				</div>
				<div style="font-size:10px;color:#64748b;white-space:nowrap">${m.substring(5)}</div>
			</div>`;
		}).join("");

		const lastInvHtml = (data.last_invoices || []).map((inv) => {
			const isPaid = inv.docstatus === 1 && (inv.custom_pagado === 1 || (parseFloat(inv.outstanding_amount) || 0) < 0.01);
			const isPartial = inv.docstatus === 1 && !isPaid && (parseFloat(inv.outstanding_amount) || 0) < (parseFloat(inv.grand_total) || 0) - 0.01;
			const badge  = inv.docstatus === 1
				? (isPaid ? '<span class="ef-badge ef-badge-submitted" style="font-size:10px">PAGADA</span>'
				           : (isPartial ? '<span class="ef-badge ef-badge-certified" style="font-size:10px">PARCIAL</span>'
				                        : '<span class="ef-badge ef-badge-cancelled" style="font-size:10px">NO PAGADA</span>'))
				: '<span class="ef-badge ef-badge-new" style="font-size:10px">BORRADOR</span>';
			return `<div class="ef-inv-row" data-load-invoice="${_esc(inv.name)}" style="display:flex;justify-content:space-between;align-items:center;padding:8px 12px;border-bottom:1px solid var(--ef-border);cursor:pointer">
				<div>
					<strong style="font-size:13px">${_esc(inv.name)}</strong>
					<span style="color:#64748b;font-size:11px;margin-left:8px">${_esc(inv.posting_date)}</span>
				</div>
				<div style="display:flex;align-items:center;gap:10px">
					<span style="font-weight:600">${_fmtCurrency(inv.grand_total, currency)}</span>
					${badge}
				</div>
			</div>`;
		}).join("") || '<div style="padding:16px;color:#64748b;font-size:12px">Sin facturas recientes.</div>';

		const outstandingHtml = (data.outstanding || []).map((inv) =>
			`<div style="display:flex;justify-content:space-between;padding:6px 12px;border-bottom:1px solid var(--ef-border)">
				<span style="font-size:12px">${_esc(inv.name)} <span style="color:#64748b">${_esc(inv.posting_date)}</span></span>
				<span style="color:#e63946;font-weight:600;font-size:12px">${_fmtCurrency(inv.outstanding_amount, currency)}</span>
			</div>`
		).join("") || '<div style="padding:10px 12px;color:#64748b;font-size:12px">Sin saldos pendientes.</div>';

		return `<div style="padding:16px 20px">
			<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:16px">
				<div class="ef-stat-card"><div class="ef-stat-label">Facturas (6 meses)</div><div class="ef-stat-value">${s.count || 0}</div></div>
				<div class="ef-stat-card"><div class="ef-stat-label">Total (6 meses)</div><div class="ef-stat-value" style="font-size:15px">${_fmtCurrency(s.total, currency)}</div></div>
				<div class="ef-stat-card"><div class="ef-stat-label">Factura más alta</div><div class="ef-stat-value" style="font-size:15px">${_fmtCurrency(s.max_invoice, currency)}</div></div>
				<div class="ef-stat-card"><div class="ef-stat-label">Promedio / factura</div><div class="ef-stat-value" style="font-size:15px">${_fmtCurrency(s.avg_invoice, currency)}</div></div>
			</div>
			<div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:16px">
				<div class="ef-analytics-card">
					<div class="ef-analytics-card-title">Ventas mensuales (6 meses)</div>
					${months.length
						? `<div style="display:flex;gap:6px;align-items:flex-end;padding:12px;height:130px">${barsHtml}</div>`
						: '<div style="padding:20px;text-align:center;color:#94a3b8;font-size:12px">Sin datos</div>'}
				</div>
				<div class="ef-analytics-card">
					<div class="ef-analytics-card-title">Saldos Pendientes</div>
					${outstandingHtml}
				</div>
			</div>
			<div class="ef-analytics-card">
				<div class="ef-analytics-card-title">Últimas Facturas</div>
				${lastInvHtml}
			</div>
		</div>`;
	}

	// -----------------------------------------------------------------------
	// Cancel FEL Action
	// -----------------------------------------------------------------------
	_action_cancel_fel() {
		if (!this.doc.name || this.doc.name === "new") return;

		// Anula ante la SAT Y cancela en ERPNext (antes solo se anulaba en la
		// SAT y la factura seguía validada: seguía contando como venta).
		frappe.prompt([{
			fieldtype: 'HTML',
			options: '<p><b>Su anulación se reflejará como devolución en el cierre diario de hoy del usuario que emitió la factura.</b></p>'
		}, {
			label: 'Motivo de anulación FEL',
			fieldname: 'motivo_anulacion',
			fieldtype: 'Data',
			reqd: 1
		}], (values) => {
			frappe.call({
				method: 'facex_multi.api.invoice.cancel_certified_invoice_fel',
				args: {
					name: this.doc.name,
					motivo_anulacion: values.motivo_anulacion
				},
				freeze: true,
				freeze_message: "Anulando en portal FEL...",
				callback: (r) => {
					if (!r.exc && r.message && r.message.success) {
						frappe.show_alert({
							message: `Documento anulado correctamente en FEL.<br>${frappe.utils.escape_html(r.message.message || "")}`,
							indicator: 'green'
						}, 8);
						// Reload to reflect cancelled state
						this.load_invoice(this.doc.name);
					}
				}
			});
		}, 'Anulación FEL', 'Anular');
	}

	// -----------------------------------------------------------------------
	// Reports & Receipts Portal Logic
	// -----------------------------------------------------------------------

	_load_reports_view() {
		frappe.call({
			method: "facex_multi.api.reports.has_reports_permission",
			args: { company: this.defaults.company || "" },
			callback: (r) => {
				const has_perm = r.message;
				if (!has_perm) {
					this.$body.find("#ef-report-filters, #ef-rep-filters-toggle").hide();
					this.$body.find("#ef-report-kpi-row").hide();
					this.$body.find("#ef-report-data-card").hide();
					this.$body.find("#ef-report-unauthorized").show();
					
					const backView = this._can_access_view("dashboard") ? "dashboard" : "home";
					this.$body.find("#ef-rep-btn-go-back")
						.text(backView === "dashboard" ? "Volver al Tablero" : "Volver al Inicio")
						.off("click").on("click", () => this._switch_view(backView));
					return;
				}

				this.$body.find("#ef-report-unauthorized").hide();
				this.$body.find("#ef-report-kpi-row").show();
				this.$body.find("#ef-report-data-card").show();

				this._setup_report_filters();
				this._apply_pending_report_filters();
				this._setup_report_events();

				if (!this._active_report) {
					this._active_report = "sales_by_date";
				}
				this._switch_report(this._active_report);
			}
		});
	}

	_switch_report(report_id) {
		this._active_report = report_id;

		this.$body.find(".ef-report-nav-btn").removeClass("ef-report-nav-active");
		this.$body.find(`.ef-report-nav-btn[data-report="${report_id}"]`).addClass("ef-report-nav-active");

		const reportsMeta = {
			sales_by_date: {
				title: "Ventas por Fecha",
				desc: "Muestra el total facturado detallado por rango de fechas, clientes y almacenes."
			},
			sales_by_product: {
				title: "Ventas por Producto",
				desc: "Analiza el volumen de ventas y los ingresos generados por cada artículo o grupo de artículos."
			},
			cancelled_invoices: {
				title: "Facturas Canceladas",
				desc: "Listado de documentos anulados con detalles de montos, usuarios y fechas de modificación."
			},
			customer_statement: {
				title: "Estado de Cuenta de Clientes",
				desc: "Historial completo de cargos, pagos recibidos y saldos aislados de la facturación FacEx."
			},
			aging_receivables: {
				title: "Antigüedad de Saldos",
				desc: "Parámetros de vencimiento de cartera pendiente por cobrar organizados en rangos de días."
			},
			quotations_report: {
				title: "Cotizaciones (Borradores)",
				desc: "Registro de pre-facturas y cotizaciones en estado borrador pendientes de validar y firmar."
			},
			payments_report: {
				title: "Recibos y Pagos",
				desc: "Reporte consolidado de transacciones de abonos emitidos y formas de pago utilizadas."
			},
			uncertified_invoices: {
				title: "Errores FEL / Sin Certificar",
				desc: "Facturas validadas (docstatus=1) en estado '01 Enviar' que carecen de firma electrónica o tienen errores."
			},
			sales_growth_analysis: {
				title: "Crecimiento de Ventas (Comparativo)",
				desc: "Análisis del año actual contra el año anterior graficado mes a mes sin dependencias externas."
			},
			utility_analysis: {
				title: "Análisis de Utilidad",
				desc: "Utilidad Q y % de cada producto (precio de venta neto contra el costo estándar, el promedio ponderado del sistema o el último precio de compra). Sólo incluye productos de venta e inventariables."
			},
			print_receipt: {
				title: "Imprimir Recibo de Pago",
				desc: "Busque cualquier factura del sistema para reimprimir su comprobante de pago personalizado."
			},
			sales_by_seller: {
				title: "Ventas por Vendedor",
				desc: "Ventas por el vendedor (Socio de Ventas) de cada factura: Contado, Crédito y Contra Entrega con la misma regla del Cierre Diario, cobranza y detalle de facturas."
			},
			system_audit: {
				title: "Auditoría de Sistema",
				desc: "Resumen por usuario (cantidad y monto) de Cotizaciones, Facturas No Enviar/Enviar, Pagos Aplicados y Guías Pendientes de Liquidar, por rango de fechas."
			},
			inventory_trace: {
				title: "Trazabilidad de Inventario",
				desc: "Para una bodega: cuadres de consistencia del sistema y, por código, de dónde vino y a dónde fue cada unidad (saldo inicial, recibido, enviado, ventas, salidas) hasta la fecha de corte. Cargue un conteo físico para ver las diferencias. Clic en un código para ver su ruta completa desde el primer ingreso. Solo lectura."
			},
			inventory_new: {
				title: "Códigos Nuevos",
				desc: "Solo los códigos que nacieron dentro del rango: su primer movimiento de inventario en la compañía es desde la Fecha Inicio (p. ej. 01-10-2026), así que no hay historia anterior que reconstruir. Muestra cuándo, con qué documento, en qué bodega y quién le dio vida, y su recorrido por etapa o por bodega desde saldo cero. Solo lectura."
			},
			inventory_flow: {
				title: "Trazabilidad General",
				desc: "Recorrido de cada código por etapa: cuánto dio de alta Producción, cuánto transformó y trasladó; cuánto recibió Bodega Central, cuánto envió a tiendas y rutas y cuánto le devolvieron; cuánto recibió, devolvió y vendió cada tienda, y la existencia final. «Por código y bodega» muestra de dónde recibió y a dónde envió cada bodega. Las unidades son las de inventario de cada código. Solo lectura."
			}
		};

		const meta = reportsMeta[report_id] || { title: "Reporte", desc: "" };
		this.$body.find("#ef-report-title").text(meta.title);
		this.$body.find("#ef-report-desc").text(meta.desc);
		this.$body.find("#ef-rep-picker-current").text(meta.title);
		this.$body.find(".ef-rep-sidebar").removeClass("ef-rep-sidebar-open");

		this._update_filter_visibility(report_id);

		if (report_id !== "print_receipt") {
			this.$body.find("#ef-report-tbody").empty();
			this.$body.find("#ef-report-thead").empty();
			this.$body.find("#ef-report-kpi-row").empty();
			this.$body.find("#ef-report-empty").hide();
			
			this._run_active_report();
		}
	}

	_setup_report_events() {
		this.$body.find(".ef-report-nav-btn").off("click").on("click", (e) => {
			const report_id = $(e.currentTarget).data("report");
			this._set_quotations_default_dates(report_id);
			this._switch_report(report_id);
		});

		// Móvil: menú de reportes plegable, filtros plegables y Tarjetas/Tabla.
		this.$body.find("#ef-rep-picker").off("click").on("click", () => {
			this.$body.find(".ef-rep-sidebar").toggleClass("ef-rep-sidebar-open");
		});
		this.$body.find("#ef-rep-filters-toggle").off("click").on("click", () => {
			this.$body.find("#ef-reports-view").toggleClass("ef-rep-filters-open");
		});
		this.$body.find(".ef-rep-layout-switch button").off("click").on("click", (e) => {
			this._set_report_mobile_layout($(e.currentTarget).data("rep-layout"));
		});
		this._set_report_mobile_layout(this._get_report_mobile_layout());

		// Comprimir/expandir el menú de reportes (se recuerda por navegador).
		this.$body.find("#ef-rep-collapse-btn").off("click").on("click", () => {
			const collapsed = !this.$body.find(".ef-rep-layout").hasClass("ef-rep-collapsed");
			this._set_report_menu_collapsed(collapsed);
		});
		// Tooltip con el nombre del reporte, útil cuando solo se ven íconos.
		this.$body.find(".ef-report-nav-btn").each((_, el) => {
			if (!el.getAttribute("title")) el.setAttribute("title", (el.textContent || "").trim());
		});
		let _collapsed = false;
		try { _collapsed = localStorage.getItem("facex_rep_menu_collapsed") === "1"; } catch (e) { /* sin storage */ }
		this._set_report_menu_collapsed(_collapsed);

		// Group header toggle
		this.$body.find(".ef-report-group-header").off("click").on("click", (e) => {
			const group = $(e.currentTarget).data("group");
			const $header = $(e.currentTarget);
			const $items = this.$body.find(`.ef-report-group-items[data-group-items="${group}"]`);
			$header.toggleClass("ef-group-collapsed");
			$items.toggleClass("ef-group-hidden");
		});

		// Company change reloads the report
		this.$body.find("#ef-rep-company").off("change").on("change", () => {
			this._populate_rep_price_lists();
			this._run_active_report();
		});

		// Cambiar lista de precios / base de costo / "solo con precio" recarga el Análisis de Utilidad
		this.$body.find("#ef-rep-price-list, #ef-rep-cost-basis, #ef-rep-solo-con-precio")
			.off("change.utilrep")
			.on("change.utilrep", () => {
				if (this._active_report === "utility_analysis") this._run_active_report();
			});

		this.$body.find("#ef-rep-btn-apply").off("click").on("click", () => {
			this._run_active_report();
			// En móvil, al generar se pliegan los filtros para dejar ver el resultado.
			if (this._is_report_mobile()) {
				this.$body.find("#ef-reports-view").removeClass("ef-rep-filters-open");
			}
		});

		// El link se arma con los filtros que están puestos ahora, sin depender
		// de que la URL ya los refleje (el reporte puede no haberse corrido aún).
		this.$body.find("#ef-rep-btn-share").off("click").on("click", () => {
			const qs = new URLSearchParams(this._report_url_params()).toString();
			frappe.utils.copy_to_clipboard(
				`${window.location.origin}/app/facex?${qs}`,
				"Link copiado. Quien lo abra verá este reporte con estos filtros, limitado a lo que sus permisos le dejen ver."
			);
		});

		this.$body.find("#ef-report-btn-export").off("click").on("click", () => {
			this._export_report_csv();
		});

		this.$body.find("#ef-report-btn-print-pdf").off("click").on("click", () => {
			this._print_report_pdf();
		});
	}

	_setup_report_filters() {
		const today = frappe.datetime.get_today();
		const start_of_month = frappe.datetime.month_start();
		
		if (!this.$body.find("#ef-rep-start-date").val()) {
			this.$body.find("#ef-rep-start-date").val(start_of_month);
		}
		if (!this.$body.find("#ef-rep-end-date").val()) {
			this.$body.find("#ef-rep-end-date").val(today);
		}

		const get_company = () => this.doc.company || this.defaults.company || "";

		if (!this.rep_customer_ctrl) {
			const get_query_fn = () => {
				const comp = get_company();
				return {
					or_filters: [
						["Customer", "bfel_company", "=", comp],
						["Customer", "bfel_company_null", "=", 0],
					],
				};
			};
			this.rep_customer_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-rep-customer-ctrl")[0],
				df: {
					only_select: 1,
					label: "Cliente",
					fieldtype: "Link",
					fieldname: "rep_customer",
					options: "Customer",
					reqd: 0,
					get_query: get_query_fn
				},
				render_input: true,
				only_input: false,
			});
			this.rep_customer_ctrl.get_query = get_query_fn;
			this.rep_customer_ctrl.refresh();
		}

		if (!this.rep_item_ctrl) {
			const get_query_fn = () => {
				const comp = get_company();
				return {
					or_filters: [
						["Item", "bfel_company", "=", comp],
						["Item", "bfel_company_null", "=", 0],
					],
				};
			};
			this.rep_item_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-rep-item-ctrl")[0],
				df: {
					only_select: 1,
					label: "Item",
					fieldtype: "Link",
					fieldname: "rep_item",
					options: "Item",
					reqd: 0,
					get_query: get_query_fn
				},
				render_input: true,
				only_input: false,
			});
			this.rep_item_ctrl.get_query = get_query_fn;
			this.rep_item_ctrl.refresh();
		}

		if (!this.rep_item_group_ctrl) {
			const get_query_fn = () => {
				const comp = get_company();
				return {
					or_filters: [
						["Item Group", "bfel_company", "=", comp],
						["Item Group", "bfel_company_null", "=", 0],
					],
				};
			};
			this.rep_item_group_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-rep-item-group-ctrl")[0],
				df: {
					only_select: 1,
					label: "Grupo de Items",
					fieldtype: "Link",
					fieldname: "rep_item_group",
					options: "Item Group",
					reqd: 0,
					get_query: get_query_fn
				},
				render_input: true,
				only_input: false,
			});
			this.rep_item_group_ctrl.get_query = get_query_fn;
			this.rep_item_group_ctrl.refresh();
		}

		if (!this.rep_supplier_ctrl) {
			this.rep_supplier_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-rep-supplier-ctrl")[0],
				df: {
					only_select: 1,
					label: "Proveedor",
					fieldtype: "Link",
					fieldname: "rep_supplier",
					options: "Supplier",
					reqd: 0,
				},
				render_input: true,
				only_input: false,
			});
			this.rep_supplier_ctrl.refresh();
		}

		if (!this.rep_warehouse_ctrl) {
			this.rep_warehouse_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-rep-warehouse-ctrl")[0],
				df: {
					label: "Bodega",
					fieldtype: "MultiSelectList",
					fieldname: "rep_warehouse",
					get_data: (txt) => {
						const filters = { company: get_company() };
						// «Ver todas las bodegas en reportes»: cualquier almacén de la
						// compañía; sin él, solo sus Bodegas Habilitadas.
						if (!(this.perms || {}).reportes_todas_bodegas && (this.warehouses || []).length) {
							filters.name = ["in", this.warehouses];
						}
						return frappe.db.get_link_options("Warehouse", txt, filters);
					},
				},
				render_input: true,
				only_input: false,
			});
			this.rep_warehouse_ctrl.refresh();
		}

		if (!this.rep_sales_partner_ctrl) {
			this.rep_sales_partner_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-rep-sales-partner-ctrl")[0],
				df: {
					label: "Vendedor",
					fieldtype: "MultiSelectList",
					fieldname: "rep_sales_partner",
					get_data: (txt) => new Promise((resolve) => {
						frappe.call({
							method: "facex_multi.api.sales_partner.search_sales_partners",
							args: { txt: txt || "", company: this.$body.find("#ef-rep-company").val() || get_company() },
							callback: (r) => {
								const opts = (r.message || []).map((sp) => ({ value: sp.name, description: sp.partner_name || sp.name }));
								// Facturas sin Socio de Ventas: valor especial que entiende el backend.
								if (!txt || "(sin vendedor)".includes(String(txt).toLowerCase())) {
									opts.push({ value: "(Sin vendedor)", description: "Facturas sin vendedor asignado" });
								}
								resolve(opts);
							},
						});
					}),
				},
				render_input: true,
				only_input: false,
			});
			this.rep_sales_partner_ctrl.refresh();
		}

		if (!this.rep_owner_ctrl) {
			this.rep_owner_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-rep-owner-ctrl")[0],
				df: {
					label: "Usuario Creador",
					fieldtype: "MultiSelectList",
					fieldname: "rep_owner",
					get_data: (txt) => this._user_query_for_reports(txt),
				},
				render_input: true,
				only_input: false,
			});
			this.rep_owner_ctrl.refresh();
		}

		if (!this.rep_print_invoice_ctrl) {
			const get_query_fn = () => {
				const comp = get_company();
				return {
					filters: {
						docstatus: 1,
						company: comp
					}
				};
			};
			this.rep_print_invoice_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-print-invoice-link-ctrl")[0],
				df: {
					only_select: 1,
					label: "Factura",
					fieldtype: "Link",
					fieldname: "rep_print_invoice",
					options: "Sales Invoice",
					reqd: 0,
					get_query: get_query_fn
				},
				render_input: true,
				only_input: false,
			});
			this.rep_print_invoice_ctrl.get_query = get_query_fn;
			this.rep_print_invoice_ctrl.refresh();
			
			const _onInvoiceChange = () => {
				setTimeout(() => {
					const inv_name = this.rep_print_invoice_ctrl.get_value();
					if (inv_name) {
						this._load_invoice_payment_receipt_details(inv_name);
					} else {
						this.$body.find("#ef-print-receipt-details").hide();
					}
				}, 50);
			};
			if (this.rep_print_invoice_ctrl && this.rep_print_invoice_ctrl.$input) {
				this.rep_print_invoice_ctrl.$input.on("change blur awesomplete-selectcomplete", _onInvoiceChange);
			}
			this.rep_print_invoice_ctrl.df.change = _onInvoiceChange;
		}

		const $yearSelect = this.$body.find("#ef-rep-year");
		if ($yearSelect.length && !$yearSelect.children().length) {
			const currentYear = new Date().getFullYear();
			for (let y = currentYear; y >= currentYear - 5; y--) {
				$yearSelect.append(`<option value="${y}">${y}</option>`);
			}
		}
		const currentMonth = new Date().getMonth() + 1;
		this.$body.find("#ef-rep-month").val(currentMonth);

		// Populate company selector
		const $repCo = this.$body.find("#ef-rep-company");
		if ($repCo.length && !$repCo.data("populated")) {
			$repCo.data("populated", true);
			$repCo.append(`<option value="">— Todas —</option>`);
			frappe.call({
				method: "facex_multi.api.invoice.get_user_companies",
				callback: (r) => {
					const companies = r.message || [];
					const current = this.doc.company || this.defaults.company || "";
					companies.forEach((c) => {
						const sel = c === current ? ' selected' : '';
						$repCo.append(`<option value="${_esc(c)}"${sel}>${_esc(c)}</option>`);
					});
					// Si solo hay una compañía, seleccionarla por defecto
					if (companies.length === 1) {
						$repCo.val(companies[0]);
					}
				}
			});
		}

		this._populate_rep_price_lists();

		// Populate establishment selector
		const $repEst = this.$body.find("#ef-rep-establecimiento");
		if ($repEst.length) {
			const prev_val = $repEst.val();
			$repEst.empty();
			$repEst.append(`<option value="">— Todos —</option>`);
			const establishments = this.defaults.establishments || [];
			establishments.forEach((e) => {
				$repEst.append(`<option value="${e.establecimiento_id}">${e.establecimiento_id} - ${e.nombre_establecimiento}</option>`);
			});
			if (prev_val) {
				$repEst.val(prev_val);
			}
		}
	}

	_populate_rep_price_lists() {
		const $sel = this.$body.find("#ef-rep-price-list");
		if (!$sel.length) return;
		const company = this.$body.find("#ef-rep-company").val() || this.doc.company || this.defaults.company || "";
		const prev = $sel.val();
		frappe.call({
			method: "facex_multi.api.item.get_price_lists",
			args: { company },
			callback: (r) => {
				const lists = (r.message || []).filter((l) => l.selling);
				const src = lists;
				$sel.empty();
				if (!src.length) {
					$sel.append('<option value="">(lista de venta por defecto)</option>');
					return;
				}
				$sel.append('<option value="">(lista de venta por defecto)</option>');
				src.forEach((l) => $sel.append(`<option value="${_esc(l.name)}">${_esc(l.name)} (${_esc(l.currency)})</option>`));
				if (prev && $sel.find(`option[value="${prev}"]`).length) $sel.val(prev);
			},
		});
	}

	// get_data del filtro "Usuario Creador" (MultiSelectList) — excluye System
	// Manager (ya tienen acceso total, no aportan como filtro) vía el query
	// override del backend, compartido con Transporte/Inventario/Auditoría.
	_user_query_for_reports(txt) {
		return new Promise((resolve) => {
			frappe.call({
				method: "facex_multi.api.reports.user_query_for_reports",
				args: { txt: txt || "" },
				callback: (r) => {
					const rows = r.message || [];
					resolve(rows.map((row) => ({ value: row[0], description: row[1] || row[0] })));
				},
			});
		});
	}

	_update_filter_visibility(report_id) {
		this.$body.find(".ef-rep-filter").hide();
		this.$body.find("#ef-report-filters").show();
		this.$body.find("#ef-report-btn-export").show();
		this.$body.find("#ef-report-table-title").show();
		this.$body.find("#ef-report-table-wrapper").show();
		this.$body.find("#ef-report-chart-container").hide();
		this.$body.find("#ef-report-print-receipt-container").hide();

		if (report_id === "customer_statement" || report_id === "aging_receivables") {
			this.$body.find("#ef-report-btn-print-pdf").css("display", "flex");
		} else {
			this.$body.find("#ef-report-btn-print-pdf").hide();
		}

		if (report_id === "sales_by_date") {
			this.$body.find(".ef-filter-company, .ef-filter-date, .ef-filter-customer, .ef-filter-warehouse, .ef-filter-establecimiento").show();
		} else if (report_id === "sales_by_product") {
			this.$body.find(".ef-filter-company, .ef-filter-date, .ef-filter-customer, .ef-filter-item, .ef-filter-item-group, .ef-filter-warehouse, .ef-filter-establecimiento").show();
		} else if (report_id === "cancelled_invoices") {
			this.$body.find(".ef-filter-company, .ef-filter-date, .ef-filter-customer, .ef-filter-establecimiento").show();
		} else if (report_id === "customer_statement") {
			this.$body.find(".ef-filter-company, .ef-filter-customer, .ef-filter-date, .ef-filter-doc-type, .ef-filter-establecimiento").show();
		} else if (report_id === "aging_receivables") {
			this.$body.find(".ef-filter-company, .ef-filter-customer, .ef-filter-establecimiento").show();
		} else if (report_id === "quotations_report") {
			this.$body.find(".ef-filter-company, .ef-filter-date, .ef-filter-customer, .ef-filter-establecimiento").show();
		} else if (report_id === "payments_report") {
			this.$body.find(".ef-filter-company, .ef-filter-date, .ef-filter-payment-method, .ef-filter-establecimiento").show();
		} else if (report_id === "uncertified_invoices") {
			this.$body.find(".ef-filter-company, .ef-filter-establecimiento").show();
		} else if (report_id === "sales_growth_analysis") {
			this.$body.find(".ef-filter-company, .ef-filter-year, .ef-filter-month, .ef-filter-establecimiento").show();
			this.$body.find("#ef-report-chart-container").show();
		} else if (report_id === "utility_analysis") {
			this.$body.find(".ef-filter-company, .ef-filter-price-list, .ef-filter-cost-basis, .ef-filter-solo-precio, .ef-filter-item, .ef-filter-item-group, .ef-filter-supplier").show();
		} else if (report_id === "system_audit") {
			this.$body.find(".ef-filter-company, .ef-filter-date").show();
		} else if (report_id === "inventory_trace") {
			this.$body.find(".ef-filter-company, .ef-filter-date, .ef-filter-warehouse, .ef-filter-item, .ef-filter-item-group, .ef-filter-item-name, .ef-filter-excluir, .ef-filter-conteo, .ef-filter-conteo-guardado").show();
			this.$body.find("#ef-report-chart-container").show();
			this._trz_bind_conteo();
			this._trz_load_conteos_guardados();
		} else if (report_id === "inventory_flow" || report_id === "inventory_new") {
			this.$body.find(".ef-filter-company, .ef-filter-date, .ef-filter-warehouse, .ef-filter-item, .ef-filter-item-group, .ef-filter-item-name, .ef-filter-excluir, .ef-filter-trz-vista").show();
			if (report_id === "inventory_new") {
				this.$body.find(".ef-filter-conteo, .ef-filter-conteo-guardado").show();
				this._trz_bind_conteo();
				this._trz_load_conteos_guardados();
			}
		} else if (report_id === "sales_by_seller") {
			this.$body.find(".ef-filter-company, .ef-filter-date, .ef-filter-sales-partner, .ef-filter-establecimiento").show();
			this.$body.find("#ef-report-chart-container").show();
		} else if (report_id === "print_receipt") {
			this.$body.find("#ef-report-filters").hide();
			this.$body.find("#ef-report-btn-export").hide();
			this.$body.find("#ef-report-table-title").hide();
			this.$body.find("#ef-report-table-wrapper").hide();
			this.$body.find("#ef-report-print-receipt-container").show();
		}

		this.$body.find("#ef-rep-filters-toggle").toggle(report_id !== "print_receipt");
		this.$body.find("#ef-report-trz-footer").toggle(["inventory_trace", "inventory_flow", "inventory_new"].includes(report_id));
		$("#ef-trz-pop").hide();

		// Usuario Creador: selección múltiple, aplica a todos los reportes
		// transaccionales (todos menos el recibo de impresión, que no es un
		// listado). Análisis de Utilidad es agregado por producto/proveedor,
		// sin un owner por fila con sentido — se excluye explícitamente.
		// Solo Gerencia (rol_clasificacion) puede elegir a QUIÉN filtrar — el
		// resto siempre ve únicamente sus propias operaciones (forzado en el
		// backend), así que mostrarles el control sería engañoso.
		// El filtro «Usuario Creador» solo tiene sentido con Alcance en Ventas
		// «Toda la compañía»: en los otros alcances el backend ya fija qué ve.
		const _veTodo = (this.perms || {}).alcance_ventas === "Toda la compañía";
		// Ventas por Vendedor ve toda la compañía por diseño y filtra por vendedor.
		if (report_id && report_id !== "print_receipt" && report_id !== "utility_analysis" && report_id !== "sales_by_seller" && report_id !== "inventory_trace" && report_id !== "inventory_flow" && report_id !== "inventory_new" && _veTodo) {
			this.$body.find(".ef-filter-owners").show();
		} else {
			this.$body.find(".ef-filter-owners").hide();
		}
	}

	_run_active_report() {
		const report_id = this._active_report;
		if (!report_id || report_id === "print_receipt") return;

		const start_date = this.$body.find("#ef-rep-start-date").val();
		const end_date = this.$body.find("#ef-rep-end-date").val();
		const customer = this.rep_customer_ctrl ? this.rep_customer_ctrl.get_value() : "";
		const item_code = this.rep_item_ctrl ? this.rep_item_ctrl.get_value() : "";
		const item_group = this.rep_item_group_ctrl ? this.rep_item_group_ctrl.get_value() : "";
		const warehouse = this.rep_warehouse_ctrl ? this.rep_warehouse_ctrl.get_value() : [];
		const owners = this.rep_owner_ctrl ? this.rep_owner_ctrl.get_value() : [];
		const sales_partners = this.rep_sales_partner_ctrl ? this.rep_sales_partner_ctrl.get_value() : [];
		const payment_method = this.$body.find("#ef-rep-payment-method").val();
		const doc_type_filter = this.$body.find("#ef-rep-doc-type").val();
		const year = this.$body.find("#ef-rep-year").val() || new Date().getFullYear();
		const month = this.$body.find("#ef-rep-month").val() || (new Date().getMonth() + 1);
		const establecimiento = this.$body.find("#ef-rep-establecimiento").val();
		const cost_basis = this.$body.find("#ef-rep-cost-basis").val() || "estandar";
		const supplier = this.rep_supplier_ctrl ? this.rep_supplier_ctrl.get_value() : "";
		const rep_price_list = this.$body.find("#ef-rep-price-list").val() || "";
		const solo_con_precio = this.$body.find("#ef-rep-solo-con-precio").prop("checked") ? 1 : 0;

		if (report_id === "customer_statement" && !customer) {
			frappe.msgprint({
				title: __("Filtro Requerido"),
				message: __("Por favor seleccione un cliente para generar su Estado de Cuenta."),
				indicator: "orange"
			});
			return;
		}

		// La URL refleja el reporte y los filtros que se están viendo, así el
		// link de la barra de direcciones sirve para compartirlo tal cual.
		frappe.set_route("facex", "", this._report_url_params());

		let method = "";
		let args = {};

		if (report_id === "sales_by_date") {
			method = "facex_multi.api.reports.get_sales_by_date";
			args = { start_date, end_date, customer, warehouse, owners, establecimiento };
		} else if (report_id === "sales_by_product") {
			method = "facex_multi.api.reports.get_sales_by_product";
			args = { start_date, end_date, item_code, item_group, customer, warehouse, owners, establecimiento };
		} else if (report_id === "cancelled_invoices") {
			method = "facex_multi.api.reports.get_cancelled_invoices";
			args = { start_date, end_date, customer, owners, establecimiento };
		} else if (report_id === "customer_statement") {
			method = "facex_multi.api.reports.get_customer_statement";
			args = { customer, start_date, end_date, doc_type_filter, owners, establecimiento };
		} else if (report_id === "aging_receivables") {
			method = "facex_multi.api.reports.get_aging_receivables";
			args = { customer, owners, establecimiento };
		} else if (report_id === "quotations_report") {
			method = "facex_multi.api.reports.get_quotations_report";
			args = { start_date, end_date, customer, owners, establecimiento };
		} else if (report_id === "payments_report") {
			method = "facex_multi.api.reports.get_payments_report";
			args = { start_date, end_date, payment_method, owners, establecimiento };
		} else if (report_id === "uncertified_invoices") {
			method = "facex_multi.api.reports.get_uncertified_invoices";
			args = { owners, establecimiento };
		} else if (report_id === "sales_growth_analysis") {
			method = "facex_multi.api.reports.get_sales_growth_analysis";
			args = { year, month, owners, establecimiento };
		} else if (report_id === "utility_analysis") {
			method = "facex_multi.api.utilidad.get_utility_analysis";
			args = { cost_basis, item_code, item_group, supplier, price_list: rep_price_list, solo_con_precio };
		} else if (report_id === "system_audit") {
			method = "facex_multi.api.reports.get_system_audit";
			args = { start_date, end_date, owners };
		} else if (report_id === "sales_by_seller") {
			method = "facex_multi.api.reports.get_sales_by_seller";
			args = { start_date, end_date, sales_partners, establecimiento };
		} else if (report_id === "inventory_trace") {
			const whs = (Array.isArray(warehouse) ? warehouse : [warehouse]).filter(Boolean);
			if (whs.length !== 1) {
				frappe.msgprint({
					title: __("Filtro Requerido"),
					message: __("Seleccione una (y solo una) bodega para ver su trazabilidad."),
					indicator: "orange"
				});
				return;
			}
			const conteo_guardado = this.$body.find("#ef-rep-conteo-guardado").val() || "";
			method = "facex_multi.api.trazabilidad.get_trazabilidad_inventario";
			args = { start_date, end_date, warehouse: whs, item_code, item_group,
				item_name: (this.$body.find("#ef-rep-item-name").val() || "").trim(),
				excluir: (this.$body.find("#ef-rep-excluir").val() || "").trim(),
				conteo_guardado,
				conteo: (!conteo_guardado && this._trz_conteo) ? JSON.stringify(this._trz_conteo.map) : "" };
		} else if (report_id === "inventory_flow" || report_id === "inventory_new") {
			if (report_id === "inventory_new" && !start_date) {
				frappe.msgprint({ title: __("Filtro Requerido"), message: __("Indique en Fecha Inicio desde cuándo se consideran códigos nuevos (p. ej. 01-10-2026)."), indicator: "orange" });
				return;
			}
			method = report_id === "inventory_new"
				? "facex_multi.api.trazabilidad.get_codigos_nuevos"
				: "facex_multi.api.trazabilidad.get_trazabilidad_general";
			args = { start_date, end_date, warehouse, item_code, item_group,
				item_name: (this.$body.find("#ef-rep-item-name").val() || "").trim(),
				excluir: (this.$body.find("#ef-rep-excluir").val() || "").trim(),
				vista: this.$body.find("#ef-rep-trz-vista").val() || "codigo" };
			if (report_id === "inventory_new") {
				args.conteo_guardado = this.$body.find("#ef-rep-conteo-guardado").val() || "";
				args.conteo = (!args.conteo_guardado && this._trz_conteo) ? JSON.stringify(this._trz_conteo.map) : "";
			}
		}

		// Si el filtro de compañía está en "Todas" (vacío), el backend resolverá por permisos del usuario
		const selectedCompany = this.$body.find("#ef-rep-company").val();
		args.company = selectedCompany !== undefined ? selectedCompany : (this.doc.company || this.defaults.company || "");

		frappe.call({
			method: method,
			args: args,
			freeze: true,
			freeze_message: "Generando reporte...",
			callback: (r) => {
				if (!r.exc && r.message) {
					this._render_report_data(report_id, r.message);
					this._rep_label_cells();
				}
				this._rep_update_filter_summary();
			}
		});
	}

	_set_report_menu_collapsed(collapsed) {
		this.$body.find(".ef-rep-layout").toggleClass("ef-rep-collapsed", !!collapsed);
		this.$body.find("#ef-rep-collapse-btn").attr("title", collapsed ? "Expandir menú" : "Comprimir menú");
		try { localStorage.setItem("facex_rep_menu_collapsed", collapsed ? "1" : "0"); } catch (e) { /* sin storage */ }
		// Tablas y gráfica ya se estiran solas (100% / viewBox); esto avisa a
		// cualquier control que mida su ancho al cambiar el tamaño.
		setTimeout(() => window.dispatchEvent(new Event("resize")), 220);
	}

	_is_report_mobile() {
		return window.matchMedia("(max-width: 768px)").matches;
	}

	_get_report_mobile_layout() {
		try {
			return localStorage.getItem("facex_rep_mobile_layout") === "table" ? "table" : "cards";
		} catch (e) {
			return "cards";
		}
	}

	// Solo tiene efecto visual bajo 768px (ver CSS «Reportes en móvil»).
	_set_report_mobile_layout(layout) {
		layout = layout === "table" ? "table" : "cards";
		this.$body.find("#ef-reports-view").toggleClass("ef-rep-cards", layout === "cards");
		this.$body.find(".ef-rep-layout-switch button").each((_, b) => {
			$(b).toggleClass("ef-active", $(b).data("rep-layout") === layout);
		});
		try { localStorage.setItem("facex_rep_mobile_layout", layout); } catch (e) { /* sin storage */ }
	}

	// Copia el título de cada columna a sus celdas (data-label) para que la
	// vista Tarjetas en móvil pueda mostrar «Etiqueta … valor». Respeta colspan.
	_rep_label_cells() {
		const labels = [];
		// Encabezados de dos filas: las celdas con rowspan de la primera fila
		// (p. ej. Código / Descripción) van antes que las de la última.
		const $hrows = this.$body.find("#ef-report-thead > tr");
		if ($hrows.length > 1) {
			$hrows.first().children("th").each((_, th) => {
				if (parseInt(th.getAttribute("rowspan") || "1", 10) > 1) labels.push((th.textContent || "").replace(/\s+/g, " ").trim());
			});
		}
		this.$body.find("#ef-report-thead tr:last > th").each((_, th) => {
			const span = parseInt(th.getAttribute("colspan") || "1", 10) || 1;
			const text = (th.textContent || "").replace(/\s+/g, " ").trim();
			for (let i = 0; i < span; i++) labels.push(text);
		});
		this.$body.find("#ef-report-tbody > tr").each((_, tr) => {
			let col = 0;
			Array.from(tr.children).forEach((td) => {
				const span = parseInt(td.getAttribute("colspan") || "1", 10) || 1;
				if (span === 1 && labels[col] !== undefined) td.setAttribute("data-label", labels[col]);
				col += span;
			});
		});
	}

	// Resumen de los filtros activos en el botón «Filtros» (móvil).
	_rep_update_filter_summary() {
		const $f = this.$body.find("#ef-report-filters");
		const visible = (cls) => $f.find(cls).css("display") !== "none";
		const parts = [];
		if (visible(".ef-filter-date")) {
			const a = this.$body.find("#ef-rep-start-date").val();
			const b = this.$body.find("#ef-rep-end-date").val();
			if (a || b) parts.push(`${a ? frappe.datetime.str_to_user(a) : "…"} – ${b ? frappe.datetime.str_to_user(b) : "…"}`);
		}
		if (visible(".ef-filter-month")) {
			parts.push(`${this.$body.find("#ef-rep-month option:selected").text()} ${this.$body.find("#ef-rep-year").val() || ""}`.trim());
		}
		const extra = [
			[".ef-filter-customer", this.rep_customer_ctrl],
			[".ef-filter-item", this.rep_item_ctrl],
			[".ef-filter-item-group", this.rep_item_group_ctrl],
			[".ef-filter-supplier", this.rep_supplier_ctrl],
			[".ef-filter-warehouse", this.rep_warehouse_ctrl],
			[".ef-filter-owners", this.rep_owner_ctrl],
			[".ef-filter-sales-partner", this.rep_sales_partner_ctrl],
			[".ef-filter-establecimiento", "#ef-rep-establecimiento"],
			[".ef-filter-payment-method", "#ef-rep-payment-method"],
			[".ef-filter-doc-type", "#ef-rep-doc-type"],
			[".ef-filter-item-name", "#ef-rep-item-name"],
			[".ef-filter-excluir", "#ef-rep-excluir"],
		].filter(([cls, src]) => {
			if (!visible(cls) || !src) return false;
			const v = typeof src === "string" ? this.$body.find(src).val() : src.get_value();
			return Array.isArray(v) ? v.length > 0 : !!v;
		}).length;
		if (extra) parts.push(extra === 1 ? "1 filtro más" : `${extra} filtros más`);
		this.$body.find("#ef-rep-filters-summary").text(parts.join(" · "));
	}

	_render_report_data(report_id, data) {
		const $thead = this.$body.find("#ef-report-thead");
		const $tbody = this.$body.find("#ef-report-tbody");
		const $kpis = this.$body.find("#ef-report-kpi-row");
		const $empty = this.$body.find("#ef-report-empty");

		$thead.empty();
		$tbody.empty();
		$kpis.empty();
		$empty.hide();
		// Reset: sólo algunos reportes anchos fuerzan scroll horizontal (ver más abajo).
		this.$body.find("#ef-report-table").css("min-width", "").removeClass("ef-trz-grid");

		this._last_report_data = data;
		this._last_report_id = report_id;

		if (report_id === "sales_by_date") {
			const invoices = data.invoices || [];
			const sum = data.summary || {};

			$kpis.append(`
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-primary); cursor: default;">
					<div class="ef-stat-label">Total Facturado</div>
					<div class="ef-stat-value" style="font-family:monospace;">${_fmtCurrency(sum.total_sales, _FX_BASE)}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-success); cursor: default;">
					<div class="ef-stat-label">Impuestos Consolidados</div>
					<div class="ef-stat-value" style="color: var(--ef-success); font-family:monospace;">${_fmtCurrency(sum.total_tax, _FX_BASE)}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-info); cursor: default;">
					<div class="ef-stat-label">Ticket Promedio</div>
					<div class="ef-stat-value" style="color: var(--ef-info); font-family:monospace;">${_fmtCurrency(sum.avg_sale, _FX_BASE)}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-text-muted); cursor: default;">
					<div class="ef-stat-label">Transacciones</div>
					<div class="ef-stat-value" style="color: var(--ef-text-muted);">${sum.count} facturas</div>
				</div>
			`);

			if (invoices.length === 0) {
				$empty.show();
				return;
			}

			$thead.append(`
				<tr>
					<th class="ef-th">Factura</th>
					<th class="ef-th">Fecha</th>
					<th class="ef-th">Cliente</th>
					<th class="ef-th ef-td-num">Subtotal/Base</th>
					<th class="ef-th ef-td-num">Impuestos</th>
					<th class="ef-th ef-td-num">Total</th>
					<th class="ef-th ef-td-num">Pendiente</th>
				</tr>
			`);

			invoices.forEach(inv => {
				$tbody.append(`
					<tr>
						<td class="ef-td"><a class="ef-inv-load-link" title="Clic: abrir aquí · Ctrl+clic: abrir en pestaña nueva" href="/app/facex?invoice=${encodeURIComponent(inv.name)}" data-name="${inv.name}" style="color:var(--ef-primary); font-weight:700; text-decoration:underline; cursor:pointer;">${inv.name}</a>${_peekBtn(inv.name)}</td>
						<td class="ef-td">${inv.posting_date}</td>
						<td class="ef-td">${_esc(inv.customer_name || inv.customer)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace;">${_fmtCurrency(inv.total, _FX_BASE)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace;">${_fmtCurrency(inv.total_taxes_and_charges, _FX_BASE)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; font-weight:700;">${_fmtCurrency(inv.grand_total, _FX_BASE)}${_fxOrig(inv)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; color:${inv.outstanding_amount > 0 ? "var(--ef-warning)" : "var(--ef-success)"};">${_fmtCurrency(inv.outstanding_amount, _FX_BASE)}</td>
					</tr>
				`);
			});

		} else if (report_id === "sales_by_product") {
			const products = data.products || [];
			const sum = data.summary || {};

			$kpis.append(`
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-primary); cursor: default;">
					<div class="ef-stat-label">Monto Total Vendido</div>
					<div class="ef-stat-value" style="font-family:monospace;">${_fmtCurrency(sum.total_amount, _FX_BASE)}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-success); cursor: default;">
					<div class="ef-stat-label">Unidades Vendidas</div>
					<div class="ef-stat-value" style="color: var(--ef-success); font-family:monospace;">${_fmt(sum.total_qty)} uds</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-info); cursor: default;">
					<div class="ef-stat-label">Productos Distintos</div>
					<div class="ef-stat-value" style="color: var(--ef-info);">${sum.count} ítems</div>
				</div>
			`);

			if (products.length === 0) {
				$empty.show();
				return;
			}

			$thead.append(`
				<tr>
					<th class="ef-th">Código Ítem</th>
					<th class="ef-th">Descripción</th>
					<th class="ef-th ef-td-num">Cantidad</th>
					<th class="ef-th ef-td-num">Precio Prom.</th>
					<th class="ef-th ef-td-num">Importe Total</th>
				</tr>
			`);

			products.forEach(p => {
				$tbody.append(`
					<tr>
						<td class="ef-td" style="font-weight:600;">${p.item_code}</td>
						<td class="ef-td">${_esc(p.item_name)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace;">${_fmt(p.total_qty)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace;">${_fmtCurrency(p.avg_rate, _FX_BASE)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; font-weight:700;">${_fmtCurrency(p.total_amount, _FX_BASE)}</td>
					</tr>
				`);
			});

		} else if (report_id === "cancelled_invoices") {
			const invoices = data.invoices || [];
			const sum = data.summary || {};

			$kpis.append(`
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-danger); cursor: default;">
					<div class="ef-stat-label">Monto Total Cancelado</div>
					<div class="ef-stat-value" style="color: var(--ef-danger); font-family:monospace;">${_fmtCurrency(sum.total_amount, _FX_BASE)}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-text-muted); cursor: default;">
					<div class="ef-stat-label" style="font-weight:bold;">Facturas Anuladas</div>
					<div class="ef-stat-value" style="color: var(--ef-text-muted);">${sum.count} facturas</div>
				</div>
			`);

			if (invoices.length === 0) {
				$empty.show();
				return;
			}

			$thead.append(`
				<tr>
					<th class="ef-th">Factura</th>
					<th class="ef-th">Fecha Emisión</th>
					<th class="ef-th">Cliente</th>
					<th class="ef-th ef-td-num">Monto Anulado</th>
					<th class="ef-th" style="text-align:center;">Anulado FEL</th>
					<th class="ef-th">Cancelado por</th>
					<th class="ef-th">Fecha Anulación</th>
				</tr>
			`);

			invoices.forEach(inv => {
				const anulado_badge = (inv.bfel_documento_anulado === 1 || inv.bfel_documento_anulado === "1")
					? `<span class="ef-badge" style="background:#ffe3e0; color:#e63946; font-weight:700; padding: 2px 6px; border-radius: 4px;">SÍ</span>`
					: `<span class="ef-badge" style="background:#e2e8f0; color:#475569; padding: 2px 6px; border-radius: 4px;">NO</span>`;

				$tbody.append(`
					<tr>
						<td class="ef-td"><a class="ef-inv-load-link" title="Clic: abrir aquí · Ctrl+clic: abrir en pestaña nueva" href="/app/facex?invoice=${encodeURIComponent(inv.name)}" data-name="${inv.name}" style="color:var(--ef-primary); font-weight:700; text-decoration:underline; cursor:pointer;">${inv.name}</a>${_peekBtn(inv.name)}</td>
						<td class="ef-td">${inv.posting_date}</td>
						<td class="ef-td">${_esc(inv.customer_name || inv.customer)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; font-weight:700; color:var(--ef-danger);">${_fmtCurrency(inv.grand_total, _FX_BASE)}${_fxOrig(inv)}</td>
						<td class="ef-td" style="text-align:center;">${anulado_badge}</td>
						<td class="ef-td">${inv.modified_by}</td>
						<td class="ef-td">${inv.modified}</td>
					</tr>
				`);
			});

		} else if (report_id === "customer_statement") {
			const ledger = data.ledger || [];
			const sum = data.summary || {};

			$kpis.append(`
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-primary); cursor: default;">
					<div class="ef-stat-label">Total Cargos (Facturado)</div>
					<div class="ef-stat-value" style="font-family:monospace;">${_fmtCurrency(sum.total_invoiced, sum.currency || _FX_BASE)}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-success); cursor: default;">
					<div class="ef-stat-label">Total Abonos (Pagado)</div>
					<div class="ef-stat-value" style="color: var(--ef-success); font-family:monospace;">${_fmtCurrency(sum.total_paid, sum.currency || _FX_BASE)}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-warning); cursor: default;">
					<div class="ef-stat-label">Saldo Pendiente</div>
					<div class="ef-stat-value" style="color: var(--ef-warning); font-family:monospace;">${_fmtCurrency(sum.outstanding_balance, sum.currency || _FX_BASE)}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-text-muted); cursor: default;">
					<div class="ef-stat-label">Límite de Crédito Autorizado</div>
					<div class="ef-stat-value" style="color: var(--ef-text-muted); font-family:monospace;">${_fmtCurrency(sum.credit_limit, _FX_BASE)}</div>
				</div>
			`);

			if (ledger.length === 0) {
				$empty.show();
				return;
			}

			$thead.append(`
				<tr>
					<th class="ef-th">Factura</th>
					<th class="ef-th">Serie - No</th>
					<th class="ef-th">Fecha Emisión</th>
					<th class="ef-th">Fecha Vencimiento</th>
					<th class="ef-th">Tipo</th>
					<th class="ef-th ef-td-num">Monto Cargo</th>
					<th class="ef-th ef-td-num">Monto Abono</th>
					<th class="ef-th ef-td-num">Saldo Restante</th>
					<th class="ef-th">Estado Pago</th>
				</tr>
			`);

			ledger.forEach(row => {
				const status_badge = row.status === "Liquidado" 
					? `<span class="ef-badge ef-badge-active" style="background:#d8f3dc; color:#2dc653;">Liquidado</span>`
					: `<span class="ef-badge ef-badge-new" style="background:#ffe3e0; color:#e63946;">Pendiente</span>`;

				$tbody.append(`
					<tr>
						<td class="ef-td"><a class="ef-inv-load-link" title="Clic: abrir aquí · Ctrl+clic: abrir en pestaña nueva" href="/app/facex?invoice=${encodeURIComponent(row.name)}" data-name="${row.name}" style="color:var(--ef-primary); font-weight:700; text-decoration:underline; cursor:pointer;">${row.name}</a>${_peekBtn(row.name)}</td>
						<td class="ef-td" style="font-weight:600;">${row.serie_no || "—"}</td>
						<td class="ef-td">${row.posting_date}</td>
						<td class="ef-td">${row.due_date || "—"}</td>
						<td class="ef-td"><span style="font-weight:600; color:var(--ef-text);">${row.doc_type_desc || "Factura"}</span></td>
						<td class="ef-td ef-td-num" style="font-family:monospace;">${_fmtCurrency(row.grand_total, sum.currency || _FX_BASE)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; color:var(--ef-success);">${_fmtCurrency(row.paid_amount, sum.currency || _FX_BASE)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; font-weight:700; color:${row.balance > 0 ? "var(--ef-warning)" : "var(--ef-success)"}">${_fmtCurrency(row.balance, sum.currency || _FX_BASE)}</td>
						<td class="ef-td">${status_badge}</td>
					</tr>
				`);
			});

		} else if (report_id === "aging_receivables") {
			const aging = data.aging || [];
			const sum = data.summary || {};

			$kpis.append(`
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-danger); cursor: default;">
					<div class="ef-stat-label">Total Cartera Vencida</div>
					<div class="ef-stat-value" style="color: var(--ef-danger); font-family:monospace;">${_fmtCurrency(sum.total_outstanding, _FX_BASE)}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-primary); cursor: default;">
					<div class="ef-stat-label">Corriente (0-30 días)</div>
					<div class="ef-stat-value" style="color: var(--ef-primary); font-family:monospace;">${_fmtCurrency(sum.total_0_30, _FX_BASE)}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-warning); cursor: default;">
					<div class="ef-stat-label">Vencido (31-60 días)</div>
					<div class="ef-stat-value" style="color: var(--ef-warning); font-family:monospace;">${_fmtCurrency(sum.total_31_60, _FX_BASE)}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid #7209b7; cursor: default;">
					<div class="ef-stat-label">Vencido Crítico (61+ días)</div>
					<div class="ef-stat-value" style="color: #7209b7; font-family:monospace;">${_fmtCurrency(sum.total_61_90 + sum.total_91_plus, _FX_BASE)}</div>
				</div>
			`);

			if (aging.length === 0) {
				$empty.show();
				return;
			}

			$thead.append(`
				<tr>
					<th class="ef-th" style="width: 40px;"></th>
					<th class="ef-th">Cliente</th>
					<th class="ef-th ef-td-num">Saldo Vencido</th>
					<th class="ef-th ef-td-num">0 - 30 días</th>
					<th class="ef-th ef-td-num">31 - 60 días</th>
					<th class="ef-th ef-td-num">61 - 90 días</th>
					<th class="ef-th ef-td-num">91+ días</th>
				</tr>
			`);

			aging.forEach((row, idx) => {
				const detailId = `aging-detail-${idx}`;
				$tbody.append(`
					<tr class="ef-aging-summary-row" data-target="#${detailId}" style="cursor: pointer; background-color: var(--ef-card);">
						<td class="ef-td" style="text-align: center;">
							<span class="ef-aging-toggle-icon" style="display: inline-block; transition: transform 0.2s; font-size: 10px;">▶</span>
						</td>
						<td class="ef-td" style="font-weight:700;">${_esc(row.customer_name)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; font-weight:700; color:var(--ef-danger);">${_fmtCurrency(row.total_outstanding, _FX_BASE)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace;">${_fmtCurrency(row.range_0_30, _FX_BASE)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace;">${_fmtCurrency(row.range_31_60, _FX_BASE)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace;">${_fmtCurrency(row.range_61_90, _FX_BASE)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; color:var(--ef-danger);">${_fmtCurrency(row.range_91_plus, _FX_BASE)}</td>
					</tr>
					<tr id="${detailId}" class="ef-aging-detail-row" style="display: none; background-color: #f8fafc;">
						<td colspan="7" style="padding: 12px 12px 16px 40px; border-top: none;">
							<div style="border-left: 3px solid var(--ef-primary); padding-left: 15px;">
								<h5 style="margin: 0 0 10px 0; font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; color: var(--ef-text-muted);">Detalle de Facturas Vencidas</h5>
								<table style="width: 100%; border-collapse: collapse; font-size: 12px; background: white; border: 1px solid var(--ef-border); border-radius: 6px; overflow: hidden; box-shadow: var(--ef-shadow);">
									<thead>
										<tr style="background: #f1f5f9; border-bottom: 1px solid var(--ef-border);">
											<th style="padding: 8px 12px; text-align: left; font-weight: 700; font-size: 11px; border: none;">Factura</th>
											<th style="padding: 8px 12px; text-align: left; font-weight: 700; font-size: 11px; border: none;">Serie - No</th>
											<th style="padding: 8px 12px; text-align: left; font-weight: 700; font-size: 11px; border: none;">Fecha Contabilización</th>
											<th style="padding: 8px 12px; text-align: left; font-weight: 700; font-size: 11px; border: none;">Fecha Vencimiento</th>
											<th style="padding: 8px 12px; text-align: right; font-weight: 700; font-size: 11px; border: none;">Días Mora</th>
											<th style="padding: 8px 12px; text-align: right; font-weight: 700; font-size: 11px; border: none;">Original</th>
											<th style="padding: 8px 12px; text-align: right; font-weight: 700; font-size: 11px; border: none;">Saldo Pendiente</th>
											<th style="padding: 8px 12px; padding-left: 15px; border: none; padding-left: 15px;">Rango</th>
										</tr>
									</thead>
									<tbody>
										${(row.invoices || []).map(inv => `
											<tr style="border-bottom: 1px solid #f1f5f9;">
												<td style="padding: 8px 12px; border: none;"><a class="ef-inv-load-link" title="Clic: abrir aquí · Ctrl+clic: abrir en pestaña nueva" href="/app/facex?invoice=${encodeURIComponent(inv.name)}" data-name="${inv.name}" style="color:var(--ef-primary); font-weight:700; text-decoration:underline; cursor:pointer;">${inv.name}</a>${_peekBtn(inv.name)}</td>
												<td style="padding: 8px 12px; font-weight: 600; border: none;">${inv.serie_no || "—"}</td>
												<td style="padding: 8px 12px; border: none;">${inv.posting_date}</td>
												<td style="padding: 8px 12px; border: none;">${inv.due_date || "—"}</td>
												<td style="padding: 8px 12px; text-align: right; font-weight: 700; color: ${inv.days_due > 0 ? "var(--ef-danger)" : "var(--ef-text-muted)"}; border: none;">${inv.days_due}</td>
												<td style="padding: 8px 12px; text-align: right; font-family: monospace; border: none;">${_fmtCurrency(inv.grand_total, _FX_BASE)}</td>
												<td style="padding: 8px 12px; text-align: right; font-family: monospace; font-weight: 700; color: var(--ef-danger); border: none;">${_fmtCurrency(inv.outstanding_amount, _FX_BASE)}${_fxOrig(inv, "outstanding_moneda")}</td>
												<td style="padding: 8px 12px; padding-left: 15px; border: none;">
													<span class="ef-badge" style="background-color: ${inv.days_due <= 30 ? "#e0f2fe" : inv.days_due <= 60 ? "#fef3c7" : "#fee2e2"}; color: ${inv.days_due <= 30 ? "#0369a1" : inv.days_due <= 60 ? "#b45309" : "#b91c1c"}; font-weight: 700; padding: 2px 6px; border-radius: 4px;">${inv.bucket}</span>
												</td>
											</tr>
										`).join("")}
									</tbody>
								</table>
							</div>
						</td>
					</tr>
				`);
			});

			$tbody.off("click", ".ef-aging-summary-row").on("click", ".ef-aging-summary-row", (e) => {
				const targetSelector = $(e.currentTarget).data("target");
				const $detailRow = $tbody.find(targetSelector);
				const $icon = $(e.currentTarget).find(".ef-aging-toggle-icon");
				
				if ($detailRow.is(":visible")) {
					$detailRow.hide();
					$icon.css("transform", "rotate(0deg)");
				} else {
					$detailRow.show();
					$icon.css("transform", "rotate(90deg)");
				}
			});

		} else if (report_id === "quotations_report") {
			const invoices = data.invoices || [];
			const sum = data.summary || {};

			$kpis.append(`
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-warning); cursor: default;">
					<div class="ef-stat-label">Total Cotizado (Pre-Facturas)</div>
					<div class="ef-stat-value" style="color: var(--ef-warning); font-family:monospace;">${_fmtCurrency(sum.total_amount, _FX_BASE)}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-text-muted); cursor: default;">
					<div class="ef-stat-label">Cotizaciones Abiertas</div>
					<div class="ef-stat-value" style="color: var(--ef-text-muted);">${sum.count} cotizaciones</div>
				</div>
			`);

			if (invoices.length === 0) {
				$empty.show();
				return;
			}

			$thead.append(`
				<tr>
					<th class="ef-th">Borrador ID</th>
					<th class="ef-th">Fecha Creación</th>
					<th class="ef-th">Cliente</th>
					<th class="ef-th ef-td-num">Monto Cotizado</th>
					<th class="ef-th">Estado FEL</th>
					<th class="ef-th">Acción</th>
				</tr>
			`);

			invoices.forEach(inv => {
				$tbody.append(`
					<tr>
						<td class="ef-td"><a class="ef-inv-load-link" title="Clic: abrir aquí · Ctrl+clic: abrir en pestaña nueva" href="/app/facex?invoice=${encodeURIComponent(inv.name)}" data-name="${inv.name}" style="color:var(--ef-primary); font-weight:700; text-decoration:underline; cursor:pointer;">${inv.name}</a>${_peekBtn(inv.name)}</td>
						<td class="ef-td">${inv.posting_date}</td>
						<td class="ef-td">${_esc(inv.customer_name || inv.customer)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; font-weight:700;">${_fmtCurrency(inv.grand_total, _FX_BASE)}${_fxOrig(inv)}</td>
						<td class="ef-td"><span class="ef-badge ef-badge-draft">${inv.bfel_status}</span></td>
						<td class="ef-td">
							<button class="ef-btn ef-btn-sm ef-btn-secondary ef-rep-print-quot" data-name="${inv.name}" data-company="${inv.company || ""}" style="padding:2px 8px; font-size:10px;">Imprimir F4</button>
							${facex_multi.wa.can((this.defaults || {}).wa, "cotizacion") ? `<button class="ef-btn ef-btn-sm ef-btn-wa ef-rep-wa" data-name="${inv.name}" data-tipo="cotizacion" title="Enviar la cotización por WhatsApp" style="padding:2px 8px; font-size:10px;">${facex_multi.wa.ICON}</button>` : ""}
						</td>
					</tr>
				`);
			});

			$tbody.off("click", ".ef-rep-wa").on("click", ".ef-rep-wa", (e) => {
				facex_multi.wa.open($(e.currentTarget).data("name"), $(e.currentTarget).data("tipo"));
			});
			$tbody.off("click", ".ef-rep-print-quot").on("click", ".ef-rep-print-quot", (e) => {
				const name = $(e.currentTarget).data("name");
				// Usar SIEMPRE la compañía real de la factura de la fila, no la compañía
				// activa de sesión/editor: el reporte puede listar facturas de varias
				// compañías a la vez (filtro "Todas"), y mezclar formatos entre
				// compañías imprimiría membretes/datos fiscales equivocados.
				const company = $(e.currentTarget).data("company");
				frappe.call({
					method: "facex_multi.api.invoice.get_print_formats",
					args: { company: company || this.doc.company || this.defaults.company || "" },
					callback: (r) => {
						const formats = r.message || [];
						const defaultFormat = formats.find(f => f.toUpperCase().includes("COTI")) || "Cotización FacEx";
						const url = `/printview?doctype=Sales+Invoice&name=${encodeURIComponent(name)}&format=${encodeURIComponent(defaultFormat)}`;
						window.open(url, "_blank");
					}
				});
			});

		} else if (report_id === "payments_report") {
			const payments = data.payments || [];
			const sum = data.summary || {};

			$kpis.append(`
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-success); cursor: default;">
					<div class="ef-stat-label">Total Recibido (Abonos)</div>
					<div class="ef-stat-value" style="color: var(--ef-success); font-family:monospace;">${_fmtCurrency(sum.total_received, _FX_BASE)}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-text-muted); cursor: default;">
					<div class="ef-stat-label">Transacciones Realizadas</div>
					<div class="ef-stat-value" style="color: var(--ef-text-muted);">${sum.count} abonos</div>
				</div>
			`);

			if (payments.length === 0) {
				$empty.show();
				return;
			}

			$thead.append(`
				<tr>
					<th class="ef-th">Fecha Pago</th>
					<th class="ef-th">Factura Origen</th>
					<th class="ef-th">Cliente</th>
					<th class="ef-th">Método Pago</th>
					<th class="ef-th">Referencia</th>
					<th class="ef-th ef-td-num">Monto Abono</th>
					<th class="ef-th" style="width:110px; text-align:center;">Acciones</th>
				</tr>
			`);

			payments.forEach(pay => {
				$tbody.append(`
					<tr>
						<td class="ef-td">${pay.payment_date}</td>
						<td class="ef-td"><a class="ef-inv-load-link" title="Clic: abrir aquí · Ctrl+clic: abrir en pestaña nueva" href="/app/facex?invoice=${encodeURIComponent(pay.invoice)}" data-name="${pay.invoice}" style="color:var(--ef-primary); font-weight:700; text-decoration:underline; cursor:pointer;">${pay.invoice}</a>${_peekBtn(pay.invoice)}</td>
						<td class="ef-td">${_esc(pay.customer_name || pay.customer)}</td>
						<td class="ef-td" style="font-weight:600;">${pay.payment_method}</td>
						<td class="ef-td" style="font-family:monospace; font-size:11px;">${_esc(pay.reference || '—')}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; font-weight:700; color:var(--ef-success);">${_fmtCurrency(pay.amount, _FX_BASE)}${_fxOrig({ currency: pay.moneda_pago, m: pay.monto_recibido }, "m")}</td>
						<td class="ef-td" style="text-align:center;">
							<button class="ef-btn ef-btn-sm ef-btn-secondary ef-rep-print-receipt" data-name="${pay.invoice}" data-company="${pay.company || ""}" style="padding:2px 8px; font-size:10px; font-weight:600;">Imprimir Recibo</button>
							${facex_multi.wa.can((this.defaults || {}).wa, "pago") ? `<button class="ef-btn ef-btn-sm ef-btn-wa ef-rep-wa" data-name="${pay.invoice}" data-tipo="pago" title="Enviar el recibo de pago por WhatsApp" style="padding:2px 8px; font-size:10px;">${facex_multi.wa.ICON}</button>` : ""}
						</td>
					</tr>
				`);
			});

			$tbody.off("click", ".ef-rep-wa").on("click", ".ef-rep-wa", (e) => {
				facex_multi.wa.open($(e.currentTarget).data("name"), $(e.currentTarget).data("tipo"));
			});
			$tbody.off("click", ".ef-rep-print-receipt").on("click", ".ef-rep-print-receipt", (e) => {
				const name = $(e.currentTarget).data("name");
				const company = $(e.currentTarget).data("company");
				this._print_payment_receipt(name, company);
			});

		} else if (report_id === "uncertified_invoices") {
			const invoices = data.invoices || [];
			const sum = data.summary || {};

			$kpis.append(`
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-danger); cursor: default;">
					<div class="ef-stat-label">Total en Retención FEL</div>
					<div class="ef-stat-value" style="color: var(--ef-danger); font-family:monospace;">${_fmtCurrency(sum.total_amount, _FX_BASE)}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-warning); cursor: default;">
					<div class="ef-stat-label">Facturas Pendientes de Firma</div>
					<div class="ef-stat-value" style="color: var(--ef-warning);">${sum.count} documentos</div>
				</div>
			`);

			if (invoices.length === 0) {
				$empty.show();
				return;
			}

			$thead.append(`
				<tr>
					<th class="ef-th">Factura</th>
					<th class="ef-th">Fecha Emisión</th>
					<th class="ef-th">Cliente</th>
					<th class="ef-th ef-td-num">Monto Total</th>
					<th class="ef-th">Registro de Error FEL</th>
				</tr>
			`);

			invoices.forEach(inv => {
				const errorSnippet = inv.bfel_error_log 
					? `<div style="background:#fff2f4; color:#d9383a; font-size:11px; padding:6px 10px; border-radius:6px; border:1px solid #ffe3e6; max-width:400px; white-space:pre-wrap; word-break:break-all; font-family:monospace;">${_esc(inv.bfel_error_log)}</div>`
					: `<span style="color:#94a3b8; font-style:italic;">Sin registro de error detallado</span>`;

				$tbody.append(`
					<tr>
						<td class="ef-td"><a class="ef-inv-load-link" title="Clic: abrir aquí · Ctrl+clic: abrir en pestaña nueva" href="/app/facex?invoice=${encodeURIComponent(inv.name)}" data-name="${inv.name}" style="color:var(--ef-primary); font-weight:700; text-decoration:underline; cursor:pointer;">${inv.name}</a>${_peekBtn(inv.name)}</td>
						<td class="ef-td">${inv.posting_date}</td>
						<td class="ef-td">${_esc(inv.customer_name || inv.customer)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; font-weight:700;">${_fmtCurrency(inv.grand_total, _FX_BASE)}${_fxOrig(inv)}</td>
						<td class="ef-td">${errorSnippet}</td>
					</tr>
				`);
			});

		} else if (report_id === "sales_growth_analysis") {
			const chart_data = data.chart_data || [];
			const sum = data.summary || {};

			const growth_color = sum.overall_growth >= 0 ? "var(--ef-success)" : "var(--ef-danger)";
			const growth_prefix = sum.overall_growth >= 0 ? "+" : "";

			$kpis.append(`
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-primary); cursor: default;">
					<div class="ef-stat-label">Ventas Mes Seleccionado (${data.month_name} ${data.year})</div>
					<div class="ef-stat-value" style="font-family:monospace;">${_fmtCurrency(sum.total_current, _FX_BASE)}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid #153375; cursor: default;">
					<div class="ef-stat-label">Ventas Mes Anterior (${data.prev_month_name} ${data.prev_year})</div>
					<div class="ef-stat-value" style="color: #153375; font-family:monospace;">${_fmtCurrency(sum.total_previous, _FX_BASE)}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid ${growth_color}; cursor: default;">
					<div class="ef-stat-label">Crecimiento Consolidado</div>
					<div class="ef-stat-value" style="color: ${growth_color}; font-family:monospace;">${growth_prefix}${sum.overall_growth}%</div>
				</div>
			`);

			this._render_svg_growth_chart(chart_data, data.year, data.prev_year, data.month_name, data.prev_month_name);

			if (chart_data.length === 0) {
				$empty.show();
				return;
			}

			$thead.append(`
				<tr>
					<th class="ef-th">Día</th>
					<th class="ef-th ef-td-num">Mes Anterior (${data.prev_month_name} ${data.prev_year})</th>
					<th class="ef-th ef-td-num">Mes Seleccionado (${data.month_name} ${data.year})</th>
					<th class="ef-th ef-td-num">Variación Monetaria</th>
					<th class="ef-th ef-td-num">Crecimiento (%)</th>
				</tr>
			`);

			chart_data.forEach(row => {
				const diff = row.current_year - row.previous_year;
				const diff_color = diff >= 0 ? "var(--ef-success)" : "var(--ef-danger)";
				const diff_prefix = diff >= 0 ? "+" : "";
				const growth_prefix_row = row.growth >= 0 ? "+" : "";

				$tbody.append(`
					<tr>
						<td class="ef-td" style="font-weight:700;">${row.month_name}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; color:var(--ef-text-muted);">${_fmtCurrency(row.previous_year, _FX_BASE)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; font-weight:700;">${_fmtCurrency(row.current_year, _FX_BASE)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; color:${diff_color}; font-weight:600;">${diff_prefix}${_fmtCurrency(diff, _FX_BASE)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; color:${diff_color}; font-weight:700;">${growth_prefix_row}${row.growth}%</td>
					</tr>
				`);
			});

		} else if (report_id === "utility_analysis") {
			const rows = data.rows || [];
			const sum = data.summary || {};
			const cur = sum.currency || "GTQ";
			const basisLabels = {
				estandar: "Costo Estándar", ponderado: "Promedio Ponderado", ultima_compra: "Último Precio de Compra"
			};
			const utilProm = sum.util_pct_promedio || 0;
			const utilPromColor = utilProm >= 0 ? "var(--ef-success)" : "var(--ef-danger)";

			this.$body.find("#ef-report-desc").html(
				`Sólo productos <b>de venta e inventariables</b>. `
				+ `Costo: <b>${basisLabels[sum.cost_basis] || ""}</b> · Lista: <b>${_esc(sum.price_list || "")}</b>`
				+ (sum.iva_inclusive ? ` (guarda precio c/IVA)` : ``)
				+ (sum.solo_con_precio ? ` · <b>solo ítems con precio asignado</b>` : ` · incluye ítems sin precio`)
			);

			$kpis.append(`
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-primary); cursor: default;">
					<div class="ef-stat-label">Productos Analizados</div>
					<div class="ef-stat-value">${sum.count || 0} ítems</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid ${utilPromColor}; cursor: default;">
					<div class="ef-stat-label">Utilidad % Promedio (${basisLabels[sum.cost_basis] || ""})</div>
					<div class="ef-stat-value" style="color:${utilPromColor}; font-family:monospace;">${_fmt(utilProm)}%</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-danger); cursor: default;">
					<div class="ef-stat-label">Con Utilidad Negativa</div>
					<div class="ef-stat-value" style="color: var(--ef-danger);">${sum.con_utilidad_negativa || 0} ítems</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-text-muted); cursor: default;">
					<div class="ef-stat-label">Lista de Precios · IVA</div>
					<div class="ef-stat-value" style="font-size:13px;">${_esc(sum.price_list || "")} · ${_fmt(sum.iva_rate || 0)}%${sum.iva_inclusive ? " (incl.)" : ""}</div>
				</div>
			`);

			if (rows.length === 0) {
				$empty.show();
				return;
			}

			// tabla ancha → habilitar scroll horizontal dentro de #ef-report-table-wrapper
			this.$body.find("#ef-report-table").css("min-width", "1080px");

			$thead.append(`
				<tr>
					<th class="ef-th" style="min-width:120px;">Código</th>
					<th class="ef-th" style="min-width:200px;">Nombre</th>
					<th class="ef-th" style="min-width:130px;">Grupo</th>
					<th class="ef-th ef-td-num" style="min-width:110px;">Precio Neto</th>
					<th class="ef-th ef-td-num" style="min-width:110px;">Precio c/IVA</th>
					<th class="ef-th ef-td-num" style="min-width:150px;">Costo (${basisLabels[sum.cost_basis] || "base"})</th>
					<th class="ef-th ef-td-num" style="min-width:110px;">Utilidad Q</th>
					<th class="ef-th ef-td-num" style="min-width:100px;">Utilidad %</th>
				</tr>
			`);

			rows.forEach(r => {
				const negativo = r.precio_neto > 0 && r.utilidad_q < 0;
				const sinCosto = !(r.costo > 0);
				const utilColor = negativo ? "var(--ef-danger)" : "var(--ef-success)";
				$tbody.append(`
					<tr${negativo ? ' style="background:#fff5f5;"' : ''}>
						<td class="ef-td" style="font-weight:600;">${_esc(r.item_code)}</td>
						<td class="ef-td">${_esc(r.item_name)}</td>
						<td class="ef-td">${_esc(r.item_group)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace;">${_fmtCurrency(r.precio_neto, cur)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; color:var(--ef-text-muted);">${_fmtCurrency(r.precio_con_iva, cur)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace;">${sinCosto ? '<span style="color:var(--ef-warning);">sin costo</span>' : _fmtCurrency(r.costo, cur)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; font-weight:700; color:${utilColor};">${sinCosto ? "—" : _fmtCurrency(r.utilidad_q, cur)}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace; font-weight:700; color:${utilColor};">${sinCosto ? "—" : _fmt(r.utilidad_pct) + "%"}</td>
					</tr>
				`);
			});

		} else if (report_id === "system_audit") {
			const rows = data.rows || [];
			const sum = data.summary || {};

			$kpis.append(`
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-primary); cursor: default;">
					<div class="ef-stat-label">Usuarios con Operaciones</div>
					<div class="ef-stat-value">${sum.user_count || 0}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-success); cursor: default;">
					<div class="ef-stat-label">Total Operaciones</div>
					<div class="ef-stat-value" style="color: var(--ef-success);">${sum.total_operaciones || 0}</div>
				</div>
				<div class="ef-stat-card" style="border-left: 4px solid var(--ef-info); cursor: default;">
					<div class="ef-stat-label">Monto Consolidado</div>
					<div class="ef-stat-value" style="color: var(--ef-info); font-family:monospace;">${_fmtCurrency(sum.total_monto, _FX_BASE)}</div>
				</div>
			`);

			if (rows.length === 0) {
				$empty.show();
				return;
			}

			this.$body.find("#ef-report-table").css("min-width", "1280px");

			$thead.append(`
				<tr>
					<th class="ef-th">Usuario</th>
					<th class="ef-th ef-td-num">Cotizaciones (cant.)</th>
					<th class="ef-th ef-td-num">Cotizaciones (monto)</th>
					<th class="ef-th ef-td-num">Facturas No Enviar (cant.)</th>
					<th class="ef-th ef-td-num">Facturas No Enviar (monto)</th>
					<th class="ef-th ef-td-num">Facturas Enviar (cant.)</th>
					<th class="ef-th ef-td-num">Facturas Enviar (monto)</th>
					<th class="ef-th ef-td-num">Pagos Aplicados (cant.)</th>
					<th class="ef-th ef-td-num">Pagos Aplicados (monto)</th>
					<th class="ef-th ef-td-num">Guías Pend. Liquidar (cant.)</th>
					<th class="ef-th ef-td-num">Guías Pend. Liquidar (monto)</th>
					<th class="ef-th ef-td-num">Total Operaciones</th>
				</tr>
			`);

			rows.forEach(r => {
				$tbody.append(`
					<tr>
						<td class="ef-td" style="font-weight:600;">${_esc(r.usuario_nombre || r.usuario)}</td>
						<td class="ef-td ef-td-num">${r.cotizaciones_count || 0}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace;">${_fmtCurrency(r.cotizaciones_monto, _FX_BASE)}</td>
						<td class="ef-td ef-td-num">${r.facturas_no_enviar_count || 0}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace;">${_fmtCurrency(r.facturas_no_enviar_monto, _FX_BASE)}</td>
						<td class="ef-td ef-td-num">${r.facturas_enviar_count || 0}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace;">${_fmtCurrency(r.facturas_enviar_monto, _FX_BASE)}</td>
						<td class="ef-td ef-td-num">${r.pagos_count || 0}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace;">${_fmtCurrency(r.pagos_monto, _FX_BASE)}</td>
						<td class="ef-td ef-td-num">${r.guias_pendientes_count || 0}</td>
						<td class="ef-td ef-td-num" style="font-family:monospace;">${_fmtCurrency(r.guias_pendientes_monto, _FX_BASE)}</td>
						<td class="ef-td ef-td-num" style="font-weight:700;">${r.total_operaciones || 0}</td>
					</tr>
				`);
			});

		} else if (report_id === "sales_by_seller") {
			this._render_sales_by_seller(data, $kpis, $thead, $tbody, $empty);
		} else if (report_id === "inventory_trace") {
			this._render_inventory_trace(data, $kpis, $thead, $tbody, $empty);
		} else if (report_id === "inventory_flow" || report_id === "inventory_new") {
			this._render_inventory_flow(data, $kpis, $thead, $tbody, $empty, report_id);
		}

		$tbody.off("click", ".ef-inv-load-link").on("click", ".ef-inv-load-link", (e) => {
			// Son anclas reales: Ctrl/⌘+clic y clic central deben abrir la
			// factura en otra pestaña, sin sacar al usuario de este reporte.
			if (e.ctrlKey || e.metaKey || e.shiftKey || e.which === 2) return;
			e.preventDefault();
			const inv_name = $(e.currentTarget).data("name");
			this._switch_view("billing");
			this._load_invoice_with_dirty_check(inv_name);
		});
	}

	// ── Trazabilidad de Inventario (Reportes > Administración, Gerencia) ──
	// Solo lectura. Backend: api/trazabilidad.py (permiso reporte_trazabilidad).

	// Encabezado congelado con varias filas: cada fila se pega debajo de la anterior.
	_trz_freeze_header() {
		const $rows = this.$body.find("#ef-report-thead > tr");
		let top = 0;
		$rows.each((_, tr) => {
			$(tr).children("th").css("top", `${top}px`);
			top += tr.getBoundingClientRect().height || 0;
		});
	}

	// Conteos físicos guardados en el sitio (provisional hasta el reajuste en FacEx).
	_trz_load_conteos_guardados() {
		const $sel = this.$body.find("#ef-rep-conteo-guardado");
		const company = this.$body.find("#ef-rep-company").val() || this.doc.company || this.defaults.company || "";
		frappe.call({
			method: "facex_multi.api.trazabilidad.listar_conteos",
			args: { company },
			callback: (r) => {
				const list = r.message || [];
				this._trz_conteos = list;
				const cur = $sel.val();
				$sel.html('<option value="">— Ninguno —</option>' + list.map((c) =>
					`<option value="${_esc(c.id)}">${_esc(c.nombre)} (${c.codigos} códigos)</option>`).join(""));
				if (cur && list.some((c) => c.id === cur)) $sel.val(cur);
				this.$body.find(".ef-filter-conteo-guardado").toggle(list.length > 0);
			}
		});
		$sel.off("change").on("change", () => {
			const c = (this._trz_conteos || []).find((x) => x.id === $sel.val());
			if (!c) return;
			if (c.fecha) this.$body.find("#ef-rep-end-date").val(c.fecha);
			if (c.warehouse && this.rep_warehouse_ctrl && this._active_report === "inventory_trace") this.rep_warehouse_ctrl.set_value([c.warehouse]);
			frappe.show_alert({ message: `Conteo seleccionado: bodega ${_esc(c.warehouse)}, fecha ${_esc(c.fecha)}. ${_esc(c.nota)}`, indicator: "blue" }, 7);
		});
	}

	// Corte de operación (gerencia): lo anterior al inicio de operación se
	// resume como saldo inicial; el servidor ya ajustó la Fecha Inicio.
	_trz_corte_card(data) {
		if (!data || !data.corte_inventario) return "";
		const f = (d) => String(d || "").split("-").reverse().join("-");
		return `<div class="ef-stat-card" style="border-left: 4px solid #8a8f98; cursor: default;">
			<div class="ef-stat-label">Inicio de operación</div>
			<div class="ef-stat-value" style="font-family:monospace;">${_esc(f(data.corte_inventario))}</div>
			<div style="font-size:11px; color:var(--ef-text-muted); margin-top:4px; line-height:1.4;">Lo anterior se muestra como saldo inicial al ${_esc(f(data.saldo_inicial_al))}, sin documentos.</div>
		</div>`;
	}

	_render_inventory_flow(data, $kpis, $thead, $tbody, $empty, report_id = "inventory_flow") {
		const nuevo = report_id === "inventory_new";
		const rows = data.rows || [];
		const n = (v) => {
			const x = Math.round((parseFloat(v) || 0) * 1000) / 1000;
			if (Math.abs(x) < 1e-9) return '<span style="color:#c4cbd6;">·</span>';
			return x.toLocaleString("es-GT", { maximumFractionDigits: 3 });
		};
		const card = (accent, label, value, sub = "") => `
			<div class="ef-stat-card" style="border-left: 4px solid ${accent}; cursor: default;">
				<div class="ef-stat-label">${label}</div>
				<div class="ef-stat-value" style="font-family:monospace;">${value}</div>
				${sub ? `<div style="font-size:11px; color:var(--ef-text-muted); margin-top:4px; line-height:1.4;">${sub}</div>` : ""}
			</div>`;
		const descuadres = rows.filter((r) => Math.abs(r.cuadre || 0) > 1e-6).length;
		const codigos = new Set(rows.map((r) => r.item_code)).size;
		$kpis.append(this._trz_corte_card(data));
		if (nuevo) {
			const meses = ["", "ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
			const pm = (data.por_mes || []).map(([m, k]) => `${meses[parseInt(m.slice(5), 10)]} ${m.slice(2, 4)}: <b>${k}</b>`).join(" · ");
			$kpis.append(card("#1baf7a", "Códigos nuevos", `${data.codigos_nuevos || 0}`,
				`de ${data.codigos_total || 0} códigos con movimiento · nacidos desde ${_esc(data.start_date)}<br>${pm}`));
			const k = data.conteo;
			if (k) {
				const nn = (v) => (Math.round((parseFloat(v) || 0) * 1000) / 1000).toLocaleString("es-GT", { maximumFractionDigits: 3 });
				$kpis.append(
					card("#153375", "Conteo físico", `${k.contado || 0}`,
						`códigos nuevos contados en ${_esc(String(k.warehouse).replace(/ - [A-Z0-9 .]+$/, ""))} al ${_esc(k.fecha)} (${k.en_conteo_nuevos} de los ${k.en_conteo_total} del conteo)${k.no_reportado ? ` · ${k.no_reportado} con existencia sin diferencia reportada` : ""}${k.sin_conteo ? ` · ${k.sin_conteo} sin conteo` : ""}`)
					+ card("var(--ef-danger)", "Faltante (códigos nuevos)", nn(k.faltante), `${k.cod_faltante || 0} códigos · ${nn(Math.abs(k.faltante_piezas || 0))} piezas`)
					+ card("var(--ef-success)", "Sobrante (códigos nuevos)", nn(k.sobrante), `${k.cod_sobrante || 0} códigos · ${nn(k.sobrante_piezas || 0)} piezas`)
				);
			}
		}
		$kpis.append(
			card("var(--ef-primary)", nuevo ? "Códigos en el informe" : "Códigos", `${codigos}`, `${_esc(data.start_date)} al ${_esc(data.end_date)}`)
			+ (data.vista === "bodega" ? card("var(--ef-info)", "Filas código × bodega", `${rows.length}`) : "")
			+ card(descuadres ? "var(--ef-danger)" : "var(--ef-success)", "Cuadre del flujo",
				descuadres ? `${descuadres}` : "OK",
				descuadres ? "Filas donde entradas − salidas ≠ existencia." : "En todas las filas: saldo inicial + entradas − salidas = existencia.")
		);
		const owners = Object.entries(data.transit_owners || {});
		this.$body.find("#ef-report-chart-container").hide().empty();

		if (!rows.length) { $empty.show(); this._trz_flow_note(owners, data); return; }
		const $table = this.$body.find("#ef-report-table").addClass("ef-trz-grid");
		const code = (r) => r._tot ? `<td class="ef-td ef-trz-stick" style="white-space:nowrap;">Total</td>` : `<td class="ef-td ef-trz-stick" style="white-space:nowrap;"><button type="button" class="ef-trz-code" data-trz-item="${_esc(r.item_code)}" title="Ver ruta completa">${_esc(r.item_code)}</button><button type="button" class="ef-trz-excl" data-trz-excl="${_esc(r.item_code)}" title="No mostrar este código">✕</button></td>`;
		const desc = (r) => r._tot ? `<td class="ef-td ef-trz-desc">${r._codigos} código${r._codigos === 1 ? "" : "s"}${r._filas !== r._codigos ? ` · ${r._filas} filas` : ""} <span style="color:var(--ef-text-muted);">(${_esc(r.stock_uom)})</span></td>${nuevo ? '<td class="ef-td"></td>' : ""}` : `<td class="ef-td ef-trz-desc" title="${_esc(r.item_name)}">${_esc(r.item_name)} <span style="color:var(--ef-text-muted);">(${_esc(r.stock_uom)})</span></td>`
			+ (nuevo ? nacio(r) : "");
		const nacio = (r) => `<td class="ef-td" style="font-size:10.5px; line-height:1.35; min-width:150px;">${r.nacio_fecha ? `<b>${_esc(r.nacio_fecha)}</b> · ${
			r.nacio_doc ? _facex_doc_link(r.nacio_doctype, r.nacio_doc) : ""}<br><span style="color:var(--ef-text-muted);">${_esc(String(r.nacio_bodega || "").replace(/ - [A-Z0-9 .]+$/, ""))} · ${_esc(String(r.nacio_usuario || "").split("@")[0])}</span>` : "—"}</td>`;
		const kc = nuevo && data.conteo;
		const kLabel = kc ? `Conteo físico · ${_esc(String(kc.warehouse).replace(/ - [A-Z0-9 .]+$/, ""))} · ${_esc(kc.fecha)}` : "";
		const kTds = (r) => {
			if (!kc) return "";
			if (!r.k_estado) return `<td class="ef-td ef-td-num ef-trz-sep"></td><td class="ef-td ef-td-num"></td><td class="ef-td ef-td-num"></td><td class="ef-td ef-td-num"></td>`;
			const sg = (v) => {
				if (v === null || v === undefined) return "—";
				const x = parseFloat(v) || 0;
				if (Math.abs(x) < 1e-9) return "0";
				return `<span class="${x < 0 ? "ef-trz-neg" : "ef-trz-pos"}">${x > 0 ? "+" : ""}${n(x)}</span>`;
			};
			const cnt = r.k_estado === "contado" ? n(r.k_conteo)
				: r.k_estado === "no_reportado" ? `<span style="color:var(--ef-text-muted);" title="El conteo solo trae los códigos con diferencia: este no aparece, se asume igual al sistema.">= ${n(r.k_conteo)}</span>`
				: '<span style="color:var(--ef-text-muted);" title="No está en el conteo">—</span>';
			return `<td class="ef-td ef-td-num ef-trz-sep">${n(r.k_sistema)}</td><td class="ef-td ef-td-num">${cnt}</td><td class="ef-td ef-td-num">${sg(r.k_diferencia)}</td><td class="ef-td ef-td-num">${sg(r.k_piezas)}</td>`;
		};
		const kThs = `<th class="ef-th ef-td-num ef-trz-sep">Sistema<br>(kardex)</th><th class="ef-th ef-td-num">Conteo<br>físico</th><th class="ef-th ef-td-num">Dife-<br>rencia</th><th class="ef-th ef-td-num">Dif.<br>piezas</th>`;
		if (kc && data.vista !== "bodega") {
			const orden = (r) => (r.k_estado === "contado" ? 0 : r.k_estado ? 1 : 2);
			rows.sort((a, b) => orden(a) - orden(b) || (a.k_diferencia || 0) - (b.k_diferencia || 0) || String(a.item_code).localeCompare(b.item_code) || String(a.warehouse || "").localeCompare(b.warehouse || ""));
		}
		const nacioTh = (extra = "") => nuevo ? `<th class="ef-th${extra}"${extra.includes("group") ? ' rowspan="2" style="vertical-align:middle;"' : ""}>Nació<br><span style="font-weight:400; text-transform:none;">fecha · documento</span></th>` : "";
		// data-c: columna con documentos (tooltip al pasar el cursor).
		const num = (v, extra = "", campo = "") => `<td class="ef-td ef-td-num${extra}"${campo && Math.abs(parseFloat(v) || 0) > 1e-9 ? ` data-c="${campo}"` : ""}>${n(v)}</td>`;
		const cuadre = (r) => `<td class="ef-td ef-td-num ef-trz-sep">${Math.abs(r.cuadre || 0) > 1e-6 ? `<span class="ef-trz-neg">${n(r.cuadre)}</span>` : '<span class="ef-trz-pos">✓</span>'}</td>`;

		if (data.vista === "bodega") {
			$table.css("min-width", "1500px");
			$thead.append(`<tr>
				<th class="ef-th ef-trz-stick">Código</th><th class="ef-th ef-trz-desc">Descripción</th>${nacioTh()}
				<th class="ef-th">Etapa</th><th class="ef-th" style="min-width:150px;">Bodega</th>${kc ? kThs : ""}
				<th class="ef-th ef-td-num ef-trz-sep">Saldo<br>inicial</th><th class="ef-th ef-td-num">Alta /<br>ingreso</th>
				<th class="ef-th ef-td-num">Transf.<br>entrada</th><th class="ef-th ef-td-num">Transf.<br>salida</th>
				<th class="ef-th ef-td-num">Recibido</th><th class="ef-th ef-td-num">Retornado<br>sin recibir</th>
				<th class="ef-th ef-td-num">Enviado</th><th class="ef-th ef-td-num">Vendido</th>
				<th class="ef-th ef-td-num">Devol.<br>clientes</th><th class="ef-th ef-td-num">Salidas</th>
				<th class="ef-th ef-td-num">Reajustes<br>/ otros</th><th class="ef-th ef-td-num">Existencia</th>
				<th class="ef-th ef-td-num ef-trz-sep" title="Lo que estaba en su tránsito al inicio del período (enviado antes, recibido después). Ya forma parte del saldo inicial total.">Tránsito<br>al inicio</th><th class="ef-th ef-td-num">En tránsito<br>hacia ella</th><th class="ef-th ef-td-num">Alta directa<br>a su tránsito</th>
				<th class="ef-th ef-trz-sep" style="min-width:190px;">Recibido de</th><th class="ef-th" style="min-width:170px;">Enviado a</th>
				<th class="ef-th ef-td-num ef-trz-sep">Cuadre</th>
			</tr>`);
			const short = (w) => _esc(String(w).replace(/ - [A-Z0-9 .]+$/, ""));
			const list = (arr) => (arr || []).map(([w, q]) => `${short(w)}: <b>${n(q)}</b>`).join("<br>") || '<span style="color:#c4cbd6;">·</span>';
			const fila = (r) => `<tr data-item="${_esc(r.item_code)}" data-node="${_esc(r.warehouse)}">${code(r)}${desc(r)}
					<td class="ef-td"><span class="ef-trz-stage">${_esc(r.etapa)}</span></td>
					<td class="ef-td" style="font-size:11px;">${short(r.warehouse)}</td>${kTds(r)}
					${num(r.saldo_inicial, " ef-trz-sep")}${num(r.alta, "", "alta")}${num(r.transf_entrada, "", "transf_entrada")}${num(r.transf_salida, "", "transf_salida")}
					${num(r.recibido, "", "recibido")}${num(r.retornado, "", "retornado")}${num(r.enviado, "", "enviado")}${num(r.vendido, "", "vendido")}${num(r.devol_clientes, "", "devol_clientes")}
					${num(r.salidas, "", "salidas")}${num((r.reajustes || 0) + (r.otros || 0), "", "reajustes_otros")}
					<td class="ef-td ef-td-num" style="font-weight:700;">${n(r.existencia)}</td>
					${num(r.transito_ini, " ef-trz-sep")}${num(r.en_transito)}${num(r.alta_transito, "", "alta_transito")}
					<td class="ef-td ef-trz-sep" style="font-size:10.5px; line-height:1.35;">${list(r.recibido_de)}</td>
					<td class="ef-td" style="font-size:10.5px; line-height:1.35;">${list(r.enviado_a)}</td>
					${cuadre(r)}</tr>`;
			rows.forEach((r) => $tbody.append(fila(r)));
			this._trz_totales(rows, fila, $tbody);
		} else {
			$table.css("min-width", "2300px");
			const G = (label, span, sep = true) => `<th class="ef-th ef-trz-group${sep ? " ef-trz-sep" : ""}" colspan="${span}">${label}</th>`;
			$thead.append(`<tr>
				<th class="ef-th ef-trz-group ef-trz-stick" rowspan="2" style="vertical-align:middle;">Código</th>
				<th class="ef-th ef-trz-group ef-trz-desc" rowspan="2" style="vertical-align:middle;">Descripción</th>${nacioTh(" ef-trz-group")}
				${kc ? G(kLabel, 4) : ""}${G("Producción", 5)}${G("Bodega Central", 9)}${G("Tránsito", 3)}${G("Tiendas y rutas", 6)}${G("Segunda / otras", 2)}${G("Total del código", 9)}
			</tr><tr>${kc ? kThs : ""}
				<th class="ef-th ef-td-num ef-trz-sep">Alta</th><th class="ef-th ef-td-num">Transf.<br>entrada</th><th class="ef-th ef-td-num">Transf.<br>salida</th><th class="ef-th ef-td-num">Enviado<br>a BC</th><th class="ef-th ef-td-num">Exis-<br>tencia</th>
				<th class="ef-th ef-td-num ef-trz-sep">Recibido de<br>producción</th><th class="ef-th ef-td-num">Devolución<br>recibida</th><th class="ef-th ef-td-num">Otros<br>recibidos</th><th class="ef-th ef-td-num">Enviado a<br>tiendas/rutas</th><th class="ef-th ef-td-num">Otros<br>envíos</th><th class="ef-th ef-td-num">Vendido</th><th class="ef-th ef-td-num">Transf.<br>neta</th><th class="ef-th ef-td-num">Salidas</th><th class="ef-th ef-td-num">Exis-<br>tencia</th>
				<th class="ef-th ef-td-num ef-trz-sep">Alta<br>directa</th><th class="ef-th ef-td-num">Vendido<br>desde</th><th class="ef-th ef-td-num">Pendiente<br>de recibir</th>
				<th class="ef-th ef-td-num ef-trz-sep">Recibido</th><th class="ef-th ef-td-num">Devuelto<br>a BC</th><th class="ef-th ef-td-num">Vendido</th><th class="ef-th ef-td-num">Salidas</th><th class="ef-th ef-td-num">Transf.<br>neta</th><th class="ef-th ef-td-num">Exis-<br>tencia</th>
				<th class="ef-th ef-td-num ef-trz-sep">Segunda /<br>dañados</th><th class="ef-th ef-td-num">Otras<br>bodegas</th>
				<th class="ef-th ef-td-num ef-trz-sep">Saldo<br>inicial</th><th class="ef-th ef-td-num">Alta<br>total</th><th class="ef-th ef-td-num">Transf.<br>neta</th><th class="ef-th ef-td-num" title="Lo que entró por traslado menos lo que salió, en las bodegas filtradas. Sin filtro de bodega siempre es 0.">Traslados<br>netos</th><th class="ef-th ef-td-num">Vendido<br>neto</th><th class="ef-th ef-td-num">Salidas</th><th class="ef-th ef-td-num">Reajustes<br>/ otros</th><th class="ef-th ef-td-num">Existencia<br>total</th><th class="ef-th ef-td-num">Cuadre</th>
			</tr>`);
			const S = " ef-trz-sep";
			const fila = (r) => {
				const c = (k, extra = "") => num(r[k], extra, k);
				return `<tr data-item="${_esc(r.item_code)}">${code(r)}${desc(r)}${kTds(r)}
					${c("p_alta", S)}${c("p_transf_entrada")}${c("p_transf_salida")}${c("p_enviado")}${num(r.p_existencia)}
					${c("bc_recibido_produccion", S)}${c("bc_recibido_devolucion")}${c("bc_recibido_otro")}${c("bc_enviado_tiendas")}${c("bc_enviado_otro")}${c("bc_vendido")}${c("bc_transf")}${c("bc_salidas")}${num(r.bc_existencia)}
					${c("alta_transito", S)}${c("vendido_transito")}${num(r.transito)}
					${c("t_recibido", S)}${c("t_devuelto")}${c("t_vendido")}${c("t_salidas")}${c("t_transf")}${num(r.t_existencia)}
					${num(r.s_existencia, S)}${num(r.o_existencia)}
					${num(r.total_saldo_inicial, S)}${c("total_alta")}${c("total_transf")}${c("total_traslados")}${c("total_vendido")}${c("total_salidas")}${c("total_reajustes")}
					<td class="ef-td ef-td-num" style="font-weight:700;">${n(r.total_existencia)}</td>
					<td class="ef-td ef-td-num">${Math.abs(r.cuadre || 0) > 1e-6 ? `<span class="ef-trz-neg">${n(r.cuadre)}</span>` : '<span class="ef-trz-pos">✓</span>'}</td>
				</tr>`;
			};
			rows.forEach((r) => $tbody.append(fila(r)));
			this._trz_totales(rows, fila, $tbody);
		}
		this._trz_flow_note(owners, data);
		this._trz_freeze_header();
		this._trz_bind_cell_docs(report_id, data);
		this._trz_bind_excluir($tbody);
		$tbody.off("click", ".ef-trz-code").on("click", ".ef-trz-code", (e) => {
			e.preventDefault();
			this._show_trz_ruta($(e.currentTarget).data("trz-item"), { company: data.company, end_date: data.end_date, warehouse: "" });
		});
	}

	// Fila «Total» por unidad de inventario (no se suman docenas con unidades).
	// Usa la misma plantilla de la fila; sin documentos por celda.
	_trz_totales(rows, fila, $tbody) {
		this._trz_sumas(rows).forEach((t) => {
			const $tr = $(fila(t)).addClass("ef-trz-total").removeAttr("data-item").removeAttr("data-node");
			$tr.find("[data-c]").removeAttr("data-c");
			$tbody.append($tr);
		});
	}

	// Sumas por unidad de inventario: un objeto por unidad, con las mismas
	// claves numéricas de las filas (_tot, _codigos, _filas para la etiqueta).
	_trz_sumas(rows) {
		const grupos = new Map();
		rows.forEach((r) => {
			const u = r.stock_uom || "";
			if (!grupos.has(u)) grupos.set(u, { _tot: true, item_code: "", warehouse: "", etapa: "", stock_uom: u, _codigos: new Set(), _filas: 0 });
			const t = grupos.get(u);
			t._codigos.add(r.item_code);
			t._filas += 1;
			Object.entries(r).forEach(([k, v]) => {
				if (typeof v === "number" && !k.startsWith("_")) t[k] = (t[k] || 0) + v;
			});
			if (r.k_estado) t.k_estado = "contado";
		});
		return [...grupos.values()].map((t) => Object.assign(t, { _codigos: t._codigos.size }));
	}

	// Filas «Total» para los CSV: mismas columnas, etiqueta en Código/Descripción.
	_trz_sumas_csv(rows) {
		return this._trz_sumas(rows).map((t) => Object.assign({}, t, {
			item_code: `TOTAL (${t.stock_uom})`, k_estado: "",
			item_name: `${t._codigos} código${t._codigos === 1 ? "" : "s"}${t._filas !== t._codigos ? ` · ${t._filas} filas` : ""}`,
		}));
	}

	_trz_flow_note(owners, data) {
		const $chart = this.$body.find("#ef-report-chart-container");
		const own = owners.map(([t, o]) => `${_esc(t.replace(/ - [A-Z0-9 .]+$/, ""))} → ${_esc(o.replace(/ - [A-Z0-9 .]+$/, ""))}`).join(" · ");
		const kn = data.conteo ? `<b>Conteo físico</b> (${_esc(data.conteo.nombre)}): «Sistema (kardex)» es la existencia de ${_esc(data.conteo.warehouse)} al cierre del ${_esc(data.conteo.fecha)}, aunque la Fecha Fin del informe sea otra. ${data.conteo.solo_diferencias ? "Ese conteo solo trae los códigos con diferencia: los que no aparecen y tienen existencia se muestran «= sistema» (sin diferencia reportada). " : ""}` : "";
		const nuevoNota = data.por_mes ? `<b>Código nuevo</b>: su primer movimiento de inventario en la compañía es desde ${_esc(data.start_date)}; antes no existía, por eso todo arranca en saldo cero y el recorrido es completo. ` : "";
		$chart.html(`<details class="ef-trz-cuadres-wrap">
			<summary><span class="ef-trz-cuadres-title">Cómo se lee este informe</span><span class="ef-trz-cuadres-hint">clic para desplegar</span></summary>
			<div class="ef-trz-cuadre-sum" style="margin-top:8px; font-size:12px; line-height:1.6;">
				${nuevoNota}${kn}Cada traslado se cuenta entre bodegas reales; los tránsitos se asignan a la bodega que los recibe (${own || "sin tránsitos"}).
				<b>Enviado</b> se cuenta al despachar; <b>Recibido</b> cuando el destino confirma la recepción; lo que queda entre ambos es <b>Pendiente de recibir</b>. En la vista por bodega, el cuadre de cada fila es solo la bodega real; lo que estaba en su tránsito al inicio va en <b>Tránsito al inicio</b> (saldo inicial total = saldo inicial + tránsito al inicio) y lo que queda al final en <b>En tránsito hacia ella</b>.
				<b>Retornado sin recibir</b> es lo que el destino devolvió desde el tránsito sin aceptarlo.
				Las transformaciones son los documentos de Transformación y las salidas/ingresos cuyo comentario dice convertir, transformar o sueltas.
				<b>Cuadre ✓</b>: saldo inicial + alta + transformación + traslados netos − vendido − salidas ± reajustes = existencia. Con filtro de bodegas, <b>Traslados netos</b> es lo que entró a esas bodegas por traslado menos lo que salió; sin filtro siempre es 0. Las cantidades están en la unidad de inventario de cada código (docenas o unidades); no sume códigos de unidades distintas.
				Las ventas son cantidades, sin número de factura, así que el corte de operación no las recorta.
			</div></details>`).show();
	}

	_trz_flow_csv(data) {
		const q = (v) => `"${String(v === null || v === undefined ? "" : v).replace(/"/g, '""')}"`;
		const num = (v) => (v === null || v === undefined) ? "" : String(Math.round(v * 1000) / 1000);
		const L = [[`${data.por_mes ? "Códigos Nuevos" : "Trazabilidad General"} (${data.vista === "bodega" ? "por código y bodega" : "por código"})`, `${data.start_date} al ${data.end_date}`].map(q).join(";"),
			...(data.corte_inventario ? [q(`Inicio de operación ${data.corte_inventario}: lo anterior se resume como saldo inicial al ${data.saldo_inicial_al}.`)] : []), ""];
		let cols;
		if (data.vista === "bodega") {
			cols = [["item_code", "Código"], ["item_name", "Descripción"], ["stock_uom", "Unidad"], ["etapa", "Etapa"], ["warehouse", "Bodega"],
				["saldo_inicial", "Saldo inicial"], ["alta", "Alta / ingreso"], ["transf_entrada", "Transf. entrada"], ["transf_salida", "Transf. salida"],
				["recibido", "Recibido"], ["retornado", "Retornado sin recibir"], ["enviado", "Enviado"], ["vendido", "Vendido"],
				["devol_clientes", "Devol. clientes"], ["salidas", "Salidas"], ["reajustes", "Reajustes"], ["otros", "Otros"], ["existencia", "Existencia"],
				["transito_ini", "Tránsito al inicio"], ["en_transito", "En tránsito hacia ella"], ["alta_transito", "Alta directa a su tránsito"], ["recibido_de", "Recibido de"], ["enviado_a", "Enviado a"], ["cuadre", "Cuadre"]];
		} else {
			cols = [["item_code", "Código"], ["item_name", "Descripción"], ["stock_uom", "Unidad"],
				["p_alta", "Producción: alta"], ["p_transf_entrada", "Producción: transf. entrada"], ["p_transf_salida", "Producción: transf. salida"], ["p_enviado", "Producción: enviado a BC"], ["p_existencia", "Producción: existencia"],
				["bc_recibido_produccion", "BC: recibido de producción"], ["bc_recibido_devolucion", "BC: devolución recibida"], ["bc_recibido_otro", "BC: otros recibidos"], ["bc_enviado_tiendas", "BC: enviado a tiendas/rutas"], ["bc_enviado_otro", "BC: otros envíos"], ["bc_vendido", "BC: vendido"], ["bc_transf", "BC: transf. neta"], ["bc_salidas", "BC: salidas"], ["bc_existencia", "BC: existencia"],
				["alta_transito", "Tránsito: alta directa"], ["vendido_transito", "Tránsito: vendido desde"], ["transito", "Tránsito: pendiente de recibir"],
				["t_recibido", "Tiendas: recibido"], ["t_devuelto", "Tiendas: devuelto a BC"], ["t_vendido", "Tiendas: vendido"], ["t_salidas", "Tiendas: salidas"], ["t_transf", "Tiendas: transf. neta"], ["t_existencia", "Tiendas: existencia"],
				["s_existencia", "Segunda/dañados: existencia"], ["o_existencia", "Otras bodegas: existencia"],
				["total_saldo_inicial", "Total: saldo inicial"], ["total_alta", "Total: alta"], ["total_transf", "Total: transf. neta"], ["total_traslados", "Total: traslados netos"], ["total_vendido", "Total: vendido neto"], ["total_salidas", "Total: salidas"], ["total_reajustes", "Total: reajustes/otros"], ["total_existencia", "Total: existencia"], ["cuadre", "Cuadre"]];
		}
		if (data.por_mes) {
			const extra = [["nacio_fecha", "Nació (fecha)"], ["nacio_doc", "Documento de nacimiento"], ["nacio_bodega", "Bodega de nacimiento"],
				["nacio_usuario", "Usuario"], ["item_creado", "Código creado el"]];
			if (data.conteo) {
				const w = data.conteo.warehouse, f = data.conteo.fecha;
				extra.push(["k_sistema", `Sistema kardex ${w} ${f}`], ["k_conteo", "Conteo físico"], ["k_diferencia", "Diferencia"],
					["k_piezas", "Diferencia piezas"], ["k_estado", "Estado del conteo"]);
			}
			cols.splice(3, 0, ...extra);
		}
		L.push(cols.map((c) => q(c[1])).join(";"));
		(data.rows || []).forEach((r) => {
			L.push(cols.map(([k]) => {
				const v = r[k];
				if (Array.isArray(v)) return q(v.map(([w, x]) => `${w}: ${num(x)}`).join(" | "));
				return typeof v === "number" ? num(v) : q(v);
			}).join(";"));
		});
		this._trz_sumas_csv(data.rows || []).forEach((t) => {
			L.push(cols.map(([k]) => (typeof t[k] === "number" ? num(t[k]) : q(t[k]))).join(";"));
		});
		L.push("", q("Recomendaciones de control de inventario"));
		this._trz_recomendaciones().forEach((t, i) => L.push(q(`${i + 1}. ${t}`)));
		return "﻿" + L.join("\n");
	}

	// Documentos detrás de cada cantidad: al dejar el cursor ~0.4 s sobre una
	// celda marcada (data-c) se piden al servidor (api.trazabilidad.
	// get_documentos_celda, mismo cálculo que el informe) y se muestran en un
	// recuadro; clic lo deja fijo para poder abrir los documentos.
	_trz_cell_labels() {
		return {
			p_alta: "Producción · Alta", p_transf_entrada: "Producción · Transf. entrada", p_transf_salida: "Producción · Transf. salida",
			p_enviado: "Producción · Enviado a BC", bc_recibido_produccion: "Bodega Central · Recibido de producción",
			bc_recibido_devolucion: "Bodega Central · Devolución recibida", bc_recibido_otro: "Bodega Central · Otros recibidos",
			bc_enviado_tiendas: "Bodega Central · Enviado a tiendas/rutas", bc_enviado_otro: "Bodega Central · Otros envíos",
			bc_vendido: "Bodega Central · Vendido", bc_transf: "Bodega Central · Transf. neta", bc_salidas: "Bodega Central · Salidas",
			alta_transito: "Tránsito · Alta directa", vendido_transito: "Tránsito · Vendido desde tránsito",
			t_recibido: "Tiendas y rutas · Recibido", t_devuelto: "Tiendas y rutas · Devuelto a BC", t_vendido: "Tiendas y rutas · Vendido",
			t_salidas: "Tiendas y rutas · Salidas", t_transf: "Tiendas y rutas · Transf. neta",
			total_alta: "Total · Alta", total_transf: "Total · Transf. neta", total_traslados: "Total · Traslados netos",
			total_vendido: "Total · Vendido neto", total_salidas: "Total · Salidas", total_reajustes: "Total · Reajustes / otros",
			alta: "Alta / ingreso", transf_entrada: "Transf. entrada", transf_salida: "Transf. salida", recibido: "Recibido",
			retornado: "Retornado sin recibir", enviado: "Enviado", vendido: "Vendido", devol_clientes: "Devol. clientes",
			salidas: "Salidas", reajustes_otros: "Reajustes / otros", ingreso_directo: "Ingreso directo",
			ventas_entera: "Vendido entera", ventas_fraccion: "Vendido fracción", devoluciones: "Devoluciones",
		};
	}

	_trz_bind_cell_docs(report, data) {
		const $tbody = this.$body.find("#ef-report-tbody");
		const labels = this._trz_cell_labels();
		const cache = {};
		let timer = null, hideTimer = null, pinned = false, $cur = null;
		$("#ef-trz-pop").remove();
		const $pop = $('<div class="ef-trz-pop" id="ef-trz-pop" style="display:none;"></div>').appendTo(document.body);
		const short = (w) => _esc(String(w || "").replace(/ - [A-Z0-9 .]+(?= →|$)/g, ""));
		const qn = (v) => (Math.round((parseFloat(v) || 0) * 1000) / 1000).toLocaleString("es-GT", { maximumFractionDigits: 3 });

		const place = ($td) => {
			const r = $td[0].getBoundingClientRect();
			const w = $pop.outerWidth(), h = $pop.outerHeight();
			let left = Math.min(r.left, window.innerWidth - w - 12);
			let top = r.bottom + 6;
			if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
			$pop.css({ left: Math.max(8, left), top });
		};
		const hide = () => {
			pinned = false;
			$pop.hide();
			if ($cur) $cur.removeClass("ef-trz-cell-on");
			$cur = null;
		};
		const render = ($td, item, campo, res) => {
			const docs = res.docs || [];
			const rows = docs.map((d) => {
				const link = d.doc
					? _facex_doc_link(d.doctype, d.doc)
					: `<span style="color:var(--ef-text-muted);">${_esc(d.tipo)}</span>`;
				return `<tr>
					<td style="white-space:nowrap;">${_esc(d.fecha)}</td>
					<td>${link}<br><span style="color:var(--ef-text-muted);">${_esc(d.detalle || d.tipo)}${d.usuario ? ` · ${_esc(d.usuario.split("@")[0])}` : ""}</span></td>
					<td style="font-size:10.5px;">${short(d.warehouse)}</td>
					<td class="q">${qn(d.qty)}</td></tr>`;
			}).join("");
			$pop.html(`
				<div class="ef-trz-pop-head"><b>${_esc(item)}</b><span>${_esc(labels[campo] || campo)}</span>
					<button type="button" class="ef-trz-pop-x" title="Cerrar">✕</button></div>
				<div class="ef-trz-pop-body">${rows ? `<table>${rows}</table>` : '<div style="padding:10px;">Sin documentos.</div>'}</div>
				<div class="ef-trz-pop-foot">${res.count} documento(s) · total <b>${qn(res.total)}</b>${res.count > docs.length ? ` · se muestran ${docs.length}` : ""}
					${pinned ? "" : " · clic en la celda para fijar"}</div>`);
			$pop.show();
			place($td);
		};
		const load = ($td, pin) => {
			const $tr = $td.closest("tr");
			const item = $tr.data("item"), campo = $td.data("c"), node = $tr.data("node") || "";
			if (!item || !campo) return;
			if ($cur) $cur.removeClass("ef-trz-cell-on");
			$cur = $td.addClass("ef-trz-cell-on");
			pinned = !!pin;
			const key = `${item}|${campo}|${node}`;
			if (cache[key]) { render($td, item, campo, cache[key]); return; }
			$pop.html(`<div class="ef-trz-pop-head"><b>${_esc(item)}</b><span>${_esc(labels[campo] || campo)}</span></div><div style="padding:10px;">Buscando documentos…</div>`).show();
			place($td);
			frappe.call({
				method: "facex_multi.api.trazabilidad.get_documentos_celda",
				args: {
					report, item_code: item, campo, company: data.company, start_date: data.start_date, end_date: data.end_date,
					warehouse: report === "inventory_trace" ? [data.warehouse] : (this.rep_warehouse_ctrl ? this.rep_warehouse_ctrl.get_value() : []),
					vista: data.vista || "codigo", node,
				},
				callback: (r) => {
					if (!r.message) return;
					cache[key] = r.message;
					if ($cur && $cur[0] === $td[0]) render($td, item, campo, r.message);
				},
			});
		};

		$tbody.off(".trzdocs")
			.on("mouseenter.trzdocs", "td[data-c]", (e) => {
				if (pinned) return;
				clearTimeout(hideTimer); clearTimeout(timer);
				const $td = $(e.currentTarget);
				timer = setTimeout(() => load($td, false), 400);
			})
			.on("mouseleave.trzdocs", "td[data-c]", () => {
				clearTimeout(timer);
				if (!pinned) hideTimer = setTimeout(hide, 300);
			})
			.on("click.trzdocs", "td[data-c]", (e) => {
				clearTimeout(timer); clearTimeout(hideTimer);
				load($(e.currentTarget), true);
			});
		$pop.on("mouseenter", () => clearTimeout(hideTimer))
			.on("mouseleave", () => { if (!pinned) hideTimer = setTimeout(hide, 300); })
			.on("click", ".ef-trz-pop-x", hide);
		$(document).off("keydown.trzdocs").on("keydown.trzdocs", (e) => { if (e.key === "Escape") hide(); });
		this.$body.find("#ef-report-table-wrapper").off("scroll.trzdocs").on("scroll.trzdocs", () => { if (!pinned) hide(); else if ($cur) place($cur); });
	}

	_trz_recomendaciones() {
		return this.$body.find("#ef-report-trz-footer li").map((_, li) => li.textContent.replace(/\s+/g, " ").trim()).get();
	}

	_trz_bind_conteo() {
		const $file = this.$body.find("#ef-rep-conteo-file");
		const $label = this.$body.find("#ef-rep-conteo-label");
		const $clear = this.$body.find("#ef-rep-conteo-clear");
		const refresh = () => {
			const c = this._trz_conteo;
			$label.text(c ? `${c.name} · ${Object.keys(c.map).length} códigos` : "Sin conteo").attr("title", c ? c.name : "");
			$clear.toggle(!!c);
		};
		refresh();
		$file.off("change").on("change", (e) => {
			const f = e.target.files && e.target.files[0];
			e.target.value = "";
			if (!f) return;
			const reader = new FileReader();
			reader.onload = () => {
				const res = this._trz_parse_conteo(String(reader.result || ""));
				if (!res.ok) {
					frappe.msgprint({ title: __("Conteo físico"), message: res.error, indicator: "orange" });
					return;
				}
				this._trz_conteo = { name: f.name, map: res.map };
				refresh();
				frappe.show_alert({ message: `Conteo cargado: ${Object.keys(res.map).length} códigos (columna «${_esc(res.columna)}»)`, indicator: "green" }, 5);
			};
			reader.readAsText(f, "utf-8");
		});
		$clear.off("click").on("click", () => { this._trz_conteo = null; refresh(); });
	}

	// CSV con encabezado: una columna «Código» y otra con «conteo» en el nombre
	// (si no hay, la tercera columna numérica). Separador ; o , — celdas vacías = 0.
	_trz_parse_conteo(text) {
		text = text.replace(/^﻿/, "");
		const lines = text.split(/\r?\n/).filter((l) => l.trim());
		if (lines.length < 2) return { ok: false, error: "El archivo no tiene filas." };
		const sep = (lines[0].split(";").length >= lines[0].split(",").length) ? ";" : ",";
		const split = (l) => l.split(sep).map((x) => x.replace(/^"|"$/g, "").trim());
		const head = split(lines[0]).map((h) => h.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, ""));
		const iCode = head.findIndex((h) => h === "codigo" || h === "item_code" || h.startsWith("codigo"));
		let iQty = head.findIndex((h) => h.includes("conteo"));
		if (iCode < 0) return { ok: false, error: "No encontré la columna «Código» en el encabezado." };
		if (iQty < 0) iQty = head.findIndex((h) => h === "fisico" || h === "cantidad fisica");
		if (iQty < 0) return { ok: false, error: "No encontré una columna de conteo (su encabezado debe decir «conteo»)." };
		const map = {};
		for (let i = 1; i < lines.length; i++) {
			const c = split(lines[i]);
			const code = c[iCode];
			if (!code) continue;
			let v = (c[iQty] || "").replace(/\s/g, "");
			if (sep === ";") v = v.replace(",", ".");
			const n = v === "" ? 0 : parseFloat(v);
			if (isNaN(n)) return { ok: false, error: `Conteo no numérico en la fila ${i + 1} (${_esc(code)}).` };
			map[code] = (map[code] || 0) + n;
		}
		return { ok: true, map, columna: split(lines[0])[iQty] };
	}

	_render_inventory_trace(data, $kpis, $thead, $tbody, $empty) {
		const sum = data.summary || {};
		const rows = data.rows || [];
		const cuadres = data.cuadres || [];
		const n = (v) => {
			const x = Math.round((parseFloat(v) || 0) * 1000) / 1000;
			return x.toLocaleString("es-GT", { maximumFractionDigits: 3 });
		};
		const signed = (v) => {
			if (v === null || v === undefined) return "—";
			const x = parseFloat(v) || 0;
			if (Math.abs(x) < 1e-9) return "0";
			return `<span class="${x < 0 ? "ef-trz-neg" : "ef-trz-pos"}">${x > 0 ? "+" : ""}${n(x)}</span>`;
		};
		const card = (accent, label, value, sub = "") => `
			<div class="ef-stat-card" style="border-left: 4px solid ${accent}; cursor: default;">
				<div class="ef-stat-label">${label}</div>
				<div class="ef-stat-value" style="font-family:monospace;">${value}</div>
				${sub ? `<div style="font-size:11px; color:var(--ef-text-muted); margin-top:4px; line-height:1.4;">${sub}</div>` : ""}
			</div>`;

		const okAll = sum.cuadres_ok === sum.cuadres_total;
		$kpis.append(
			card(okAll ? "var(--ef-success)" : "var(--ef-warning)", "Cuadres del sistema",
				`${sum.cuadres_ok || 0} / ${sum.cuadres_total || 0}`,
				okAll ? "Todos los cuadres pasan." : "Revise los cuadres marcados abajo.")
			+ card("var(--ef-primary)", "Códigos analizados", `${sum.codigos || 0}`,
				`${_esc(data.warehouse)} · ${_esc(data.start_date)} al ${_esc(data.end_date)}`)
			+ card("var(--ef-info)", "Existencia según sistema", n(sum.saldo_sistema),
				`Recibido ${n(sum.recibido)} · vendido ${n((sum.ventas_entera || 0) + (sum.ventas_fraccion || 0))}`)
			+ this._trz_corte_card(data)
		);
		if (data.con_conteo) {
			$kpis.append(
				card("#153375", "Conteo físico", n(sum.conteo), `Diferencia neta ${signed(sum.diferencia)}`)
				+ card("var(--ef-danger)", "Faltante", n(sum.faltante),
					`${sum.codigos_faltante || 0} códigos · ${n(Math.abs(sum.faltante_piezas || 0))} piezas`)
				+ card("var(--ef-success)", "Sobrante", n(sum.sobrante),
					`${sum.codigos_sobrante || 0} códigos · ${n(sum.sobrante_piezas || 0)} piezas`)
			);
		}

		// --- Cuadres (contenedor de gráficas) ------------------------------
		const docLink = (d) => {
			const name = d.doctype === "Item"
				? `<button type="button" class="ef-trz-code" data-trz-item="${_esc(d.name)}">${_esc(d.name)}</button>`
				: d.stock_entry
					? _facex_doc_link("Stock Entry", d.stock_entry, d.name)
					: _facex_doc_link(d.doctype, d.name);
			const meta = [d.fecha, d.usuario].filter(Boolean).map(_esc).join(" · ");
			return `<li>${name}${meta ? ` <span style="color:var(--ef-text-muted);">(${meta})</span>` : ""}${d.detalle ? ` — ${_esc(d.detalle)}` : ""}</li>`;
		};
		const $chart = this.$body.find("#ef-report-chart-container");
		const notes = [];
		if (data.transits && data.transits.length) notes.push(`Tránsito asociado: ${data.transits.map(_esc).join(", ")}.`);
		if ((data.unknown_codes || []).length) notes.push(`<span class="ef-trz-neg">${data.unknown_codes.length} código(s) del conteo no existen:</span> ${data.unknown_codes.slice(0, 20).map(_esc).join(", ")}${data.unknown_codes.length > 20 ? "…" : ""}`);
		if (data.truncated) notes.push(`<span class="ef-trz-neg">Se muestran los primeros ${rows.length} códigos; filtre por grupo o código.</span>`);
		const nRev = cuadres.filter((c) => !c.ok).length;
		if (data.conteo_nombre) notes.unshift(`Conteo: <b>${_esc(data.conteo_nombre)}</b>${data.conteo_nota ? ` — ${_esc(data.conteo_nota)}` : ""}`);
		$chart.html(`
			<details class="ef-trz-cuadres-wrap">
			<summary>
				<span class="ef-trz-cuadres-title">¿El sistema es consistente? — Cuadres</span>
				<span class="ef-trz-badge" style="background:var(--ef-success);">${sum.cuadres_ok || 0} OK</span>
				${nRev ? `<span class="ef-trz-badge" style="background:var(--ef-warning);">${nRev} por revisar</span>` : ""}
				<span class="ef-trz-cuadres-hint">clic para desplegar</span>
			</summary>
			<div style="font-size:11px; color:var(--ef-text-muted); margin:8px 0 10px;">${notes.join(" ")}</div>
			<div class="ef-trz-cuadres">
				${cuadres.map((c) => `
					<div class="ef-trz-cuadre ${c.ok ? "" : "ef-trz-alert"}">
						<div class="ef-trz-cuadre-head"><span class="ef-trz-badge">${c.ok ? "OK" : "REVISAR"}</span><span>${_esc(c.titulo)}</span></div>
						<div class="ef-trz-cuadre-sum">${_esc(c.resumen)}${c.explicacion ? `<br><span style="font-style:italic;">${_esc(c.explicacion)}</span>` : ""}</div>
						${c.docs && c.docs.length ? `<details><summary>Ver ${c.total_docs > c.docs.length ? `${c.docs.length} de ${c.total_docs}` : c.docs.length}</summary><ul>${c.docs.map(docLink).join("")}</ul></details>` : ""}
					</div>`).join("")}
			</div>
			</details>`);

		if (!rows.length) {
			$empty.show();
		} else {
			this.$body.find("#ef-report-table").addClass("ef-trz-grid").css("min-width", data.con_conteo ? "1320px" : "1120px");
			$thead.append(`
				<tr>
					<th class="ef-th ef-trz-stick">Código</th>
					<th class="ef-th ef-trz-desc">Descripción</th>
					<th class="ef-th">Primer<br>ingreso</th>
					<th class="ef-th ef-td-num">Saldo<br>inicial</th>
					<th class="ef-th ef-td-num">Recibido</th>
					<th class="ef-th ef-td-num">Enviado</th>
					<th class="ef-th ef-td-num">Ingreso<br>directo</th>
					<th class="ef-th ef-td-num">Vendido<br>entera</th>
					<th class="ef-th ef-td-num">Vendido<br>fracción</th>
					<th class="ef-th ef-td-num">Devo-<br>luciones</th>
					<th class="ef-th ef-td-num">Salidas</th>
					<th class="ef-th ef-td-num">Reajustes<br>/ otros</th>
					<th class="ef-th ef-td-num">Sistema<br>al corte</th>
					${data.con_conteo ? `<th class="ef-th ef-td-num">Conteo<br>físico</th><th class="ef-th ef-td-num">Dife-<br>rencia</th><th class="ef-th ef-td-num">Dif.<br>piezas</th>` : ""}
				</tr>`);
			const sorted = data.con_conteo
				? rows.slice().sort((a, b) => (a.diferencia || 0) - (b.diferencia || 0) || a.item_code.localeCompare(b.item_code))
				: rows;
			const dc = (k, v) => `<td class="ef-td ef-td-num"${Math.abs(parseFloat(v) || 0) > 1e-9 ? ` data-c="${k}"` : ""}>${n(v)}</td>`;
			const body = (r) => `
					<td class="ef-td ef-td-num">${n(r.saldo_inicial)}</td>
					${dc("recibido", r.recibido)}
					${dc("enviado", r.enviado)}
					${dc("ingreso_directo", r.ingreso_directo)}
					${dc("ventas_entera", r.ventas_entera)}
					${dc("ventas_fraccion", r.ventas_fraccion)}
					${dc("devoluciones", r.devoluciones)}
					${dc("salidas", r.salidas)}
					${dc("reajustes_otros", (r.reajustes || 0) + (r.otros || 0))}
					<td class="ef-td ef-td-num" style="font-weight:700;">${n(r.saldo_sistema)}</td>
					${data.con_conteo ? `<td class="ef-td ef-td-num">${n(r.conteo)}</td><td class="ef-td ef-td-num">${signed(r.diferencia)}</td><td class="ef-td ef-td-num">${signed(r.diferencia_piezas)}</td>` : ""}
				`;
			const fila = (r) => {
				const flags = (r.alertas || []).length
					? `<span class="ef-trz-flag" title="${_esc(r.alertas.join("\n"))}">!</span>` : "";
				if (r._tot) {
					return `<tr><td class="ef-td ef-trz-stick" style="white-space:nowrap;">Total</td>
						<td class="ef-td ef-trz-desc">${r._codigos} código${r._codigos === 1 ? "" : "s"} <span style="color:var(--ef-text-muted);">(${_esc(r.stock_uom)})</span></td><td class="ef-td"></td>
						${body(r)}</tr>`;
				}
				return `
					<tr data-item="${_esc(r.item_code)}">
						<td class="ef-td ef-trz-stick" style="white-space:nowrap;"><button type="button" class="ef-trz-code" data-trz-item="${_esc(r.item_code)}" title="Ver ruta completa">${_esc(r.item_code)}</button><button type="button" class="ef-trz-excl" data-trz-excl="${_esc(r.item_code)}" title="No mostrar este código">✕</button>${flags}</td>
						<td class="ef-td ef-trz-desc" title="${_esc(r.item_name)}">${_esc(r.item_name)} <span style="color:var(--ef-text-muted);">(${_esc(r.stock_uom)})</span></td>
						<td class="ef-td" style="font-size:11px; white-space:nowrap;">${r.primer_ingreso_fecha ? `${_esc(r.primer_ingreso_fecha)}<br><span style="color:var(--ef-text-muted);">${_esc(r.primer_ingreso_doc)} · ${_esc((r.primer_ingreso_usuario || "").split("@")[0])}</span>` : "—"}</td>
						${body(r)}
					</tr>`;
			};
			sorted.forEach((r) => $tbody.append(fila(r)));
			this._trz_totales(rows, fila, $tbody);
		}

		this.$body.find("#ef-report-trz-footer").show();
		this._trz_freeze_header();
		this._trz_bind_cell_docs("inventory_trace", data);
		const open = (e) => { e.preventDefault(); this._show_trz_ruta($(e.currentTarget).data("trz-item"), data); };
		this._trz_bind_excluir($tbody);
		$tbody.off("click", ".ef-trz-code").on("click", ".ef-trz-code", open);
		$chart.off("click", ".ef-trz-code").on("click", ".ef-trz-code", open);
	}

	// ✕ junto al código: lo agrega a «No mostrar» y vuelve a generar el informe.
	_trz_bind_excluir($tbody) {
		$tbody.off("click", ".ef-trz-excl").on("click", ".ef-trz-excl", (e) => {
			e.preventDefault();
			e.stopPropagation();
			const code = String($(e.currentTarget).data("trz-excl") || "").trim();
			if (!code) return;
			const $in = this.$body.find("#ef-rep-excluir");
			const terms = ($in.val() || "").split(",").map((t) => t.trim()).filter(Boolean);
			if (!terms.includes(code)) terms.push(code);
			$in.val(terms.join(", "));
			this.$body.find("#ef-rep-btn-apply").trigger("click");
		});
	}

	_show_trz_ruta(item_code, data) {
		if (!item_code) return;
		frappe.call({
			method: "facex_multi.api.trazabilidad.get_ruta_producto",
			args: { item_code, company: data.company, end_date: data.end_date },
			freeze: true,
			freeze_message: "Armando la ruta del código...",
			callback: (r) => {
				if (r.exc || !r.message) return;
				const m = r.message;
				const n = (v) => (v === null || v === undefined) ? "" : (Math.round(v * 1000) / 1000).toLocaleString("es-GT", { maximumFractionDigits: 3 });
				const user = (u) => _esc((u || "").split("@")[0]);
				const link = (dt, name) => _facex_doc_link(dt, name);
				const row = (p) => {
					const wh = p.desde && p.hacia ? `${_esc(p.desde)} → <b>${_esc(p.hacia)}</b>` : _esc(p.hacia || p.desde);
					const saldos = [p.saldo_origen !== null ? `origen ${n(p.saldo_origen)}` : "", p.saldo_destino !== null ? `destino ${n(p.saldo_destino)}` : ""].filter(Boolean).join(" · ");
					const who = p.recibe ? `envía ${user(p.usuario)}<br>recibe ${user(p.recibe)} (${p.doctype === "Stock Entry" && p.doc ? _facex_doc_link("Stock Entry", p.doc, p.recepcion) : _esc(p.recepcion)})` : user(p.usuario);
					const mark = p.hacia === data.warehouse || p.desde === data.warehouse ? ' style="background:rgba(42,120,214,.06);"' : "";
					return `<tr${mark}>
						<td style="white-space:nowrap;">${_esc(p.fecha)}<br><span style="color:var(--ef-text-muted);">${_esc(p.hora)}</span></td>
						<td><span class="ef-trz-stage">${_esc(p.etapa || "—")}</span><br>${_esc(p.tipo)}</td>
						<td>${p.doc ? link(p.doctype, p.doc) : `<span style="color:var(--ef-text-muted);">${_esc(p.doctype === "Sales Invoice" ? "Factura" : p.doctype)}</span>`}${p.detalle ? `<br><span style="color:var(--ef-text-muted);">${_esc(p.detalle)}</span>` : ""}</td>
						<td>${wh}</td>
						<td class="num">${p.desde && !p.hacia ? "−" : ""}${n(p.cantidad)}</td>
						<td style="font-size:10.5px; color:var(--ef-text-muted);">${saldos}</td>
						<td style="font-size:11px;">${who}</td>
					</tr>`;
				};
				const saldos = (m.saldos || []).map((s) => `<span class="ef-trz-stage" style="margin:0 6px 4px 0;">${_esc(s.etapa)}: ${_esc(s.warehouse)} = <b>${n(s.qty)}</b></span>`).join("") || "Sin existencia";
				const sinMov = (m.sin_movimiento || []).length ? `
					<div style="margin-top:14px; font-size:12px; font-weight:800; color:var(--ef-warning);">Documentos de este código que NO movieron inventario</div>
					<table class="ef-trz-ruta"><thead><tr><th>Fecha</th><th>Estado</th><th>Documento</th><th>Bodegas</th><th style="text-align:right;">Cant.</th><th>Usuario</th></tr></thead><tbody>
					${m.sin_movimiento.map((d) => `<tr><td>${_esc(d.fecha)}</td><td>${_esc(d.estado)}</td><td>${link(d.doctype, d.name)}<br><span style="color:var(--ef-text-muted);">${_esc(d.tipo)}</span></td><td>${_esc(d.desde)}${d.hacia ? ` → ${_esc(d.hacia)}` : ""}</td><td class="num">${n(d.qty)}</td><td>${user(d.usuario)}</td></tr>`).join("")}
					</tbody></table>` : "";
				const dlg = new frappe.ui.Dialog({
					title: `Ruta de ${m.item_code}`,
					size: "extra-large",
					fields: [{ fieldtype: "HTML", fieldname: "body" }],
				});
				dlg.fields_dict.body.$wrapper.html(`
					<div style="font-size:12px; margin-bottom:8px;"><b>${_esc(m.item_name)}</b> (${_esc(m.stock_uom)}) · movimientos hasta el ${_esc(m.end_date)}${data.warehouse ? ` · resaltado: ${_esc(data.warehouse)}` : ""}</div>
					<div style="margin-bottom:10px; font-size:11px;">Existencia al corte: ${saldos}</div>
					<div style="max-height:60vh; overflow:auto;">
						<table class="ef-trz-ruta"><thead><tr><th>Fecha</th><th>Etapa / paso</th><th>Documento</th><th>Bodega(s)</th><th style="text-align:right;">Cant.</th><th>Saldo después</th><th>Usuario</th></tr></thead>
						<tbody>${(m.pasos || []).map(row).join("") || '<tr><td colspan="7">Sin movimientos.</td></tr>'}</tbody></table>
						${sinMov}
					</div>`);
				dlg.show();
			}
		});
	}

	_trz_csv(data) {
		const q = (v) => `"${String(v === null || v === undefined ? "" : v).replace(/"/g, '""')}"`;
		const L = [];
		L.push(["Trazabilidad de Inventario", data.warehouse, `${data.start_date} al ${data.end_date}`].map(q).join(";"));
		if (data.corte_inventario) L.push(q(`Inicio de operación ${data.corte_inventario}: lo anterior se resume como saldo inicial al ${data.saldo_inicial_al}.`));
		L.push("");
		L.push(["Cuadre", "Estado", "Resumen", "Documentos"].map(q).join(";"));
		(data.cuadres || []).forEach((c) => {
			L.push([c.titulo, c.ok ? "OK" : "REVISAR", c.resumen,
				(c.docs || []).map((d) => `${d.name}${d.detalle ? ` (${d.detalle})` : ""}`).join(" | ")].map(q).join(";"));
		});
		L.push("");
		const head = ["Código", "Descripción", "Unidad", "Primer ingreso", "Doc primer ingreso", "Usuario primer ingreso", "Bodega primer ingreso",
			"Saldo inicial", "Recibido", "Enviado", "Ingreso directo", "Vendido entera", "Vendido fracción", "Devoluciones", "Salidas",
			"Reajustes", "Otros", "Sistema al corte", "En tránsito"];
		if (data.con_conteo) head.push("Conteo físico", "Diferencia", "Piezas");
		head.push("Traslados recibidos", "Alertas");
		L.push(head.map(q).join(";"));
		const num = (v) => (v === null || v === undefined) ? "" : String(Math.round(v * 1000) / 1000);
		(data.rows || []).concat(this._trz_sumas_csv(data.rows || [])).forEach((r) => {
			const cols = [r.item_code, r.item_name, r.stock_uom, r.primer_ingreso_fecha, r.primer_ingreso_doc, r.primer_ingreso_usuario, r.primer_ingreso_bodega]
				.map(q).concat([r.saldo_inicial, r.recibido, r.enviado, r.ingreso_directo, r.ventas_entera, r.ventas_fraccion, r.devoluciones,
					r.salidas, r.reajustes, r.otros, r.saldo_sistema, r.saldo_transito].map(num));
			if (data.con_conteo) cols.push(num(r.conteo), num(r.diferencia), num(r.diferencia_piezas));
			cols.push(q((r.traslados_recibidos || []).join(" ")), q((r.alertas || []).join(" | ")));
			L.push(cols.join(";"));
		});
		L.push("");
		L.push(q("Recomendaciones de control de inventario"));
		this._trz_recomendaciones().forEach((t, i) => L.push(q(`${i + 1}. ${t}`)));
		return "﻿" + L.join("\n");
	}

	// Condición de venta del informe «Ventas por Vendedor». Colores: slots 1–3
	// de la paleta categórica validada (azul / naranja / aqua), fijos por
	// condición — nunca por posición.
	_seller_condition_meta() {
		return {
			contado:        { label: "Contado",        color: "#2a78d6" },
			credito:        { label: "Crédito",        color: "#eb6834" },
			contra_entrega: { label: "Contra Entrega", color: "#1baf7a" },
			devolucion:     { label: "Devolución",     color: "#8a8f98" },
		};
	}

	_render_sales_by_seller(data, $kpis, $thead, $tbody, $empty) {
		const sum = data.summary || {};
		const sellers = data.sellers || [];
		const invoices = data.invoices || [];
		const COND = this._seller_condition_meta();
		const Q = (v) => _fmtCurrency(v || 0, _FX_BASE);
		const pct = (v) => `${_fmt(v || 0)}%`;
		const card = (accent, label, value, sub = "", valueStyle = "") => `
			<div class="ef-stat-card" style="border-left: 4px solid ${accent}; cursor: default;">
				<div class="ef-stat-label">${label}</div>
				<div class="ef-stat-value" style="font-family:monospace; ${valueStyle}">${value}</div>
				${sub ? `<div style="font-size:11px; color:var(--ef-text-muted); margin-top:4px; line-height:1.4;">${sub}</div>` : ""}
			</div>`;

		// --- KPIs generales -------------------------------------------------
		let growth = `<span>Sin ventas en el periodo anterior</span>`;
		if (sum.crecimiento !== null && sum.crecimiento !== undefined) {
			const up = sum.crecimiento >= 0;
			growth = `<span style="font-weight:700; color:${up ? "var(--ef-success)" : "var(--ef-danger)"};">${up ? "▲ +" : "▼ "}${_fmt(sum.crecimiento)}%</span> vs periodo anterior (${Q(sum.venta_anterior)})`;
		}
		const cobro = Math.min(Math.max(sum.pct_cobrado || 0, 0), 100);
		$kpis.append(
			card("var(--ef-primary)", "Venta Neta", Q(sum.venta_neta), growth)
			+ card("var(--ef-info)", "Facturas · Ticket Promedio", `${sum.facturas || 0}`,
				`Ticket promedio <b>${Q(sum.ticket_promedio)}</b>`)
			+ card("#153375", "Clientes Atendidos", `${sum.clientes || 0}`,
				`<b>${sum.clientes_nuevos || 0}</b> clientes nuevos en el periodo`)
			+ card("var(--ef-success)", "Cobrado", Q(sum.cobrado),
				`<div style="height:6px; background:var(--ef-border); border-radius:3px; overflow:hidden; margin:2px 0 4px;"><div style="height:100%; width:${cobro}%; background:var(--ef-success); border-radius:3px;"></div></div>`
				+ `${pct(sum.pct_cobrado)} cobrado · pendiente <b style="color:var(--ef-warning);">${Q(sum.saldo)}</b>`)
		);
		["contado", "credito", "contra_entrega"].forEach((k) => {
			const c = sum[k] || {};
			$kpis.append(card(COND[k].color, `Ventas ${COND[k].label}`, Q(c.monto),
				`<b>${pct(c.pct)}</b> de la venta · ${c.facturas || 0} facturas · ${c.clientes || 0} clientes`));
		});
		$kpis.append(card("var(--ef-warning)", "Mejor Vendedor",
			_esc(sum.top_vendedor || "—"),
			sum.top_vendedor ? `${Q(sum.top_vendedor_monto)} · ${sum.vendedores || 0} vendedores activos` : "", "font-size:16px;"));
		if ((sum.devoluciones || {}).facturas) {
			$kpis.append(card(COND.devolucion.color, "Devoluciones", Q(sum.devoluciones.monto),
				`${sum.devoluciones.facturas} notas · ya restadas de la venta neta`));
		}
		if (sum.sin_vendedor) {
			$kpis.append(card("var(--ef-danger)", "Sin Vendedor Asignado", Q(sum.sin_vendedor),
				"Facturas sin Socio de Ventas"));
		}

		// --- Gráfica + resumen por vendedor (en el contenedor de gráficas) ---
		const $chart = this.$body.find("#ef-report-chart-container");
		$chart.empty();
		if (!sellers.length) {
			$chart.html('<div style="text-align:center; color:var(--ef-text-muted); font-size:12px; padding:20px;">Sin ventas en el periodo</div>');
		} else {
			const keys = ["contado", "credito", "contra_entrega"];
			const max = Math.max(...sellers.map((s) => keys.reduce((a, k) => a + (s[k] || 0), 0)), 1);
			const legend = keys.map((k) => `
				<span style="display:inline-flex; align-items:center; gap:6px; font-size:11px; color:var(--ef-text);">
					<span style="width:10px; height:10px; border-radius:2px; background:${COND[k].color};"></span>${COND[k].label}
				</span>`).join("");
			const bars = sellers.map((s, i) => {
				const total = keys.reduce((a, k) => a + (s[k] || 0), 0);
				const segs = keys.filter((k) => s[k] > 0).map((k, j, arr) => {
					const last = j === arr.length - 1;
					return `<div class="ef-seller-seg" data-i="${i}" data-k="${k}" style="width:${(s[k] / max) * 100}%; background:${COND[k].color}; height:100%; ${last ? "border-radius:0 4px 4px 0;" : "margin-right:2px;"}"></div>`;
				}).join("");
				return `
					<div style="display:grid; grid-template-columns:minmax(90px,160px) 1fr minmax(90px,auto); align-items:center; gap:10px; padding:4px 0;">
						<div style="font-size:12px; font-weight:600; color:var(--ef-text); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${_esc(s.vendedor)}">${_esc(s.vendedor)}</div>
						<div style="display:flex; height:18px; align-items:stretch;">${segs}</div>
						<div style="font-size:12px; font-family:monospace; text-align:right; color:var(--ef-text);">${Q(total)} <span style="color:var(--ef-text-muted);">· ${_fmt(s.participacion)}%</span></div>
					</div>`;
			}).join("");

			const rows = sellers.map((s) => `
				<tr>
					<td class="ef-td" style="font-weight:600;">${_esc(s.vendedor)}</td>
					<td class="ef-td ef-td-num">${s.facturas}</td>
					<td class="ef-td ef-td-num">${s.clientes}</td>
					<td class="ef-td ef-td-num" style="font-family:monospace;">${Q(s.contado)}</td>
					<td class="ef-td ef-td-num" style="font-family:monospace;">${Q(s.credito)}</td>
					<td class="ef-td ef-td-num" style="font-family:monospace;">${Q(s.contra_entrega)}</td>
					<td class="ef-td ef-td-num" style="font-family:monospace; color:var(--ef-text-muted);">${s.devoluciones ? "−" + Q(s.devoluciones) : "—"}</td>
					<td class="ef-td ef-td-num" style="font-family:monospace; font-weight:700;">${Q(s.venta_neta)}</td>
					<td class="ef-td ef-td-num">${_fmt(s.participacion)}%</td>
					<td class="ef-td ef-td-num" style="font-family:monospace;">${Q(s.ticket_promedio)}</td>
					<td class="ef-td ef-td-num" style="font-family:monospace; color:${s.saldo > 0 ? "var(--ef-warning)" : "var(--ef-success)"};">${Q(s.saldo)}</td>
				</tr>`).join("");

			$chart.html(`
				<div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:10px; margin-bottom:12px;">
					<div style="font-size:13px; font-weight:800; color:#153375;">Venta por vendedor y condición</div>
					<div style="display:flex; gap:14px; flex-wrap:wrap;">${legend}</div>
				</div>
				<div class="ef-seller-bars" style="position:relative;">${bars}
					<div class="ef-seller-tip" style="display:none; position:absolute; pointer-events:none; z-index:5; background:var(--ef-card, #fff); border:1px solid var(--ef-border); border-radius:8px; box-shadow:var(--ef-shadow); padding:8px 10px; font-size:11px; color:var(--ef-text); white-space:nowrap;"></div>
				</div>
				<div style="font-size:12px; font-weight:800; color:#153375; margin:20px 0 8px;">Resumen por vendedor</div>
				<div class="ef-table-wrapper" style="overflow-x:auto;">
					<table class="ef-table" style="min-width:1000px;">
						<thead><tr>
							<th class="ef-th">Vendedor</th>
							<th class="ef-th ef-td-num">Facturas</th>
							<th class="ef-th ef-td-num">Clientes</th>
							<th class="ef-th ef-td-num">Contado</th>
							<th class="ef-th ef-td-num">Crédito</th>
							<th class="ef-th ef-td-num">Contra Entrega</th>
							<th class="ef-th ef-td-num">Devoluciones</th>
							<th class="ef-th ef-td-num">Venta Neta</th>
							<th class="ef-th ef-td-num">Participación</th>
							<th class="ef-th ef-td-num">Ticket Prom.</th>
							<th class="ef-th ef-td-num">Saldo Pendiente</th>
						</tr></thead>
						<tbody>${rows}</tbody>
					</table>
				</div>
			`);

			// Tooltip por segmento: vendedor, condición, monto y % de su venta.
			const $wrap = $chart.find(".ef-seller-bars");
			const $tip = $wrap.find(".ef-seller-tip");
			$wrap.on("mousemove", ".ef-seller-seg", (e) => {
				const s = sellers[$(e.currentTarget).data("i")];
				const k = $(e.currentTarget).data("k");
				const total = keys.reduce((a, kk) => a + (s[kk] || 0), 0) || 1;
				$tip.html(`<b>${_esc(s.vendedor)}</b><br>
					<span style="display:inline-block; width:8px; height:8px; border-radius:2px; background:${COND[k].color}; margin-right:4px;"></span>${COND[k].label}: <b>${Q(s[k])}</b> (${_fmt((s[k] / total) * 100)}%)`);
				const off = $wrap.offset();
				let left = e.pageX - off.left + 12;
				const w = $tip.outerWidth() || 160;
				if (left + w > $wrap.width()) left = e.pageX - off.left - w - 12;
				$tip.css({ display: "block", left, top: e.pageY - off.top + 12 });
			}).on("mouseleave", ".ef-seller-seg", () => $tip.hide());
		}

		// --- Detalle de facturas (tabla principal) --------------------------
		if (!invoices.length) {
			$empty.show();
			return;
		}
		this.$body.find("#ef-report-table").css("min-width", "1180px");
		$thead.append(`
			<tr>
				<th class="ef-th">Factura</th>
				<th class="ef-th">Fecha</th>
				<th class="ef-th">Vendedor</th>
				<th class="ef-th">Cliente</th>
				<th class="ef-th">Estab.</th>
				<th class="ef-th">Condición</th>
				<th class="ef-th">Vence</th>
				<th class="ef-th ef-td-num">Total</th>
				<th class="ef-th ef-td-num">Pagado</th>
				<th class="ef-th ef-td-num">Saldo</th>
			</tr>
		`);
		invoices.forEach((inv) => {
			const c = COND[inv.condicion] || { label: inv.condicion, color: "#8a8f98" };
			$tbody.append(`
				<tr>
					<td class="ef-td"><a class="ef-inv-load-link" title="Clic: abrir aquí · Ctrl+clic: abrir en pestaña nueva" href="/app/facex?invoice=${encodeURIComponent(inv.name)}" data-name="${_esc(inv.name)}" style="color:var(--ef-primary); font-weight:700; text-decoration:underline; cursor:pointer;">${_esc(inv.name)}</a>${_peekBtn(inv.name)}</td>
					<td class="ef-td">${inv.posting_date}</td>
					<td class="ef-td">${_esc(inv.vendedor)}</td>
					<td class="ef-td">${_esc(inv.customer_name || inv.customer)}</td>
					<td class="ef-td">${_esc(inv.establecimiento || "")}</td>
					<td class="ef-td" title="${_esc(inv.plantilla || "")}"><span style="display:inline-flex; align-items:center; gap:6px;"><span style="width:8px; height:8px; border-radius:2px; background:${c.color};"></span>${c.label}</span></td>
					<td class="ef-td">${inv.due_date || ""}</td>
					<td class="ef-td ef-td-num" style="font-family:monospace; font-weight:700;">${Q(inv.grand_total)}</td>
					<td class="ef-td ef-td-num" style="font-family:monospace;">${Q(inv.pagado)}</td>
					<td class="ef-td ef-td-num" style="font-family:monospace; color:${inv.saldo > 0 ? "var(--ef-warning)" : "var(--ef-success)"};">${Q(inv.saldo)}</td>
				</tr>
			`);
		});
	}

	_render_svg_growth_chart(chart_data, year, prev_year, month_name = "", prev_month_name = "") {
		const $container = this.$body.find("#ef-report-chart-container");
		$container.empty();

		if (!chart_data || chart_data.length === 0) {
			$container.html('<div style="text-align:center; color:var(--ef-text-muted); font-size:12px; padding:20px;">Sin datos para graficar</div>');
			return;
		}

		let maxVal = 0.0;
		chart_data.forEach(m => {
			if (m.current_year > maxVal) maxVal = m.current_year;
			if (m.previous_year > maxVal) maxVal = m.previous_year;
		});

		maxVal = maxVal > 0 ? maxVal * 1.15 : 10000.0;

		const svgWidth = 850;
		const svgHeight = 280;
		const paddingLeft = 75;
		const paddingRight = 40;
		const paddingTop = 40;
		const paddingBottom = 40;

		const plotWidth = svgWidth - paddingLeft - paddingRight;
		const plotHeight = svgHeight - paddingTop - paddingBottom;
		const xSpacing = plotWidth / (chart_data.length - 1 || 1);

		const currentPoints = [];
		const prevPoints = [];

		chart_data.forEach((m, idx) => {
			const cx = paddingLeft + idx * xSpacing;
			const cyCurr = paddingTop + plotHeight * (1.0 - (m.current_year / maxVal));
			const cyPrev = paddingTop + plotHeight * (1.0 - (m.previous_year / maxVal));

			currentPoints.push({ x: cx, y: cyCurr, data: m });
			prevPoints.push({ x: cx, y: cyPrev, data: m });
		});

		let svg = `<svg viewBox="0 0 ${svgWidth} ${svgHeight}" width="100%" height="100%" style="overflow:visible; font-family:var(--ef-font); font-size:10px;">`;

		svg += `
			<defs>
				<linearGradient id="glowCurrent" x1="0" y1="0" x2="0" y2="1">
					<stop offset="0%" stop-color="var(--ef-primary)" stop-opacity="0.15"/>
					<stop offset="100%" stop-color="var(--ef-primary)" stop-opacity="0.0"/>
				</linearGradient>
				<filter id="shadow" x="-10%" y="-10%" width="120%" height="120%">
					<drop-shadow dx="0" dy="2" stdDeviation="3" flood-opacity="0.15"/>
				</filter>
			</defs>
		`;

		const gridSteps = 4;
		for (let g = 0; g <= gridSteps; g++) {
			const lineY = paddingTop + (plotHeight / gridSteps) * g;
			const gridVal = maxVal * (1.0 - (g / gridSteps));

			svg += `
				<line x1="${paddingLeft}" y1="${lineY}" x2="${svgWidth - paddingRight}" y2="${lineY}" stroke="#e2e8f0" stroke-width="1" stroke-dasharray="2, 4"/>
				<text x="${paddingLeft - 10}" y="${lineY + 3}" fill="var(--ef-text-muted)" text-anchor="end" font-family="monospace">${_fmtCurrency(gridVal, _FX_BASE)}</text>
			`;
		}

		chart_data.forEach((m, idx) => {
			const cx = paddingLeft + idx * xSpacing;
			const isLabelVisible = chart_data.length <= 12 || (idx % 5 === 0) || (idx === chart_data.length - 1);
			const labelText = isLabelVisible ? m.month_name.replace("Día ", "") : "";
			svg += `
				<line class="ef-chart-guide" id="ef-chart-guide-${idx}" x1="${cx}" y1="${paddingTop}" x2="${cx}" y2="${svgHeight - paddingBottom}" stroke="#cbd5e1" stroke-width="1.5" stroke-dasharray="3, 3" style="display:none;"/>
				${isLabelVisible ? `<text x="${cx}" y="${svgHeight - paddingBottom + 16}" fill="var(--ef-text-muted)" text-anchor="middle" font-weight="600">${labelText}</text>` : ''}
			`;
		});

		let areaPath = `M ${currentPoints[0].x} ${svgHeight - paddingBottom} `;
		currentPoints.forEach(pt => {
			areaPath += `L ${pt.x} ${pt.y} `;
		});
		areaPath += `L ${currentPoints[currentPoints.length - 1].x} ${svgHeight - paddingBottom} Z`;

		svg += `<path d="${areaPath}" fill="url(#glowCurrent)" />`;

		let prevPath = "";
		prevPoints.forEach((pt, idx) => {
			prevPath += `${idx === 0 ? "M" : "L"} ${pt.x} ${pt.y} `;
		});
		svg += `<path d="${prevPath}" fill="none" stroke="#94a3b8" stroke-width="2.5" stroke-dasharray="4, 4" />`;

		let currPath = "";
		currentPoints.forEach((pt, idx) => {
			currPath += `${idx === 0 ? "M" : "L"} ${pt.x} ${pt.y} `;
		});
		svg += `<path d="${currPath}" fill="none" stroke="var(--ef-primary)" stroke-width="3" filter="url(#shadow)" />`;

		currentPoints.forEach((pt, idx) => {
			const ptPrev = prevPoints[idx];

			svg += `
				<circle id="ef-pt-prev-${idx}" cx="${ptPrev.x}" cy="${ptPrev.y}" r="4.5" fill="#ffffff" stroke="#94a3b8" stroke-width="2.5" style="transition: r 0.15s ease;"/>
			`;

			svg += `
				<circle id="ef-pt-curr-${idx}" cx="${pt.x}" cy="${pt.y}" r="5" fill="#ffffff" stroke="var(--ef-primary)" stroke-width="3" style="transition: r 0.15s ease;"/>
			`;

			svg += `
				<rect class="ef-chart-hover-zone" data-idx="${idx}" x="${pt.x - xSpacing / 2}" y="${paddingTop}" width="${xSpacing}" height="${plotHeight}" fill="transparent" style="cursor:crosshair;"/>
			`;
		});

		svg += `</svg>`;

		const currentLabel = month_name ? `${month_name} ${year}` : `Año Actual (${year})`;
		const prevLabel = prev_month_name ? `${prev_month_name} ${prev_year}` : `Año Anterior (${prev_year})`;

		const legend = `
			<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; font-size:11px;">
				<div style="display:flex; gap:16px;">
					<span style="display:flex; align-items:center; gap:6px;">
						<span style="width:12px; height:3px; background:var(--ef-primary); display:inline-block; border-radius:2px;"></span>
						<strong style="color:var(--ef-text);">${currentLabel}</strong>
					</span>
					<span style="display:flex; align-items:center; gap:6px;">
						<span style="width:12px; height:3px; border-top:3px dashed #94a3b8; display:inline-block;"></span>
						<strong style="color:var(--ef-text-muted);">${prevLabel}</strong>
					</span>
				</div>
				<div id="ef-chart-tooltip" style="opacity:0; pointer-events:none; transition:opacity 0.15s ease; background:#1e293b; color:#ffffff; padding:8px 12px; border-radius:6px; font-size:11px; box-shadow:var(--ef-shadow-lg); font-family:var(--ef-font);">
				</div>
			</div>
		`;

		$container.append(legend);
		$container.append(svg);

		const $tooltip = this.$body.find("#ef-chart-tooltip");
		const $zones = this.$body.find(".ef-chart-hover-zone");

		$zones.on("mouseenter", (e) => {
			const idx = $(e.currentTarget).data("idx");
			const m = chart_data[idx];

			this.$body.find(`#ef-chart-guide-${idx}`).show();

			this.$body.find(`#ef-pt-prev-${idx}`).attr("r", "7.5");
			this.$body.find(`#ef-pt-curr-${idx}`).attr("r", "8");

			const changeSymbol = m.growth >= 0 ? "▲" : "▼";
			const changeColor = m.growth >= 0 ? "#2dc653" : "#e63946";

			$tooltip.html(`
				<div style="font-weight:700; margin-bottom:4px; border-bottom:1px solid #475569; padding-bottom:3px; text-transform:uppercase;">${m.month_name}</div>
				<div>${month_name || year}: <span style="font-family:monospace; font-weight:700; color:#4cc9f0;">${_fmtCurrency(m.current_year, _FX_BASE)}</span></div>
				<div>${prev_month_name || prev_year}: <span style="font-family:monospace; color:#cbd5e1;">${_fmtCurrency(m.previous_year, _FX_BASE)}</span></div>
				<div style="margin-top:4px; font-weight:600; color:${changeColor};">${changeSymbol} Variación: ${m.growth}%</div>
			`);
			$tooltip.css("opacity", "1");
		});

		$zones.on("mouseleave", (e) => {
			const idx = $(e.currentTarget).data("idx");

			this.$body.find(`#ef-chart-guide-${idx}`).hide();

			this.$body.find(`#ef-pt-prev-${idx}`).attr("r", "4.5");
			this.$body.find(`#ef-pt-curr-${idx}`).attr("r", "5");

			$tooltip.css("opacity", "0");
		});
	}

	_print_report_pdf() {
		const report_id = this._last_report_id;
		const data = this._last_report_data;

		if (!report_id || !data) return;

		let title = "";
		let htmlContent = "";

		if (report_id === "customer_statement") {
			title = "Estado de Cuenta Clientes";
			const sum = data.summary || {};
			const ledger = data.ledger || [];

			htmlContent = `
				<div class="print-header">
					<h2>Estado de Cuenta de Clientes</h2>
					<div class="meta-info">
						<div><strong>Cliente:</strong> ${_esc(sum.customer_name)}</div>
						<div><strong>Fecha Emisión:</strong> ${frappe.datetime.get_today()}</div>
						<div><strong>Compañía:</strong> ${this.doc.company || this.defaults.company || ""}</div>
					</div>
				</div>
				<div class="kpis">
					<div class="kpi-card">
						<div class="label">Total Cargo (Facturado)</div>
						<div class="value">${_fmtCurrency(sum.total_invoiced, sum.currency || _FX_BASE)}</div>
					</div>
					<div class="kpi-card">
						<div class="label">Total Abono (Pagado)</div>
						<div class="value">${_fmtCurrency(sum.total_paid, sum.currency || _FX_BASE)}</div>
					</div>
					<div class="kpi-card">
						<div class="label">Saldo Pendiente</div>
						<div class="value" style="color: #f8961e;">${_fmtCurrency(sum.outstanding_balance, sum.currency || _FX_BASE)}</div>
					</div>
					<div class="kpi-card">
						<div class="label">Límite de Crédito</div>
						<div class="value">${_fmtCurrency(sum.credit_limit, _FX_BASE)}</div>
					</div>
				</div>
				<table>
					<thead>
						<tr>
							<th>Factura</th>
							<th>Serie - No</th>
							<th>Fecha Emisión</th>
							<th>Fecha Vencimiento</th>
							<th>Tipo</th>
							<th class="num">Monto Cargo</th>
							<th class="num">Monto Abono</th>
							<th class="num">Saldo Restante</th>
							<th>Estado</th>
						</tr>
					</thead>
					<tbody>
						${ledger.map(row => `
							<tr>
								<td>${row.name}</td>
								<td>${row.serie_no || "—"}</td>
								<td>${row.posting_date}</td>
								<td>${row.due_date || "—"}</td>
								<td>${row.doc_type_desc || "Factura"}</td>
								<td class="num">${_fmtCurrency(row.grand_total, sum.currency || _FX_BASE)}</td>
								<td class="num" style="color: #2dc653;">${_fmtCurrency(row.paid_amount, sum.currency || _FX_BASE)}</td>
								<td class="num" style="font-weight: bold; color: ${row.balance > 0 ? "#f8961e" : "#2dc653"};">${_fmtCurrency(row.balance, sum.currency || _FX_BASE)}</td>
								<td>${row.status}</td>
							</tr>
						`).join("")}
					</tbody>
				</table>
			`;
		} else if (report_id === "aging_receivables") {
			title = "Antigüedad de Saldos";
			const sum = data.summary || {};
			const aging = data.aging || [];

			htmlContent = `
				<div class="print-header">
					<h2>Reporte de Antigüedad de Saldos (Aging)</h2>
					<div class="meta-info">
						<div><strong>Fecha Emisión:</strong> ${frappe.datetime.get_today()}</div>
						<div><strong>Compañía:</strong> ${this.doc.company || this.defaults.company || ""}</div>
					</div>
				</div>
				<div class="kpis">
					<div class="kpi-card">
						<div class="label">Total Cartera Vencida</div>
						<div class="value" style="color: #e63946;">${_fmtCurrency(sum.total_outstanding, _FX_BASE)}</div>
					</div>
					<div class="kpi-card">
						<div class="label">Corriente (0-30 días)</div>
						<div class="value">${_fmtCurrency(sum.total_0_30, _FX_BASE)}</div>
					</div>
					<div class="kpi-card">
						<div class="label">Vencido (31-60 días)</div>
						<div class="value">${_fmtCurrency(sum.total_31_60, _FX_BASE)}</div>
					</div>
					<div class="kpi-card">
						<div class="label">Vencido Crítico (61+ días)</div>
						<div class="value" style="color: #7209b7;">${_fmtCurrency(sum.total_61_90 + sum.total_91_plus, _FX_BASE)}</div>
					</div>
				</div>
				
				${aging.map(row => `
					<div style="margin-top: 25px; border-bottom: 2px solid #cbd5e1; padding-bottom: 5px; page-break-inside: avoid;">
						<div style="display: flex; justify-content: space-between; align-items: center;">
							<h3 style="margin: 0; color: #1e293b;">${_esc(row.customer_name)}</h3>
							<span style="font-weight: bold; color: #e63946; font-size: 14px;">Total Saldo: ${_fmtCurrency(row.total_outstanding, _FX_BASE)}</span>
						</div>
						<div style="display: flex; gap: 20px; font-size: 11px; margin-top: 5px; color: #64748b;">
							<div><strong>0-30 días:</strong> ${_fmtCurrency(row.range_0_30, _FX_BASE)}</div>
							<div><strong>31-60 días:</strong> ${_fmtCurrency(row.range_31_60, _FX_BASE)}</div>
							<div><strong>61-90 días:</strong> ${_fmtCurrency(row.range_61_90, _FX_BASE)}</div>
							<div><strong>91+ días:</strong> ${_fmtCurrency(row.range_91_plus, _FX_BASE)}</div>
						</div>
					</div>
					<table style="margin-top: 8px; margin-bottom: 15px; font-size: 11px; page-break-inside: avoid;">
						<thead>
							<tr style="background: #f8fafc;">
								<th>Factura</th>
								<th>Serie - No</th>
								<th>Fecha Contabilización</th>
								<th>Fecha Vencimiento</th>
								<th class="num">Días Mora</th>
								<th class="num">Original</th>
								<th class="num">Saldo</th>
								<th>Rango</th>
							</tr>
						</thead>
						<tbody>
							${(row.invoices || []).map(inv => `
								<tr>
									<td>${inv.name}</td>
									<td>${inv.serie_no || "—"}</td>
									<td>${inv.posting_date}</td>
									<td>${inv.due_date || "—"}</td>
									<td class="num" style="font-weight: bold; color: ${inv.days_due > 0 ? "#e63946" : "#64748b"};">${inv.days_due}</td>
									<td class="num">${_fmtCurrency(inv.grand_total, _FX_BASE)}</td>
									<td class="num" style="font-weight: bold; color: #e63946;">${_fmtCurrency(inv.outstanding_amount, _FX_BASE)}${_fxOrig(inv, "outstanding_moneda")}</td>
									<td>${inv.bucket}</td>
								</tr>
							`).join("")}
						</tbody>
					</table>
				`).join("")}
			`;
		}

		const printWindow = window.open("", "_blank");
		printWindow.document.write(`
			<html>
				<head>
					<title>${title}</title>
					<style>
						body {
							font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
							color: #1e293b;
							margin: 30px;
							font-size: 12px;
							line-height: 1.4;
						}
						.print-header {
							border-bottom: 2px solid #1e293b;
							padding-bottom: 15px;
							margin-bottom: 20px;
						}
						.print-header h2 {
							margin: 0;
							color: #153375;
							font-size: 22px;
						}
						.meta-info {
							display: flex;
							justify-content: space-between;
							margin-top: 10px;
							font-size: 11px;
							color: #64748b;
						}
						.kpis {
							display: grid;
							grid-template-columns: repeat(4, 1fr);
							gap: 15px;
							margin-bottom: 25px;
						}
						.kpi-card {
							border: 1px solid #e2e8f0;
							border-radius: 8px;
							padding: 12px;
							background: #f8fafc;
						}
						.kpi-card .label {
							font-size: 10px;
							color: #64748b;
							text-transform: uppercase;
							margin-bottom: 4px;
							font-weight: 600;
						}
						.kpi-card .value {
							font-size: 16px;
							font-weight: bold;
							font-family: monospace;
						}
						table {
							width: 100%;
							border-collapse: collapse;
							margin-top: 15px;
						}
						th, td {
							border: 1px solid #e2e8f0;
							padding: 8px 10px;
							text-align: left;
						}
						th {
							background: #f1f5f9;
							font-weight: 600;
							font-size: 11px;
						}
						.num {
							text-align: right;
							font-family: monospace;
						}
						@media print {
							body { margin: 15px; }
							@page { margin: 1.5cm; }
						}
					</style>
				</head>
				<body>
					${htmlContent}
					<script>
						window.onload = function() {
							setTimeout(function() {
								window.print();
							}, 250);
						}
					</script>
				</body>
			</html>
		`);
		printWindow.document.close();
	}

	_export_report_csv() {
		const report_id = this._last_report_id;
		const data = this._last_report_data;

		if (!report_id || !data) return;

		let csvContent = "data:text/csv;charset=utf-8,\uFEFF";
		let filename = `${report_id}_export.csv`;

		if (report_id === "sales_by_date") {
			csvContent += "Factura,Fecha,Cliente,Subtotal,Impuestos,Total,Saldo Pendiente\n";
			(data.invoices || []).forEach(inv => {
				csvContent += `"${inv.name}","${inv.posting_date}","${inv.customer_name || inv.customer}",${inv.total},${inv.total_taxes_and_charges},${inv.grand_total},${inv.outstanding_amount}\n`;
			});
		} else if (report_id === "sales_by_product") {
			csvContent += "Codigo Item,Descripcion,Cantidad,Precio Promedio,Importe Total\n";
			(data.products || []).forEach(p => {
				csvContent += `"${p.item_code}","${p.item_name}",${p.total_qty},${p.avg_rate},${p.total_amount}\n`;
			});
		} else if (report_id === "cancelled_invoices") {
			csvContent += "Factura,Fecha,Cliente,Monto Anulado,Cancelado por,Fecha Cancelacion\n";
			(data.invoices || []).forEach(inv => {
				csvContent += `"${inv.name}","${inv.posting_date}","${inv.customer_name || inv.customer}",${inv.grand_total},"${inv.modified_by}","${inv.modified}"\n`;
			});
		} else if (report_id === "customer_statement") {
			csvContent += `Estado de Cuenta - ${data.summary ? data.summary.customer_name : ''}\n`;
			csvContent += "Factura,Fecha Emision,Cargo (Facturado),Abono (Pagado),Saldo Restante,Estado\n";
			(data.ledger || []).forEach(row => {
				csvContent += `"${row.name}","${row.posting_date}",${row.grand_total},${row.paid_amount},${row.balance},"${row.status}"\n`;
			});
		} else if (report_id === "aging_receivables") {
			csvContent += "Cliente,Saldo Vencido,0-30 dias,31-60 dias,61-90 dias,91+ dias\n";
			(data.aging || []).forEach(row => {
				csvContent += `"${row.customer_name}",${row.total_outstanding},${row.range_0_30},${row.range_31_60},${row.range_61_90},${row.range_91_plus}\n`;
			});
		} else if (report_id === "quotations_report") {
			csvContent += "Cotizacion,Fecha,Cliente,Monto Cotizado,Estado FEL\n";
			(data.invoices || []).forEach(inv => {
				csvContent += `"${inv.name}","${inv.posting_date}","${inv.customer_name || inv.customer}",${inv.grand_total},"${inv.bfel_status}"\n`;
			});
		} else if (report_id === "payments_report") {
			csvContent += "Fecha Pago,Factura,Cliente,Metodo,Referencia,Monto\n";
			(data.payments || []).forEach(pay => {
				csvContent += `"${pay.payment_date}","${pay.invoice}","${pay.customer_name || pay.customer}","${pay.payment_method}","${pay.reference || ''}",${pay.amount}\n`;
			});
		} else if (report_id === "uncertified_invoices") {
			csvContent += "Factura,Fecha,Cliente,Monto,Error FEL\n";
			(data.invoices || []).forEach(inv => {
				const sanitizedError = (inv.bfel_error_log || "").replace(/"/g, '""');
				csvContent += `"${inv.name}","${inv.posting_date}","${inv.customer_name || inv.customer}",${inv.grand_total},"${sanitizedError}"\n`;
			});
		} else if (report_id === "sales_growth_analysis") {
			csvContent += `Crecimiento de Ventas - ${data.year} vs ${data.prev_year}\n`;
			csvContent += "Mes,Ventas Año Anterior,Ventas Año Actual,Crecimiento (%)\n";
			(data.chart_data || []).forEach(m => {
				csvContent += `"${m.month_name}",${m.previous_year},${m.current_year},${m.growth}\n`;
			});
		} else if (report_id === "utility_analysis") {
			csvContent += "Codigo,Nombre,Grupo,Precio Neto,Precio c/IVA,Costo Estandar,Costo Prom Ponderado,Ultimo Precio Compra,Costo Usado,Utilidad Q,Utilidad %,Margen s/Precio %\n";
			(data.rows || []).forEach(r => {
				csvContent += `"${r.item_code}","${(r.item_name || '').replace(/"/g, '""')}","${r.item_group}",${r.precio_neto},${r.precio_con_iva},${r.costo_estandar},${r.costo_ponderado},${r.costo_ultima_compra},${r.costo},${r.utilidad_q},${r.utilidad_pct.toFixed(2)},${r.margen_sobre_precio_pct.toFixed(2)}\n`;
			});
		} else if (report_id === "sales_by_seller") {
			const q = (v) => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;
			const cond = this._seller_condition_meta();
			csvContent += "Resumen por vendedor\n";
			csvContent += "Vendedor,Facturas,Clientes,Contado,Credito,Contra Entrega,Devoluciones,Venta Neta,Participacion %,Ticket Promedio,Saldo Pendiente\n";
			(data.sellers || []).forEach(r => {
				csvContent += `${q(r.vendedor)},${r.facturas},${r.clientes},${r.contado},${r.credito},${r.contra_entrega},${r.devoluciones},${r.venta_neta},${(r.participacion || 0).toFixed(2)},${(r.ticket_promedio || 0).toFixed(2)},${r.saldo}\n`;
			});
			csvContent += "\nDetalle de facturas\n";
			csvContent += "Factura,Fecha,Vencimiento,Vendedor,Cliente,Establecimiento,Condicion,Plantilla,Estado FEL,Total,Pagado,Saldo\n";
			(data.invoices || []).forEach(r => {
				csvContent += `${q(r.name)},${q(r.posting_date)},${q(r.due_date)},${q(r.vendedor)},${q(r.customer_name || r.customer)},${q(r.establecimiento)},${q((cond[r.condicion] || {}).label || r.condicion)},${q(r.plantilla)},${q(r.bfel_status)},${r.grand_total},${r.pagado},${r.saldo}\n`;
			});
		} else if (["inventory_trace", "inventory_flow", "inventory_new"].includes(report_id)) {
			csvContent = "data:text/csv;charset=utf-8,";
			csvContent += encodeURIComponent(report_id === "inventory_trace" ? this._trz_csv(data) : this._trz_flow_csv(data));
			filename = report_id !== "inventory_trace"
				? `${report_id === "inventory_new" ? "codigos_nuevos" : "trazabilidad_general"}_${data.vista}_${data.end_date}.csv`
				: `trazabilidad_${(data.warehouse || "bodega").replace(/[^A-Za-z0-9]+/g, "_")}_${data.end_date}.csv`;
			const link = document.createElement("a");
			link.setAttribute("href", csvContent);
			link.setAttribute("download", filename);
			document.body.appendChild(link);
			link.click();
			document.body.removeChild(link);
			return;
		} else if (report_id === "system_audit") {
			csvContent += "Usuario,Cotizaciones (cant),Cotizaciones (monto),Facturas No Enviar (cant),Facturas No Enviar (monto),Facturas Enviar (cant),Facturas Enviar (monto),Pagos (cant),Pagos (monto),Guias Pendientes (cant),Guias Pendientes (monto),Total Operaciones\n";
			(data.rows || []).forEach(r => {
				csvContent += `"${(r.usuario_nombre || r.usuario || '').replace(/"/g, '""')}",${r.cotizaciones_count || 0},${r.cotizaciones_monto || 0},${r.facturas_no_enviar_count || 0},${r.facturas_no_enviar_monto || 0},${r.facturas_enviar_count || 0},${r.facturas_enviar_monto || 0},${r.pagos_count || 0},${r.pagos_monto || 0},${r.guias_pendientes_count || 0},${r.guias_pendientes_monto || 0},${r.total_operaciones || 0}\n`;
			});
		} else {
			return;
		}

		const encodedUri = encodeURI(csvContent);
		const link = document.createElement("a");
		link.setAttribute("href", encodedUri);
		link.setAttribute("download", filename);
		document.body.appendChild(link);
		link.click();
		document.body.removeChild(link);
	}

	_load_invoice_payment_receipt_details(inv_name) {
		if (!inv_name) return;

		frappe.db.get_value("Sales Invoice", inv_name, ["company", "customer_name", "grand_total", "outstanding_amount", "custom_pagado", "currency"], (res) => {
			if (!res) {
				frappe.show_alert({ message: __("Factura no encontrada"), indicator: "red" });
				this.$body.find("#ef-print-receipt-details").hide();
				return;
			}

			this.$body.find("#ef-receipt-cust-name").text(res.customer_name || "");
			frappe.xcall("facex_multi.api.cliente_generico.get_invoice_display_name", { invoice: inv_name })
				.then((nombre) => { if (nombre) this.$body.find("#ef-receipt-cust-name").text(nombre); });
			this.$body.find("#ef-receipt-grand-total").text(_fmtCurrency(res.grand_total, res.currency || "GTQ"));

			frappe.call({
				method: "frappe.client.get_list",
				args: {
					doctype: "eFast Invoice Payment",
					filters: { parent: inv_name },
					fields: ["payment_method", "payment_date", "reference", "amount"],
					order_by: "payment_date desc"
				},
				callback: (payRes) => {
					const payments = payRes.message || [];
					const totalPaid = payments.reduce((acc, curr) => acc + parseFloat(curr.amount || 0), 0.0);
					// Saldo contra el total certificado en SAT (grand_total) menos los
					// pagos eFast. outstanding_amount está redondeado por ERPNext y,
					// con el Payment Entry ya validado, restarle los pagos los cuenta dos veces.
					const balance = Math.max(0.0, parseFloat(res.grand_total || 0) - totalPaid);

					this.$body.find("#ef-receipt-total-paid").text(_fmtCurrency(totalPaid, res.currency || "GTQ"));
					this.$body.find("#ef-receipt-balance").text(_fmtCurrency(balance, res.currency || "GTQ"));

					const $tbody = this.$body.find("#ef-receipt-payments-tbody");
					$tbody.empty();

					if (payments.length === 0) {
						$tbody.append('<tr><td colspan="3" style="text-align:center; color:var(--ef-text-muted);">Sin abonos registrados</td></tr>');
					} else {
						payments.forEach(p => {
							$tbody.append(`
								<tr>
									<td style="padding: 4px 8px; font-weight:600;">${p.payment_method}</td>
									<td style="padding: 4px 8px; color:var(--ef-text-muted);">${p.payment_date}</td>
									<td style="padding: 4px 8px; text-align:right; font-family:monospace; font-weight:700;">${_fmtCurrency(p.amount, res.currency || "GTQ")}</td>
								</tr>
							`);
						});
					}

					this.$body.find("#ef-btn-print-receipt-format").off("click").on("click", () => {
						this._print_payment_receipt(inv_name, res.company);
					});
					this.$body.find("#ef-btn-wa-receipt").off("click").on("click", () => facex_multi.wa.open(inv_name, "pago"))
						.css("display", facex_multi.wa.can((this.defaults || {}).wa, "pago") ? "flex" : "none");

					this.$body.find("#ef-print-receipt-details").show();
				}
			});
		});
	}

	_print_payment_receipt(inv_name, company) {
		// Usar SIEMPRE la compañía real de la factura (pasada por el llamador o
		// resuelta aquí), no la compañía activa de sesión/editor: imprimir con el
		// formato de otra compañía mezclaría membretes/datos fiscales equivocados.
		frappe.call({
			method: "facex_multi.api.invoice.get_print_formats",
			args: { company: company || this.doc.company || this.defaults.company || "" },
			callback: (r) => {
				const formats = r.message || [];
				const defaultFormat = formats.find(f => f.toUpperCase().includes("RECI")) || "Recibo de Pago FacEx";
				const url = `/printview?doctype=Sales+Invoice&name=${encodeURIComponent(inv_name)}&format=${encodeURIComponent(defaultFormat)}`;
				window.open(url, "_blank");
			}
		});
	}

	/* ── Maintenance Section ────────────────────────────────────────── */

	_setup_maintenance() {
		// Multimoneda: moneda del cliente (solo compañías con más de una moneda).
		{
			const cfg = this._currency_cfg();
			const $m = this.$body.find("#ef-maint-cust-moneda");
			$m.empty().append(`<option value="">${_esc(cfg.por_defecto)} (por defecto)</option>`);
			cfg.permitidas.filter((c) => c !== cfg.por_defecto)
				.forEach((c) => $m.append(`<option value="${_esc(c)}">${_esc(c)}</option>`));
			this.$body.find(".ef-maint-cust-moneda").css("display", cfg.multimoneda ? "" : "none");
			// Al elegir la moneda se pone la lista de precios por defecto de esa
			// moneda (FacEx Configuración Compañía → Monedas): evita dejar al
			// cliente con una lista en otra moneda.
			$m.off("change.fxmon").on("change.fxmon", () => {
				const c = this._currency_cfg();
				const lista = (c.listas || {})[$m.val() || c.por_defecto];
				if (lista && this.maint_cust_price_list_ctrl) this.maint_cust_price_list_ctrl.set_value(lista);
			});
		}
		if (!this.maint_cust_price_list_ctrl) {
			const get_query_fn = () => {
				const comp = this.doc.company || this.defaults.company || "";
				return {
					or_filters: [
						["bfel_company", "=", comp],
						["bfel_company_null", "=", 0],
					],
				};
			};
			this.maint_cust_price_list_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-maint-cust-price-list-ctrl")[0],
				df: {
					only_select: 1,
					label: "Lista de precios",
					fieldtype: "Link",
					fieldname: "default_price_list",
					options: "Price List",
					reqd: 0,
					only_input: 1,
					get_query: get_query_fn
				},
				render_input: true,
				only_input: false,
			});
			this.maint_cust_price_list_ctrl.get_query = get_query_fn;
			this.maint_cust_price_list_ctrl.refresh();
		}

		if (!this.maint_cust_payment_terms_ctrl) {
			this.maint_cust_payment_terms_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-maint-cust-payment-terms-ctrl")[0],
				df: {
					only_select: 1,
					label: "Condiciones de pago",
					fieldtype: "Link",
					fieldname: "payment_terms",
					options: "Payment Terms Template",
					reqd: 0,
				},
				render_input: true,
				only_input: false,
			});
			this.maint_cust_payment_terms_ctrl.refresh();
		}

		if (!this.maint_cust_sales_partner_ctrl) {
			this.maint_cust_sales_partner_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-maint-cust-sales-partner-ctrl")[0],
				df: {
					only_select: 1,
					label: "Vendedor",
					fieldtype: "Link",
					fieldname: "default_sales_partner",
					options: "Sales Partner",
					reqd: 0,
				},
				render_input: true,
				only_input: false,
			});
			this.maint_cust_sales_partner_ctrl.refresh();
		}

		if (!this.maint_cust_group_ctrl) {
			this.maint_cust_group_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-maint-cust-group-ctrl")[0],
				df: {
					only_select: 1,
					label: "Grupo de cliente",
					fieldtype: "Link",
					fieldname: "customer_group",
					options: "Customer Group",
					reqd: 0,
				},
				render_input: true,
				only_input: false,
			});
			this.maint_cust_group_ctrl.refresh();
		}

		if (!this.maint_item_uom_ctrl) {
			this.maint_item_uom_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-maint-item-uom-ctrl")[0],
				df: {
					only_select: 1,
					label: "UOM",
					fieldtype: "Link",
					fieldname: "stock_uom",
					options: "UOM",
					reqd: 1,
				},
				render_input: true,
				only_input: false,
			});
			this.maint_item_uom_ctrl.refresh();
		}

		if (!this.maint_item_group_ctrl) {
			const get_query_fn = () => {
				const comp = this.doc.company || this.defaults.company || "";
				return {
					or_filters: [
						["bfel_company", "=", comp],
						["bfel_company_null", "=", 0],
					],
				};
			};
			this.maint_item_group_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-maint-item-group-ctrl")[0],
				df: {
					only_select: 1,
					label: "Grupo de artículos",
					fieldtype: "Link",
					fieldname: "item_group",
					options: "Item Group",
					reqd: 0,
					only_input: 1,
					get_query: get_query_fn
				},
				render_input: true,
				only_input: false,
			});
			this.maint_item_group_ctrl.get_query = get_query_fn;
			this.maint_item_group_ctrl.refresh();
		}

		if (!this.maint_item_familia_ctrl) {
			const fam_query = () => ({
				filters: {
					bfel_company: this.doc.company || this.defaults.company || "",
					activa: 1,
				},
			});
			this.maint_item_familia_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-maint-item-familia-ctrl")[0],
				df: {
					only_select: 1,
					label: "Familia",
					fieldtype: "Link",
					fieldname: "familia",
					options: "FacEx Familia de Precio",
					reqd: 0,
					only_input: 1,
					get_query: fam_query,
				},
				render_input: true,
				only_input: false,
			});
			this.maint_item_familia_ctrl.get_query = fam_query;
			this.maint_item_familia_ctrl.refresh();
			// Al elegir Familia en un ítem NUEVO, la UdM hereda la de la familia:
			// los precios se reparten desde la familia con esa UdM y ERPNext
			// exige que el ítem la maneje.
			this.maint_item_familia_ctrl.df.change = () => this._sync_maint_item_uom_from_familia();
		}
		// El asterisco de obligatorio + visibilidad según política de la compañía.
		{
			const exige = !!(this.company_config || {}).exige_familia_item;
			this.$body.find("#ef-maint-item-familia-req").toggle(exige);
		}

		// ── Asignación de Precios: controles de filtro ──
		if (!this.ap_supplier_ctrl) {
			this.ap_supplier_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-ap-supplier-ctrl")[0],
				df: { only_select: 1, label: "Proveedor", fieldtype: "Link", fieldname: "ap_supplier", options: "Supplier", reqd: 0 },
				render_input: true, only_input: false,
			});
			this.ap_supplier_ctrl.refresh();
		}
		if (!this.ap_group_ctrl) {
			const gq = () => {
				const comp = this.doc.company || this.defaults.company || "";
				return { or_filters: [["bfel_company", "=", comp], ["bfel_company_null", "=", 0]] };
			};
			this.ap_group_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-ap-group-ctrl")[0],
				df: { only_select: 1, label: "Grupo de artículos", fieldtype: "Link", fieldname: "ap_group", options: "Item Group", reqd: 0, get_query: gq },
				render_input: true, only_input: false,
			});
			this.ap_group_ctrl.get_query = gq;
			this.ap_group_ctrl.refresh();
		}
		if (!this.ap_item_ctrl) {
			const gq = () => {
				const comp = this.doc.company || this.defaults.company || "";
				return { or_filters: [["Item", "bfel_company", "=", comp], ["Item", "bfel_company_null", "=", 0]] };
			};
			this.ap_item_ctrl = frappe.ui.form.make_control({
				parent: this.$body.find("#ef-ap-item-ctrl")[0],
				df: { only_select: 1, label: "Ítem", fieldtype: "Link", fieldname: "ap_item", options: "Item", reqd: 0, get_query: gq },
				render_input: true, only_input: false,
			});
			this.ap_item_ctrl.get_query = gq;
			this.ap_item_ctrl.refresh();
		}

		this.$body.find("#ef-ap-btn-search").off("click").on("click", () => this._search_pricing_rows());
		this.$body.find("#ef-ap-btn-apply").off("click").on("click", () => this._apply_pricing_prices());
		this.$body.find("#ef-ap-mark-all").off("click").on("click", () => {
			this.$body.find("#ef-ap-tbody .ef-ap-row-check").prop("checked", true);
			this._update_ap_selected_count();
		});
		this.$body.find("#ef-ap-unmark-all").off("click").on("click", () => {
			this.$body.find("#ef-ap-tbody .ef-ap-row-check").prop("checked", false);
			this._update_ap_selected_count();
		});
		this.$body.find("#ef-ap-select-all").off("change").on("change", (e) => {
			this.$body.find("#ef-ap-tbody .ef-ap-row-check").prop("checked", $(e.currentTarget).prop("checked"));
			this._update_ap_selected_count();
		});
		this.$body.find("#ef-ap-apply-util").off("click").on("click", () => {
			const g = parseFloat(this.$body.find("#ef-ap-util-global").val()) || 0;
			const basis = this.$body.find("#ef-ap-cost-basis").val();
			this.$body.find("#ef-ap-tbody tr[data-item]").each((_, tr) => {
				const $tr = $(tr);
				const baseCost = parseFloat($tr.attr(`data-costo-${basis}`)) || 0;
				$tr.find(".ef-ap-cost-input").val(baseCost ? baseCost.toFixed(4) : "");
				$tr.find(".ef-ap-util-input").val(g);
				this._recalc_pricing_row($tr);
			});
		});
		this.$body.on("input", ".ef-ap-cost-input, .ef-ap-util-input", (e) => {
			this._recalc_pricing_row($(e.currentTarget).closest("tr"));
		});
		// Redondeo → sólo recalcular en el cliente (no cambia costos ni precios base).
		this.$body.on("change", "#ef-ap-round-step, #ef-ap-round-mode", () => {
			this.$body.find("#ef-ap-tbody tr[data-item]").each((_, tr) => this._recalc_pricing_row($(tr)));
		});
		// Base de costo o lista de precios → recargar el grid automáticamente si ya hay resultados.
		this.$body.on("change", "#ef-ap-cost-basis, #ef-ap-price-list", () => {
			if (this.$body.find("#ef-ap-tbody tr[data-item]").length) this._search_pricing_rows();
		});
		this.$body.on("change", "#ef-ap-tbody .ef-ap-row-check", () => this._update_ap_selected_count());

		// Bind automatic item code checkbox logic
		this.$body.on("change", "#ef-maint-item-auto-code", (e) => {
			const checked = $(e.currentTarget).prop("checked");
			if (checked) {
				this.$body.find("#ef-maint-item-code").val("").prop("disabled", true).attr("placeholder", "(Código Automático)");
			} else {
				this.$body.find("#ef-maint-item-code").prop("disabled", false).attr("placeholder", "Ej. PROD-001");
			}
		});

		// Gestionado por → sincronizar checkbox ¿Inventariable?
		this.$body.on("change", "#ef-maint-item-gestionado-por", (e) => {
			const val = $(e.currentTarget).val();
			const forced = val === "Serie" || val === "Lote";
			this.$body.find("#ef-maint-item-is-stock")
				.prop("checked", forced || this.$body.find("#ef-maint-item-is-stock").prop("checked"))
				.prop("disabled", forced);
			if (forced) this.$body.find("#ef-maint-item-is-stock").prop("checked", true);
		});

		// Auto-sync: descripción siempre = item_name al escribir
		this.$body.on("input", "#ef-maint-item-name", (e) => {
			this.$body.find("#ef-maint-item-desc").val($(e.target).val());
		});

		// Sub-tab switching
		this.$body.on("click", ".ef-maint-tab-btn", (e) => {
			const btn = e.currentTarget;
			const tab = $(btn).data("maint-tab");
			const goTab = () => {
				this.$body.find(".ef-maint-tab-btn").removeClass("ef-tab-active");
				$(btn).addClass("ef-tab-active");
				this.$body.find(".ef-maint-tab-content").hide();
				this.$body.find(`#ef-maint-tab-${tab}`).show();
				this._on_maint_tab_switch(tab);
			};
			// Aviso si la pestaña actual (Clientes / Productos) tiene cambios sin guardar
			const cur = this.$body.find(".ef-maint-tab-btn.ef-tab-active").data("maint-tab");
			const kind = { clientes: "cust", productos: "item", proveedores: "supp", "listas-materiales": "lm" }[cur] || "";
			if (kind && cur !== tab) this._ml_guard(kind, goTab); else goTab();
		});

		// ── Customers (búsqueda-primero, estilo SAP) ──
		this.$body.find("#ef-maint-cust-btn-search").on("click", () => {
			this._search_maint_customers();
		});

		this.$body.find("#ef-maint-cust-btn-all").on("click", () => {
			this._ml_open_advanced("cust");
		});

		this.$body.find("#ef-maint-cust-btn-new").on("click", () => {
			this._ml_guard("cust", () => {
				this._clear_maint_cust_form();
				this._set_maint_cust_form_mode("create");
				this.$body.find("#ef-maint-tab-clientes .ef-ml-grid").addClass("ef-ml-form-on");
				this._ml_scroll_top();
			});
		});

		this.$body.find("#ef-maint-cust-btn-save").on("click", () => {
			this._save_maint_customer();
		});

		this.$body.find("#ef-maint-cust-receptor").on("change", (e) => {
			this._lookup_maint_cust_name(e.target.value);
			this._ml_check_dup_customer(e.target.value);
		});

		// ── Products (búsqueda-primero, estilo SAP) ──
		this.$body.find("#ef-maint-item-btn-search").on("click", () => {
			this._search_maint_items();
		});

		this.$body.find("#ef-maint-item-btn-all").on("click", () => {
			this._ml_open_advanced("item");
		});

		this.$body.find("#ef-maint-item-btn-new").on("click", () => {
			this._ml_guard("item", () => {
				this._clear_maint_item_form();
				this._set_maint_item_form_mode("create");
				this.$body.find("#ef-maint-tab-productos .ef-ml-grid").addClass("ef-ml-form-on");
				this._ml_scroll_top();
			});
		});

		this.$body.on("blur", "#ef-maint-item-code, #ef-maint-item-name", () => this._ml_check_dup_item());

		this.$body.find("#ef-maint-item-btn-save").on("click", () => {
			this._save_maint_item();
		});

		// ── Listas de Materiales (búsqueda-primero, estilo SAP) ──
		this.$body.find("#ef-maint-lm-btn-search").on("click", () => {
			this._search_maint_lms();
		});

		this.$body.find("#ef-maint-lm-btn-all").on("click", () => {
			this._ml_open_advanced("lm");
		});

		this.$body.find("#ef-maint-lm-btn-new").on("click", () => {
			this._ml_guard("lm", () => {
				this._clear_maint_lm_form();
				this._set_maint_lm_form_mode("create");
				this.$body.find("#ef-maint-tab-listas-materiales .ef-ml-grid").addClass("ef-ml-form-on");
				this._ml_scroll_top();
			});
		});

		this.$body.find("#ef-maint-lm-btn-save").on("click", () => {
			this._save_maint_lm();
		});

		this.$body.find("#ef-maint-lm-btn-delete").on("click", () => {
			this._delete_maint_lm();
		});

		this._setup_ac(this.$body.find("#ef-maint-lm-padre-search"), "Item", (value, description) => {
			if (this._maint_lm_form) {
				this._maint_lm_form.item_code = value;
				this._maint_lm_form.item_name = description;
			}
		});

		this._setup_ac(this.$body.find("#ef-maint-lm-comp-search"), "Item", (value, description) => {
			this._maint_lm_add_component(value, description);
			this.$body.find("#ef-maint-lm-comp-search").val("");
		});

		this.$body.on("change", "input[name='ef-maint-lm-modo']", (e) => {
			if (this._maint_lm_form) this._maint_lm_form.modo_stock = e.target.value;
		});

		this.$body.on("input", ".ef-maint-lm-qty", (e) => {
			const uid = $(e.target).closest("tr").data("row-id");
			const row = (this._maint_lm_form.items || []).find((r) => r.uid === uid);
			if (row) row.qty = $(e.target).val();
		});

		this.$body.on("click", ".ef-maint-lm-remove", (e) => {
			const uid = $(e.currentTarget).data("remove");
			this._maint_lm_form.items = (this._maint_lm_form.items || []).filter((r) => r.uid !== uid);
			this._render_maint_lm_rows();
		});

		// ── Artículos en Par / Alternativos ──
		this._setup_ac(this.$body.find("#ef-maint-item-par-search"), "Item", (value) => {
			this._maint_add_relation("Par", value);
			this.$body.find("#ef-maint-item-par-search").val("");
		});

		this._setup_ac(this.$body.find("#ef-maint-item-alt-search"), "Item", (value) => {
			this._maint_add_relation("Alternativo", value);
			this.$body.find("#ef-maint-item-alt-search").val("");
		});

		this.$body.on("click", ".ef-maint-relation-remove", (e) => {
			this._maint_remove_relation($(e.currentTarget).data("remove"));
		});

		// ── Prices ──
		let priceTimer = null;
		this.$body.find(".ef-maint-prices-filter").on("input", () => {
			clearTimeout(priceTimer);
			priceTimer = setTimeout(() => {
				this._load_maint_prices();
			}, 250);
		});

		this.$body.find("#ef-maint-price-list-select").on("change", () => {
			this._sync_precios_controls();
			this._load_maint_prices();
		});

		this.$body.find("#ef-maint-prices-f-familia").on("change", () => {
			this._sync_precios_controls();
			this._load_maint_prices();
		});

		this.$body.find("#ef-maint-prices-familia-apply").on("click", () => this._apply_precio_familia());

		// ── Familias ──
		let famTimer = null;
		this.$body.find("#ef-fam-search").on("input", () => {
			clearTimeout(famTimer);
			famTimer = setTimeout(() => this._load_familias_maint(), 250);
		});
		this.$body.find("#ef-fam-btn-new").on("click", () => this._familia_dialog(null, true));

		// ── Grupo de Ítems ──
		this.$body.find("#ef-ig-btn-new").on("click", () => this._item_group_dialog(null, true));

		this.$body.find("#ef-maint-prices-select-all").on("change", (e) => {
			const checked = $(e.target).prop("checked");
			this.$body.find(".ef-price-chk").prop("checked", checked);
			this._update_maint_prices_selected_count();
		});

		this.$body.find("#ef-maint-prices-btn-mark-all").on("click", () => {
			this.$body.find(".ef-price-chk, #ef-maint-prices-select-all").prop("checked", true);
			this._update_maint_prices_selected_count();
		});

		this.$body.find("#ef-maint-prices-btn-unmark-all").on("click", () => {
			this.$body.find(".ef-price-chk, #ef-maint-prices-select-all").prop("checked", false);
			this._update_maint_prices_selected_count();
		});

		this.$body.find("#ef-maint-prices-btn-export").on("click", () => {
			const names = this.$body.find(".ef-price-chk:checked").map((_, el) => $(el).data("code")).get();
			if (!names.length) {
				frappe.show_alert({ message: "Seleccione al menos un producto para exportar.", indicator: "orange" });
				return;
			}
			this._export_maint_prices_excel(names);
		});

		this.$body.find("#ef-maint-cust-btn-delete").on("click", () => {
			this._delete_maint_customer();
		});

		this.$body.find("#ef-maint-item-btn-delete").on("click", () => {
			this._delete_maint_item();
		});

		this.$body.find("#ef-maint-item-btn-print-label").on("click", () => {
			this._imprimir_etiqueta_maint_item(false);
		});
		this.$body.find("#ef-maint-item-btn-preview-label").on("click", () => {
			this._imprimir_etiqueta_maint_item(true);
		});

		// ── Suppliers (búsqueda-primero, estilo SAP) ──
		this.$body.find("#ef-maint-supp-btn-search").on("click", () => {
			this._search_maint_suppliers();
		});

		this.$body.find("#ef-maint-supp-btn-all").on("click", () => {
			this._ml_open_advanced("supp");
		});

		this.$body.find("#ef-maint-supp-btn-new").on("click", () => {
			this._ml_guard("supp", () => {
				this._clear_maint_supp_form();
				this._set_maint_supp_form_mode("create");
				this.$body.find("#ef-maint-tab-proveedores .ef-ml-grid").addClass("ef-ml-form-on");
				this._ml_scroll_top();
			});
		});

		this.$body.find("#ef-maint-supp-nit").on("change", (e) => this._ml_check_dup_supplier(e.target.value));

		this.$body.find("#ef-maint-supp-btn-save").on("click", () => {
			this._save_maint_supplier();
		});

		this.$body.find("#ef-maint-supp-btn-delete").on("click", () => {
			this._delete_maint_supplier();
		});

		// Lista en vivo + ficha por pestañas en Clientes y Productos
		this._ml_enhance("cust");
		this._ml_enhance("item");
		this._ml_enhance("supp");
		this._ml_enhance("lm");
		this._ig_bind();
	}

	_load_maintenance_view() {
		// Default tab is Clientes
		this.$body.find(".ef-maint-tab-btn").removeClass("ef-tab-active");
		this.$body.find('.ef-maint-tab-btn[data-maint-tab="clientes"]').addClass("ef-tab-active");
		this.$body.find(".ef-maint-tab-content").hide();
		this.$body.find("#ef-maint-tab-clientes").show();
		this._on_maint_tab_switch("clientes");
	}

	_on_maint_tab_switch(tab) {
		if (tab === "clientes") {
			this._clear_maint_cust_form();
			this._set_maint_cust_form_mode("search");
			this._ml_refresh("cust");
		} else if (tab === "productos") {
			this._clear_maint_item_form();
			this._set_maint_item_form_mode("search");
			this._ml_refresh("item");
		} else if (tab === "listas-materiales") {
			this._clear_maint_lm_form();
			this._set_maint_lm_form_mode("search");
			this._ml_refresh("lm");
		} else if (tab === "precios") {
			this._load_price_lists_dropdown_then_load_prices();
		} else if (tab === "familias") {
			this._load_familias_maint();
		} else if (tab === "grupo-items") {
			this._load_item_groups_maint();
		} else if (tab === "asignacion-precios") {
			this._load_pricing_assignment();
		} else if (tab === "proveedores") {
			this._clear_maint_supp_form();
			this._set_maint_supp_form_mode("search");
			this._ml_refresh("supp");
		}
	}

	// ── Price Lists Dropdown ──

	_load_price_lists_dropdown_then_load_prices() {
		const $select = this.$body.find("#ef-maint-price-list-select");
		const previa = $select.val() || "";
		$select.empty().append('<option value="">Cargando listas...</option>');

		frappe.call({
			method: "facex_multi.api.item.get_price_lists",
			args: { company: this.doc.company || this.defaults.company || "" },
			callback: (r) => {
				$select.empty();
				const lists = (r.message || []).filter((l) => l.selling);
				if (lists.length === 0) {
					$select.append('<option value="">Sin listas activas</option>');
					this._load_maint_prices();
					return;
				}
				// Sin lista por defecto: el usuario debe elegirla a propósito.
				$select.append('<option value="">— Seleccione una lista de precios —</option>');
				lists.forEach((list) => {
					const label = `${list.name} (${list.currency})`;
					$select.append(`<option value="${_esc(list.name)}">${_esc(label)}</option>`);
				});
				// Conserva la elección si el usuario ya había elegido una en esta sesión.
				if (previa && $select.find(`option[value="${previa}"]`).length) $select.val(previa);
				this._sync_precios_controls();
				this._load_maint_prices();
			}
		});

		// Poblar el selector de Familia (solo una vez).
		const $fam = this.$body.find("#ef-maint-prices-f-familia");
		if ($fam.length && $fam.find("option").length <= 1) {
			frappe.call({
				method: "facex_multi.api.familia.list_familia_codes",
				args: { company: this.doc.company || this.defaults.company || "" },
				callback: (r) => {
					(r.message || []).forEach((f) => {
						$fam.append(`<option value="${_esc(f.familia)}">${_esc(f.familia)}${f.descripcion ? " — " + _esc(f.descripcion) : ""}</option>`);
					});
					this._aplicar_familia_pendiente();
				},
			});
		} else {
			this._aplicar_familia_pendiente();
		}
	}

	// Atajo desde Familias: abre Precios con la familia ya filtrada. La lista
	// de precios la elige el usuario.
	_ir_a_precios_familia(familia) {
		this._familia_pendiente = familia;
		this.$body.find('.ef-maint-tab-btn[data-maint-tab="precios"]').trigger("click");
	}

	_aplicar_familia_pendiente() {
		const fam = this._familia_pendiente;
		if (!fam) return;
		const $fam = this.$body.find("#ef-maint-prices-f-familia");
		if ($fam.find(`option[value="${fam}"]`).length) {
			this._familia_pendiente = null;
			$fam.val(fam).trigger("change");
		}
	}

	// Lista obligatoria: marca el selector, habilita/inhabilita lo que depende de ella.
	_sync_precios_controls() {
		const plist = this.$body.find("#ef-maint-price-list-select").val();
		const fam = this.$body.find("#ef-maint-prices-f-familia").val();
		this.$body.find("#ef-maint-price-list-select").toggleClass("ef-invalid", !plist);
		this.$body.find("#ef-maint-prices-familia-apply").prop("disabled", !(plist && fam));
		this.$body.find("#ef-maint-prices-btn-mark-all, #ef-maint-prices-btn-unmark-all, #ef-maint-prices-btn-export, #ef-maint-prices-select-all").prop("disabled", !plist);
	}

	// ── Asignación de Precios por Utilidad ──

	_ap_company() {
		return this.doc.company || this.defaults.company || "";
	}

	// Redondeo del precio con IVA — espejo de facex_multi.api.utilidad._round_price
	_ap_round_price(value) {
		const step = parseFloat(this.$body.find("#ef-ap-round-step").val()) || 0;
		const mode = this.$body.find("#ef-ap-round-mode").val() || "nearest";
		if (!(step > 0)) return Math.round((value + 1e-9) * 100) / 100;
		const eps = 1e-9;
		let q = value / step;
		if (mode === "up") q = Math.ceil(q - eps);
		else if (mode === "down") q = Math.floor(q + eps);
		else q = Math.floor(q + 0.5 + eps);
		return Math.round(q * step * 100) / 100;
	}

	_ap_update_store_hint() {
		const $h = this.$body.find("#ef-ap-store-hint");
		if (this._ap_iva_inclusive) {
			$h.html('Esta lista de precios guarda el precio <b>CON IVA</b> (redondeado). El precio neto es informativo.').css("color", "#1d4ed8");
		} else {
			$h.html('Esta lista de precios guarda el precio <b>NETO</b> (= precio con IVA redondeado ÷ IVA). El precio con IVA es informativo.').css("color", "#64748b");
		}
	}

	_load_pricing_assignment() {
		const $select = this.$body.find("#ef-ap-price-list");
		$select.empty().append('<option value="">Cargando listas...</option>');
		this.$body.find("#ef-ap-tbody").html(
			'<tr><td colspan="14" style="text-align:center; color:#94a3b8; padding:20px;">Filtre por proveedor, grupo de artículos o ítem y presione Buscar.</td></tr>'
		);
		this.$body.find("#ef-ap-status").text("");
		this.$body.find("#ef-ap-util-global").val(0);
		this._ap_iva_inclusive = false;
		this._update_ap_selected_count();

		frappe.call({
			method: "facex_multi.api.item.get_price_lists",
			args: { company: this._ap_company() },
			callback: (r) => {
				$select.empty();
				const lists = (r.message || []).filter((l) => l.selling);
				const src = lists;
				if (!src.length) {
					$select.append('<option value="">Sin listas activas</option>');
				} else {
					src.forEach((l) => $select.append(`<option value="${_esc(l.name)}">${_esc(l.name)} (${_esc(l.currency)})</option>`));
				}
				frappe.call({
					method: "facex_multi.api.utilidad.get_pricing_context",
					args: { company: this._ap_company() },
					callback: (cr) => {
						const ctx = cr.message || {};
						if (ctx.iva_rate != null) this.$body.find("#ef-ap-iva").val(ctx.iva_rate);
						this._ap_iva_inclusive = !!ctx.iva_inclusive;
						this._ap_update_store_hint();
						if (ctx.default_price_list && $select.find(`option[value="${ctx.default_price_list}"]`).length) {
							$select.val(ctx.default_price_list);
						}
					},
				});
			},
		});
	}

	_search_pricing_rows() {
		const supplier = this.ap_supplier_ctrl ? this.ap_supplier_ctrl.get_value() : "";
		const item_group = this.ap_group_ctrl ? this.ap_group_ctrl.get_value() : "";
		const item_code = this.ap_item_ctrl ? this.ap_item_ctrl.get_value() : "";
		const price_list = this.$body.find("#ef-ap-price-list").val();

		if (!supplier && !item_group && !item_code) {
			frappe.show_alert({ message: "Indique un proveedor, un grupo de artículos o un ítem.", indicator: "orange" });
			return;
		}

		const $status = this.$body.find("#ef-ap-status");
		$status.text("Buscando...");

		frappe.call({
			method: "facex_multi.api.utilidad.get_pricing_rows",
			args: { company: this._ap_company(), supplier, item_group, item_code, price_list },
			freeze: true,
			freeze_message: "Cargando productos...",
			callback: (r) => {
				const data = r.message || { rows: [] };
				$status.text(data.rows.length ? `${data.rows.length} producto(s).` : "Sin productos para el filtro.");
				this._render_pricing_rows(data);
			},
		});
	}

	_render_pricing_rows(data) {
		const $tbody = this.$body.find("#ef-ap-tbody");
		const rows = data.rows || [];
		const cur = data.currency || "GTQ";
		const basis = this.$body.find("#ef-ap-cost-basis").val();
		const globalUtil = parseFloat(this.$body.find("#ef-ap-util-global").val()) || 0;
		if (data.iva_rate != null) this.$body.find("#ef-ap-iva").val(data.iva_rate);
		if (data.iva_inclusive != null) this._ap_iva_inclusive = !!data.iva_inclusive;
		this._ap_update_store_hint();
		this.$body.find("#ef-ap-select-all").prop("checked", false);

		if (!rows.length) {
			$tbody.html('<tr><td colspan="14" style="text-align:center; color:#94a3b8; padding:20px;">Sin resultados.</td></tr>');
			this._update_ap_selected_count();
			return;
		}

		const gs = "background:#eef2ff;";   // grupo "Nuevo precio"
		const as = "background:#f8fafc;";   // grupo "Situación actual"
		$tbody.html(rows.map((r) => {
			const baseKey = { estandar: r.costo_estandar, ponderado: r.costo_ponderado, ultima_compra: r.costo_ultima_compra }[basis] || 0;
			return `
			<tr data-item="${_esc(r.item_code)}" data-cur="${_esc(cur)}" data-precio-actual="${r.precio_actual}"
				data-costo-estandar="${r.costo_estandar}" data-costo-ponderado="${r.costo_ponderado}" data-costo-ultima_compra="${r.costo_ultima_compra}">
				<td class="ef-td" style="text-align:center;"><input type="checkbox" class="ef-ap-row-check" /></td>
				<td class="ef-td" style="font-weight:600;">${_esc(r.item_code)}</td>
				<td class="ef-td">${_esc(r.item_name)}</td>
				<td class="ef-td ef-td-num" style="font-family:monospace;">${_fmtCurrency(r.costo_estandar, cur)}</td>
				<td class="ef-td ef-td-num" style="font-family:monospace;">${_fmtCurrency(r.costo_ponderado, cur)}</td>
				<td class="ef-td ef-td-num" style="font-family:monospace;">${_fmtCurrency(r.costo_ultima_compra, cur)}</td>
				<td class="ef-td ef-td-num" style="${gs}"><input type="number" class="ef-input ef-ap-cost-input" style="width:100px; text-align:right; font-size:12px; padding:3px 6px;" min="0" step="any" value="${baseKey ? Number(baseKey).toFixed(4) : ''}" /></td>
				<td class="ef-td ef-td-num" style="${gs}"><input type="number" class="ef-input ef-ap-util-input" style="width:66px; text-align:right; font-size:12px; padding:3px 6px;" min="0" step="any" value="${globalUtil}" /></td>
				<td class="ef-td ef-td-num ef-ap-neto" style="font-family:monospace; font-weight:700; ${gs}">—</td>
				<td class="ef-td ef-td-num ef-ap-iva-val" style="font-family:monospace; font-weight:700; ${gs}">—</td>
				<td class="ef-td ef-td-num ef-ap-actual-neto" style="font-family:monospace; color:#64748b; ${as}">—</td>
				<td class="ef-td ef-td-num ef-ap-actual-iva" style="font-family:monospace; color:#64748b; ${as}">—</td>
				<td class="ef-td ef-td-num ef-ap-costo-base" style="font-family:monospace; color:#64748b; ${as}">—</td>
				<td class="ef-td ef-td-num ef-ap-util-actual" style="font-family:monospace; ${as}">—</td>
			</tr>`;
		}).join(""));

		$tbody.find("tr[data-item]").each((_, tr) => this._recalc_pricing_row($(tr)));
		this._update_ap_selected_count();
	}

	_recalc_pricing_row($tr) {
		const cost = parseFloat($tr.find(".ef-ap-cost-input").val()) || 0;
		const util = parseFloat($tr.find(".ef-ap-util-input").val()) || 0;
		const iva = parseFloat(this.$body.find("#ef-ap-iva").val()) || 0;
		const cur = $tr.attr("data-cur") || "GTQ";
		const factor = 1 + iva / 100;
		const netoBruto = cost * (1 + util / 100);
		const conIva = this._ap_round_price(netoBruto * factor);
		const neto = factor ? conIva / factor : conIva;   // deriva del con-IVA ya redondeado
		$tr.attr("data-neto", neto);
		$tr.attr("data-con-iva", conIva);
		$tr.attr("data-costo", cost);
		$tr.find(".ef-ap-neto").text(cost ? _fmtCurrency(neto, cur) : "—");
		$tr.find(".ef-ap-iva-val").text(cost ? _fmtCurrency(conIva, cur) : "—");

		// ── Grupo "Situación actual": precio vigente (neto y c/IVA), costo base y utilidad ──
		const basis = this.$body.find("#ef-ap-cost-basis").val();
		const costoBase = parseFloat($tr.attr(`data-costo-${basis}`)) || 0;
		const precioActual = parseFloat($tr.attr("data-precio-actual")) || 0;
		// Item Price guarda c/IVA si la lista es inclusiva; si no, guarda el neto.
		const precioActualNeto = (this._ap_iva_inclusive && factor) ? precioActual / factor : precioActual;
		const precioActualConIva = (this._ap_iva_inclusive) ? precioActual : precioActual * factor;
		$tr.find(".ef-ap-actual-neto").text(precioActual ? _fmtCurrency(precioActualNeto, cur) : "—");
		$tr.find(".ef-ap-actual-iva").text(precioActual ? _fmtCurrency(precioActualConIva, cur) : "—");
		$tr.find(".ef-ap-costo-base").text(costoBase ? _fmtCurrency(costoBase, cur) : "—");
		if (costoBase > 0 && precioActual > 0) {
			const utilActual = (precioActualNeto - costoBase) / costoBase * 100;
			const col = utilActual < 0 ? "var(--ef-danger)" : (utilActual < 5 ? "#b45309" : "var(--ef-success)");
			$tr.find(".ef-ap-util-actual").text(_fmt(utilActual) + "%").css({ color: col, "font-weight": 700 });
		} else {
			$tr.find(".ef-ap-util-actual").text("—").css({ color: "#94a3b8", "font-weight": 400 });
		}
	}

	_update_ap_selected_count() {
		const n = this.$body.find("#ef-ap-tbody .ef-ap-row-check:checked").length;
		this.$body.find("#ef-ap-selected-count").text(`${n} seleccionado(s)`);
	}

	_apply_pricing_prices() {
		const price_list = this.$body.find("#ef-ap-price-list").val();
		if (!price_list) {
			frappe.show_alert({ message: "Seleccione una lista de precios.", indicator: "orange" });
			return;
		}
		const rows = [];
		this.$body.find("#ef-ap-tbody tr[data-item]").each((_, tr) => {
			const $tr = $(tr);
			if (!$tr.find(".ef-ap-row-check").prop("checked")) return;
			const costo = parseFloat($tr.find(".ef-ap-cost-input").val()) || 0;
			const util_pct = parseFloat($tr.find(".ef-ap-util-input").val()) || 0;
			const neto = parseFloat($tr.attr("data-neto")) || 0;
			rows.push({ item_code: $tr.attr("data-item"), costo, util_pct, neto });
		});
		if (!rows.length) {
			frappe.show_alert({ message: "Marque al menos un producto.", indicator: "orange" });
			return;
		}
		const sinCosto = rows.filter((r) => !(r.costo > 0)).length;
		if (sinCosto === rows.length) {
			frappe.show_alert({ message: "Ninguna fila seleccionada tiene un costo válido (> 0).", indicator: "orange" });
			return;
		}
		// Ítems que quedarían al costo (utilidad 0) o por debajo — requieren confirmación explícita.
		const alCosto = rows.filter((r) => r.costo > 0 && r.neto <= r.costo + 0.005).map((r) => r.item_code);
		const guardar = this.$body.find("#ef-ap-save-cost").prop("checked") ? 1 : 0;
		const round_step = parseFloat(this.$body.find("#ef-ap-round-step").val()) || 0;
		const round_mode = this.$body.find("#ef-ap-round-mode").val() || "nearest";
		const modeLbl = { up: "hacia arriba", down: "hacia abajo", nearest: "al más cercano" }[round_mode];
		const queGraba = this._ap_iva_inclusive
			? "el precio <b>CON IVA</b> (redondeado)"
			: "el precio <b>NETO</b> (derivado del precio con IVA redondeado)";

		const warnAlCosto = alCosto.length
			? `<div style="color:#b91c1c; font-weight:700;">⚠ ${alCosto.length === 1 ? "Este ítem quedaría" : "Estos ítems quedarían"} al costo (utilidad 0) o por debajo:</div>`
			+ `<div style="margin:3px 0 6px; font-family:monospace;">${alCosto.map(_esc).join(", ")}</div>`
			+ `<div>¿Está seguro de venderlo${alCosto.length === 1 ? "" : "s"} así?</div><hr style="margin:10px 0; border:none; border-top:1px solid var(--ef-border);">`
			: "";

		frappe.confirm(
			warnAlCosto
			+ `Se asignará ${queGraba} a <b>${rows.length - sinCosto}</b> producto(s) en la lista <b>${_esc(price_list)}</b>.`
			+ (round_step > 0 ? `<br>El precio con IVA se redondea a <b>${round_step.toFixed(2)}</b> ${modeLbl}.` : `<br>El precio con IVA se deja a 2 decimales.`)
			+ (sinCosto ? `<br><span style="color:#b45309;">${sinCosto} fila(s) sin costo válido se omitirán.</span>` : "")
			+ (guardar ? `<br>También se guardará el costo usado como Costo Estándar del producto.` : ""),
			() => {
				frappe.call({
					method: "facex_multi.api.utilidad.apply_utility_prices",
					args: {
						rows_json: JSON.stringify(rows),
						price_list,
						company: this._ap_company(),
						guardar_costo_estandar: guardar,
						round_step,
						round_mode,
					},
					freeze: true,
					freeze_message: "Aplicando precios...",
					callback: (r) => {
						const res = r.message || { updated: [], errors: [] };
						frappe.show_alert({
							message: `${res.updated.length} precio(s) actualizado(s).` + (res.errors.length ? ` ${res.errors.length} con error.` : ""),
							indicator: res.errors.length ? "orange" : "green",
						}, 7);
						if (res.errors.length) {
							frappe.msgprint({
								title: "Errores al asignar precios",
								message: res.errors.map((e) => `<b>${_esc(e.item_code)}</b>: ${_esc(e.error)}`).join("<br>"),
								indicator: "orange",
							});
						}
						this._search_pricing_rows();
					},
				});
			}
		);
	}

	// ═══════════════════════════════════════════════════════════════════════
	// Mantenimiento de Clientes y Productos: lista en vivo + ficha por pestañas
	// Reusa todos los controles y funciones de guardado existentes; solo
	// reorganiza la pantalla (ver _ml_enhance) y agrega la búsqueda mientras
	// se escribe, duplicar, guardar y crear otro, validación y aviso de cambios.
	// ═══════════════════════════════════════════════════════════════════════

	_ml_cfg(kind) {
		if (kind === "cust") {
			return {
				kind, p: "cust", tab: "#ef-maint-tab-clientes", maintTab: "clientes",
				method: "facex_multi.api.customer.search_customers_maintenance",
				noun: ["cliente", "clientes"],
				chips: [["", "Todos"], ["activos", "Activos"], ["inactivos", "Inactivos"], ["sin_nit", "Sin NIT"]],
				fields: [["texto", "Todo"], ["nombre", "Nombre"], ["nit", "NIT / Identificación"], ["codigo", "Código"], ["grupo", "Grupo"]],
				placeholder: "Escriba nombre, NIT, código o teléfono…",
				row: (c) => ({
					title: c.customer_name || c.name,
					sub: [c.name !== c.customer_name ? c.name : "", c.tax_id, c.customer_group].filter(Boolean).join(" · "),
					off: !!c.disabled, tag: "",
				}),
				load: (n) => this._load_maint_customer_details(n),
				current: () => this._current_maint_cust_name,
				clear: () => this._clear_maint_cust_form(),
				setMode: (m) => this._set_maint_cust_form_mode(m),
				canCreate: () => !!(this.perms && this.perms.crea_clientes),
				advanced: (f) => this._open_maint_cust_browser(f),
				advancedKeys: { texto: "nombre", nombre: "nombre", nit: "nit", codigo: "codigo", grupo: "grupo" },
				panes: [["general", "General"], ["contacto", "Contacto y dirección"], ["comercial", "Comercial"]],
			};
		}
		if (kind === "supp") {
			return {
				kind, p: "supp", tab: "#ef-maint-tab-proveedores", maintTab: "proveedores",
				method: "facex_multi.api.purchase.search_suppliers_maintenance",
				noun: ["proveedor", "proveedores"],
				chips: [["", "Todos"], ["activos", "Activos"], ["inactivos", "Inactivos"], ["sin_nit", "Sin NIT"]],
				fields: [["texto", "Todo"], ["nombre", "Nombre"], ["nit", "NIT / ID Fiscal"], ["codigo", "Código"]],
				placeholder: "Escriba nombre, NIT o teléfono…",
				row: (x) => ({
					title: x.supplier_name || x.name,
					sub: [x.name !== x.supplier_name ? x.name : "", x.tax_id, x.custom_telefono].filter(Boolean).join(" · "),
					off: !!x.disabled, tag: "",
				}),
				load: (n) => this._load_maint_supp_form(n),
				current: () => this._current_maint_supp,
				clear: () => this._clear_maint_supp_form(),
				setMode: (m) => this._set_maint_supp_form_mode(m),
				canCreate: () => !!(this.perms && this.perms.crea_proveedores),
				advanced: (f) => this._open_maint_supp_browser(f),
				advancedKeys: { texto: "nombre", nombre: "nombre", nit: "nit", codigo: "codigo" },
				panes: null,
			};
		}
		if (kind === "lm") {
			return {
				kind, p: "lm", tab: "#ef-maint-tab-listas-materiales", maintTab: "listas-materiales",
				method: "facex_multi.api.item.search_listas_materiales_maintenance",
				noun: ["lista de materiales", "listas de materiales"],
				chips: [["", "Todas"], ["padre", "Padre lleva stock"], ["hijos", "Hijos llevan stock"], ["inactivas", "Inactivas"]],
				fields: [["texto", "Todo"], ["nombre", "Nombre"], ["codigo", "Código"]],
				placeholder: "Escriba código o nombre del producto padre…",
				row: (x) => ({
					title: x.item_name || x.name,
					sub: [x.name, `${x.num_componentes || 0} componente(s)`].filter(Boolean).join(" · "),
					off: !!x.disabled, tag: x.modo_stock || "",
				}),
				load: (n) => this._load_maint_lm_details(n),
				current: () => (this._maint_lm_form && this._maint_lm_form.item_code) || "",
				clear: () => this._clear_maint_lm_form(),
				setMode: (m) => this._set_maint_lm_form_mode(m),
				canCreate: () => !!(this.perms && this.perms.gestiona_listas_materiales),
				advanced: (f) => this._open_maint_lm_browser(f),
				advancedKeys: { texto: "nombre", nombre: "nombre", codigo: "codigo" },
				panes: null,
			};
		}
		return {
			kind, p: "item", tab: "#ef-maint-tab-productos", maintTab: "productos",
			method: "facex_multi.api.item.search_items_maintenance",
			noun: ["producto", "productos"],
			chips: [["", "Todos"], ["activos", "Activos"], ["inactivos", "Inactivos"], ["sin_familia", "Sin familia"]],
			fields: [["texto", "Todo"], ["nombre", "Nombre"], ["codigo", "Código"], ["grupo", "Grupo"]],
			placeholder: "Escriba código, nombre o grupo…",
			row: (it) => ({
				title: it.item_name || it.name,
				sub: [it.name, it.item_group, it.stock_uom].filter(Boolean).join(" · "),
				off: !!it.disabled,
				tag: it.gestionado_por && it.gestionado_por !== "General" ? it.gestionado_por : "",
			}),
			load: (n) => this._load_maint_item_details(n),
			current: () => this._current_maint_item_code,
			clear: () => this._clear_maint_item_form(),
			setMode: (m) => this._set_maint_item_form_mode(m),
			canCreate: () => !!(this.perms && this.perms.crea_items),
			advanced: (f) => this._open_maint_item_browser(f),
			advancedKeys: { texto: "nombre", nombre: "nombre", codigo: "codigo", grupo: "grupo" },
			panes: [["general", "General"], ["inventario", "Inventario y costo"], ["extras", "Imágenes y búsqueda"], ["relaciones", "Relaciones"]],
		};
	}

	_ml_main($tab) { return $tab.find(".ef-ml-main").first(); }

	_ml_enhance(kind) {
		const cfg = this._ml_cfg(kind);
		const $tab = this.$body.find(cfg.tab);
		if (!$tab.length || $tab.data("ml-ready")) return;
		$tab.data("ml-ready", 1);
		this._ml = this._ml || {};
		this._ml_dirty = this._ml_dirty || {};
		this._ml_another = this._ml_another || {};
		this._ml[kind] = { rows: [], total: 0, seq: 0, filtro: "", timer: null };

		const $grid = $tab.children().first().addClass("ef-ml-grid").removeAttr("style");
		const $side = $grid.children().eq(0).addClass("ef-ml-side").removeAttr("style");
		const $main = $grid.children().eq(1).addClass("ef-ml-main").removeAttr("style");
		const p = cfg.p;

		// ── Panel izquierdo: búsqueda + filtros + lista ──
		const $inp = $side.find(`#ef-maint-${p}-search`);
		const $sel = $side.find(`#ef-maint-${p}-search-field`);
		$sel.html(cfg.fields.map((f) => `<option value="${f[0]}">${f[1]}</option>`).join(""));
		$inp.attr("placeholder", cfg.placeholder).attr("autocomplete", "off");
		const $inpGroup = $inp.closest(".ef-field-group");
		const $selGroup = $sel.closest(".ef-field-group");
		$inpGroup.find(".ef-label").hide();
		$selGroup.find(".ef-label").text("Buscar en");
		$inpGroup.insertBefore($selGroup);
		$side.find(`#ef-maint-${p}-btn-search`).hide();
		$side.find(`#ef-maint-${p}-btn-all`).text("Búsqueda avanzada / Exportar a Excel");
		const $status = $side.find(`#ef-maint-${p}-search-status`);
		$status.css({ "text-align": "left", "margin-top": "6px" });
		$status.before(`<div class="ef-ml-chips" id="ef-ml-chips-${p}">${cfg.chips.map((c, i) =>
			`<button type="button" class="ef-ml-chip${i === 0 ? " ef-active" : ""}" data-filtro="${c[0]}">${c[1]}</button>`).join("")}</div>`);
		$status.after(`<div class="ef-ml-list" id="ef-ml-list-${p}"></div>`);

		// ── Ficha: encabezado, pestañas y paneles ──
		const $kids = $main.children();
		const $hdr = $kids.first();
		const $foot = $kids.last().addClass("ef-ml-actions").removeAttr("style");
		const $form = $kids.slice(1, $kids.length - 1);
		$hdr.addClass("ef-ml-hdr");
		$hdr.prepend(`<button type="button" class="ef-btn ef-btn-sm ef-btn-secondary ef-ml-back" title="Volver a la lista">&larr; Lista</button>`);
		const $newBtn = $main.find(`#ef-maint-${p}-btn-new`).text("+ Nuevo");
		$newBtn.before(`<button type="button" class="ef-btn ef-btn-sm ef-btn-secondary ef-ml-btn-dup" style="display:none; margin-right:6px;" title="Crear uno nuevo partiendo de los datos de este">Duplicar</button>`);
		$foot.append("");
		$main.find(`#ef-maint-${p}-btn-save`).before(`<button type="button" class="ef-btn ef-btn-secondary ef-ml-btn-save-new" style="display:none; padding:8px 18px; margin-right:8px;">Guardar y crear otro</button>`);

		const tabsHtml = !cfg.panes ? "" : `<div class="ef-ml-tabs">${cfg.panes.map((pn, i) =>
			`<button type="button" class="ef-ml-tab${i === 0 ? " ef-active" : ""}" data-pane="${pn[0]}">${pn[1]}<span class="ef-ml-dot"></span></button>`).join("")}</div>`;
		const emptyHtml = `<div class="ef-ml-empty">
			<div style="font-size:34px; line-height:1;">${{ cust: "👤", item: "📦", supp: "🚚", lm: "🧩" }[kind]}</div>
			<div style="font-weight:700; margin:8px 0 4px;">Seleccione un ${cfg.noun[0]} de la lista</div>
			<div>o presione <b>+ Nuevo</b> para crear uno.</div></div>`;
		const $body = $(`<div class="ef-ml-body">${tabsHtml}<div class="ef-ml-panes"></div></div>`);
		const $panes = $body.find(".ef-ml-panes");
		(cfg.panes || []).forEach((pn, i) => $panes.append(`<div class="ef-ml-pane${i === 0 ? " ef-active" : ""}" data-pane="${pn[0]}"></div>`));
		const pane = (n) => $panes.find(`.ef-ml-pane[data-pane="${n}"]`);
		const grp = (sel) => $main.find(sel).first().closest(".ef-field-group");
		const unwrap = (sel, title, paneName) => {
			const $d = $main.find(sel).first();
			const $inner = $d.children("div").first();
			pane(paneName).append(`<div class="ef-ml-h">${title}</div>`, $inner.css("grid-column", "1 / -1"));
			$d.closest(".ef-field-group").remove();
		};

		if (kind === "cust") {
			pane("general").append(grp("#ef-maint-cust-name"), grp("#ef-maint-cust-ident"), grp("#ef-maint-cust-receptor"), grp("#ef-maint-cust-group-ctrl"),
				// Multimoneda: moneda de facturación del cliente (oculta si la compañía no es multimoneda)
				grp("#ef-maint-cust-moneda"), grp("#ef-maint-cust-multimoneda"));
			grp("#ef-maint-cust-receptor").append(`<div class="ef-ml-warn" id="ef-ml-dup-cust" style="display:none;"></div>`);
			unwrap("#ef-maint-cust-contacto-section", "Contacto", "contacto");
			unwrap("#ef-maint-cust-direccion-section", "Dirección", "contacto");
			unwrap("#ef-maint-cust-terminos-section", "Términos y condiciones", "comercial");
		} else if (kind === "supp") {
			$main.find("#ef-maint-supp-nit").parent().append(`<div class="ef-ml-warn" id="ef-ml-dup-supp" style="display:none;"></div>`);
		} else if (kind === "lm") {
			// sin ajustes: la ficha ya es corta
		} else {
			pane("general").append(grp("#ef-maint-item-code"), grp("#ef-maint-item-name"), grp("#ef-maint-item-uom-ctrl"),
				grp("#ef-maint-item-group-ctrl"), grp("#ef-maint-item-familia-ctrl"), grp("#ef-maint-item-tipo-familia"), grp("#ef-maint-item-desc"));
			grp("#ef-maint-item-code").append(`<div class="ef-ml-warn" id="ef-ml-dup-item" style="display:none;"></div>`);
			pane("inventario").append(grp("#ef-maint-item-gestionado-por"), grp("#ef-maint-item-is-stock"), grp("#ef-maint-item-costo-estandar"));
			pane("extras").append(grp("#ef-maint-item-images-body"), grp("#ef-maint-item-keywords"));
			const $rel = $main.find("#ef-maint-item-relations-wrap").css({ "border-top": "none", "padding-top": 0 });
			pane("relaciones").append($rel, `<div class="ef-ml-note">Guarde el producto para configurar sus artículos en par y alternativos.</div>`);
		}
		$form.first().before($body);
		if (cfg.panes) $form.remove(); else { $panes.remove(); $body.append($form); }
		$body.before(emptyHtml);
		// El LM marca cambios al quitar un componente (no dispara input/change)
		$main.on("click", ".ef-maint-lm-remove", () => { this._ml_dirty[kind] = true; });

		// ── Eventos ──
		const run = () => this._ml_search(kind, false);
		$inp.on("input", () => {
			clearTimeout(this._ml[kind].timer);
			this._ml[kind].timer = setTimeout(run, 250);
		});
		$inp.on("keydown", (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				clearTimeout(this._ml[kind].timer);
				const $first = this.$body.find(`#ef-ml-list-${p} .ef-ml-row`).first();
				if ($first.length) $first.trigger("click"); else run();
			}
		});
		$sel.on("change", run);
		$side.on("click", ".ef-ml-chip", (e) => {
			this._ml[kind].filtro = $(e.currentTarget).data("filtro") || "";
			$side.find(".ef-ml-chip").removeClass("ef-active");
			$(e.currentTarget).addClass("ef-active");
			run();
		});
		$side.on("click", ".ef-ml-row", (e) => {
			const name = $(e.currentTarget).data("name");
			this._ml_guard(kind, () => {
				cfg.load(name);
				$grid.addClass("ef-ml-form-on");
				this._ml_scroll_top();
			});
		});
		$side.on("click", ".ef-ml-more", () => this._ml_search(kind, true));
		$side.on("click", ".ef-ml-new-inline", () => $newBtn.trigger("click"));
		$main.on("click", ".ef-ml-back", () => this._ml_guard(kind, () => {
			cfg.clear();
			cfg.setMode("search");
			$grid.removeClass("ef-ml-form-on");
		}));
		$main.on("click", ".ef-ml-tab", (e) => this._ml_pane(kind, $(e.currentTarget).data("pane")));
		$main.on("click", ".ef-ml-btn-dup", () => this._ml_duplicate(kind));
		$main.on("click", ".ef-ml-btn-save-new", () => {
			this._ml_another[kind] = true;
			this.$body.find(`#ef-maint-${p}-btn-save`).trigger("click");
		});
		// Cambios sin guardar + quitar el rojo al corregir
		$main.on("input change", "input, select, textarea", (e) => {
			if ($(e.target).is("#ef-maint-item-par-search, #ef-maint-item-alt-search, #ef-maint-item-par-twoway, #ef-maint-item-alt-twoway")) return;
			this._ml_dirty[kind] = true;
			$(e.target).removeClass("ef-ml-invalid");
		});
		$main.on("click", ".ef-ml-dup-open", (e) => {
			const name = $(e.currentTarget).data("name");
			this._ml_guard(kind, () => cfg.load(name));
		});
		$(window).off(`beforeunload.ml${kind}`).on(`beforeunload.ml${kind}`, () => {
			if (this._ml_dirty[kind] && $tab.is(":visible")) return "Hay cambios sin guardar.";
		});
		this._ml_search(kind, false);
		this._ml_mode_ui(kind, "search");
	}

	// Búsqueda avanzada (el popup de siempre con filtros por columna y Excel),
	// partiendo de lo que hay escrito en el buscador.
	_ml_open_advanced(kind) {
		const cfg = this._ml_cfg(kind);
		const txt = (this.$body.find(`#ef-maint-${cfg.p}-search`).val() || "").trim();
		const field = this.$body.find(`#ef-maint-${cfg.p}-search-field`).val() || "texto";
		const filters = {};
		if (txt) filters[cfg.advancedKeys[field] || "nombre"] = txt;
		cfg.advanced(filters);
	}

	_ml_scroll_top() {
		try { window.scrollTo({ top: 0, behavior: "smooth" }); } catch (e) { /* sin scroll */ }
	}

	_ml_guard(kind, fn) {
		if (this._ml_dirty && this._ml_dirty[kind]) {
			frappe.confirm("Hay cambios sin guardar. ¿Descartarlos y continuar?", () => { this._ml_dirty[kind] = false; fn(); });
		} else {
			fn();
		}
	}

	_ml_clean(kind) {
		if (!this._ml_dirty) return;
		this._ml_dirty[kind] = false;
		// Los controles Link disparan "change" al cargarse; se limpia otra vez
		// cuando ya terminaron para no avisar de cambios que el usuario no hizo.
		clearTimeout(this._ml_clean_t && this._ml_clean_t[kind]);
		this._ml_clean_t = this._ml_clean_t || {};
		this._ml_clean_t[kind] = setTimeout(() => { this._ml_dirty[kind] = false; }, 700);
	}

	_ml_pane(kind, name) {
		if (!this._ml_cfg(kind).panes) return;
		const $main = this._ml_main(this.$body.find(this._ml_cfg(kind).tab));
		$main.find(".ef-ml-tab").removeClass("ef-active").filter(`[data-pane="${name}"]`).addClass("ef-active");
		$main.find(".ef-ml-pane").removeClass("ef-active").filter(`[data-pane="${name}"]`).addClass("ef-active");
	}

	// Llamado desde _set_maint_*_form_mode: ajusta botones y estado vacío.
	_ml_mode_ui(kind, mode) {
		const cfg = this._ml_cfg(kind);
		const $tab = this.$body.find(cfg.tab);
		const $main = this._ml_main($tab);
		if (!$main.length || !$tab.data("ml-ready")) return;
		$main.attr("data-mode", mode);
		$main.find(".ef-ml-empty").toggle(mode === "search");
		$main.find(".ef-ml-body").toggle(mode !== "search");
		$main.find(".ef-ml-btn-dup").toggle(mode === "edit" && cfg.canCreate());
		$main.find(".ef-ml-btn-save-new").toggle(mode === "create");
		$main.find(".ef-ml-hdr .ef-ml-title-hint").remove();
		if (mode === "search") $tab.find(".ef-ml-grid").removeClass("ef-ml-form-on");
		$main.find(".ef-ml-tab").removeClass("ef-invalid-tab");
		if (cfg.panes) this._ml_pane(kind, cfg.panes[0][0]);
		this._ml_clean(kind);
		this._ml_mark_active(kind);
	}

	_ml_mark_active(kind) {
		const cfg = this._ml_cfg(kind);
		const cur = cfg.current();
		this.$body.find(`#ef-ml-list-${cfg.p} .ef-ml-row`).each((_, el) => {
			$(el).toggleClass("ef-active", !!cur && $(el).data("name") === cur);
		});
	}

	_ml_search(kind, append) {
		const cfg = this._ml_cfg(kind);
		const st = this._ml[kind];
		if (!st) return;
		const p = cfg.p;
		// Sin permiso no se consulta: el servidor lo rechazaría (403) en cada carga del Clásico.
		const flag = { supp: "puede_compras", lm: "gestiona_listas_materiales" }[kind];
		if (flag && !(this.perms || {})[flag]) {
			this.$body.find(`#ef-maint-${p}-search-status`).text("Sin permiso para consultar.");
			return;
		}
		const txt = (this.$body.find(`#ef-maint-${p}-search`).val() || "").trim();
		const field = this.$body.find(`#ef-maint-${p}-search-field`).val() || "texto";
		const seq = ++st.seq;
		const args = {
			company: this.doc.company || this.defaults.company || "",
			start: append ? st.rows.length : 0,
			page_length: 20,
			filtro: st.filtro || "",
		};
		if (txt) args[field] = txt;
		const $status = this.$body.find(`#ef-maint-${p}-search-status`);
		$status.text("Buscando…");
		frappe.call({
			// silent: la lista se precarga al abrir el Clásico aunque el usuario no tenga
			// ese mantenimiento (proveedores, listas de materiales): sin el error emergente.
			method: cfg.method, args, type: "GET", freeze: false, no_spinner: true, silent: true,
			callback: (r) => {
				if (seq !== st.seq) return; // llegó una respuesta de una búsqueda más vieja
				const res = r.message || { rows: [], total: 0 };
				st.rows = append ? st.rows.concat(res.rows || []) : (res.rows || []);
				st.total = res.total || 0;
				$status.text(st.total ? `${st.total} ${st.total === 1 ? cfg.noun[0] : cfg.noun[1]}` : "");
				this._ml_render_list(kind);
			},
			error: () => { if (seq === st.seq) $status.text("No se pudo buscar. Intente de nuevo."); },
		});
	}

	_ml_refresh(kind) { this._ml_search(kind, false); }

	_ml_render_list(kind) {
		const cfg = this._ml_cfg(kind);
		const st = this._ml[kind];
		const $list = this.$body.find(`#ef-ml-list-${cfg.p}`);
		if (!st.rows.length) {
			$list.html(`<div class="ef-ml-none">Sin resultados.${cfg.canCreate() ? `<br><button type="button" class="ef-btn ef-btn-sm ef-btn-secondary ef-ml-new-inline" style="margin-top:8px;">+ Crear ${cfg.noun[0]} nuevo</button>` : ""}</div>`);
			return;
		}
		const cur = cfg.current();
		let html = st.rows.map((row) => {
			const r = cfg.row(row);
			return `<div class="ef-ml-row${cur && cur === row.name ? " ef-active" : ""}" data-name="${_esc(row.name)}">
				<div class="ef-ml-title">${_esc(r.title)}${r.off ? ' <span class="ef-ml-badge ef-ml-badge-off">Inactivo</span>' : ""}${r.tag ? ` <span class="ef-ml-badge">${_esc(r.tag)}</span>` : ""}</div>
				<div class="ef-ml-sub">${_esc(r.sub)}</div></div>`;
		}).join("");
		if (st.rows.length < st.total) {
			html += `<button type="button" class="ef-ml-more">Cargar más (${st.total - st.rows.length} restantes)</button>`;
		}
		$list.html(html);
	}

	// Marca en rojo lo que falta, abre la pestaña donde está y avisa.
	// checks: [[selector | jQuery, panel, mensaje]]  → true si todo está completo
	_ml_require(kind, checks) {
		const cfg = this._ml_cfg(kind);
		const $main = this._ml_main(this.$body.find(cfg.tab));
		$main.find(".ef-ml-invalid").removeClass("ef-ml-invalid");
		$main.find(".ef-ml-tab").removeClass("ef-invalid-tab");
		const bad = [];
		checks.forEach(([target, paneName, msg, isOk]) => {
			const $el = typeof target === "string" ? $main.find(target) : target;
			if (isOk !== undefined ? isOk : !!($el.val() || "").toString().trim()) return;
			$el.addClass("ef-ml-invalid");
			$main.find(`.ef-ml-tab[data-pane="${paneName}"]`).addClass("ef-invalid-tab");
			bad.push({ $el, paneName, msg });
		});
		if (!bad.length) return true;
		this._ml_pane(kind, bad[0].paneName);
		setTimeout(() => bad[0].$el.filter("input,select,textarea").first().trigger("focus"), 50);
		frappe.show_alert({ message: bad.map((b) => b.msg).join("<br>"), indicator: "red" }, 7);
		return false;
	}

	_ml_duplicate(kind) {
		const cfg = this._ml_cfg(kind);
		const f = (sel) => this.$body.find(sel);
		const v = (c) => (c ? c.get_value() : "");
		let snap;
		if (kind === "cust") {
			snap = {
				name: f("#ef-maint-cust-name").val(), group: v(this.maint_cust_group_ctrl), pl: v(this.maint_cust_price_list_ctrl),
				pt: v(this.maint_cust_payment_terms_ctrl), sp: v(this.maint_cust_sales_partner_ctrl),
				credit: f("#ef-maint-cust-credit-limit").val(), dept: f("#ef-maint-cust-dept").val(),
				moneda: f("#ef-maint-cust-moneda").val(), multi: f("#ef-maint-cust-multimoneda").prop("checked"),
			};
		} else if (kind === "supp") {
			snap = { name: f("#ef-maint-supp-name").val(), terms: f("#ef-maint-supp-terms").val(), addr: f("#ef-maint-supp-address").val() };
		} else if (kind === "lm") {
			const lf = this._maint_lm_form || { items: [] };
			snap = { modo: lf.modo_stock, items: (lf.items || []).map((r) => ({ item_code: r.item_code, item_name: r.item_name, qty: r.qty })) };
		} else {
			snap = {
				name: f("#ef-maint-item-name").val(), uom: v(this.maint_item_uom_ctrl), group: v(this.maint_item_group_ctrl),
				familia: v(this.maint_item_familia_ctrl), gest: f("#ef-maint-item-gestionado-por").val(),
				stock: f("#ef-maint-item-is-stock").prop("checked"), costo: f("#ef-maint-item-costo-estandar").val(),
			};
		}
		cfg.clear();
		cfg.setMode("create");
		this.$body.find(cfg.tab).find(".ef-ml-grid").addClass("ef-ml-form-on");
		if (kind === "cust") {
			f("#ef-maint-cust-name").val(`${snap.name} (copia)`);
			f("#ef-maint-cust-credit-limit").val(snap.credit);
			f("#ef-maint-cust-dept").val(snap.dept);
			if (this.maint_cust_group_ctrl) this.maint_cust_group_ctrl.set_value(snap.group || "");
			if (this.maint_cust_price_list_ctrl) this.maint_cust_price_list_ctrl.set_value(snap.pl || "");
			if (this.maint_cust_payment_terms_ctrl) this.maint_cust_payment_terms_ctrl.set_value(snap.pt || "");
			if (this.maint_cust_sales_partner_ctrl) this.maint_cust_sales_partner_ctrl.set_value(snap.sp || "");
			f("#ef-maint-cust-moneda").val(snap.moneda || "");
			f("#ef-maint-cust-multimoneda").prop("checked", !!snap.multi);
		} else if (kind === "supp") {
			f("#ef-maint-supp-name").val(`${snap.name} (copia)`);
			f("#ef-maint-supp-address").val(snap.addr);
			this._load_maint_supp_terms(snap.terms || "");
		} else if (kind === "lm") {
			const lf = this._maint_lm_form;
			lf.modo_stock = snap.modo;
			snap.items.forEach((r) => { lf.uid_counter += 1; lf.items.push({ uid: lf.uid_counter, ...r }); });
			f("input[name='ef-maint-lm-modo']").prop("checked", false);
			f(`input[name='ef-maint-lm-modo'][value='${snap.modo}']`).prop("checked", true);
			this._render_maint_lm_rows();
		} else {
			f("#ef-maint-item-name").val(`${snap.name} (copia)`).trigger("input");
			if (this.maint_item_uom_ctrl) this.maint_item_uom_ctrl.set_value(snap.uom || "");
			if (this.maint_item_group_ctrl) this.maint_item_group_ctrl.set_value(snap.group || "");
			if (this.maint_item_familia_ctrl) this.maint_item_familia_ctrl.set_value(snap.familia || "");
			f("#ef-maint-item-gestionado-por").val(snap.gest || "General").trigger("change");
			f("#ef-maint-item-is-stock").prop("checked", snap.stock || f("#ef-maint-item-is-stock").prop("checked"));
			f("#ef-maint-item-costo-estandar").val(snap.costo);
		}
		this._ml_dirty[kind] = true;
		frappe.show_alert({ message: `Copia lista: ajuste los datos y guarde (${{ cust: "el NIT", item: "el código", supp: "el NIT", lm: "falta elegir el producto padre" }[kind]}${kind === "lm" ? "" : " no se copia"}).`, indicator: "blue" }, 6);
		const focusSel = { cust: "#ef-maint-cust-name", item: "#ef-maint-item-name", supp: "#ef-maint-supp-name", lm: "#ef-maint-lm-padre-search" }[kind];
		setTimeout(() => f(focusSel).trigger("focus").trigger("select"), 150);
	}

	_ml_show_dup(kind, rows, label) {
		const $w = this.$body.find({ cust: "#ef-ml-dup-cust", item: "#ef-ml-dup-item", supp: "#ef-ml-dup-supp" }[kind]);
		if (!rows.length) { $w.hide().empty(); return; }
		$w.html(`⚠ ${label} ` + rows.map((r) =>
			`<a href="#" class="ef-ml-dup-open" data-name="${_esc(r.name)}">${_esc(r.title)}</a>`).join(", ")).show();
	}

	_ml_check_dup_customer(value) {
		const v = (value || "").trim();
		if (!v || v.toUpperCase() === "CF") { this._ml_show_dup("cust", [], ""); return; }
		frappe.call({
			method: "facex_multi.api.customer.search_customers_maintenance", type: "GET", no_spinner: true,
			args: { company: this.doc.company || this.defaults.company || "", nit: v, start: 0, page_length: 5 },
			callback: (r) => {
				const rows = ((r.message || {}).rows || []).filter((c) =>
					c.name !== this._current_maint_cust_name && (c.tax_id || "").trim().toUpperCase() === v.toUpperCase());
				this._ml_show_dup("cust", rows.map((c) => ({ name: c.name, title: `${c.customer_name} (${c.name})` })), "Ya existe un cliente con ese NIT:");
			},
		});
	}

	_ml_check_dup_supplier(value) {
		const v = (value || "").trim();
		if (!v) { this._ml_show_dup("supp", [], ""); return; }
		frappe.call({
			method: "facex_multi.api.purchase.search_suppliers_maintenance", type: "GET", no_spinner: true,
			args: { company: this.doc.company || this.defaults.company || "", nit: v, start: 0, page_length: 5 },
			callback: (r) => {
				const rows = ((r.message || {}).rows || []).filter((x) =>
					x.name !== this._current_maint_supp && (x.tax_id || "").trim().toUpperCase() === v.toUpperCase());
				this._ml_show_dup("supp", rows.map((x) => ({ name: x.name, title: `${x.supplier_name} (${x.name})` })), "Ya existe un proveedor con ese NIT:");
			},
		});
	}

	_ml_check_dup_item() {
		if (this._maint_item_mode !== "create") { this._ml_show_dup("item", [], ""); return; }
		const code = (this.$body.find("#ef-maint-item-code").val() || "").trim();
		const name = (this.$body.find("#ef-maint-item-name").val() || "").trim();
		const q = code && !this.$body.find("#ef-maint-item-auto-code").prop("checked") ? { codigo: code } : (name ? { nombre: name } : null);
		if (!q) { this._ml_show_dup("item", [], ""); return; }
		frappe.call({
			method: "facex_multi.api.item.search_items_maintenance", type: "GET", no_spinner: true,
			args: { company: this.doc.company || this.defaults.company || "", start: 0, page_length: 5, ...q },
			callback: (r) => {
				const rows = ((r.message || {}).rows || []).filter((it) => q.codigo
					? (it.name || "").toLowerCase() === code.toLowerCase()
					: (it.item_name || "").trim().toLowerCase() === name.toLowerCase());
				this._ml_show_dup("item", rows.map((it) => ({ name: it.name, title: `${it.item_name} (${it.name})` })),
					q.codigo ? "Ya existe un producto con ese código:" : "Ya existe un producto con ese nombre:");
			},
		});
	}

	// ── Customers Maintenance (búsqueda-primero, estilo SAP) ──

	_search_maint_customers() {
		const txt = (this.$body.find("#ef-maint-cust-search").val() || "").trim();
		const field = this.$body.find("#ef-maint-cust-search-field").val() || "nombre";

		if (!txt) {
			frappe.show_alert({ message: "Escriba un texto para buscar.", indicator: "orange" });
			return;
		}

		const filters = {};
		filters[field] = txt;
		this._open_maint_cust_browser(filters);
	}

	_view_all_maint_customers() {
		this.$body.find("#ef-maint-cust-search").val("");
		this._open_maint_cust_browser({});
	}

	// Abre (o reinicia) el buscador paginado de clientes: navega de a
	// EF_MAINT_CUST_PAGE_LENGTH resultados usando los botones Anterior/Siguiente,
	// y permite refinar por cualquier combinación de columnas desde la fila de
	// filtros del propio popup, sin tener que volver a abrirlo.
	_open_maint_cust_browser(filters) {
		this._maint_cust_browser_filters = Object.assign(
			{ nombre: "", codigo: "", nit: "", grupo: "", celular: "", vendedor: "" },
			filters
		);
		this._maint_cust_browser_start = 0;
		this._maint_cust_browser_selected = new Set();
		this._maint_cust_active_filter_key = null;
		if (this._maint_cust_browser_dialog) {
			this._maint_cust_browser_dialog.hide();
			this._maint_cust_browser_dialog = null;
		}
		this._fetch_and_render_maint_cust_page();
	}

	_fetch_and_render_maint_cust_page() {
		const filters = this._maint_cust_browser_filters;
		const start = this._maint_cust_browser_start;
		const $status = this.$body.find("#ef-maint-cust-search-status");
		$status.text("Buscando...");

		frappe.call({
			method: "facex_multi.api.customer.search_customers_maintenance",
			args: {
				...filters,
				company: this.doc.company || this.defaults.company || "",
				start,
				page_length: EF_MAINT_CUST_PAGE_LENGTH,
			},
			callback: (r) => {
				const res = r.message || { rows: [], total: 0 };
				$status.text(res.total ? `${res.total} resultado(s).` : "Sin resultados.");
				this._render_maint_cust_results_popup(res.rows, res.total, start);
			}
		});
	}

	_mark_all_maint_customers() {
		const filters = this._maint_cust_browser_filters;
		frappe.call({
			method: "facex_multi.api.customer.search_customers_maintenance",
			args: {
				...filters,
				company: this.doc.company || this.defaults.company || "",
				start: 0,
				page_length: 5000,
			},
			freeze: true,
			freeze_message: "Marcando todos los resultados...",
			callback: (r) => {
				const res = r.message || { rows: [] };
				res.rows.forEach((c) => this._maint_cust_browser_selected.add(c.name));
				this._fetch_and_render_maint_cust_page();
			}
		});
	}

	_render_maint_cust_results_popup(rows, total, start) {
		const page_length = EF_MAINT_CUST_PAGE_LENGTH;
		const totalPages = Math.max(1, Math.ceil(total / page_length));
		const currentPage = Math.floor(start / page_length) + 1;
		const filters = this._maint_cust_browser_filters;

		if (!this._maint_cust_browser_dialog) {
			const dialog = new frappe.ui.Dialog({
				title: "Resultados de búsqueda",
				size: "extra-large",
				fields: [{ fieldtype: "HTML", fieldname: "results_html" }],
				primary_action_label: "Exportar seleccionados a Excel",
				primary_action: () => {
					const selected = Array.from(this._maint_cust_browser_selected);
					if (!selected.length) {
						frappe.show_alert({ message: "Seleccione al menos un cliente para exportar.", indicator: "orange" });
						return;
					}
					this._export_maint_customers_excel(selected);
				},
			});
			dialog.$wrapper.on("hidden.bs.modal", () => {
				this._maint_cust_browser_dialog = null;
				clearTimeout(this._maint_cust_filter_timer);
			});
			this._maint_cust_browser_dialog = dialog;
			dialog.show();
		}

		const dialog = this._maint_cust_browser_dialog;
		dialog.set_title(`Resultados de búsqueda (${total})`);

		const filterCell = (key) => `
			<td><input type="text" class="ef-input ef-cust-popup-filter" data-key="${key}"
				placeholder="Filtrar..." value="${_esc(filters[key] || "")}"
				style="width:100%; font-size:11px; padding:3px 6px;" /></td>
		`;

		const rowsHtml = rows.length ? rows.map((c) => `
			<tr>
				<td style="text-align:center;"><input type="checkbox" class="ef-cust-popup-chk" data-name="${_esc(c.name)}" ${this._maint_cust_browser_selected.has(c.name) ? "checked" : ""} /></td>
				<td>${_esc(c.customer_name || "")}</td>
				<td>${_esc(c.name || "")}</td>
				<td>${_esc(c.tax_id || c.bfel_id_receptor || "")}</td>
				<td>${_esc(c.customer_group || "")}</td>
				<td>${_esc(c.mobile_no || "")}</td>
				<td>${_esc(c.default_sales_partner || "")}</td>
				<td>${c.disabled ? '<span style="color:#ef4444;">Sí</span>' : "No"}</td>
				<td style="text-align:center;">
					<button class="ef-btn ef-btn-sm ef-btn-secondary ef-cust-popup-edit" data-name="${_esc(c.name)}">Editar</button>
				</td>
			</tr>
		`).join("") : `<tr><td colspan="9" style="text-align:center; padding:14px; color:#64748b;">Sin resultados con estos filtros.</td></tr>`;

		dialog.fields_dict.results_html.$wrapper.html(`
			<div style="overflow-x:auto;">
				<table class="ef-table" style="width:100%;">
					<thead>
						<tr>
							<th style="width:36px; text-align:center;"><input type="checkbox" id="ef-cust-popup-select-all" title="Seleccionar todos en esta página" /></th>
							<th>Nombre</th>
							<th>Código</th>
							<th>NIT / Identificación</th>
							<th>Grupo</th>
							<th>Celular</th>
							<th>Vendedor</th>
							<th>Deshabilitado</th>
							<th style="width:80px;"></th>
						</tr>
						<tr class="ef-cust-popup-filter-row">
							<td></td>
							${filterCell("nombre")}
							${filterCell("codigo")}
							${filterCell("nit")}
							${filterCell("grupo")}
							${filterCell("celular")}
							${filterCell("vendedor")}
							<td></td>
							<td></td>
						</tr>
					</thead>
					<tbody>${rowsHtml}</tbody>
				</table>
			</div>
			<div style="display:flex; justify-content:space-between; align-items:center; margin-top:14px; flex-wrap:wrap; gap:8px;">
				<div>
					<button class="ef-btn ef-btn-sm ef-btn-secondary" id="ef-cust-popup-mark-all">Marcar todos (${total})</button>
					<button class="ef-btn ef-btn-sm ef-btn-secondary" id="ef-cust-popup-unmark-all">Desmarcar todos</button>
				</div>
				<div style="display:flex; align-items:center; gap:10px;">
					<button class="ef-btn ef-btn-sm ef-btn-secondary" id="ef-cust-popup-prev" ${currentPage <= 1 ? "disabled" : ""}>&laquo; Anterior</button>
					<span style="font-size:12px; color:#64748b;">Página ${currentPage} de ${totalPages} &mdash; ${this._maint_cust_browser_selected.size} seleccionado(s)</span>
					<button class="ef-btn ef-btn-sm ef-btn-secondary" id="ef-cust-popup-next" ${currentPage >= totalPages ? "disabled" : ""}>Siguiente &raquo;</button>
				</div>
			</div>
		`);

		dialog.$wrapper.find("#ef-cust-popup-select-all").on("change", (e) => {
			const checked = $(e.target).prop("checked");
			dialog.$wrapper.find(".ef-cust-popup-chk").each((_, el) => {
				$(el).prop("checked", checked);
				const name = $(el).data("name");
				if (checked) this._maint_cust_browser_selected.add(name);
				else this._maint_cust_browser_selected.delete(name);
			});
			this._render_maint_cust_results_popup(rows, total, start);
		});

		dialog.$wrapper.find("tbody tr").on("click", (e) => {
			if ($(e.target).is("button, input") || $(e.target).closest("button").length) return;
			const $chk = $(e.currentTarget).find(".ef-cust-popup-chk");
			if (!$chk.length) return;
			$chk.prop("checked", !$chk.prop("checked")).trigger("change");
		});

		dialog.$wrapper.find(".ef-cust-popup-chk").on("change", (e) => {
			const name = $(e.currentTarget).data("name");
			if ($(e.currentTarget).prop("checked")) this._maint_cust_browser_selected.add(name);
			else this._maint_cust_browser_selected.delete(name);
			dialog.$wrapper.find("#ef-cust-popup-prev, #ef-cust-popup-next").siblings("span")
				.text(`Página ${currentPage} de ${totalPages} — ${this._maint_cust_browser_selected.size} seleccionado(s)`);
		});

		dialog.$wrapper.find(".ef-cust-popup-edit").on("click", (e) => {
			e.stopPropagation();
			const name = $(e.currentTarget).data("name");
			dialog.hide();
			this._maint_cust_browser_dialog = null;
			this._load_maint_customer_details(name);
		});

		dialog.$wrapper.find("#ef-cust-popup-prev").on("click", () => {
			this._maint_cust_browser_start = Math.max(0, start - page_length);
			this._fetch_and_render_maint_cust_page();
		});
		dialog.$wrapper.find("#ef-cust-popup-next").on("click", () => {
			this._maint_cust_browser_start = start + page_length;
			this._fetch_and_render_maint_cust_page();
		});

		dialog.$wrapper.find("#ef-cust-popup-mark-all").on("click", () => {
			this._mark_all_maint_customers();
		});
		dialog.$wrapper.find("#ef-cust-popup-unmark-all").on("click", () => {
			this._maint_cust_browser_selected.clear();
			this._render_maint_cust_results_popup(rows, total, start);
		});

		dialog.$wrapper.find(".ef-cust-popup-filter").on("input", (e) => {
			const key = $(e.currentTarget).data("key");
			this._maint_cust_browser_filters[key] = $(e.currentTarget).val();
			this._maint_cust_active_filter_key = key;
			clearTimeout(this._maint_cust_filter_timer);
			this._maint_cust_filter_timer = setTimeout(() => {
				this._maint_cust_browser_start = 0;
				this._fetch_and_render_maint_cust_page();
			}, 350);
		});

		if (this._maint_cust_active_filter_key) {
			const $input = dialog.$wrapper.find(`.ef-cust-popup-filter[data-key="${this._maint_cust_active_filter_key}"]`);
			if ($input.length) {
				$input.trigger("focus");
				const val = $input.val() || "";
				$input[0].setSelectionRange(val.length, val.length);
			}
		}
	}

	_export_maint_customers_excel(names) {
		const company = this.doc.company || this.defaults.company || "";
		const url = `/api/method/facex_multi.api.customer.export_customers_excel?names_json=${encodeURIComponent(JSON.stringify(names))}&company=${encodeURIComponent(company)}`;
		window.open(url, "_blank");
	}

	_set_maint_cust_form_mode(mode) {
		this._maint_cust_mode = mode;
		const enable = mode !== "search";

		this.$body.find(
			"#ef-maint-cust-name, #ef-maint-cust-ident, #ef-maint-cust-receptor, " +
			"#ef-maint-cust-contact-nombre, #ef-maint-cust-contact-apellido, " +
			"#ef-maint-cust-contact-email, #ef-maint-cust-contact-telefono, " +
			"#ef-maint-cust-addr, #ef-maint-cust-dept, #ef-maint-cust-credit-limit, " +
			"#ef-maint-cust-moneda, #ef-maint-cust-multimoneda"
		).prop("disabled", !enable);

		[
			this.maint_cust_group_ctrl,
			this.maint_cust_price_list_ctrl,
			this.maint_cust_payment_terms_ctrl,
			this.maint_cust_sales_partner_ctrl,
		].forEach((ctrl) => {
			if (!ctrl) return;
			ctrl.df.read_only = !enable;
			ctrl.refresh();
		});

		const $save = this.$body.find("#ef-maint-cust-btn-save");
		const $delete = this.$body.find("#ef-maint-cust-btn-delete");

		if (mode === "search") {
			$save.hide();
			$delete.hide();
			this.$body.find("#ef-maint-cust-title").text("Búsqueda de clientes");
		} else if (mode === "create") {
			$save.show().text("Crear Cliente");
			$delete.hide();
			this.$body.find("#ef-maint-cust-title").text("Nuevo Cliente");
		} else if (mode === "edit") {
			$save.show().text("Guardar Cambios");
			if (this.perms.modifica_clientes) $delete.show(); else $delete.hide();
		}
		this._ml_mode_ui("cust", mode);
	}

	_lookup_maint_cust_name(idReceptor) {
		idReceptor = (idReceptor || "").trim();
		const tipo = this.$body.find("#ef-maint-cust-ident").val();
		if ((tipo !== "NIT" && tipo !== "CUI") || !idReceptor) return;

		frappe.call({
			method: "facex_multi.api.customer.lookup_identificacion_name",
			args: { identificacion: idReceptor, tipo, company: this.doc.company || this.defaults.company || "" },
			callback: (r) => {
				const res = r.message || {};
				if (res.found && res.customer_name) {
					this.$body.find("#ef-maint-cust-name").val(res.customer_name);
				}
			}
		});
	}

	_load_maint_customer_details(name) {
		frappe.call({
			method: "facex_multi.api.customer.get_customer",
			args: { name, company: this.doc.company || this.defaults.company || "" },
			callback: (r) => {
				if (r.message) {
					const c = r.message;
					this._current_maint_cust_name = c.name;
					this.$body.find("#ef-maint-cust-title").text(`Editar: ${c.customer_name}`);
					this.$body.find("#ef-maint-cust-name").val(c.customer_name);
					this.$body.find("#ef-maint-cust-ident").val(c.bfel_identificacion);
					this.$body.find("#ef-maint-cust-receptor").val(c.bfel_id_receptor);
					this.$body.find("#ef-maint-cust-addr").val(c.direccion);
					this.$body.find("#ef-maint-cust-dept").val(c.departamento);
					this.$body.find("#ef-maint-cust-contact-nombre").val(c.contacto_nombre);
					this.$body.find("#ef-maint-cust-contact-apellido").val(c.contacto_apellido);
					this.$body.find("#ef-maint-cust-contact-email").val(c.contacto_email);
					this.$body.find("#ef-maint-cust-contact-telefono").val(c.contacto_telefono);
					this.$body.find("#ef-maint-cust-credit-limit").val(c.credit_limit || 0);
					this.$body.find("#ef-maint-cust-moneda").val(c.facex_moneda === this._currency_cfg().por_defecto ? "" : (c.facex_moneda || ""));
					this.$body.find("#ef-maint-cust-multimoneda").prop("checked", !!c.facex_multimoneda);
					if (this.maint_cust_price_list_ctrl) {
						this.maint_cust_price_list_ctrl.set_value(c.default_price_list || "");
					}
					if (this.maint_cust_payment_terms_ctrl) {
						this.maint_cust_payment_terms_ctrl.set_value(c.payment_terms || "");
					}
					if (this.maint_cust_sales_partner_ctrl) {
						this.maint_cust_sales_partner_ctrl.set_value(c.default_sales_partner || "");
					}
					if (this.maint_cust_group_ctrl) {
						this.maint_cust_group_ctrl.set_value(c.customer_group || "");
					}
					this._set_maint_cust_form_mode("edit");
				}
			}
		});
	}

	_clear_maint_cust_form() {
		this._current_maint_cust_name = null;
		this.$body.find("#ef-maint-cust-name").val("");
		this.$body.find("#ef-maint-cust-ident").val("");
		this.$body.find("#ef-maint-cust-receptor").val("");
		this.$body.find("#ef-maint-cust-addr").val("");
		this.$body.find("#ef-maint-cust-dept").val("");
		this.$body.find("#ef-maint-cust-contact-nombre").val("");
		this.$body.find("#ef-maint-cust-contact-apellido").val("");
		this.$body.find("#ef-maint-cust-contact-email").val("");
		this.$body.find("#ef-maint-cust-contact-telefono").val("");
		this.$body.find("#ef-maint-cust-credit-limit").val("");
		this.$body.find("#ef-maint-cust-moneda").val("");
		this.$body.find("#ef-maint-cust-multimoneda").prop("checked", false);
		if (this.maint_cust_price_list_ctrl) {
			this.maint_cust_price_list_ctrl.set_value("");
		}
		if (this.maint_cust_payment_terms_ctrl) {
			this.maint_cust_payment_terms_ctrl.set_value("");
		}
		if (this.maint_cust_sales_partner_ctrl) {
			this.maint_cust_sales_partner_ctrl.set_value("");
		}
		if (this.maint_cust_group_ctrl) {
			this.maint_cust_group_ctrl.set_value("");
		}
		this.$body.find("#ef-maint-cust-btn-delete").hide();
	}

	_save_maint_customer() {
		const name = this._current_maint_cust_name || "";
		const customer_name = this.$body.find("#ef-maint-cust-name").val().trim();
		const another = !!(this._ml_another && this._ml_another.cust);
		if (this._ml_another) this._ml_another.cust = false;
		if (!this._ml_require("cust", [["#ef-maint-cust-name", "general", "Falta el <b>nombre</b> del cliente."]])) return;

		const data = {
			name,
			customer_name,
			bfel_identificacion: this.$body.find("#ef-maint-cust-ident").val(),
			bfel_id_receptor: this.$body.find("#ef-maint-cust-receptor").val(),
			direccion: this.$body.find("#ef-maint-cust-addr").val(),
			departamento: this.$body.find("#ef-maint-cust-dept").val(),
			contacto_nombre: this.$body.find("#ef-maint-cust-contact-nombre").val(),
			contacto_apellido: this.$body.find("#ef-maint-cust-contact-apellido").val(),
			contacto_email: this.$body.find("#ef-maint-cust-contact-email").val(),
			contacto_telefono: this.$body.find("#ef-maint-cust-contact-telefono").val(),
			default_price_list: this.maint_cust_price_list_ctrl ? this.maint_cust_price_list_ctrl.get_value() : "",
			payment_terms: this.maint_cust_payment_terms_ctrl ? this.maint_cust_payment_terms_ctrl.get_value() : "",
			default_sales_partner: this.maint_cust_sales_partner_ctrl ? this.maint_cust_sales_partner_ctrl.get_value() : "",
			customer_group: this.maint_cust_group_ctrl ? this.maint_cust_group_ctrl.get_value() : "",
			credit_limit: parseFloat(this.$body.find("#ef-maint-cust-credit-limit").val()) || 0,
		};
		if (this._is_multimoneda()) {
			data.facex_moneda = this.$body.find("#ef-maint-cust-moneda").val() || "";
			data.facex_multimoneda = this.$body.find("#ef-maint-cust-multimoneda").prop("checked") ? 1 : 0;
		}
		const company = this.doc.company || this.defaults.company || "";

		frappe.call({
			method: "facex_multi.api.customer.create_or_update_customer",
			args: { data_json: JSON.stringify(data), company },
			freeze: true,
			freeze_message: "Guardando cliente...",
			callback: (r) => {
				if (!r.exc) {
					frappe.show_alert({ message: "Cliente guardado exitosamente", indicator: "green" });
					const savedName = r.message && r.message.name;
					this._clear_maint_cust_form();
					if (another) this._set_maint_cust_form_mode("create");
					else if (savedName) this._load_maint_customer_details(savedName);
					else this._set_maint_cust_form_mode("search");
					this._ml_clean("cust");
					this._ml_refresh("cust");
				}
			}
		});
	}

	// ── Products Maintenance ──

	_search_maint_items() {
		const txt = (this.$body.find("#ef-maint-item-search").val() || "").trim();
		const field = this.$body.find("#ef-maint-item-search-field").val() || "nombre";

		if (!txt) {
			frappe.show_alert({ message: "Escriba un texto para buscar.", indicator: "orange" });
			return;
		}

		const filters = {};
		filters[field] = txt;
		this._open_maint_item_browser(filters);
	}

	_view_all_maint_items() {
		this.$body.find("#ef-maint-item-search").val("");
		this._open_maint_item_browser({});
	}

	_open_maint_item_browser(filters) {
		this._maint_item_browser_filters = Object.assign({ nombre: "", codigo: "", grupo: "" }, filters);
		this._maint_item_browser_start = 0;
		this._maint_item_browser_selected = new Set();
		this._maint_item_active_filter_key = null;
		if (this._maint_item_browser_dialog) {
			this._maint_item_browser_dialog.hide();
			this._maint_item_browser_dialog = null;
		}
		this._fetch_and_render_maint_item_page();
	}

	_fetch_and_render_maint_item_page() {
		const filters = this._maint_item_browser_filters;
		const start = this._maint_item_browser_start;
		const $status = this.$body.find("#ef-maint-item-search-status");
		$status.text("Buscando...");

		frappe.call({
			method: "facex_multi.api.item.search_items_maintenance",
			args: {
				...filters,
				company: this.doc.company || this.defaults.company || "",
				start,
				page_length: EF_MAINT_ITEM_PAGE_LENGTH,
			},
			callback: (r) => {
				const res = r.message || { rows: [], total: 0 };
				$status.text(res.total ? `${res.total} resultado(s).` : "Sin resultados.");
				this._render_maint_item_results_popup(res.rows, res.total, start);
			}
		});
	}

	_mark_all_maint_items() {
		const filters = this._maint_item_browser_filters;
		frappe.call({
			method: "facex_multi.api.item.search_items_maintenance",
			args: {
				...filters,
				company: this.doc.company || this.defaults.company || "",
				start: 0,
				page_length: 5000,
			},
			freeze: true,
			freeze_message: "Marcando todos los resultados...",
			callback: (r) => {
				const res = r.message || { rows: [] };
				res.rows.forEach((it) => this._maint_item_browser_selected.add(it.name));
				this._fetch_and_render_maint_item_page();
			}
		});
	}

	_render_maint_item_results_popup(rows, total, start) {
		const page_length = EF_MAINT_ITEM_PAGE_LENGTH;
		const totalPages = Math.max(1, Math.ceil(total / page_length));
		const currentPage = Math.floor(start / page_length) + 1;
		const filters = this._maint_item_browser_filters;

		if (!this._maint_item_browser_dialog) {
			const dialog = new frappe.ui.Dialog({
				title: "Resultados de búsqueda",
				size: "extra-large",
				fields: [{ fieldtype: "HTML", fieldname: "results_html" }],
				primary_action_label: "Exportar seleccionados a Excel",
				primary_action: () => {
					const selected = Array.from(this._maint_item_browser_selected);
					if (!selected.length) {
						frappe.show_alert({ message: "Seleccione al menos un producto para exportar.", indicator: "orange" });
						return;
					}
					this._export_maint_items_excel(selected);
				},
			});
			dialog.$wrapper.on("hidden.bs.modal", () => {
				this._maint_item_browser_dialog = null;
				clearTimeout(this._maint_item_filter_timer);
			});
			this._maint_item_browser_dialog = dialog;
			dialog.show();
		}

		const dialog = this._maint_item_browser_dialog;
		dialog.set_title(`Resultados de búsqueda (${total})`);

		const filterCell = (key) => `
			<td><input type="text" class="ef-input ef-item-popup-filter" data-key="${key}"
				placeholder="Filtrar..." value="${_esc(filters[key] || "")}"
				style="width:100%; font-size:11px; padding:3px 6px;" /></td>
		`;

		const rowsHtml = rows.length ? rows.map((it) => `
			<tr>
				<td style="text-align:center;"><input type="checkbox" class="ef-item-popup-chk" data-name="${_esc(it.name)}" ${this._maint_item_browser_selected.has(it.name) ? "checked" : ""} /></td>
				<td>${_esc(it.item_name || "")}</td>
				<td>${_esc(it.name || "")}</td>
				<td>${_esc(it.item_group || "")}</td>
				<td>${_esc(it.stock_uom || "")}</td>
				<td>${_esc(it.gestionado_por || "General")}</td>
				<td>${it.is_stock_item ? "Sí" : "No"}</td>
				<td>${it.disabled ? '<span style="color:#ef4444;">Sí</span>' : "No"}</td>
				<td style="text-align:center;">
					<button class="ef-btn ef-btn-sm ef-btn-secondary ef-item-popup-edit" data-name="${_esc(it.name)}">Editar</button>
				</td>
			</tr>
		`).join("") : `<tr><td colspan="9" style="text-align:center; padding:14px; color:#64748b;">Sin resultados con estos filtros.</td></tr>`;

		dialog.fields_dict.results_html.$wrapper.html(`
			<div style="overflow-x:auto;">
				<table class="ef-table" style="width:100%;">
					<thead>
						<tr>
							<th style="width:36px; text-align:center;"><input type="checkbox" id="ef-item-popup-select-all" title="Seleccionar todos en esta página" /></th>
							<th>Nombre</th>
							<th>Código</th>
							<th>Grupo</th>
							<th>UOM</th>
							<th>Gestionado por</th>
							<th>Inventariable</th>
							<th>Deshabilitado</th>
							<th style="width:80px;"></th>
						</tr>
						<tr class="ef-cust-popup-filter-row">
							<td></td>
							${filterCell("nombre")}
							${filterCell("codigo")}
							${filterCell("grupo")}
							<td></td>
							<td></td>
							<td></td>
							<td></td>
							<td></td>
						</tr>
					</thead>
					<tbody>${rowsHtml}</tbody>
				</table>
			</div>
			<div style="display:flex; justify-content:space-between; align-items:center; margin-top:14px; flex-wrap:wrap; gap:8px;">
				<div>
					<button class="ef-btn ef-btn-sm ef-btn-secondary" id="ef-item-popup-mark-all">Marcar todos (${total})</button>
					<button class="ef-btn ef-btn-sm ef-btn-secondary" id="ef-item-popup-unmark-all">Desmarcar todos</button>
				</div>
				<div style="display:flex; align-items:center; gap:10px;">
					<button class="ef-btn ef-btn-sm ef-btn-secondary" id="ef-item-popup-prev" ${currentPage <= 1 ? "disabled" : ""}>&laquo; Anterior</button>
					<span style="font-size:12px; color:#64748b;">Página ${currentPage} de ${totalPages} &mdash; ${this._maint_item_browser_selected.size} seleccionado(s)</span>
					<button class="ef-btn ef-btn-sm ef-btn-secondary" id="ef-item-popup-next" ${currentPage >= totalPages ? "disabled" : ""}>Siguiente &raquo;</button>
				</div>
			</div>
		`);

		dialog.$wrapper.find("#ef-item-popup-select-all").on("change", (e) => {
			const checked = $(e.target).prop("checked");
			dialog.$wrapper.find(".ef-item-popup-chk").each((_, el) => {
				$(el).prop("checked", checked);
				const name = $(el).data("name");
				if (checked) this._maint_item_browser_selected.add(name);
				else this._maint_item_browser_selected.delete(name);
			});
			this._render_maint_item_results_popup(rows, total, start);
		});

		dialog.$wrapper.find("tbody tr").on("click", (e) => {
			if ($(e.target).is("button, input") || $(e.target).closest("button").length) return;
			const $chk = $(e.currentTarget).find(".ef-item-popup-chk");
			if (!$chk.length) return;
			$chk.prop("checked", !$chk.prop("checked")).trigger("change");
		});

		dialog.$wrapper.find(".ef-item-popup-chk").on("change", (e) => {
			const name = $(e.currentTarget).data("name");
			if ($(e.currentTarget).prop("checked")) this._maint_item_browser_selected.add(name);
			else this._maint_item_browser_selected.delete(name);
			dialog.$wrapper.find("#ef-item-popup-prev, #ef-item-popup-next").siblings("span")
				.text(`Página ${currentPage} de ${totalPages} — ${this._maint_item_browser_selected.size} seleccionado(s)`);
		});

		dialog.$wrapper.find(".ef-item-popup-edit").on("click", (e) => {
			e.stopPropagation();
			const name = $(e.currentTarget).data("name");
			dialog.hide();
			this._maint_item_browser_dialog = null;
			this._load_maint_item_details(name);
		});

		dialog.$wrapper.find("#ef-item-popup-prev").on("click", () => {
			this._maint_item_browser_start = Math.max(0, start - page_length);
			this._fetch_and_render_maint_item_page();
		});
		dialog.$wrapper.find("#ef-item-popup-next").on("click", () => {
			this._maint_item_browser_start = start + page_length;
			this._fetch_and_render_maint_item_page();
		});

		dialog.$wrapper.find("#ef-item-popup-mark-all").on("click", () => {
			this._mark_all_maint_items();
		});
		dialog.$wrapper.find("#ef-item-popup-unmark-all").on("click", () => {
			this._maint_item_browser_selected.clear();
			this._render_maint_item_results_popup(rows, total, start);
		});

		dialog.$wrapper.find(".ef-item-popup-filter").on("input", (e) => {
			const key = $(e.currentTarget).data("key");
			this._maint_item_browser_filters[key] = $(e.currentTarget).val();
			this._maint_item_active_filter_key = key;
			clearTimeout(this._maint_item_filter_timer);
			this._maint_item_filter_timer = setTimeout(() => {
				this._maint_item_browser_start = 0;
				this._fetch_and_render_maint_item_page();
			}, 350);
		});

		if (this._maint_item_active_filter_key) {
			const $input = dialog.$wrapper.find(`.ef-item-popup-filter[data-key="${this._maint_item_active_filter_key}"]`);
			if ($input.length) {
				$input.trigger("focus");
				const val = $input.val() || "";
				$input[0].setSelectionRange(val.length, val.length);
			}
		}
	}

	_export_maint_items_excel(names) {
		const company = this.doc.company || this.defaults.company || "";
		const url = `/api/method/facex_multi.api.item.export_items_excel?names_json=${encodeURIComponent(JSON.stringify(names))}&company=${encodeURIComponent(company)}`;
		window.open(url, "_blank");
	}

	_set_maint_item_form_mode(mode) {
		this._maint_item_mode = mode;
		const enable = mode !== "search";

		this.$body.find(
			"#ef-maint-item-name, #ef-maint-item-auto-code, #ef-maint-item-gestionado-por, " +
			"#ef-maint-item-is-stock, #ef-maint-item-desc, #ef-maint-item-keywords, #ef-maint-item-costo-estandar, " +
			"#ef-maint-item-tipo-familia"
		).prop("disabled", !enable);
		this._maint_item_iva_ui();

		[this.maint_item_uom_ctrl, this.maint_item_group_ctrl, this.maint_item_familia_ctrl].forEach((ctrl) => {
			if (!ctrl) return;
			ctrl.df.read_only = !enable;
			ctrl.refresh();
		});

		const $save = this.$body.find("#ef-maint-item-btn-save");
		const $delete = this.$body.find("#ef-maint-item-btn-delete");

		if (mode === "search") {
			$save.hide();
			$delete.hide();
			this.$body.find("#ef-maint-item-btn-print-label, #ef-maint-item-btn-preview-label").hide();
			this.$body.find("#ef-maint-item-title").text("Búsqueda de productos");
		} else if (mode === "create") {
			$save.show().text("Crear Producto");
			$delete.hide();
			this.$body.find("#ef-maint-item-title").text("Nuevo Producto");
		} else if (mode === "edit") {
			$save.show().text("Guardar Cambios");
			if (this.perms.modifica_items) $delete.show(); else $delete.hide();
		}
		this._ml_mode_ui("item", mode);
	}

	// Muestra «Tipo (IVA)» solo si la compañía tiene plantilla exenta (p. ej. disfavil).
	_maint_item_iva_ui() {
		const company = this.doc.company || this.defaults.company || "";
		const apply = () => this.$body.find("#ef-maint-item-tipo-familia-group")
			.toggle(!!(this._maint_iva_cfg && this._maint_iva_cfg.disponible));
		if (this._maint_iva_cfg && this._maint_iva_cfg.company === company) return apply();
		frappe.call({
			method: "facex_multi.api.exencion.get_clasificacion_iva",
			args: { company },
			callback: (r) => {
				this._maint_iva_cfg = { company, disponible: !!(r.message && r.message.disponible) };
				apply();
			},
		});
	}

	_load_maint_item_details(name) {
		const plist = this.$body.find("#ef-maint-price-list-select").val() || "";
		frappe.call({
			method: "facex_multi.api.item.get_item",
			args: { name, price_list: plist, company: this.doc.company || this.defaults.company || "" },
			callback: (r) => {
				if (r.message) {
					const it = r.message;
					this._current_maint_item_code = it.item_code;
					this._set_maint_item_form_mode("edit");
					this.$body.find("#ef-maint-item-title").text(`Editar: ${it.item_name}`);
					this.$body.find("#ef-maint-item-auto-code-label").hide();
					this.$body.find("#ef-maint-item-code").val(it.item_code).prop("disabled", true);
					this.$body.find("#ef-maint-item-name").val(it.item_name);
					if (this.maint_item_uom_ctrl) {
						this.maint_item_uom_ctrl.set_value(it.stock_uom || this._default_stock_uom());
					}
					if (this.maint_item_group_ctrl) {
						this.maint_item_group_ctrl.set_value(it.item_group || "");
					}
					if (this.maint_item_familia_ctrl) {
						this.maint_item_familia_ctrl.set_value(it.familia || "");
					}
					this.$body.find("#ef-maint-item-desc").val(it.description);
					const gestionado = it.has_serial_no ? "Serie" : (it.has_batch_no ? "Lote" : "General");
					this.$body.find("#ef-maint-item-gestionado-por").val(gestionado);
					const isStockForced = gestionado === "Serie" || gestionado === "Lote";
					this.$body.find("#ef-maint-item-is-stock")
						.prop("checked", isStockForced || !!it.is_stock_item)
						.prop("disabled", isStockForced);
					if (facex_multi.etiqueta_etiba && facex_multi.etiqueta_etiba.disponible()) {
						this.$body.find("#ef-maint-item-btn-print-label, #ef-maint-item-btn-preview-label").show();
					}
					this._maint_load_item_images(it.item_code);
					this.$body.find("#ef-maint-item-keywords").val(it.palabras_busqueda || "");
					this.$body.find("#ef-maint-item-costo-estandar").val(it.costo_estandar || "");
					this.$body.find("#ef-maint-item-tipo-familia").val(it.tipo_familia || "");
					this.$body.find("#ef-maint-item-relations-wrap").show();
					this._load_maint_item_relations(it.item_code);
				}
			}
		});
	}

	_load_maint_item_relations(item_code) {
		this._maint_relations = { Par: [], Alternativo: [] };
		frappe.call({
			method: "facex_multi.api.item_relations.get_item_relations",
			args: { item_code },
			callback: (r) => {
				const rows = r.message || [];
				this._maint_relations.Par = rows.filter((row) => row.tipo === "Par");
				this._maint_relations.Alternativo = rows.filter((row) => row.tipo === "Alternativo");
				this._render_maint_relation_rows("Par");
				this._render_maint_relation_rows("Alternativo");
			},
		});
	}

	_render_maint_relation_rows(tipo) {
		const rows = (this._maint_relations && this._maint_relations[tipo]) || [];
		const $tbody = this.$body.find(tipo === "Par" ? "#ef-maint-item-par-tbody" : "#ef-maint-item-alt-tbody");
		if (!rows.length) {
			$tbody.html(`<tr><td colspan="3" style="text-align:center; color:#94a3b8; padding:14px;">Sin ${tipo === "Par" ? "pares" : "alternativos"} configurados.</td></tr>`);
			return;
		}
		$tbody.html(rows.map((row) => `
			<tr>
				<td class="ef-td"><strong>${_esc(row.item_code)}</strong><br><span style="color:#64748b;font-size:11px;">${_esc(row.item_name || "")}</span></td>
				<td class="ef-td" style="text-align:center;">${row.two_way ? "✓" : "—"}</td>
				<td class="ef-td" style="text-align:center;"><span class="ef-maint-relation-remove" data-remove="${row.name}" style="cursor:pointer;color:#ef4444;font-weight:700;">&times;</span></td>
			</tr>`).join(""));
	}

	_maint_add_relation(tipo, item_relacionado) {
		const item_code = this._current_maint_item_code;
		if (!item_code) {
			frappe.show_alert({ message: "Guarde el producto antes de agregar relaciones.", indicator: "orange" });
			return;
		}
		if (item_relacionado === item_code) {
			frappe.show_alert({ message: "Un producto no puede relacionarse consigo mismo.", indicator: "orange" });
			return;
		}
		const twoWayId = tipo === "Par" ? "#ef-maint-item-par-twoway" : "#ef-maint-item-alt-twoway";
		const two_way = this.$body.find(twoWayId).prop("checked") ? 1 : 0;
		frappe.call({
			method: "facex_multi.api.item_relations.add_item_relation",
			args: {
				item_code, item_relacionado, tipo, two_way,
				company: this.doc.company || this.defaults.company || "",
			},
			freeze: true,
			callback: (r) => {
				if (!r.exc) this._load_maint_item_relations(item_code);
			},
		});
	}

	_maint_remove_relation(name) {
		frappe.call({
			method: "facex_multi.api.item_relations.remove_item_relation",
			args: { name, company: this.doc.company || this.defaults.company || "" },
			freeze: true,
			callback: (r) => {
				if (!r.exc && this._current_maint_item_code) this._load_maint_item_relations(this._current_maint_item_code);
			},
		});
	}

	_maint_load_item_images(item_code) {
		const $wrapper = this.$body.find("#ef-maint-item-images-body");
		const $addBtn = this.$body.find("#ef-maint-item-images-add-btn");

		if (!item_code) {
			// Producto nuevo: solo la imagen principal, que se envía al guardar.
			this._maint_new_image = null;
			const render_new = () => {
				const url = this._maint_new_image;
				if (!url) {
					$wrapper.html('<div style="padding:8px 0; color:#94a3b8; font-size:12px;">Sin imagen. Puede adjuntar la imagen principal (opcional); las demás se agregan después de guardar.</div>');
					return;
				}
				$wrapper.html(`<div style="display:flex; align-items:center; gap:12px; padding:6px 0;">
					<img src="${_esc(url)}" style="max-height:120px; max-width:200px; object-fit:contain; border-radius:8px; background:#fff; box-shadow:0 1px 6px rgba(0,0,0,.15);" />
					<button type="button" class="ef-btn ef-btn-sm ef-btn-secondary ef-maint-new-image-remove">Quitar</button>
				</div>`);
				$wrapper.find(".ef-maint-new-image-remove").on("click", () => { this._maint_new_image = null; render_new(); });
			};
			render_new();
			$addBtn.text("Adjuntar Imagen").show().off("click").on("click", () => {
				new frappe.ui.FileUploader({
					restrictions: { allowed_file_types: ["image/*"] },
					on_success: (file_doc) => {
						this._maint_new_image = file_doc && file_doc.file_url ? file_doc.file_url : null;
						render_new();
					},
				});
			});
			return;
		}

		$addBtn.text("Agregar Imagen").show().off("click").on("click", () => {
			new frappe.ui.FileUploader({
				doctype: "Item",
				docname: item_code,
				on_success: () => this._maint_load_item_images(item_code),
			});
		});

		$wrapper.html('<div class="ef-stock-loading">Cargando imágenes…</div>');
		frappe.call({
			method: "facex_multi.api.item.get_item_images",
			args: { item_code },
			callback: (r) => {
				const images = r.message || [];
				if (!images.length) {
					$wrapper.html('<div style="padding:8px 0; color:#94a3b8; font-size:12px;">Sin imágenes adjuntas.</div>');
					return;
				}
				this._render_image_carousel($wrapper, images, {
					editable: true,
					item_code,
					onDeleted: () => this._maint_load_item_images(item_code),
				});
			},
		});
	}

	_imprimir_etiqueta_maint_item(vista_previa) {
		// Diálogo compartido con FacEx Inventario (public/js/etiqueta_etiba.js):
		// formato/cantidad/serie + vista previa de la etiqueta en pantalla.
		facex_multi.etiqueta_etiba.abrir({
			item_code: this._current_maint_item_code,
			company: this.doc.company || this.defaults.company || "",
			vista_previa: !!vista_previa,
		});
	}

	_default_stock_uom() {
		return (this.defaults && this.defaults.default_stock_uom) || "Nos";
	}

	_sync_maint_item_uom_from_familia() {
		if (this._current_maint_item_code) return; // solo ítems nuevos
		const familia = this.maint_item_familia_ctrl ? (this.maint_item_familia_ctrl.get_value() || "") : "";
		if (!familia || !this.maint_item_uom_ctrl) return;
		frappe.call({
			method: "facex_multi.api.familia.get_familia",
			args: { name: familia, company: this.doc.company || this.defaults.company || "" },
			callback: (r) => {
				const uom = r.message && r.message.uom;
				if (!uom || this._current_maint_item_code) return;
				if (this.maint_item_uom_ctrl.get_value() === uom) return;
				this.maint_item_uom_ctrl.set_value(uom);
				frappe.show_alert({ message: `UdM ajustada a «${uom}» (UdM de la familia ${familia}).`, indicator: "blue" });
			},
		});
	}

	_clear_maint_item_form() {
		this._current_maint_item_code = null;
		this._maint_load_item_images(null);
		this.$body.find("#ef-maint-item-auto-code-label").show();
		this.$body.find("#ef-maint-item-auto-code").prop("checked", true);
		this.$body.find("#ef-maint-item-code").val("").prop("disabled", true).attr("placeholder", "(Código Automático)");
		this.$body.find("#ef-maint-item-name").val("");
		if (this.maint_item_uom_ctrl) {
			this.maint_item_uom_ctrl.set_value(this._default_stock_uom());
		}
		if (this.maint_item_group_ctrl) {
			this.maint_item_group_ctrl.set_value("");
		}
		if (this.maint_item_familia_ctrl) {
			this.maint_item_familia_ctrl.set_value("");
		}
		this.$body.find("#ef-maint-item-desc").val("");
		this.$body.find("#ef-maint-item-gestionado-por").val("General");
		// «Inventariable» de un producto nuevo sigue a «Manejar Inventario» de la compañía.
		this.$body.find("#ef-maint-item-is-stock")
			.prop("checked", !!parseInt((this.company_config || {}).maneja_inventario || 0, 10))
			.prop("disabled", false);
		this.$body.find("#ef-maint-item-btn-delete").hide();
		this.$body.find("#ef-maint-item-btn-print-label, #ef-maint-item-btn-preview-label").hide();
		this.$body.find("#ef-maint-item-keywords").val("");
		this.$body.find("#ef-maint-item-costo-estandar").val("");
		this.$body.find("#ef-maint-item-tipo-familia").val("");
		this.$body.find("#ef-maint-item-relations-wrap").hide();
		this._maint_relations = { Par: [], Alternativo: [] };
	}

	_save_maint_item() {
		const is_new = !this._current_maint_item_code;
		const auto_code = is_new && this.$body.find("#ef-maint-item-auto-code").prop("checked") ? 1 : 0;
		const item_code = this.$body.find("#ef-maint-item-code").val().trim();
		const item_name = this.$body.find("#ef-maint-item-name").val().trim();

		const another = !!(this._ml_another && this._ml_another.item);
		if (this._ml_another) this._ml_another.item = false;

		const familia = this.maint_item_familia_ctrl ? (this.maint_item_familia_ctrl.get_value() || "") : "";
		const exige_fam = !!(this.company_config || {}).exige_familia_item;
		const $famInput = this.maint_item_familia_ctrl && this.maint_item_familia_ctrl.$input ? this.maint_item_familia_ctrl.$input : $();
		if (!this._ml_require("item", [
			["#ef-maint-item-code", "general", "Falta el <b>código</b> del producto.", is_new ? (auto_code || !!item_code) : true],
			["#ef-maint-item-name", "general", "Falta el <b>nombre</b> del producto."],
			[$famInput, "general", "Debe asignar una <b>Familia</b> al producto.", !exige_fam || !!familia],
		])) return;

		const plist = this.$body.find("#ef-maint-price-list-select").val() || "";
		const data = {
			item_code: is_new ? (auto_code ? "" : item_code) : this._current_maint_item_code,
			item_name,
			auto_code,
			stock_uom: this.maint_item_uom_ctrl ? this.maint_item_uom_ctrl.get_value() : "",
			item_group: this.maint_item_group_ctrl ? this.maint_item_group_ctrl.get_value() : "",
			familia,
			price_list: plist,
			description: this.$body.find("#ef-maint-item-desc").val(),
			gestionado_por: this.$body.find("#ef-maint-item-gestionado-por").val() || "General",
			is_stock_item:  this.$body.find("#ef-maint-item-is-stock").prop("checked") ? 1 : 0,
			palabras_busqueda: this.$body.find("#ef-maint-item-keywords").val() || "",
			costo_estandar: parseFloat(this.$body.find("#ef-maint-item-costo-estandar").val()) || 0,
		};
		// Tipo GENÉRICO/ÉTICO: solo se envía si la compañía lo maneja (campo visible).
		if (this._maint_iva_cfg && this._maint_iva_cfg.disponible) {
			data.tipo_familia = this.$body.find("#ef-maint-item-tipo-familia").val() || "";
		}
		if (is_new && this._maint_new_image) data.image = this._maint_new_image;

		frappe.call({
			method: "facex_multi.api.item.create_or_update_item",
			args: { 
				data_json: JSON.stringify(data),
				company: this.doc.company || this.defaults.company || ""
			},
			freeze: true,
			freeze_message: "Guardando producto...",
			callback: (r) => {
				if (!r.exc) {
					frappe.show_alert({ message: "Producto guardado exitosamente", indicator: "green" });
					const fanout = (r.message && r.message.fanout) || null;
					if (fanout && (fanout.errors || []).length) {
						frappe.msgprint({
							title: "Precios de la familia",
							indicator: "orange",
							message: "El producto se guardó, pero no se pudieron crear algunos precios de la familia:<br>" +
								fanout.errors.map((e) => `• ${_esc(e.price_list)}: ${_esc(e.error)}`).join("<br>"),
						});
					} else if (fanout && fanout.price_uom) {
						frappe.show_alert({
							message: `Precios de la familia creados con UdM «${_esc(fanout.price_uom)}» (la familia usa «${_esc(fanout.uom)}»).`,
							indicator: "orange",
						}, 8);
					}
					// Recargar el producto recién guardado precargado, para que el
					// usuario lo vea/confirme sin volver a buscarlo.
					const code = (r.message && r.message.item_code) || this._current_maint_item_code;
					if (another) { this._clear_maint_item_form(); this._set_maint_item_form_mode("create"); }
					else if (code) this._load_maint_item_details(code);
					else { this._clear_maint_item_form(); this._set_maint_item_form_mode("search"); }
					this._ml_clean("item");
					this._ml_refresh("item");
				}
			}
		});
	}

	// ── Listas de Materiales (paquetes/kits de venta) ──

	_search_maint_lms() {
		const txt = (this.$body.find("#ef-maint-lm-search").val() || "").trim();
		const field = this.$body.find("#ef-maint-lm-search-field").val() || "nombre";

		if (!txt) {
			frappe.show_alert({ message: "Escriba un texto para buscar.", indicator: "orange" });
			return;
		}

		const filters = {};
		filters[field] = txt;
		this._open_maint_lm_browser(filters);
	}

	_view_all_maint_lms() {
		this.$body.find("#ef-maint-lm-search").val("");
		this._open_maint_lm_browser({});
	}

	_open_maint_lm_browser(filters) {
		this._maint_lm_browser_filters = Object.assign({ nombre: "", codigo: "", modo: "" }, filters);
		this._maint_lm_browser_start = 0;
		this._maint_lm_browser_selected = new Set();
		this._maint_lm_active_filter_key = null;
		if (this._maint_lm_browser_dialog) {
			this._maint_lm_browser_dialog.hide();
			this._maint_lm_browser_dialog = null;
		}
		this._fetch_and_render_maint_lm_page();
	}

	_fetch_and_render_maint_lm_page() {
		const filters = this._maint_lm_browser_filters;
		const start = this._maint_lm_browser_start;
		const $status = this.$body.find("#ef-maint-lm-search-status");
		$status.text("Buscando...");

		frappe.call({
			method: "facex_multi.api.item.search_listas_materiales_maintenance",
			args: {
				...filters,
				company: this.doc.company || this.defaults.company || "",
				start,
				page_length: EF_MAINT_LM_PAGE_LENGTH,
			},
			callback: (r) => {
				const res = r.message || { rows: [], total: 0 };
				$status.text(res.total ? `${res.total} resultado(s).` : "Sin resultados.");
				this._render_maint_lm_results_popup(res.rows, res.total, start);
			}
		});
	}

	_mark_all_maint_lms() {
		const filters = this._maint_lm_browser_filters;
		frappe.call({
			method: "facex_multi.api.item.search_listas_materiales_maintenance",
			args: {
				...filters,
				company: this.doc.company || this.defaults.company || "",
				start: 0,
				page_length: 5000,
			},
			freeze: true,
			freeze_message: "Marcando todos los resultados...",
			callback: (r) => {
				const res = r.message || { rows: [] };
				res.rows.forEach((row) => this._maint_lm_browser_selected.add(row.name));
				this._fetch_and_render_maint_lm_page();
			}
		});
	}

	_render_maint_lm_results_popup(rows, total, start) {
		const page_length = EF_MAINT_LM_PAGE_LENGTH;
		const totalPages = Math.max(1, Math.ceil(total / page_length));
		const currentPage = Math.floor(start / page_length) + 1;
		const filters = this._maint_lm_browser_filters;

		if (!this._maint_lm_browser_dialog) {
			const dialog = new frappe.ui.Dialog({
				title: "Resultados de búsqueda",
				size: "extra-large",
				fields: [{ fieldtype: "HTML", fieldname: "results_html" }],
				primary_action_label: "Exportar seleccionados a Excel",
				primary_action: () => {
					const selected = Array.from(this._maint_lm_browser_selected);
					if (!selected.length) {
						frappe.show_alert({ message: "Seleccione al menos una Lista de Materiales para exportar.", indicator: "orange" });
						return;
					}
					this._export_maint_lms_excel(selected);
				},
			});
			dialog.$wrapper.on("hidden.bs.modal", () => {
				this._maint_lm_browser_dialog = null;
				clearTimeout(this._maint_lm_filter_timer);
			});
			this._maint_lm_browser_dialog = dialog;
			dialog.show();
		}

		const dialog = this._maint_lm_browser_dialog;
		dialog.set_title(`Resultados de búsqueda (${total})`);

		const filterCell = (key) => `
			<td><input type="text" class="ef-input ef-lm-popup-filter" data-key="${key}"
				placeholder="Filtrar..." value="${_esc(filters[key] || "")}"
				style="width:100%; font-size:11px; padding:3px 6px;" /></td>
		`;

		const rowsHtml = rows.length ? rows.map((row) => `
			<tr>
				<td style="text-align:center;"><input type="checkbox" class="ef-lm-popup-chk" data-name="${_esc(row.name)}" ${this._maint_lm_browser_selected.has(row.name) ? "checked" : ""} /></td>
				<td>${_esc(row.item_name || "")}</td>
				<td>${_esc(row.name || "")}</td>
				<td>${_esc(row.modo_stock || "")}</td>
				<td style="text-align:center;">${row.num_componentes || 0}</td>
				<td>${row.disabled ? '<span style="color:#ef4444;">Sí</span>' : "No"}</td>
				<td style="text-align:center;">
					<button class="ef-btn ef-btn-sm ef-btn-secondary ef-lm-popup-edit" data-name="${_esc(row.name)}">Editar</button>
				</td>
			</tr>
		`).join("") : `<tr><td colspan="7" style="text-align:center; padding:14px; color:#64748b;">Sin resultados con estos filtros.</td></tr>`;

		dialog.fields_dict.results_html.$wrapper.html(`
			<div style="overflow-x:auto;">
				<table class="ef-table" style="width:100%;">
					<thead>
						<tr>
							<th style="width:36px; text-align:center;"><input type="checkbox" id="ef-lm-popup-select-all" title="Seleccionar todos en esta página" /></th>
							<th>Nombre</th>
							<th>Código</th>
							<th>Modo de Stock</th>
							<th>Componentes</th>
							<th>Deshabilitado</th>
							<th style="width:80px;"></th>
						</tr>
						<tr class="ef-cust-popup-filter-row">
							<td></td>
							${filterCell("nombre")}
							${filterCell("codigo")}
							<td>
								<select class="ef-input ef-lm-popup-filter" data-key="modo" style="width:100%; font-size:11px; padding:3px 6px;">
									<option value="">Todos</option>
									<option value="Padre" ${filters.modo === "Padre" ? "selected" : ""}>Padre</option>
									<option value="Hijos" ${filters.modo === "Hijos" ? "selected" : ""}>Hijos</option>
								</select>
							</td>
							<td></td>
							<td></td>
							<td></td>
						</tr>
					</thead>
					<tbody>${rowsHtml}</tbody>
				</table>
			</div>
			<div style="display:flex; justify-content:space-between; align-items:center; margin-top:14px; flex-wrap:wrap; gap:8px;">
				<div>
					<button class="ef-btn ef-btn-sm ef-btn-secondary" id="ef-lm-popup-mark-all">Marcar todos (${total})</button>
					<button class="ef-btn ef-btn-sm ef-btn-secondary" id="ef-lm-popup-unmark-all">Desmarcar todos</button>
				</div>
				<div style="display:flex; align-items:center; gap:10px;">
					<button class="ef-btn ef-btn-sm ef-btn-secondary" id="ef-lm-popup-prev" ${currentPage <= 1 ? "disabled" : ""}>&laquo; Anterior</button>
					<span style="font-size:12px; color:#64748b;">Página ${currentPage} de ${totalPages} &mdash; ${this._maint_lm_browser_selected.size} seleccionado(s)</span>
					<button class="ef-btn ef-btn-sm ef-btn-secondary" id="ef-lm-popup-next" ${currentPage >= totalPages ? "disabled" : ""}>Siguiente &raquo;</button>
				</div>
			</div>
		`);

		dialog.$wrapper.find("#ef-lm-popup-select-all").on("change", (e) => {
			const checked = $(e.target).prop("checked");
			dialog.$wrapper.find(".ef-lm-popup-chk").each((_, el) => {
				$(el).prop("checked", checked);
				const name = $(el).data("name");
				if (checked) this._maint_lm_browser_selected.add(name);
				else this._maint_lm_browser_selected.delete(name);
			});
			this._render_maint_lm_results_popup(rows, total, start);
		});

		dialog.$wrapper.find("tbody tr").on("click", (e) => {
			if ($(e.target).is("button, input, select") || $(e.target).closest("button").length) return;
			const $chk = $(e.currentTarget).find(".ef-lm-popup-chk");
			if (!$chk.length) return;
			$chk.prop("checked", !$chk.prop("checked")).trigger("change");
		});

		dialog.$wrapper.find(".ef-lm-popup-chk").on("change", (e) => {
			const name = $(e.currentTarget).data("name");
			if ($(e.currentTarget).prop("checked")) this._maint_lm_browser_selected.add(name);
			else this._maint_lm_browser_selected.delete(name);
			dialog.$wrapper.find("#ef-lm-popup-prev, #ef-lm-popup-next").siblings("span")
				.text(`Página ${currentPage} de ${totalPages} — ${this._maint_lm_browser_selected.size} seleccionado(s)`);
		});

		dialog.$wrapper.find(".ef-lm-popup-edit").on("click", (e) => {
			e.stopPropagation();
			const name = $(e.currentTarget).data("name");
			dialog.hide();
			this._maint_lm_browser_dialog = null;
			this._load_maint_lm_details(name);
		});

		dialog.$wrapper.find("#ef-lm-popup-prev").on("click", () => {
			this._maint_lm_browser_start = Math.max(0, start - page_length);
			this._fetch_and_render_maint_lm_page();
		});
		dialog.$wrapper.find("#ef-lm-popup-next").on("click", () => {
			this._maint_lm_browser_start = start + page_length;
			this._fetch_and_render_maint_lm_page();
		});

		dialog.$wrapper.find("#ef-lm-popup-mark-all").on("click", () => {
			this._mark_all_maint_lms();
		});
		dialog.$wrapper.find("#ef-lm-popup-unmark-all").on("click", () => {
			this._maint_lm_browser_selected.clear();
			this._render_maint_lm_results_popup(rows, total, start);
		});

		dialog.$wrapper.find(".ef-lm-popup-filter").on("input change", (e) => {
			const key = $(e.currentTarget).data("key");
			this._maint_lm_browser_filters[key] = $(e.currentTarget).val();
			this._maint_lm_active_filter_key = $(e.currentTarget).is("select") ? null : key;
			clearTimeout(this._maint_lm_filter_timer);
			this._maint_lm_filter_timer = setTimeout(() => {
				this._maint_lm_browser_start = 0;
				this._fetch_and_render_maint_lm_page();
			}, 350);
		});

		if (this._maint_lm_active_filter_key) {
			const $input = dialog.$wrapper.find(`.ef-lm-popup-filter[data-key="${this._maint_lm_active_filter_key}"]`);
			if ($input.length) {
				$input.trigger("focus");
				const val = $input.val() || "";
				$input[0].setSelectionRange(val.length, val.length);
			}
		}
	}

	_export_maint_lms_excel(names) {
		const company = this.doc.company || this.defaults.company || "";
		const url = `/api/method/facex_multi.api.item.export_listas_materiales_excel?names_json=${encodeURIComponent(JSON.stringify(names))}&company=${encodeURIComponent(company)}`;
		window.open(url, "_blank");
	}

	_set_maint_lm_form_mode(mode) {
		this._maint_lm_mode = mode;
		const enable = mode !== "search";

		this.$body.find("#ef-maint-lm-comp-search, input[name='ef-maint-lm-modo']").prop("disabled", !enable);
		this.$body.find("#ef-maint-lm-padre-search").prop("disabled", !enable || mode === "edit");

		const $save = this.$body.find("#ef-maint-lm-btn-save");
		const $delete = this.$body.find("#ef-maint-lm-btn-delete");

		if (mode === "search") {
			$save.hide();
			$delete.hide();
			this.$body.find("#ef-maint-lm-title").text("Búsqueda de Listas de Materiales");
		} else if (mode === "create") {
			$save.show();
			$delete.hide();
			this.$body.find("#ef-maint-lm-title").text("Nueva Lista de Materiales");
		} else if (mode === "edit") {
			$save.show();
			if (this.perms.gestiona_listas_materiales) $delete.show(); else $delete.hide();
		}
		this._ml_mode_ui("lm", mode);
	}

	_load_maint_lm_details(item_code) {
		frappe.call({
			method: "facex_multi.api.item.get_lista_materiales_detail",
			args: { item_code },
			freeze: true,
			callback: (r) => {
				const d = r.message || {};
				this._maint_lm_form = {
					item_code,
					item_name: item_code,
					modo_stock: d.modo_stock || "",
					items: [],
					uid_counter: 0,
				};
				(d.items || []).forEach((it) => {
					this._maint_lm_form.uid_counter += 1;
					this._maint_lm_form.items.push({
						uid: this._maint_lm_form.uid_counter,
						item_code: it.item_code,
						item_name: it.item_name,
						qty: it.qty,
					});
				});
				frappe.call({
					method: "facex_multi.api.item.get_item",
					args: { name: item_code, company: this.doc.company || this.defaults.company || "" },
					callback: (r2) => {
						this._maint_lm_form.item_name = (r2.message && r2.message.item_name) || item_code;
						this._set_maint_lm_form_mode("edit");
						this.$body.find("#ef-maint-lm-title").text(`Editar: ${this._maint_lm_form.item_name}`);
						this.$body.find("#ef-maint-lm-padre-search").val(`${item_code} — ${this._maint_lm_form.item_name}`);
						this.$body.find("input[name='ef-maint-lm-modo']").prop("checked", false);
						this.$body.find(`input[name='ef-maint-lm-modo'][value='${this._maint_lm_form.modo_stock}']`).prop("checked", true);
						this._render_maint_lm_rows();
					},
				});
			},
		});
	}

	_clear_maint_lm_form() {
		this._maint_lm_form = { item_code: "", item_name: "", modo_stock: "", items: [], uid_counter: 0 };
		this.$body.find("#ef-maint-lm-padre-search").val("");
		this.$body.find("input[name='ef-maint-lm-modo']").prop("checked", false);
		this.$body.find("#ef-maint-lm-btn-delete").hide();
		this._render_maint_lm_rows();
	}

	_maint_lm_add_component(item_code, item_name) {
		if (!this._maint_lm_form) this._maint_lm_form = { item_code: "", item_name: "", modo_stock: "", items: [], uid_counter: 0 };
		if (!item_code) return;
		if (this._maint_lm_form.item_code && item_code === this._maint_lm_form.item_code) {
			frappe.show_alert({ message: "El producto padre no puede ser componente de sí mismo.", indicator: "orange" });
			return;
		}
		if (this._maint_lm_form.items.some((r) => r.item_code === item_code)) {
			frappe.show_alert({ message: "Ese componente ya fue agregado.", indicator: "orange" });
			return;
		}
		this._maint_lm_form.uid_counter += 1;
		this._maint_lm_form.items.push({ uid: this._maint_lm_form.uid_counter, item_code, item_name, qty: 1 });
		if (this._ml_dirty) this._ml_dirty.lm = true;
		this._render_maint_lm_rows();
	}

	_render_maint_lm_rows() {
		const items = (this._maint_lm_form && this._maint_lm_form.items) || [];
		const $tbody = this.$body.find("#ef-maint-lm-tbody");
		if (!items.length) {
			$tbody.html('<tr><td colspan="3" style="text-align:center; color:#94a3b8; padding:14px;">Busque un producto arriba para agregarlo.</td></tr>');
			return;
		}
		$tbody.html(items.map((row) => `
			<tr data-row-id="${row.uid}">
				<td class="ef-td"><strong>${_esc(row.item_code)}</strong><br><span style="color:#64748b;font-size:11px;">${_esc(row.item_name || "")}</span></td>
				<td class="ef-td"><input type="number" min="0" step="any" class="ef-input ef-input-num ef-maint-lm-qty" style="width:100%" value="${row.qty}"></td>
				<td class="ef-td" style="text-align:center;"><span class="ef-maint-lm-remove" data-remove="${row.uid}" style="cursor:pointer;color:#ef4444;font-weight:700;">&times;</span></td>
			</tr>`).join(""));
	}

	_save_maint_lm() {
		const f = this._maint_lm_form;
		const another = !!(this._ml_another && this._ml_another.lm);
		if (this._ml_another) this._ml_another.lm = false;
		if (!f || !f.item_code) { frappe.show_alert({ message: "Seleccione el producto padre.", indicator: "orange" }); return; }
		if (!f.modo_stock) { frappe.show_alert({ message: "Seleccione el modo de manejo de stock.", indicator: "orange" }); return; }
		if (!f.items.length) { frappe.show_alert({ message: "Agregue al menos un componente.", indicator: "orange" }); return; }
		for (const row of f.items) {
			if (!(parseFloat(row.qty) > 0)) {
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
				company: this.doc.company || this.defaults.company || "",
			},
			freeze: true,
			freeze_message: "Guardando…",
			callback: (r) => {
				if (!r.message) return;
				frappe.show_alert({ message: "Lista de Materiales guardada.", indicator: "green" });
				const savedCode = f.item_code;
				this._clear_maint_lm_form();
				if (another) this._set_maint_lm_form_mode("create");
				else if (savedCode) this._load_maint_lm_details(savedCode);
				else this._set_maint_lm_form_mode("search");
				this._ml_clean("lm");
				this._ml_refresh("lm");
			},
		});
	}

	_delete_maint_lm() {
		const item_code = this._maint_lm_form && this._maint_lm_form.item_code;
		if (!item_code) return;
		frappe.confirm(
			`¿Quitar a <strong>${_esc(item_code)}</strong> de las Listas de Materiales? Volverá a ser un producto normal.`,
			() => {
				frappe.call({
					method: "facex_multi.api.item.disable_lista_materiales",
					args: { item_code, company: this.doc.company || this.defaults.company || "" },
					freeze: true,
					callback: (r) => {
						if (!r.message) return;
						frappe.show_alert({ message: "Lista de Materiales eliminada.", indicator: "green" });
						this._clear_maint_lm_form();
						this._set_maint_lm_form_mode("search");
						this._ml_refresh("lm");
					},
				});
			}
		);
	}

	// ── Prices Maintenance ──

	_load_maint_prices() {
		const $tbody = this.$body.find("#ef-maint-prices-tbody");
		const $status = this.$body.find("#ef-maint-prices-status");
		const plist = this.$body.find("#ef-maint-price-list-select").val();
		const txt = this.$body.find("#ef-maint-prices-f-nombre").val() || "";
		const codigo = this.$body.find("#ef-maint-prices-f-codigo").val() || "";
		const grupo = this.$body.find("#ef-maint-prices-f-grupo").val() || "";
		const familia = this.$body.find("#ef-maint-prices-f-familia").val() || "";

		if (!plist) {
			$tbody.html('<tr><td colspan="8" class="ef-price-empty"><b>Elija una lista de precios</b>Seleccione arriba la lista que desea consultar o modificar; los productos se cargan al elegirla.</td></tr>');
			$status.text("");
			this._sync_precios_controls();
			this._update_maint_prices_selected_count();
			return;
		}

		$tbody.html('<tr><td colspan="8" style="text-align:center; padding:10px; color:#64748b;">Cargando precios...</td></tr>');

		frappe.call({
			method: "facex_multi.api.item.get_all_prices",
			args: { price_list: plist, txt, codigo, grupo, familia, company: this.doc.company || this.defaults.company || "" },
			callback: (r) => {
				$tbody.empty();
				const items = r.message || [];
				$status.text(items.length ? `${items.length} producto(s) en «${plist}»` : "");
				this.$body.find("#ef-maint-prices-select-all").prop("checked", false);
				if (items.length === 0) {
					$tbody.html('<tr><td colspan="8" style="text-align:center; padding:10px; color:#64748b;">Sin productos</td></tr>');
					this._update_maint_prices_selected_count();
					return;
				}
				items.forEach((it) => {
					const sinPrecio = !(parseFloat(it.price) > 0);
					const $row = $(`
						<tr class="ef-tr${sinPrecio ? " ef-price-row-noprice" : ""}">
							<td class="ef-td" style="text-align:center;"><input type="checkbox" class="ef-price-chk" data-code="${_esc(it.item_code)}" /></td>
							<td class="ef-td font-weight-bold ef-lbl-code"></td>
							<td class="ef-td ef-lbl-name"></td>
							<td class="ef-td ef-lbl-group"></td>
							<td class="ef-td ef-lbl-familia" style="font-size:11px; color:#475569;"></td>
							<td class="ef-td ef-lbl-uom"></td>
							<td class="ef-td" style="text-align:right;">
								<span style="font-size:12px; font-weight:600; color:#64748b; margin-right:4px;" class="ef-lbl-currency"></span>
								<input type="number" class="ef-input ef-input-num ef-price-input" style="width:120px; display:inline-block;" step="any" min="0" value="${it.price}" />
							</td>
							<td class="ef-td" style="text-align:center;">
								<button class="ef-btn ef-btn-sm ef-btn-primary ef-btn-save-price" style="padding:4px 10px; font-size:11px;">Guardar</button>
							</td>
						</tr>
					`);
					$row.find(".ef-lbl-code").text(it.item_code);
					$row.find(".ef-lbl-name").text(it.item_name);
					$row.find(".ef-lbl-group").text(it.item_group || "");
					$row.find(".ef-lbl-familia").text(it.familia || "");
					$row.find(".ef-lbl-uom").text(it.stock_uom);
					if (sinPrecio) $row.find(".ef-lbl-currency").before('<span class="ef-price-badge">Sin precio</span>');
					const $btnSave = $row.find(".ef-btn-save-price").prop("disabled", true);
					let basePrice = parseFloat(it.price) || 0;
					$row.find(".ef-price-input").on("input", (e) => {
						const dirty = (parseFloat(e.target.value) || 0) !== basePrice;
						$row.toggleClass("ef-price-row-dirty", dirty).removeClass("ef-price-row-saved");
						$btnSave.prop("disabled", !dirty);
					}).on("keydown", (e) => {
						if (e.key === "Enter") { e.preventDefault(); if (!$btnSave.prop("disabled")) $btnSave.trigger("click"); }
					});
					$row.find(".ef-lbl-currency").text(it.currency || "GTQ");

					$row.find(".ef-price-chk").on("change", () => {
						this._update_maint_prices_selected_count();
					});

					$row.find(".ef-btn-save-price").on("click", () => {
						const priceVal = parseFloat($row.find(".ef-price-input").val()) || 0;
						frappe.call({
							method: "facex_multi.api.item.update_item_price",
							args: {
								item_code: it.item_code,
								rate: priceVal,
								price_list: plist,
								company: this.doc.company || this.defaults.company || ""
							},
							freeze: true,
							freeze_message: "Actualizando precio...",
							callback: (res) => {
								if (!res.exc) {
									basePrice = priceVal;
									$row.removeClass("ef-price-row-dirty ef-price-row-noprice").addClass("ef-price-row-saved");
									$row.find(".ef-price-badge").remove();
									$btnSave.prop("disabled", true);
									frappe.show_alert({ message: `Precio actualizado para ${it.item_code} en ${plist}`, indicator: "green" });
								}
							}
						});
					});

					$tbody.append($row);
				});
				this._update_maint_prices_selected_count();
			}
		});
	}

	_apply_precio_familia() {
		const familia = this.$body.find("#ef-maint-prices-f-familia").val();
		const plist = this.$body.find("#ef-maint-price-list-select").val();
		const rate = parseFloat(this.$body.find("#ef-maint-prices-familia-rate").val());
		const company = this.doc.company || this.defaults.company || "";
		if (!familia) return;
		if (!plist) { frappe.msgprint("Seleccione una lista de precios."); return; }
		if (!(rate >= 0)) { frappe.msgprint("Indique un precio válido."); return; }

		frappe.call({
			method: "facex_multi.api.familia.get_familia_members",
			args: { familia, company, price_list: plist },
			callback: (r) => {
				const m = r.message || {};
				let warn = "";
				if ((m.con_precio_existente || []).length)
					warn += `<br><span style="color:#b45309;">${m.con_precio_existente.length} ítem(s) ya tienen precio en «${_esc(plist)}» y se sobrescribirán.</span>`;
				if ((m.uom_mismatch || []).length)
					warn += `<br><span style="color:#b45309;">${m.uom_mismatch.length} ítem(s) no manejan la UOM «${_esc(m.uom || "")}» de la familia; su precio quedará en la UOM propia del ítem.</span>`;
				if (m.disabled)
					warn += `<br><span style="color:#c0392b;">${m.disabled} deshabilitado(s) también recibirán el precio.</span>`;
				frappe.confirm(
					`Se asignará <b>${format_currency(rate)}</b> en «${_esc(plist)}» a los <b>${m.count}</b> ítem(s) de la familia <b>${_esc(familia)}</b>.${warn}<br><br>Se guarda de inmediato. ¿Continuar?`,
					() => {
						frappe.call({
							method: "facex_multi.api.familia.apply_familia_price",
							args: { familia, price_list: plist, rate, company },
							freeze: true,
							freeze_message: "Aplicando precio a la familia…",
							callback: (res) => {
								if (res.exc) return;
								const d = res.message || {};
								frappe.show_alert({ message: `${(d.updated || []).length} ítem(s) actualizados.`, indicator: "green" });
								if ((d.errors || []).length)
									frappe.msgprint({ title: "Errores", indicator: "red", message: d.errors.map((e) => `${e.item_code}: ${e.error}`).join("<br>") });
								if ((d.uom_fallback || []).length)
									frappe.show_alert({
										message: `${d.uom_fallback.length} ítem(s) quedaron con precio en su propia UOM (no manejan la de la familia).`,
										indicator: "orange",
									}, 8);
								this._load_maint_prices();
							},
						});
					}
				);
			},
		});
	}

	// ── Familias de Precio ──

	_load_familias_maint() {
		const $tbody = this.$body.find("#ef-fam-tbody");
		const $status = this.$body.find("#ef-fam-status");
		const company = this.doc.company || this.defaults.company || "";
		const canEdit = !!(this.perms || {}).puede_mantener_familias;
		this.$body.find("#ef-fam-btn-new").toggle(canEdit);
		$tbody.html('<tr><td colspan="7" style="text-align:center; padding:10px; color:#64748b;">Cargando...</td></tr>');
		frappe.call({
			method: "facex_multi.api.familia.search_familias",
			args: { company, txt: this.$body.find("#ef-fam-search").val() || "", page_length: 200 },
			callback: (r) => {
				const rows = (r.message || {}).rows || [];
				$status.text(rows.length ? `${rows.length} familia(s).` : "Sin familias.");
				if (!rows.length) {
					$tbody.html('<tr><td colspan="7" style="text-align:center; padding:10px; color:#64748b;">No hay familias. Cree una con «+ Nueva Familia».</td></tr>');
					return;
				}
				$tbody.empty();
				rows.forEach((f) => {
					const $tr = $(`
						<tr class="ef-tr">
							<td class="ef-td font-weight-bold"></td>
							<td class="ef-td ef-fam-desc"></td>
							<td class="ef-td ef-fam-uom"></td>
							<td class="ef-td ef-fam-group"></td>
							<td class="ef-td" style="text-align:right;">${f.items
								? `<button type="button" class="ef-fam-kids-btn" title="Ver los ${f.items} producto(s) de esta familia">${f.items} <span class="ef-fam-caret">▾</span></button>`
								: "0"}</td>
							<td class="ef-td" style="text-align:center;">${f.activa ? "✔️" : "—"}</td>
							<td class="ef-td" style="text-align:center;">
								<button class="ef-btn ef-btn-sm ef-btn-secondary ef-fam-edit" style="padding:3px 10px; font-size:11px;">${canEdit ? "Editar" : "Ver"}</button>
							</td>
						</tr>`);
					$tr.children().eq(0).text(f.familia);
					$tr.find(".ef-fam-desc").text(f.descripcion || "");
					$tr.find(".ef-fam-uom").text(f.uom || "");
					$tr.find(".ef-fam-group").text(f.item_group || "");
					$tr.find(".ef-fam-edit").on("click", () => this._familia_dialog(f.familia, canEdit));
					$tr.find(".ef-fam-kids-btn").on("click", (e) => { e.stopPropagation(); this._familia_toggle_kids($tr, f); });
					$tbody.append($tr);
				});
			},
		});
	}

	// Muestra / oculta debajo de la familia la lista de productos que la usan.
	_familia_toggle_kids($tr, f) {
		const $next = $tr.next(".ef-fam-kids-row");
		if ($next.length) {
			$next.remove();
			$tr.find(".ef-fam-caret").text("▾");
			return;
		}
		$tr.find(".ef-fam-caret").text("▴");
		const $row = $(`<tr class="ef-fam-kids-row"><td colspan="7" class="ef-fam-kids-cell">
			<div class="ef-fam-kids-box"><div class="ef-fam-kids-loading">Cargando productos…</div></div></td></tr>`);
		$tr.after($row);
		const $box = $row.find(".ef-fam-kids-box");
		frappe.call({
			method: "facex_multi.api.familia.list_familia_items",
			args: { familia: f.familia, company: this.doc.company || this.defaults.company || "" },
			callback: (r) => {
				const rows = (r.message || {}).rows || [];
				if (!rows.length) { $box.html('<div class="ef-fam-kids-loading">Esta familia no tiene productos asignados.</div>'); return; }
				const draw = (txt) => {
					const t = (txt || "").toLowerCase().split(/\s+/).filter(Boolean);
					const shown = rows.filter((x) => t.every((w) => `${x.item_code} ${x.item_name} ${x.item_group}`.toLowerCase().includes(w)));
					$box.find(".ef-fam-kids-count").text(shown.length === rows.length ? `${rows.length} producto(s)` : `${shown.length} de ${rows.length}`);
					$box.find("tbody").html(shown.length ? shown.map((x) => `
						<tr>
							<td class="ef-td"><a href="#" class="ef-fam-kid-open" data-code="${_esc(x.item_code)}"><b>${_esc(x.item_code)}</b></a></td>
							<td class="ef-td">${_esc(x.item_name || "")}${x.disabled ? ' <span class="ef-ml-badge ef-ml-badge-off">Inactivo</span>' : ""}</td>
							<td class="ef-td">${_esc(x.stock_uom || "")}</td>
							<td class="ef-td">${_esc(x.item_group || "")}</td>
						</tr>`).join("") : '<tr><td colspan="4" class="ef-td" style="text-align:center;color:#94a3b8;">Sin coincidencias.</td></tr>');
				};
				$box.html(`
					<div class="ef-fam-kids-bar">
						<input type="text" class="ef-input ef-fam-kids-filter" placeholder="Filtrar productos de ${_esc(f.familia)}…" />
						<span class="ef-fam-kids-count"></span>
					</div>
					<div class="ef-table-wrapper" style="max-height:320px; overflow-y:auto;">
						<table class="ef-table"><thead><tr>
							<th class="ef-th" style="width:160px;">Código</th><th class="ef-th">Producto</th>
							<th class="ef-th" style="width:90px;">UdM</th><th class="ef-th" style="width:150px;">Grupo</th>
						</tr></thead><tbody></tbody></table>
					</div>
					<div class="ef-fam-kids-hint">Toque un código para abrir el producto en Mantenimiento › Productos.</div>`);
				draw("");
				$box.find(".ef-fam-kids-filter").on("input", (e) => draw(e.target.value));
				$box.on("click", ".ef-fam-kid-open", (e) => {
					e.preventDefault();
					this._familia_open_item($(e.currentTarget).data("code"));
				});
			},
		});
	}

	_familia_open_item(code) {
		this.$body.find('.ef-maint-tab-btn[data-maint-tab="productos"]').trigger("click");
		// el cambio de pestaña limpia la ficha; se carga el producto cuando ya está lista
		setTimeout(() => {
			this._load_maint_item_details(code);
			this.$body.find("#ef-maint-tab-productos .ef-ml-grid").addClass("ef-ml-form-on");
			this._ml_scroll_top();
		}, 150);
	}

	_familia_dialog(name, canEdit) {
		const company = this.doc.company || this.defaults.company || "";
		frappe.call({
			method: "facex_multi.api.familia.get_familia_context",
			args: { company },
			callback: (ctx) => {
				const c = ctx.message || {};
				const editable = canEdit && !!c.can_edit;
				const build = (data) => {
					const d = new frappe.ui.Dialog({
						title: name ? `Familia ${name}` : "Nueva Familia",
						size: "large",
						fields: [
							{ fieldtype: "Data", fieldname: "familia", label: "Código de la familia", reqd: 1, read_only: !!name || !editable },
							{ fieldtype: "Data", fieldname: "descripcion", label: "Descripción", read_only: !editable },
							{ fieldtype: "Column Break" },
							{ fieldtype: "Link", fieldname: "uom", label: "Unidad de Medida", options: "UOM", reqd: 1, read_only: !editable },
							{ fieldtype: "Link", fieldname: "item_group", label: "Grupo de Artículo", options: "Item Group", read_only: !editable },
							{ fieldtype: "Check", fieldname: "activa", label: "Activa", default: 1, read_only: !editable },
							{ fieldtype: "Section Break", label: "Costo" },
							{ fieldtype: "Currency", fieldname: "costo_estandar", label: "Costo Estándar sugerido", read_only: !editable },
							{ fieldtype: "Section Break", label: "Precios por Lista" },
							{ fieldtype: "HTML", fieldname: "precios_html" },
						],
						primary_action_label: editable ? "Guardar" : null,
						primary_action: editable ? (v) => {
							d.get_primary_btn().prop("disabled", true);
							frappe.call({
								method: "facex_multi.api.familia.create_or_update_familia",
								args: { data_json: JSON.stringify({ ...v, familia: name || v.familia }), company },
								callback: (res) => {
									d.get_primary_btn().prop("disabled", false);
									if (res.exc) return;
									frappe.show_alert({ message: "Familia guardada.", indicator: "green" });
									d.hide();
									this._load_familias_maint();
								},
								error: () => d.get_primary_btn().prop("disabled", false),
							});
						} : null,
					});
					if (name && editable) {
						d.set_secondary_action_label("Eliminar");
						d.set_secondary_action(() => {
							frappe.confirm(`¿Eliminar la familia <b>${name}</b>? Solo se permite si ningún ítem la usa.`, () => {
								frappe.call({
									method: "facex_multi.api.familia.delete_familia",
									args: { name, company },
									callback: (res) => {
										if (res.exc) return;
										frappe.show_alert({ message: "Familia eliminada.", indicator: "orange" });
										d.hide();
										this._load_familias_maint();
									},
								});
							});
						});
					}
					d.show();
					const precios = data.precios || [];
					const puedePrecios = !!(this.perms || {}).actualiza_precios;
					const filas = precios.map((p) => `<tr><td>${_esc(p.price_list)}</td><td>${_fmtCurrency(p.price_list_rate, p.currency || _FX_BASE)}</td></tr>`).join("");
					d.get_field("precios_html").$wrapper.html(`
						${precios.length
							? `<table class="ef-fam-prices-list"><thead><tr><th>Lista de precios</th><th>Precio</th></tr></thead><tbody>${filas}</tbody></table>`
							: `<div class="text-muted" style="font-size:12px; margin-bottom:8px;">Esta familia aún no tiene precios por lista.</div>`}
						<div class="text-muted" style="font-size:11.5px; margin-bottom:8px;">Referencia solamente: los precios se modifican en Mantenimiento › Precios.</div>
						${name && puedePrecios ? `<button type="button" class="btn btn-sm btn-default ef-fam-go-precios">Ir a Precios de esta familia →</button>` : ""}`);
					d.get_field("precios_html").$wrapper.find(".ef-fam-go-precios").on("click", () => {
						d.hide();
						this._ir_a_precios_familia(name);
					});
					d.set_values({
						familia: data.familia || "",
						descripcion: data.descripcion || "",
						uom: data.uom || "",
						item_group: data.item_group || "",
						activa: data.activa != null ? data.activa : 1,
						costo_estandar: data.costo_estandar || 0,
					});
				};

				if (name) {
					frappe.call({
						method: "facex_multi.api.familia.get_familia",
						args: { name, company },
						callback: (r2) => build(r2.message || {}),
					});
				} else {
					build({ activa: 1, precios: [] });
				}
			},
		});
	}

	// ── Grupo de Ítems ──

	_load_item_groups_maint() {
		const $tbody = this.$body.find("#ef-ig-tbody");
		const company = this.doc.company || this.defaults.company || "";
		const canEdit = !!(this.perms || {}).puede_mantener_grupo_items;
		this.$body.find("#ef-ig-btn-new").toggle(canEdit);
		this._ig = this._ig || { rows: [], collapsed: new Set(), filtro: "", txt: "", open: new Set(), inc: {} };
		$tbody.html('<tr><td colspan="4" style="text-align:center; padding:10px; color:#64748b;">Cargando...</td></tr>');
		frappe.call({
			method: "facex_multi.api.item_group.list_item_groups_maintenance",
			args: { company },
			callback: (r) => {
				this._ig.rows = (r.message || {}).item_groups || [];
				this._ig_render();
			},
		});
	}

	// Árbol de grupos: sangría por nivel, ramas que se pliegan, búsqueda y filtros.
	// Con búsqueda o filtro activos se muestran las coincidencias con sus ancestros.
	_ig_render() {
		const st = this._ig;
		const canEdit = !!(this.perms || {}).puede_mantener_grupo_items;
		const $tbody = this.$body.find("#ef-ig-tbody");
		const rows = st.rows;
		const byName = {};
		rows.forEach((g) => { byName[g.name] = g; });
		const txt = (st.txt || "").toLowerCase().split(/\s+/).filter(Boolean);
		const filtering = !!(txt.length || st.filtro);
		const match = (g) => {
			if (st.filtro === "activos" && g.disabled) return false;
			if (st.filtro === "deshabilitados" && !g.disabled) return false;
			if (st.filtro === "vacios" && g.item_count_total) return false;
			const hay = `${g.item_group_name || ""} ${g.name}`.toLowerCase();
			return txt.every((w) => hay.includes(w));
		};
		let visible = new Set();
		if (filtering) {
			rows.filter(match).forEach((g) => {
				let cur = g;
				while (cur && !visible.has(cur.name)) {
					visible.add(cur.name);
					cur = byName[cur.parent_item_group];
				}
			});
		} else {
			rows.forEach((g) => {
				let hidden = false, cur = byName[g.parent_item_group];
				while (cur) { if (st.collapsed.has(cur.name)) { hidden = true; break; } cur = byName[cur.parent_item_group]; }
				if (!hidden) visible.add(g.name);
			});
		}
		const shown = rows.filter((g) => visible.has(g.name));
		this.$body.find("#ef-ig-status").text(
			filtering ? `${rows.filter(match).length} coincidencia(s) de ${rows.length}` : `${rows.length} grupo(s)`);
		if (!shown.length) {
			$tbody.html(`<tr><td colspan="4" style="text-align:center; padding:14px; color:#64748b;">${rows.length ? "Ningún grupo coincide." : "No hay grupos. Cree uno con «+ Nuevo Grupo»."}</td></tr>`);
			return;
		}
		$tbody.empty();
		shown.forEach((g) => {
			const open = filtering || !st.collapsed.has(g.name);
			const caret = g.child_count
				? `<button type="button" class="ef-ig-caret" data-name="${_esc(g.name)}" ${filtering ? "disabled" : ""}>${open ? "▾" : "▸"}</button>`
				: '<span class="ef-ig-caret ef-ig-caret-none"></span>';
			const total = g.item_count_total || 0, own = g.item_count || 0;
			const itemsCell = total
				? `<button type="button" class="ef-fam-kids-btn ef-ig-items-btn" data-name="${_esc(g.name)}" title="Ver los productos de este grupo">${own}${total !== own ? ` <span style="font-weight:500;">(${total} en total)</span>` : ""} <span class="ef-fam-caret">${st.open.has(g.name) ? "▴" : "▾"}</span></button>`
				: '<span class="ef-ig-empty">vacío</span>';
			const kids = g.child_count ? ` <span class="ef-ml-badge">${g.child_count} subgrupo${g.child_count === 1 ? "" : "s"}</span>` : "";
			const $tr = $(`
				<tr class="ef-tr${g.disabled ? " ef-ig-row-off" : ""}">
					<td class="ef-td" style="padding-left:${10 + g.depth * 20}px;">
						<div class="ef-ig-name">${caret}<span class="${g.is_group ? "ef-ig-name-group" : ""}">${_esc(g.item_group_name || g.name)}</span>${kids}</div>
					</td>
					<td class="ef-td" style="text-align:right;">${itemsCell}</td>
					<td class="ef-td" style="text-align:center;">${g.disabled ? '<span class="ef-ml-badge ef-ml-badge-off">Deshabilitado</span>' : '<span class="ef-ml-badge" style="background:#dcfce7;color:#166534;">Activo</span>'}</td>
					<td class="ef-td" style="text-align:right; white-space:nowrap;">
						${canEdit && g.is_group ? '<button type="button" class="ef-btn ef-btn-sm ef-btn-secondary ef-ig-sub" style="padding:3px 8px; font-size:11px;" title="Crear un subgrupo dentro de este">+ Subgrupo</button>' : ""}
						<button type="button" class="ef-btn ef-btn-sm ef-btn-secondary ef-ig-edit" style="padding:3px 10px; font-size:11px;">${canEdit ? "Editar" : "Ver"}</button>
					</td>
				</tr>`);
			$tr.find(".ef-ig-edit").on("click", () => this._item_group_dialog(g.name, canEdit));
			$tr.find(".ef-ig-sub").on("click", () => this._item_group_dialog(null, canEdit, g.name));
			$tbody.append($tr);
			if (st.open.has(g.name) && total) this._ig_items_row($tr, g);
		});
	}

	// Fila desplegable con los productos del grupo (y opcionalmente sus subgrupos).
	_ig_items_row($tr, g) {
		const st = this._ig;
		const inc = st.inc[g.name] !== undefined ? st.inc[g.name] : true;
		const $row = $(`<tr class="ef-fam-kids-row"><td colspan="4" class="ef-fam-kids-cell">
			<div class="ef-fam-kids-box"><div class="ef-fam-kids-loading">Cargando productos…</div></div></td></tr>`);
		$tr.after($row);
		const $box = $row.find(".ef-fam-kids-box");
		frappe.call({
			method: "facex_multi.api.item_group.list_group_items",
			args: { group: g.name, company: this.doc.company || this.defaults.company || "", include_children: inc ? 1 : 0 },
			callback: (r) => {
				const rows = (r.message || {}).rows || [];
				const draw = (txt) => {
					const t = (txt || "").toLowerCase().split(/\s+/).filter(Boolean);
					const sh = rows.filter((x) => t.every((w) => `${x.item_code} ${x.item_name}`.toLowerCase().includes(w)));
					$box.find(".ef-fam-kids-count").text(sh.length === rows.length ? `${rows.length} producto(s)` : `${sh.length} de ${rows.length}`);
					$box.find("tbody").html(sh.length ? sh.map((x) => `
						<tr>
							<td class="ef-td"><a href="#" class="ef-fam-kid-open" data-code="${_esc(x.item_code)}"><b>${_esc(x.item_code)}</b></a></td>
							<td class="ef-td">${_esc(x.item_name || "")}${x.disabled ? ' <span class="ef-ml-badge ef-ml-badge-off">Inactivo</span>' : ""}</td>
							<td class="ef-td">${_esc(x.stock_uom || "")}</td>
							<td class="ef-td">${_esc(x.item_group || "")}</td>
						</tr>`).join("") : '<tr><td colspan="4" class="ef-td" style="text-align:center;color:#94a3b8;">Sin coincidencias.</td></tr>');
				};
				$box.html(`
					<div class="ef-fam-kids-bar">
						<input type="text" class="ef-input ef-fam-kids-filter" placeholder="Filtrar productos de ${_esc(g.item_group_name || g.name)}…" />
						${g.child_count ? `<label class="ef-ig-inc"><input type="checkbox" class="ef-ig-inc-chk" ${inc ? "checked" : ""}/> Incluir subgrupos</label>` : ""}
						<span class="ef-fam-kids-count"></span>
					</div>
					<div class="ef-table-wrapper" style="max-height:320px; overflow-y:auto;">
						<table class="ef-table"><thead><tr>
							<th class="ef-th" style="width:160px;">Código</th><th class="ef-th">Producto</th>
							<th class="ef-th" style="width:90px;">UdM</th><th class="ef-th" style="width:170px;">Grupo</th>
						</tr></thead><tbody></tbody></table>
					</div>
					<div class="ef-fam-kids-hint">Toque un código para abrir el producto en Mantenimiento › Productos.</div>`);
				draw("");
				$box.find(".ef-fam-kids-filter").on("input", (e) => draw(e.target.value));
				$box.find(".ef-ig-inc-chk").on("change", (e) => {
					st.inc[g.name] = e.target.checked;
					$row.remove();
					this._ig_items_row($tr, g);
				});
				$box.on("click", ".ef-fam-kid-open", (e) => {
					e.preventDefault();
					this._familia_open_item($(e.currentTarget).data("code"));
				});
			},
		});
	}

	_ig_bind() {
		const reload = () => this._ig && this._ig_render();
		this.$body.on("input", "#ef-ig-search", (e) => {
			this._ig = this._ig || { rows: [], collapsed: new Set(), filtro: "", txt: "", open: new Set(), inc: {} };
			clearTimeout(this._ig_t);
			const v = e.target.value;
			this._ig_t = setTimeout(() => { this._ig.txt = v; reload(); }, 200);
		});
		this.$body.on("click", "#ef-ig-chips .ef-ml-chip", (e) => {
			this._ig.filtro = $(e.currentTarget).data("filtro") || "";
			this.$body.find("#ef-ig-chips .ef-ml-chip").removeClass("ef-active");
			$(e.currentTarget).addClass("ef-active");
			reload();
		});
		this.$body.on("click", ".ef-ig-caret[data-name]", (e) => {
			const n = $(e.currentTarget).data("name");
			if (this._ig.collapsed.has(n)) this._ig.collapsed.delete(n); else this._ig.collapsed.add(n);
			reload();
		});
		this.$body.on("click", ".ef-ig-items-btn", (e) => {
			const n = $(e.currentTarget).data("name");
			if (this._ig.open.has(n)) this._ig.open.delete(n); else this._ig.open.add(n);
			reload();
		});
		this.$body.on("click", "#ef-ig-btn-expand", () => { this._ig.collapsed.clear(); reload(); });
		this.$body.on("click", "#ef-ig-btn-collapse", () => {
			this._ig.rows.filter((g) => g.child_count && g.depth > 0).forEach((g) => this._ig.collapsed.add(g.name));
			reload();
		});
	}

	_item_group_dialog(name, canEdit, parentPrefill) {
		const company = this.doc.company || this.defaults.company || "";
		const build = (data) => {
			const d = new frappe.ui.Dialog({
				title: name ? `Grupo de Ítems ${name}` : "Nuevo Grupo de Ítems",
				fields: [
					{ fieldtype: "Data", fieldname: "item_group_name", label: "Nombre del Grupo", reqd: 1, read_only: !!name || !canEdit },
					{ fieldtype: "Link", fieldname: "parent_item_group", label: "Grupo Padre", options: "Item Group", read_only: !canEdit },
					{ fieldtype: "Check", fieldname: "is_group", label: "Es Grupo (puede tener hijos)", read_only: !canEdit },
					{ fieldtype: "Check", fieldname: "disabled", label: "Deshabilitado", read_only: !canEdit },
				],
				primary_action_label: canEdit ? "Guardar" : null,
				primary_action: canEdit ? (v) => {
					d.get_primary_btn().prop("disabled", true);
					const method = name
						? "facex_multi.api.item_group.update_item_group"
						: "facex_multi.api.item_group.create_item_group";
					const args = name
						? { name, payload: JSON.stringify({ ...v, company }) }
						: { payload: JSON.stringify({ ...v, company }) };
					frappe.call({
						method,
						args,
						callback: (res) => {
							d.get_primary_btn().prop("disabled", false);
							if (res.exc) return;
							frappe.show_alert({ message: "Grupo de Ítems guardado.", indicator: "green" });
							d.hide();
							this._load_item_groups_maint();
						},
						error: () => d.get_primary_btn().prop("disabled", false),
					});
				} : null,
			});
			if (name && canEdit) {
				d.set_secondary_action_label("Eliminar");
				d.set_secondary_action(() => {
					frappe.confirm(`¿Eliminar el grupo <b>${name}</b>? Solo se permite si no tiene ítems ni grupos hijos.`, () => {
						frappe.call({
							method: "facex_multi.api.item_group.delete_item_group",
							args: { name, company },
							callback: (res) => {
								if (res.exc) return;
								frappe.show_alert({ message: "Grupo de Ítems eliminado.", indicator: "orange" });
								d.hide();
								this._load_item_groups_maint();
							},
						});
					});
				});
			}
			d.show();
			d.set_values({
				item_group_name: data.item_group_name || "",
				parent_item_group: data.parent_item_group || "",
				is_group: data.is_group || 0,
				disabled: data.disabled || 0,
			});
		};

		if (name) {
			frappe.call({
				method: "facex_multi.api.item_group.list_item_groups_maintenance",
				args: { company },
				callback: (r) => {
					const rows = (r.message || {}).item_groups || [];
					const found = rows.find((g) => g.name === name) || {};
					build(found);
				},
			});
		} else {
			build(parentPrefill ? { parent_item_group: parentPrefill } : {});
		}
	}

	_update_maint_prices_selected_count() {
		const n = this.$body.find(".ef-price-chk:checked").length;
		this.$body.find("#ef-maint-prices-selected-count").text(`${n} seleccionado(s)`);
	}

	_export_maint_prices_excel(names) {
		const plist = this.$body.find("#ef-maint-price-list-select").val() || "";
		const company = this.doc.company || this.defaults.company || "";
		const url = `/api/method/facex_multi.api.item.export_item_prices_excel?names_json=${encodeURIComponent(JSON.stringify(names))}&price_list=${encodeURIComponent(plist)}&company=${encodeURIComponent(company)}`;
		window.open(url, "_blank");
	}

	_delete_maint_customer() {
		const name = this._current_maint_cust_name;
		if (!name) return;

		frappe.confirm(
			`¿Estás seguro de que deseas eliminar permanentemente el cliente <strong>${name}</strong>? Esta acción no se puede deshacer.`,
			() => {
				frappe.call({
					method: "facex_multi.api.item.delete_customer",
					args: { customer_name: name, company: this.doc.company || this.defaults.company || "" },
					freeze: true,
					freeze_message: "Eliminando cliente...",
					callback: (r) => {
						if (!r.exc) {
							frappe.show_alert({ message: "Cliente eliminado exitosamente", indicator: "green" });
							this._clear_maint_cust_form();
							this._set_maint_cust_form_mode("search");
							this._ml_refresh("cust");
						}
					}
				});
			}
		);
	}

	_delete_maint_item() {
		const code = this._current_maint_item_code;
		if (!code) return;

		frappe.confirm(
			`¿Estás seguro de que deseas eliminar permanentemente el producto con código <strong>${code}</strong>? Esta acción no se puede deshacer.`,
			() => {
				frappe.call({
					method: "facex_multi.api.item.delete_item",
					args: { item_code: code, company: this.doc.company || this.defaults.company || "" },
					freeze: true,
					freeze_message: "Eliminando producto...",
					callback: (r) => {
						if (!r.exc) {
							frappe.show_alert({ message: "Producto eliminado exitosamente", indicator: "green" });
							this._clear_maint_item_form();
							this._set_maint_item_form_mode("search");
							this._ml_refresh("item");
						}
					}
				});
			}
		);
	}

	// ─── Supplier maintenance ───────────────────────────────────────────────

	_search_maint_suppliers() {
		const txt = (this.$body.find("#ef-maint-supp-search").val() || "").trim();
		const field = this.$body.find("#ef-maint-supp-search-field").val() || "nombre";

		if (!txt) {
			frappe.show_alert({ message: "Escriba un texto para buscar.", indicator: "orange" });
			return;
		}

		const filters = {};
		filters[field] = txt;
		this._open_maint_supp_browser(filters);
	}

	_view_all_maint_suppliers() {
		this.$body.find("#ef-maint-supp-search").val("");
		this._open_maint_supp_browser({});
	}

	_open_maint_supp_browser(filters) {
		this._maint_supp_browser_filters = Object.assign({ nombre: "", codigo: "", nit: "", telefono: "" }, filters);
		this._maint_supp_browser_start = 0;
		this._maint_supp_browser_selected = new Set();
		this._maint_supp_active_filter_key = null;
		if (this._maint_supp_browser_dialog) {
			this._maint_supp_browser_dialog.hide();
			this._maint_supp_browser_dialog = null;
		}
		this._fetch_and_render_maint_supp_page();
	}

	_fetch_and_render_maint_supp_page() {
		const filters = this._maint_supp_browser_filters;
		const start = this._maint_supp_browser_start;
		const $status = this.$body.find("#ef-maint-supp-search-status");
		$status.text("Buscando...");

		frappe.call({
			method: "facex_multi.api.purchase.search_suppliers_maintenance",
			args: {
				...filters,
				company: this.doc.company || this.defaults.company || "",
				start,
				page_length: EF_MAINT_SUPP_PAGE_LENGTH,
			},
			callback: (r) => {
				const res = r.message || { rows: [], total: 0 };
				$status.text(res.total ? `${res.total} resultado(s).` : "Sin resultados.");
				this._render_maint_supp_results_popup(res.rows, res.total, start);
			}
		});
	}

	_mark_all_maint_suppliers() {
		const filters = this._maint_supp_browser_filters;
		frappe.call({
			method: "facex_multi.api.purchase.search_suppliers_maintenance",
			args: {
				...filters,
				company: this.doc.company || this.defaults.company || "",
				start: 0,
				page_length: 5000,
			},
			freeze: true,
			freeze_message: "Marcando todos los resultados...",
			callback: (r) => {
				const res = r.message || { rows: [] };
				res.rows.forEach((s) => this._maint_supp_browser_selected.add(s.name));
				this._fetch_and_render_maint_supp_page();
			}
		});
	}

	_render_maint_supp_results_popup(rows, total, start) {
		const page_length = EF_MAINT_SUPP_PAGE_LENGTH;
		const totalPages = Math.max(1, Math.ceil(total / page_length));
		const currentPage = Math.floor(start / page_length) + 1;
		const filters = this._maint_supp_browser_filters;

		if (!this._maint_supp_browser_dialog) {
			const dialog = new frappe.ui.Dialog({
				title: "Resultados de búsqueda",
				size: "extra-large",
				fields: [{ fieldtype: "HTML", fieldname: "results_html" }],
				primary_action_label: "Exportar seleccionados a Excel",
				primary_action: () => {
					const selected = Array.from(this._maint_supp_browser_selected);
					if (!selected.length) {
						frappe.show_alert({ message: "Seleccione al menos un proveedor para exportar.", indicator: "orange" });
						return;
					}
					this._export_maint_suppliers_excel(selected);
				},
			});
			dialog.$wrapper.on("hidden.bs.modal", () => {
				this._maint_supp_browser_dialog = null;
				clearTimeout(this._maint_supp_filter_timer);
			});
			this._maint_supp_browser_dialog = dialog;
			dialog.show();
		}

		const dialog = this._maint_supp_browser_dialog;
		dialog.set_title(`Resultados de búsqueda (${total})`);

		const filterCell = (key) => `
			<td><input type="text" class="ef-input ef-supp-popup-filter" data-key="${key}"
				placeholder="Filtrar..." value="${_esc(filters[key] || "")}"
				style="width:100%; font-size:11px; padding:3px 6px;" /></td>
		`;

		const rowsHtml = rows.length ? rows.map((s) => `
			<tr>
				<td style="text-align:center;"><input type="checkbox" class="ef-supp-popup-chk" data-name="${_esc(s.name)}" ${this._maint_supp_browser_selected.has(s.name) ? "checked" : ""} /></td>
				<td>${_esc(s.supplier_name || "")}</td>
				<td>${_esc(s.name || "")}</td>
				<td>${_esc(s.tax_id || "")}</td>
				<td>${_esc(s.custom_telefono || "")}</td>
				<td>${_esc(s.custom_direccion || "")}</td>
				<td>${s.disabled ? '<span style="color:#ef4444;">Sí</span>' : "No"}</td>
				<td style="text-align:center;">
					<button class="ef-btn ef-btn-sm ef-btn-secondary ef-supp-popup-edit" data-name="${_esc(s.name)}">Editar</button>
				</td>
			</tr>
		`).join("") : `<tr><td colspan="8" style="text-align:center; padding:14px; color:#64748b;">Sin resultados con estos filtros.</td></tr>`;

		dialog.fields_dict.results_html.$wrapper.html(`
			<div style="overflow-x:auto;">
				<table class="ef-table" style="width:100%;">
					<thead>
						<tr>
							<th style="width:36px; text-align:center;"><input type="checkbox" id="ef-supp-popup-select-all" title="Seleccionar todos en esta página" /></th>
							<th>Nombre</th>
							<th>Código</th>
							<th>NIT / ID Fiscal</th>
							<th>Teléfono</th>
							<th>Dirección</th>
							<th>Deshabilitado</th>
							<th style="width:80px;"></th>
						</tr>
						<tr class="ef-cust-popup-filter-row">
							<td></td>
							${filterCell("nombre")}
							${filterCell("codigo")}
							${filterCell("nit")}
							${filterCell("telefono")}
							<td></td>
							<td></td>
							<td></td>
						</tr>
					</thead>
					<tbody>${rowsHtml}</tbody>
				</table>
			</div>
			<div style="display:flex; justify-content:space-between; align-items:center; margin-top:14px; flex-wrap:wrap; gap:8px;">
				<div>
					<button class="ef-btn ef-btn-sm ef-btn-secondary" id="ef-supp-popup-mark-all">Marcar todos (${total})</button>
					<button class="ef-btn ef-btn-sm ef-btn-secondary" id="ef-supp-popup-unmark-all">Desmarcar todos</button>
				</div>
				<div style="display:flex; align-items:center; gap:10px;">
					<button class="ef-btn ef-btn-sm ef-btn-secondary" id="ef-supp-popup-prev" ${currentPage <= 1 ? "disabled" : ""}>&laquo; Anterior</button>
					<span style="font-size:12px; color:#64748b;">Página ${currentPage} de ${totalPages} &mdash; ${this._maint_supp_browser_selected.size} seleccionado(s)</span>
					<button class="ef-btn ef-btn-sm ef-btn-secondary" id="ef-supp-popup-next" ${currentPage >= totalPages ? "disabled" : ""}>Siguiente &raquo;</button>
				</div>
			</div>
		`);

		dialog.$wrapper.find("#ef-supp-popup-select-all").on("change", (e) => {
			const checked = $(e.target).prop("checked");
			dialog.$wrapper.find(".ef-supp-popup-chk").each((_, el) => {
				$(el).prop("checked", checked);
				const name = $(el).data("name");
				if (checked) this._maint_supp_browser_selected.add(name);
				else this._maint_supp_browser_selected.delete(name);
			});
			this._render_maint_supp_results_popup(rows, total, start);
		});

		dialog.$wrapper.find("tbody tr").on("click", (e) => {
			if ($(e.target).is("button, input") || $(e.target).closest("button").length) return;
			const $chk = $(e.currentTarget).find(".ef-supp-popup-chk");
			if (!$chk.length) return;
			$chk.prop("checked", !$chk.prop("checked")).trigger("change");
		});

		dialog.$wrapper.find(".ef-supp-popup-chk").on("change", (e) => {
			const name = $(e.currentTarget).data("name");
			if ($(e.currentTarget).prop("checked")) this._maint_supp_browser_selected.add(name);
			else this._maint_supp_browser_selected.delete(name);
			dialog.$wrapper.find("#ef-supp-popup-prev, #ef-supp-popup-next").siblings("span")
				.text(`Página ${currentPage} de ${totalPages} — ${this._maint_supp_browser_selected.size} seleccionado(s)`);
		});

		dialog.$wrapper.find(".ef-supp-popup-edit").on("click", (e) => {
			e.stopPropagation();
			const name = $(e.currentTarget).data("name");
			dialog.hide();
			this._maint_supp_browser_dialog = null;
			this._load_maint_supp_form(name);
		});

		dialog.$wrapper.find("#ef-supp-popup-prev").on("click", () => {
			this._maint_supp_browser_start = Math.max(0, start - page_length);
			this._fetch_and_render_maint_supp_page();
		});
		dialog.$wrapper.find("#ef-supp-popup-next").on("click", () => {
			this._maint_supp_browser_start = start + page_length;
			this._fetch_and_render_maint_supp_page();
		});

		dialog.$wrapper.find("#ef-supp-popup-mark-all").on("click", () => {
			this._mark_all_maint_suppliers();
		});
		dialog.$wrapper.find("#ef-supp-popup-unmark-all").on("click", () => {
			this._maint_supp_browser_selected.clear();
			this._render_maint_supp_results_popup(rows, total, start);
		});

		dialog.$wrapper.find(".ef-supp-popup-filter").on("input", (e) => {
			const key = $(e.currentTarget).data("key");
			this._maint_supp_browser_filters[key] = $(e.currentTarget).val();
			this._maint_supp_active_filter_key = key;
			clearTimeout(this._maint_supp_filter_timer);
			this._maint_supp_filter_timer = setTimeout(() => {
				this._maint_supp_browser_start = 0;
				this._fetch_and_render_maint_supp_page();
			}, 350);
		});

		if (this._maint_supp_active_filter_key) {
			const $input = dialog.$wrapper.find(`.ef-supp-popup-filter[data-key="${this._maint_supp_active_filter_key}"]`);
			if ($input.length) {
				$input.trigger("focus");
				const val = $input.val() || "";
				$input[0].setSelectionRange(val.length, val.length);
			}
		}
	}

	_export_maint_suppliers_excel(names) {
		const company = this.doc.company || this.defaults.company || "";
		const url = `/api/method/facex_multi.api.purchase.export_suppliers_excel?names_json=${encodeURIComponent(JSON.stringify(names))}&company=${encodeURIComponent(company)}`;
		window.open(url, "_blank");
	}

	_set_maint_supp_form_mode(mode) {
		this._maint_supp_mode = mode;
		const enable = mode !== "search";

		this.$body.find(
			"#ef-maint-supp-name, #ef-maint-supp-nit, #ef-maint-supp-phone, #ef-maint-supp-address, #ef-maint-supp-terms"
		).prop("disabled", !enable);
		this._load_maint_supp_terms();

		const $save = this.$body.find("#ef-maint-supp-btn-save");
		const $delete = this.$body.find("#ef-maint-supp-btn-delete");

		if (mode === "search") {
			$save.hide();
			$delete.hide();
			this.$body.find("#ef-maint-supp-form-title").text("Búsqueda de proveedores");
		} else if (mode === "create") {
			$save.show();
			$delete.hide();
			this.$body.find("#ef-maint-supp-form-title").text("Nuevo Proveedor");
		} else if (mode === "edit") {
			$save.show();
			if (this.perms.modifica_proveedores) $delete.show(); else $delete.hide();
		}
		this._ml_mode_ui("supp", mode);
	}

	_clear_maint_supp_form() {
		this._current_maint_supp = "";
		this.$body.find("#ef-maint-supp-name").val("");
		this.$body.find("#ef-maint-supp-nit").val("");
		this.$body.find("#ef-maint-supp-phone").val("");
		this.$body.find("#ef-maint-supp-address").val("");
		this.$body.find("#ef-maint-supp-terms").val("");
		this.$body.find("#ef-maint-supp-btn-delete").hide();
	}

	_load_maint_supp_form(name) {
		const company = this.doc.company || this.defaults.company || "";
		frappe.call({
			method: "facex_multi.api.purchase.get_supplier",
			args:   { name, company },
			callback: (r) => {
				if (r.exc || !r.message) return;
				const d = r.message;
				this._current_maint_supp = d.name;
				this._set_maint_supp_form_mode("edit");
				this.$body.find("#ef-maint-supp-form-title").text(`Editar: ${d.supplier_name}`);
				this.$body.find("#ef-maint-supp-name").val(d.supplier_name);
				this.$body.find("#ef-maint-supp-nit").val(d.tax_id || "");
				this.$body.find("#ef-maint-supp-phone").val(d.custom_telefono || "");
				this.$body.find("#ef-maint-supp-address").val(d.custom_direccion || "");
				this._load_maint_supp_terms(d.payment_terms || "");
			},
		});
	}

	// Condiciones de pago del catálogo (se piden una sola vez por sesión).
	_load_maint_supp_terms(selected) {
		const $sel = this.$body.find("#ef-maint-supp-terms");
		if (!$sel.length) return;
		const paint = (terms) => {
			const value = selected !== undefined ? selected : ($sel.attr("data-value") || "");
			$sel.html(
				`<option value="">Sin condición (contado)</option>` +
				terms.map((t) => `<option value="${_esc(t)}">${_esc(t)}</option>`).join("")
			).val(value).attr("data-value", value);
		};
		if (this._maint_supp_terms) {
			paint(this._maint_supp_terms);
			return;
		}
		frappe.call({
			method: "facex_multi.api.purchase.list_payment_terms",
			args: { company: this.doc.company || this.defaults.company || "" },
			callback: (r) => {
				this._maint_supp_terms = r.message || [];
				paint(this._maint_supp_terms);
			},
		});
	}

	_save_maint_supplier() {
		const supplier_name = this.$body.find("#ef-maint-supp-name").val().trim();
		const another = !!(this._ml_another && this._ml_another.supp);
		if (this._ml_another) this._ml_another.supp = false;
		if (!this._ml_require("supp", [["#ef-maint-supp-name", "", "Falta el <b>nombre</b> del proveedor."]])) return;
		const company = this.doc.company || this.defaults.company || "";
		const data = {
			name:             this._current_maint_supp || "",
			supplier_name,
			tax_id:           this.$body.find("#ef-maint-supp-nit").val().trim(),
			custom_telefono:  this.$body.find("#ef-maint-supp-phone").val().trim(),
			custom_direccion: this.$body.find("#ef-maint-supp-address").val().trim(),
			payment_terms:    this.$body.find("#ef-maint-supp-terms").val() || "",
		};
		frappe.call({
			method: "facex_multi.api.purchase.create_or_update_supplier",
			args:   { data_json: JSON.stringify(data), company },
			freeze: true, freeze_message: "Guardando proveedor...",
			callback: (r) => {
				if (!r.exc && r.message) {
					frappe.show_alert({ message: `Proveedor <strong>${_esc(r.message.supplier_name)}</strong> guardado.`, indicator: "green" });
					this._clear_maint_supp_form();
					if (another) this._set_maint_supp_form_mode("create");
					else if (r.message.name) this._load_maint_supp_form(r.message.name);
					else this._set_maint_supp_form_mode("search");
					this._ml_clean("supp");
					this._ml_refresh("supp");
				}
			},
		});
	}

	_delete_maint_supplier() {
		const name = this._current_maint_supp;
		if (!name) return;
		frappe.confirm(
			`¿Eliminar el proveedor <strong>${_esc(name)}</strong>? Esta acción no se puede deshacer.`,
			() => {
				frappe.call({
					method: "frappe.client.delete",
					args:   { doctype: "Supplier", name },
					freeze: true, freeze_message: "Eliminando proveedor...",
					callback: (r) => {
						if (!r.exc) {
							frappe.show_alert({ message: "Proveedor eliminado.", indicator: "green" });
							this._clear_maint_supp_form();
							this._set_maint_supp_form_mode("search");
							this._ml_refresh("supp");
						}
					},
				});
			}
		);
	}
}


// ---------------------------------------------------------------------------
// Utility functions
// ---------------------------------------------------------------------------

function _esc(str) {
	return String(str || "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

// Enlace a un documento desde los informes: siempre dentro de FacEx, nunca al
// escritorio de ERPNext (/app/<doctype>/…). Un documento sin pantalla en FacEx
// se muestra como texto. label: texto visible si no es el nombre.
function _facex_doc_href(doctype, name) {
	const n = encodeURIComponent(name || "");
	switch (doctype) {
		case "Sales Invoice": return `/app/facex?invoice=${n}`;
		case "Stock Entry": return `/app/facex-inventario?movimiento=${n}`;
		case "Purchase Receipt": return `/app/facex-compras?entrada=${n}`;
		case "Purchase Invoice": return `/app/facex-compras?factura=${n}`;
		case "Purchase Order": return `/app/facex-compras?orden=${n}`;
		default: return null;
	}
}

function _facex_doc_link(doctype, name, label) {
	const href = name ? _facex_doc_href(doctype, name) : null;
	const txt = _esc(label || name);
	return href
		? `<a href="${href}" target="_blank" rel="noopener">${txt}</a>`
		: `<span title="${_esc(doctype)}: sin pantalla en FacEx">${txt}</span>`;
}

function _fmt(n) {
	return parseFloat(n || 0).toFixed(2);
}

// Botón de vista rápida que acompaña a cada número de factura en los reportes.
function _peekBtn(name) {
	return `<button type="button" class="ef-peek-btn" data-peek="${_esc(name)}" title="Vista rápida (sin salir del reporte)"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg></button>`;
}

// Multimoneda: moneda de la compañía (base de reportes, tablero y KPIs). Se
// fija al cargar los defaults; las facturas en otra moneda se suman en esta.
let _FX_BASE = "GTQ";

// Monto original de un documento en otra moneda, junto al monto en la moneda
// de la compañía: «(US$ 20.00)». Vacío si el documento está en la base.
function _fxOrig(row, field) {
	if (!row || !row.currency || row.currency === _FX_BASE) return "";
	const v = row[field || "grand_total_moneda"];
	if (v === undefined || v === null) return "";
	return ` <span class="ef-fx-orig" style="display:block;font-size:10px;font-weight:400;color:var(--ef-text-muted);">(${_fmtCurrency(v, row.currency)})</span>`;
}

function _fmtCurrency(n, currency) {
	const symbol = currency === "GTQ" ? "Q" : currency === "USD" ? "US$" : (currency || "Q");
	return `${symbol} ${parseFloat(n || 0).toLocaleString("es-GT", {
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	})}`;
}
