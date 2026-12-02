// FacEx Multi — Analítica (Gerencia)
// Servidor: facex_multi/api/analitica.py (un endpoint por sección, se pide al
// abrirla y se guarda en memoria por período). Permiso «analitica» de FacEx
// Settings / Perfil (deny-by-default).
//
// Ruta: /app/facex-analitica/<seccion>. Menú lateral contraíble (se recuerda
// en este navegador); en celular es un panel que se abre con ☰.

frappe.pages["facex-analitica"].on_page_load = function (wrapper) {
	frappe.ui.make_app_page({ parent: wrapper, title: "Analítica — FacEx", single_column: true });
	$("body").addClass("facex-fullscreen-mode");
	frappe.router.on("change", () => {
		if (frappe.get_route()[0] !== "facex-analitica") $("body").removeClass("facex-fullscreen-mode");
	});
	wrapper.fxAnalitica = new FacexAnalitica(wrapper);
};

frappe.pages["facex-analitica"].on_page_show = function (wrapper) {
	$("body").addClass("facex-fullscreen-mode");
	if (wrapper.fxAnalitica) wrapper.fxAnalitica.handle_route();
};

const AN_CSS = `
body.facex-fullscreen-mode .navbar, body.facex-fullscreen-mode .page-head,
body.facex-fullscreen-mode .layout-side-section, body.facex-fullscreen-mode .standard-sidebar-wrapper,
body.facex-fullscreen-mode .standard-sidebar, body.facex-fullscreen-mode .desk-sidebar,
body.facex-fullscreen-mode .sidebar-left, body.facex-fullscreen-mode .left-sidebar, body.facex-fullscreen-mode .sidebar,
body.facex-fullscreen-mode .page-sidebar, body.facex-fullscreen-mode .body-sidebar-container,
body.facex-fullscreen-mode .body-sidebar, body.facex-fullscreen-mode .footer {
  display:none !important; width:0 !important; min-width:0 !important; max-width:0 !important; margin:0 !important; padding:0 !important;
}
body.facex-fullscreen-mode .layout-main-section, body.facex-fullscreen-mode .page-content, body.facex-fullscreen-mode .page-container,
body.facex-fullscreen-mode .layout-main, body.facex-fullscreen-mode .page-body, body.facex-fullscreen-mode .workspace-layout,
body.facex-fullscreen-mode .layout-container, body.facex-fullscreen-mode #space-layout, body.facex-fullscreen-mode .main-section {
  width:100% !important; max-width:100% !important; margin:0 !important; padding:0 !important; display:block !important;
}
/* Estilo Fiori (Horizon): shell bar, navegación lateral, encabezado dinámico
   con barra de filtros, mosaicos KPI, icon tab bar y tablas con barra de
   herramientas. Solo estilo: sin logos ni marcas de terceros. */
.an{--an-pri:#0070f2;--an-link:#0064d9;--an-pri-soft:#ebf8ff;--an-txt:#1d2d3e;--an-mut:#556b82;--an-brd:#d9d9d9;--an-bg:#f5f6f7;
  --an-ok:#256f3a;--an-ok-soft:#f5fae5;--an-warn:#e76500;--an-warn-soft:#fff8d6;--an-bad:#aa0808;--an-bad-soft:#ffeaf4;
  --an-chart:#5899da;--an-shadow:0 0 .125rem rgba(34,53,72,.16),0 .125rem .25rem rgba(34,53,72,.16);
  display:flex;flex-direction:column;min-height:100vh;background:var(--an-bg);color:var(--an-txt);font-size:14px;
  font-family:"72","72full",-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
.an *{box-sizing:border-box}
/* Shell bar */
.an-shell{height:52px;flex:0 0 52px;display:flex;align-items:center;gap:10px;padding:0 14px;background:#fff;box-shadow:0 .125rem .25rem rgba(34,53,72,.15);position:sticky;top:0;z-index:40}
.an-burger{display:inline-flex;align-items:center;justify-content:center;border:0;background:none;border-radius:8px;width:36px;height:36px;cursor:pointer;color:var(--an-mut)}
.an-burger:hover,.an-shell-btn:hover{background:#eaecee}
.an-logo{display:flex;align-items:center;gap:8px;font-weight:700;font-size:16px;color:var(--an-txt);white-space:nowrap}
.an-logo-mark{width:30px;height:30px;border-radius:8px;background:linear-gradient(135deg,#0070f2,#1b90ff);color:#fff;display:inline-flex;align-items:center;justify-content:center}
.an-logo small{font-weight:400;color:var(--an-mut);font-size:14px}
.an-shell-sp{flex:1}
.an-shell-co{color:var(--an-mut);font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.an-shell-btn{border:0;background:none;color:var(--an-mut);border-radius:8px;height:36px;padding:0 8px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;font-size:13px}
.an-avatar{width:32px;height:32px;border-radius:50%;background:#5d36ff;color:#fff;font-weight:700;font-size:13px;display:inline-flex;align-items:center;justify-content:center;flex:0 0 32px}
.an-wrap{display:flex;flex:1;min-height:0}
/* Navegación lateral */
.an-side{width:240px;flex:0 0 240px;background:#fff;border-right:1px solid var(--an-brd);display:flex;flex-direction:column;transition:width .18s,flex-basis .18s;position:sticky;top:52px;height:calc(100vh - 52px);z-index:30}
.an.an-mini .an-side{width:56px;flex-basis:56px}
.an-nav{flex:1;overflow-y:auto;padding:8px 6px}
.an-nav button,.an-side-foot button{display:flex;align-items:center;gap:12px;width:100%;border:0;background:none;color:var(--an-txt);height:40px;padding:0 12px;border-radius:8px;cursor:pointer;text-align:left;white-space:nowrap;overflow:hidden;font-size:14px;margin-bottom:2px}
.an-nav button svg,.an-side-foot svg{color:var(--an-mut);flex:0 0 18px}
.an-nav button:hover,.an-side-foot button:hover{background:#eaecee}
.an-nav button.on{background:var(--an-pri-soft);color:var(--an-link);font-weight:700;box-shadow:inset 3px 0 0 var(--an-pri)}
.an-nav button.on svg{color:var(--an-link)}
.an.an-mini .an-lbl{display:none}
.an-side-foot{padding:6px;border-top:1px solid var(--an-brd)}
.an-main{flex:1;min-width:0;display:flex;flex-direction:column}
/* Encabezado dinámico + barra de filtros */
.an-head{background:#fff;padding:12px 28px 14px;box-shadow:0 .125rem .25rem rgba(34,53,72,.1);position:relative;z-index:2}
.an-crumbs{font-size:13px;color:var(--an-mut);margin-bottom:4px}
.an-crumbs a{color:var(--an-link);text-decoration:none;cursor:pointer}
.an-crumbs a:hover{text-decoration:underline}
.an-top{display:flex;justify-content:space-between;align-items:flex-end;gap:14px;flex-wrap:wrap}
.an-title h2{margin:0;font-size:20px;font-weight:700;color:var(--an-txt)}
.an-sub{color:var(--an-mut);font-size:13px;margin-top:2px}
.an-filters{display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap}
.an-filters label{display:block;font-size:13px;color:var(--an-mut);margin-bottom:4px}
.an-filters input,.an-filters select,.an-tbar input,.an-tbar select{height:36px;padding:0 10px;border:1px solid #bcc3ca;border-bottom-color:#556b82;border-radius:4px;background:#fff;color:var(--an-txt);font-size:14px;font-family:inherit}
.an-filters input:focus,.an-filters select:focus,.an-tbar input:focus{outline:2px solid var(--an-pri);outline-offset:-1px}
.an-btn{height:36px;padding:0 16px;border-radius:8px;border:1px solid var(--an-pri);background:var(--an-pri);color:#fff;font-weight:700;cursor:pointer;font-size:14px;font-family:inherit}
.an-btn:hover{background:#0064d9}
.an-btn.sec{background:#fff;color:var(--an-link);border-color:#bcc3ca;font-weight:600}
.an-btn.sec:hover{background:#eaecee}
.an-content{padding:16px 28px 40px}
/* Message strip */
.an-hint{display:flex;gap:10px;align-items:flex-start;background:var(--an-pri-soft);border:1px solid #bde3ff;border-radius:8px;padding:9px 12px;color:var(--an-txt);margin-bottom:16px;font-size:13px;line-height:1.45}
.an-hint:before{content:"i";flex:0 0 18px;height:18px;border-radius:50%;background:var(--an-link);color:#fff;font-weight:700;font-size:12px;display:inline-flex;align-items:center;justify-content:center;font-style:italic;font-family:Georgia,serif}
/* Mosaicos KPI */
.an-kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(184px,1fr));gap:12px;margin-bottom:18px}
.an-kpi{background:#fff;border-radius:16px;box-shadow:var(--an-shadow);padding:14px 16px 12px;height:176px;display:flex;flex-direction:column;transition:box-shadow .15s}
.an-kpi:hover{box-shadow:0 0 .125rem rgba(34,53,72,.2),0 .5rem 1rem rgba(34,53,72,.15)}
.an-kpi-l{font-size:14px;font-weight:700;color:var(--an-txt);line-height:1.3;max-height:2.6em;overflow:hidden}
.an-kpi-v{margin-top:auto;font-size:30px;font-weight:300;color:var(--an-txt);line-height:1.1;word-break:break-word;font-variant-numeric:tabular-nums}
.an-kpi-v.sm{font-size:19px;font-weight:400}
.an-kpi-v.md{font-size:23px}
.an-kpi.ok .an-kpi-v{color:var(--an-ok)}.an-kpi.warn .an-kpi-v{color:var(--an-warn)}.an-kpi.bad .an-kpi-v{color:var(--an-bad)}.an-kpi.pri .an-kpi-v{color:var(--an-link)}
.an-kpi-s{font-size:12px;color:var(--an-mut);margin-top:8px;line-height:1.35;max-height:2.7em;overflow:hidden}
.an-up{color:var(--an-ok);font-weight:700}.an-down{color:var(--an-bad);font-weight:700}
/* Icon tab bar */
.an-tabs{display:flex;gap:4px;background:#fff;border-radius:12px 12px 0 0;box-shadow:var(--an-shadow);padding:0 12px;overflow-x:auto;scrollbar-width:thin;position:relative;z-index:1}
.an-tab{display:flex;flex-direction:column;align-items:center;gap:2px;padding:10px 14px 9px;border:0;background:none;cursor:pointer;color:var(--an-txt);border-bottom:3px solid transparent;white-space:nowrap;font-size:14px;font-family:inherit}
.an-tab:hover{color:var(--an-link)}
.an-tab.on{color:var(--an-link);border-bottom-color:var(--an-pri);font-weight:700}
.an-tab .an-n{order:-1;font-size:16px;font-weight:400;color:var(--an-mut);line-height:1.1}
.an-tab.on .an-n{color:var(--an-link)}
.an-pane{background:#fff;border-radius:0 0 12px 12px;box-shadow:var(--an-shadow);border-top:1px solid var(--an-brd)}
.an-pane > .an-card{box-shadow:none;border-radius:0 0 12px 12px}
/* Tarjetas */
.an-card{background:#fff;border-radius:12px;box-shadow:var(--an-shadow);padding:16px}
.an-card h4{margin:0 0 10px;font-size:16px;font-weight:700;color:var(--an-txt)}
.an-grid2{display:grid;grid-template-columns:1fr 1fr;gap:20px}
/* Tabla responsive */
.an-tw{overflow:auto;max-height:calc(100vh - 420px);min-height:120px;border-top:1px solid var(--an-brd)}
.an-t{width:100%;border-collapse:collapse;font-size:14px}
.an-t th{position:sticky;top:0;background:#fff;color:var(--an-mut);font-size:13px;font-weight:700;text-align:left;padding:10px 10px;border-bottom:1px solid var(--an-brd);cursor:pointer;white-space:nowrap;z-index:1}
.an-t th:hover{background:#f5f6f7}
.an-t th.num,.an-t td.num{text-align:right;font-variant-numeric:tabular-nums}
.an-t td{padding:9px 10px;border-bottom:1px solid #e5e5e5;vertical-align:top;color:var(--an-txt)}
.an-t tr:hover td{background:#f5f6f7}
.an-t th .an-sort{color:var(--an-link)}
.an-tbar{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap}
.an-ttl{font-size:16px;font-weight:700;color:var(--an-txt)}
.an-ttl .an-count{font-weight:400;color:var(--an-mut)}
.an-search{position:relative}
.an-search input{padding-right:34px !important;min-width:240px}
.an-search svg{position:absolute;right:10px;top:9px;color:var(--an-mut);pointer-events:none}
.an-muted{color:var(--an-mut)}
/* Object status */
.an-badge{display:inline-block;padding:1px 8px;border-radius:4px;font-size:12px;font-weight:700;white-space:nowrap;border:1px solid transparent}
.an-b-ok{background:var(--an-ok-soft);color:var(--an-ok);border-color:#bae8bc}.an-b-warn{background:var(--an-warn-soft);color:#b44f00;border-color:#ffd77a}
.an-b-bad{background:var(--an-bad-soft);color:var(--an-bad);border-color:#ffc2d0}.an-b-pri{background:var(--an-pri-soft);color:var(--an-link);border-color:#bde3ff}.an-b-mut{background:#eff1f2;color:var(--an-mut);border-color:#d9d9d9}
/* Micrográficas */
.an-bars{display:flex;flex-direction:column;gap:9px}
.an-bar{display:grid;grid-template-columns:minmax(90px,190px) 1fr minmax(80px,auto);gap:10px;align-items:center}
.an-bar-l{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--an-txt)}
.an-bar-t{background:#eff1f2;border-radius:2px;height:16px;overflow:hidden}
.an-bar-f{height:100%;background:var(--an-chart);border-radius:2px}
.an-bar-f.ok{background:#30914c}.an-bar-f.warn{background:#e76500}.an-bar-f.bad{background:#d20a0a}.an-bar-f.mut{background:#a9b4be}
.an-bar-v{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;color:var(--an-mut);font-size:13px}
.an-cols{display:flex;align-items:flex-end;gap:2px;height:200px;padding:6px 4px 0;border-bottom:1px solid #a9b4be;overflow-x:auto}
.an-col{flex:1 0 8px;min-width:8px;background:var(--an-chart);border-radius:2px 2px 0 0}
.an-col:hover{background:#0064d9}
.an-cols-x{display:flex;justify-content:space-between;color:var(--an-mut);font-size:12px;margin-top:4px}
.an-heat{border-collapse:separate;border-spacing:2px;width:100%}
.an-heat th{font-size:11px;color:var(--an-mut);font-weight:700;padding:2px}
.an-heat td{height:28px;min-width:28px;border-radius:3px;text-align:center;font-size:10px;color:var(--an-txt)}
.an-legend{display:flex;gap:6px;align-items:center;color:var(--an-mut);font-size:12px;margin-top:8px}
.an-legend i{display:inline-block;width:18px;height:10px;border-radius:2px}
.an-empty{padding:32px;text-align:center;color:var(--an-mut)}
.an-load{padding:48px;text-align:center;color:var(--an-mut)}
.an-wa{color:var(--an-link);font-weight:600;text-decoration:none;white-space:nowrap}
.an-wa:hover{text-decoration:underline}
.an-more{margin-top:0;text-align:center;border-top:1px solid var(--an-brd)}
.an-more button{width:100%;border:0;background:none;color:var(--an-txt);padding:10px;cursor:pointer;font-family:inherit;font-size:14px}
.an-more button:hover{background:#f5f6f7}
.an-more button b{display:block;font-size:14px}
.an-more button span{font-size:12px;color:var(--an-mut)}
.an-backdrop{display:none}
.an-tip{margin-top:10px;min-height:18px;color:var(--an-txt);font-weight:600;font-size:13px}
@media (max-width: 820px){
  .an-side{position:fixed;left:0;top:52px;bottom:0;height:auto;transform:translateX(-100%);transition:transform .2s;width:260px !important;flex-basis:auto !important;box-shadow:0 10px 30px rgba(0,0,0,.25)}
  .an.an-open .an-side{transform:none}
  .an.an-mini .an-lbl{display:inline}
  .an.an-open .an-backdrop{display:block;position:fixed;inset:52px 0 0 0;background:rgba(0,0,0,.3);z-index:25}
  .an-shell-co,.an-logo small{display:none}
  .an-head{padding:10px 12px 12px}
  .an-content{padding:12px 10px 30px}
  .an-title h2{font-size:18px}
  .an-filters{width:100%}
  .an-filters > div{flex:1 1 130px}
  .an-filters input,.an-filters select{width:100%}
  .an-kpis{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
  .an-kpi{height:150px;padding:12px;border-radius:12px}
  .an-kpi-v{font-size:22px}
  .an-grid2{grid-template-columns:1fr}
  .an-tw{max-height:none}
  .an-search,.an-search input{min-width:0;width:100%}
  .an-bar{grid-template-columns:minmax(80px,120px) 1fr auto}
}
`;

const _an_esc = (s) => frappe.utils.escape_html(s == null ? "" : String(s));
const _an_ico = (p) => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;

const AN_SECCIONES = [
	{ id: "resumen", label: "Resumen", icon: _an_ico('<rect x="3" y="3" width="7" height="9"/><rect x="14" y="3" width="7" height="5"/><rect x="14" y="12" width="7" height="9"/><rect x="3" y="16" width="7" height="5"/>'),
		hint: "Cómo va la venta del período y cuánto cambió contra el período anterior del mismo largo." },
	{ id: "clientes", label: "Clientes", icon: _an_ico('<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>'),
		hint: "Quién vuelve a comprar y quién dejó de hacerlo. «En riesgo» y «Dejó de comprar» se miden contra el ritmo de compra de cada cliente: si compraba cada 10 días y lleva 25 sin comprar, está en riesgo." },
	{ id: "horarios", label: "Horarios", icon: _an_ico('<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>'),
		hint: "Horas y días con más venta. Úselo para turnos, promociones y horarios de atención." },
	{ id: "pago", label: "Contado · Crédito · CE", icon: _an_ico('<rect x="1" y="4" width="22" height="16" rx="2"/><line x1="1" y1="10" x2="23" y2="10"/>'),
		hint: "Cómo pagan los clientes: de contado, al crédito o contra entrega (CE). Una venta es CE si se marcó así o se cobró por contra entrega." },
	{ id: "productos", label: "Productos", icon: _an_ico('<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/>'),
		hint: "Lo que más se vende, lo que tiene stock y no se vendió en el período, y lo que conviene ofertar (mucho stock para su ritmo de venta, o ventas en caída)." },
	{ id: "cruzada", label: "Venta cruzada", icon: _an_ico('<polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/>'),
		hint: "Productos que se compran juntos en el mismo ticket, y para cada cliente qué compran sus clientes parecidos que él todavía no compra." },
	{ id: "credito", label: "Crédito y pronóstico", icon: _an_ico('<line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>'),
		hint: "Cartera real (total menos pagos registrados en FacEx), cobros esperados por semana y cuánto se espera que compren al crédito los próximos 30 días según el ritmo de cada cliente. Es una estimación, no una promesa." },
	{ id: "tickets", label: "Tickets", icon: _an_ico('<path d="M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2z"/><line x1="13" y1="5" x2="13" y2="19"/>'),
		hint: "Cuánto deja cada venta: monto, cuántos productos lleva, y por vendedor y usuario." },
];

class FacexAnalitica {
	constructor(wrapper) {
		this.wrapper = wrapper;
		this.cache = {};
		this.subtab = {};
		this.sec = "resumen";
		if (!document.getElementById("an-css")) $("<style id='an-css'>").text(AN_CSS).appendTo("head");
		this.$root = $(wrapper).find(".layout-main-section");
		this.$root.html('<div class="an-load">Cargando…</div>');
		frappe.call({
			method: "facex_multi.api.analitica.get_contexto",
			callback: (r) => { this.ctx = r.message; this.draw(); this.handle_route(); },
			error: () => this.$root.html(`<div class="an-empty">No tiene permiso para la Analítica.<br>
				Solicite el permiso «Analítica (Gerencia)» en FacEx Settings.<br><br>
				<a href="/app/facex">← Volver a FacEx</a></div>`),
		});
	}

	// ── estructura ─────────────────────────────────────────────────────────
	draw() {
		const hoy = this.ctx.hoy;
		this.f = { desde: frappe.datetime.add_days(hoy, -89), hasta: hoy, preset: "90" };
		let mini = false;
		try { mini = localStorage.getItem("fx_an_mini") === "1"; } catch (e) { /* sin storage */ }
		const ini = String(this.ctx.user_fullname || "?").trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase();
		this.$root.html(`
			<div class="an ${mini ? "an-mini" : ""}">
				<header class="an-shell">
					<button class="an-burger" title="Menú">${_an_ico('<line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/>')}</button>
					<div class="an-logo"><span class="an-logo-mark">${_an_ico('<line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/>')}</span>FacEx <small>Analítica</small></div>
					<div class="an-shell-sp"></div>
					<span class="an-shell-co">${_an_esc(this.ctx.company)}</span>
					<button class="an-shell-btn an-volver" title="Volver a FacEx">${_an_ico('<path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>')}</button>
					<span class="an-avatar" title="${_an_esc(this.ctx.user_fullname)}">${_an_esc(ini)}</span>
				</header>
				<div class="an-wrap">
					<aside class="an-side">
						<nav class="an-nav">${AN_SECCIONES.map((s) => `
							<button data-sec="${s.id}" title="${_an_esc(s.label)}">${s.icon}<span class="an-lbl">${_an_esc(s.label)}</span></button>`).join("")}
						</nav>
						<div class="an-side-foot">
							<button class="an-volver" title="Volver a FacEx">${_an_ico('<polyline points="15 18 9 12 15 6"/>')}<span class="an-lbl">Volver a FacEx</span></button>
						</div>
					</aside>
					<div class="an-backdrop"></div>
					<main class="an-main">
						<section class="an-head">
							<div class="an-crumbs"><a class="an-volver">FacEx</a> / <a class="an-home">Analítica</a> / <span id="an-crumb"></span></div>
							<div class="an-top">
								<div class="an-title"><h2 id="an-h"></h2><div class="an-sub">${_an_esc(this.ctx.company)} · ${_an_esc(this.ctx.user_fullname)}${this.ctx.inicio_operacion ? ` · Inicio de operación ${_an_esc(frappe.datetime.str_to_user(this.ctx.inicio_operacion))}` : ""}</div></div>
								<div class="an-filters">
									<div><label>Período</label><select id="an-preset">
										<option value="30">Últimos 30 días</option><option value="90">Últimos 90 días</option>
										<option value="mes">Este mes</option><option value="mesant">Mes anterior</option>
										<option value="anio">Este año</option><option value="todo">Desde la primera venta</option>
										<option value="otro">Otro rango…</option></select></div>
									<div><label>Desde</label><input type="date" id="an-desde"></div>
									<div><label>Hasta</label><input type="date" id="an-hasta"></div>
									<div><label>&nbsp;</label><button class="an-btn" id="an-go">Ir</button></div>
								</div>
							</div>
						</section>
						<div class="an-content">
							<div class="an-hint" id="an-hint"></div>
							<div id="an-body"></div>
						</div>
					</main>
				</div>
			</div>`);
		this.$an = this.$root.find(".an");
		this.$body = this.$root.find("#an-body");
		// Inicio de operación: el período nunca arranca antes (lo previo es saldo inicial).
		if (this.ctx.inicio_operacion) this.$an.find("#an-desde, #an-hasta").attr("min", this.ctx.inicio_operacion);
		this._clamp_desde(true);
		this._sync_filters();

		this.$an.find(".an-nav button").on("click", (e) => {
			this.$an.removeClass("an-open");
			frappe.set_route("facex-analitica", $(e.currentTarget).data("sec"));
		});
		this.$an.find(".an-volver").on("click", () => { window.location.href = "/app/facex"; });
		this.$an.find(".an-home").on("click", () => frappe.set_route("facex-analitica", "resumen"));
		// Botón de menú del shell: en celular abre el panel; en escritorio contrae / expande (se recuerda).
		this.$an.find(".an-burger").on("click", () => {
			if (window.matchMedia("(max-width: 820px)").matches) return this.$an.toggleClass("an-open");
			this.$an.toggleClass("an-mini");
			try { localStorage.setItem("fx_an_mini", this.$an.hasClass("an-mini") ? "1" : "0"); } catch (e) { /* sin storage */ }
		});
		this.$an.on("click mouseenter", "[data-tip]", (e) => {
			$(e.currentTarget).closest(".an-card").find(".an-tip").text($(e.currentTarget).attr("data-tip"));
		});
		this.$an.find(".an-backdrop").on("click", () => this.$an.removeClass("an-open"));
		this.$an.find("#an-preset").on("change", (e) => {
			this.f.preset = e.target.value;
			this._apply_preset();
			if (this.f.preset !== "otro") this.load();
		});
		this.$an.find("#an-desde, #an-hasta").on("change", () => { this.f.preset = "otro"; this.$an.find("#an-preset").val("otro"); });
		this.$an.find("#an-go").on("click", () => {
			this.f.desde = this.$an.find("#an-desde").val();
			this.f.hasta = this.$an.find("#an-hasta").val();
			if (!this.f.desde || !this.f.hasta) return frappe.show_alert({ message: "Indique Desde y Hasta.", indicator: "orange" });
			if (this._clamp_desde()) this._sync_filters();
			this.load(true);
		});
	}

	_apply_preset() {
		const hoy = this.ctx.hoy, D = frappe.datetime;
		const p = this.f.preset;
		if (p === "30") this.f.desde = D.add_days(hoy, -29);
		else if (p === "90") this.f.desde = D.add_days(hoy, -89);
		else if (p === "mes") this.f.desde = hoy.slice(0, 8) + "01";
		else if (p === "mesant") {
			const ini = D.add_months(hoy.slice(0, 8) + "01", -1);
			this.f.desde = ini;
			this.f.hasta = D.add_days(hoy.slice(0, 8) + "01", -1);
			this._clamp_desde();
			return this._sync_filters();
		} else if (p === "anio") this.f.desde = hoy.slice(0, 4) + "-01-01";
		else if (p === "todo") this.f.desde = this.ctx.primera_venta || hoy.slice(0, 4) + "-01-01";
		if (p !== "otro") this.f.hasta = hoy;
		this._clamp_desde();
		this._sync_filters();
	}

	// Con corte, «Desde» no puede ser anterior al inicio de operación (el backend
	// también lo acota). Devuelve true si lo movió.
	_clamp_desde(silencioso = false) {
		const ini = this.ctx.inicio_operacion;
		if (!ini || !this.f.desde || this.f.desde >= ini) return false;
		this.f.desde = ini;
		if (this.f.hasta && this.f.hasta < ini) this.f.hasta = ini;
		if (!silencioso) frappe.show_alert({ message: `Los datos arrancan en el inicio de operación (${frappe.datetime.str_to_user(ini)}); lo anterior es saldo inicial.`, indicator: "blue" }, 6);
		return true;
	}

	_sync_filters() {
		this.$an.find("#an-preset").val(this.f.preset);
		this.$an.find("#an-desde").val(this.f.desde);
		this.$an.find("#an-hasta").val(this.f.hasta);
	}

	handle_route() {
		if (!this.$an) return;
		const r = frappe.get_route();
		const sec = AN_SECCIONES.find((s) => s.id === r[1]) ? r[1] : "resumen";
		this.sec = sec;
		const s = AN_SECCIONES.find((x) => x.id === sec);
		this.$an.find(".an-nav button").removeClass("on").filter(`[data-sec="${sec}"]`).addClass("on");
		this.$an.find("#an-h, #an-crumb").text(s.label);
		this.$an.find("#an-hint").text(s.hint);
		this.load();
	}

	// ── datos ──────────────────────────────────────────────────────────────
	load(force = false, extra = {}) {
		const METODO = { resumen: "get_resumen", clientes: "get_clientes", horarios: "get_horarios", pago: "get_condicion",
			productos: "get_productos", cruzada: "get_cruzada", credito: "get_credito", tickets: "get_tickets" };
		const sec = this.sec;
		const key = [sec, this.f.desde, this.f.hasta, JSON.stringify(extra)].join("|");
		if (!force && this.cache[key]) return this.render(sec, this.cache[key]);
		this.$body.html('<div class="an-load">Calculando…</div>');
		frappe.call({
			method: `facex_multi.api.analitica.${METODO[sec]}`,
			args: { company: this.ctx.company, desde: this.f.desde, hasta: this.f.hasta, ...extra },
			callback: (r) => {
				if (sec !== this.sec || !r.message) return;
				this.cache[key] = r.message;
				this.render(sec, r.message);
			},
			error: () => this.$body.html('<div class="an-empty">No se pudo calcular esta sección.</div>'),
		});
	}

	render(sec, d) {
		this[`r_${sec}`](d);
	}

	// ── piezas ─────────────────────────────────────────────────────────────
	money(v) { return new Intl.NumberFormat("es-GT", { style: "currency", currency: "GTQ", maximumFractionDigits: 2 }).format(v || 0); }
	int(v) { return new Intl.NumberFormat("es-GT", { maximumFractionDigits: 0 }).format(v || 0); }
	num(v, d = 1) { return new Intl.NumberFormat("es-GT", { maximumFractionDigits: d }).format(v || 0); }
	date(v) { return v ? frappe.datetime.str_to_user(v) : "—"; }

	vari(v) {
		if (v === null || v === undefined) return '<span class="an-muted">sin período anterior</span>';
		const cls = v >= 0 ? "an-up" : "an-down";
		return `<span class="${cls}">${v >= 0 ? "▲" : "▼"} ${this.num(Math.abs(v))}%</span> vs período anterior`;
	}

	kpis(list) {
		return `<div class="an-kpis">${list.map((k) => `
			<div class="an-kpi ${k.tone || ""}" ${k.title ? `title="${_an_esc(k.title)}"` : ""}>
				<div class="an-kpi-l">${_an_esc(k.l)}</div>
				<div class="an-kpi-v ${k.sm ? "sm" : String(k.v).replace(/<[^>]*>/g, "").length > 11 ? "md" : ""}">${k.v}</div>
				${k.s ? `<div class="an-kpi-s">${k.s}</div>` : ""}
			</div>`).join("")}</div>`;
	}

	bars(rows, label, value, fmt, tone) {
		const max = Math.max(...rows.map((r) => r[value] || 0), 0) || 1;
		return `<div class="an-bars">${rows.map((r) => `
			<div class="an-bar"><div class="an-bar-l" title="${_an_esc(r[label])}">${_an_esc(r[label])}</div>
				<div class="an-bar-t"><div class="an-bar-f ${typeof tone === "function" ? tone(r) : (tone || "")}" style="width:${Math.max(0, (100 * (r[value] || 0)) / max)}%"></div></div>
				<div class="an-bar-v">${fmt(r[value], r)}</div></div>`).join("")}</div>`;
	}

	badge(estado) {
		const cls = { "Activo": "an-b-ok", "En riesgo": "an-b-warn", "Dejó de comprar": "an-b-bad", "Una compra": "an-b-mut",
			"Sin compras recientes": "an-b-bad", "Contado": "an-b-ok", "Crédito": "an-b-pri", "Contra Entrega": "an-b-warn" }[estado] || "an-b-mut";
		return `<span class="an-badge ${cls}">${_an_esc(estado)}</span>`;
	}

	wa(cel, nombre) {
		let d = String(cel || "").replace(/\D/g, "");
		if (!d) return '<span class="an-muted">—</span>';
		if (d.length === 8) d = "502" + d;
		const txt = encodeURIComponent(`Hola ${nombre || ""}, le saludamos de ${this.ctx.company}.`);
		return `<a class="an-wa" href="https://wa.me/${d}?text=${txt}" target="_blank" rel="noopener" title="Escribir por WhatsApp">${_an_esc(cel)}</a>`;
	}

	// Tabla con buscador, orden por columna y «ver más».
	// cols: [{k, l, f: "money"|"int"|"num"|"pct"|"date"|"badge"|fn(row), num: bool}]
	table($w, cols, rows, opts = {}) {
		const st = { q: "", sort: opts.sort || null, dir: -1, limit: 25 };
		const fmt = (c, r) => {
			const v = r[c.k];
			if (typeof c.f === "function") return c.f(r);
			if (c.f === "money") return this.money(v);
			if (c.f === "int") return v === null || v === undefined ? "—" : this.int(v);
			if (c.f === "num") return v === null || v === undefined ? "—" : this.num(v);
			if (c.f === "pct") return v === null || v === undefined ? "—" : `${this.num(v)}%`;
			if (c.f === "date") return this.date(v);
			if (c.f === "badge") return this.badge(v);
			return _an_esc(v === null || v === undefined || v === "" ? "—" : v);
		};
		const isNum = (c) => c.num || ["money", "int", "num", "pct"].includes(c.f);
		const draw = () => {
			let data = rows;
			if (st.q) {
				const q = st.q.toLowerCase();
				data = data.filter((r) => cols.some((c) => String(r[c.k] ?? "").toLowerCase().includes(q)));
			}
			if (st.sort) {
				const k = st.sort;
				data = [...data].sort((a, b) => {
					const x = a[k], y = b[k];
					if (x === y) return 0;
					if (x === null || x === undefined) return 1;
					if (y === null || y === undefined) return -1;
					return (x > y ? 1 : -1) * st.dir;
				});
			}
			const shown = data.slice(0, st.limit);
			$w.find(".an-tw").html(data.length ? `<table class="an-t"><thead><tr>${cols.map((c) => `
				<th class="${isNum(c) ? "num" : ""}" data-k="${c.k}">${_an_esc(c.l)}${st.sort === c.k ? `<span class="an-sort"> ${st.dir > 0 ? "▲" : "▼"}</span>` : ""}</th>`).join("")}</tr></thead>
				<tbody>${shown.map((r) => `<tr>${cols.map((c) => `<td class="${isNum(c) ? "num" : ""}">${fmt(c, r)}</td>`).join("")}</tr>`).join("")}</tbody></table>`
				: `<div class="an-empty">${_an_esc(opts.empty || "Sin datos en el período.")}</div>`);
			$w.find(".an-count").text(`(${this.int(data.length)})`);
			$w.find(".an-more").html(data.length > st.limit
				? `<button><b>Más</b><span>[ ${this.int(shown.length)} / ${this.int(data.length)} ]</span></button>` : "");
			$w.find("th").on("click", (e) => {
				const k = $(e.currentTarget).data("k");
				st.dir = st.sort === k ? -st.dir : -1;
				st.sort = k;
				draw();
			});
			$w.find(".an-more button").on("click", () => { st.limit += 50; draw(); });
		};
		$w.html(`<div class="an-tbar"><div class="an-ttl">${_an_esc(opts.title || this._tab_label || "Elementos")} <span class="an-count"></span></div>
			<div class="an-search"><input type="search" placeholder="Buscar">${_an_ico('<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>')}</div></div>
			<div class="an-tw"></div><div class="an-more"></div>`);
		$w.find(".an-search input").on("input", frappe.utils.debounce((e) => { st.q = e.target.value.trim(); st.limit = 25; draw(); }, 200));
		draw();
	}

	// Sub-pestañas: [{id, label, n, html | render($pane)}]; recuerda la última por sección.
	tabs(sec, list) {
		const cur = list.find((t) => t.id === this.subtab[sec]) ? this.subtab[sec] : list[0].id;
		const $t = $(`<div><div class="an-tabs">${list.map((t) => `
			<button class="an-tab ${t.id === cur ? "on" : ""}" data-t="${t.id}">${_an_esc(t.label)}${t.n !== undefined ? `<span class="an-n">${this.int(t.n)}</span>` : ""}</button>`).join("")}
			</div><div class="an-pane"></div></div>`);
		const show = (id) => {
			this.subtab[sec] = id;
			$t.find(".an-tab").removeClass("on").filter(`[data-t="${id}"]`).addClass("on");
			const t = list.find((x) => x.id === id);
			this._tab_label = t.label;   // título por defecto de la tabla del panel
			const $p = $t.find(".an-pane").empty();
			if (t.render) t.render($p); else $p.html(t.html || "");
		};
		$t.find(".an-tab").on("click", (e) => show($(e.currentTarget).data("t")));
		show(cur);
		return $t;
	}

	pane(fn) {
		return ($p) => { const $c = $('<div class="an-card"></div>').appendTo($p); fn($c); };
	}

	// ── 1. Resumen ─────────────────────────────────────────────────────────
	r_resumen(d) {
		const k = d.kpis;
		this.$body.html(this.kpis([
			{ l: "Ventas", v: this.money(k.ventas), s: this.vari(k.ventas_var), tone: "pri" },
			{ l: "Tickets (ventas)", v: this.int(k.tickets), s: this.vari(k.tickets_var) },
			{ l: "Ticket promedio", v: this.money(k.ticket_prom), s: this.vari(k.ticket_prom_var) },
			{ l: "Clientes que compraron", v: this.int(k.clientes), s: this.vari(k.clientes_var), title: "Sin contar Consumidor Final" },
			{ l: "Recompran en el período", v: `${this.num(k.pct_recompra)}%`, s: `${this.int(k.recompran)} clientes con 2 compras o más`, tone: "ok" },
			{ l: "Clientes nuevos", v: this.int(k.nuevos), s: "Primera compra en este período" },
			{ l: "Hora / día de más venta", v: `${_an_esc(k.hora_pico)}`, s: _an_esc(k.dia_pico), sm: true },
			{ l: "Devoluciones", v: this.money(k.devoluciones_monto), s: `${this.int(k.devoluciones)} nota(s) de crédito`, tone: k.devoluciones ? "warn" : "" },
		]));
		const serie = d.serie || [];
		const max = Math.max(...serie.map((p) => p.ventas), 0) || 1;
		this.$body.append(this.tabs("resumen", [
			{ id: "tend", label: d.serie_semanal ? "Venta por semana" : "Venta por día", html: `<div class="an-card">
				<div class="an-cols">${serie.map((p) => `<div class="an-col" style="height:${(100 * p.ventas) / max}%" title="${_an_esc(`${this.date(p.fecha)}: ${this.money(p.ventas)} · ${p.tickets} ticket(s)`)}" data-tip="${_an_esc(`${d.serie_semanal ? "Semana del " : ""}${this.date(p.fecha)}: ${this.money(p.ventas)} · ${p.tickets} ticket(s)`)}"></div>`).join("")}</div>
				<div class="an-cols-x"><span>${this.date(serie[0] && serie[0].fecha)}</span><span>${this.date(serie.length && serie[serie.length - 1].fecha)}</span></div>
				<div class="an-tip">Toque o pase el cursor sobre una barra para ver el detalle.</div></div>` },
			{ id: "cond", label: "Cómo pagaron", html: `<div class="an-card">${this.bars(d.condiciones, "condicion", "monto",
				(v, r) => `${this.money(v)} · ${this.num(r.pct)}% · ${this.int(r.tickets)} tickets`,
				(r) => ({ "Contado": "ok", "Crédito": "", "Contra Entrega": "warn" }[r.condicion]))}</div>` },
			{ id: "tcli", label: "Top clientes", html: `<div class="an-card">${d.top_clientes.length ? this.bars(d.top_clientes, "nombre", "monto", (v) => this.money(v)) : '<div class="an-empty">Sin clientes identificados.</div>'}</div>` },
			{ id: "tprod", label: "Top productos", html: `<div class="an-card">${d.top_productos.length ? this.bars(d.top_productos, "nombre", "monto", (v, r) => `${this.money(v)} · ${this.num(r.cantidad)} u.`, "ok") : '<div class="an-empty">Sin ventas.</div>'}</div>` },
		]));
	}

	// ── 2. Clientes ────────────────────────────────────────────────────────
	r_clientes(d) {
		const k = d.kpis;
		this.$body.html(this.kpis([
			{ l: "Clientes que vuelven", v: `${this.num(k.pct_recurrentes)}%`, s: `${this.int(k.recurrentes)} de ${this.int(k.clientes)} compraron 2 veces o más`, tone: "ok" },
			{ l: "Activos", v: this.int(k.activos), s: "Compran a su ritmo de siempre", tone: "ok" },
			{ l: "En riesgo", v: this.int(k.en_riesgo), s: "Atrasados 1.5 a 3 veces su ritmo", tone: "warn" },
			{ l: "Dejaron de comprar", v: this.int(k.dejaron), s: "Más de 3 veces su ritmo sin comprar", tone: "bad" },
			{ l: "Venta mensual en riesgo", v: this.money(k.venta_mensual_en_riesgo), s: "Lo que esos clientes compraban por mes", tone: "bad" },
			{ l: "Nuevos en el período", v: this.int(k.nuevos), s: `${this.int(k.una_compra)} clientes con una sola compra (historial)` },
		]));
		const base = [
			{ k: "nombre", l: "Cliente" },
			{ k: "celular", l: "Celular", f: (r) => this.wa(r.celular, r.nombre) },
			{ k: "vendedor", l: "Vendedor" },
		];
		const cols = {
			recompran: [...base, { k: "compras", l: "Compras", f: "int" }, { k: "intervalo", l: "Cada (días)", f: "int" },
				{ k: "ticket_prom", l: "Ticket prom.", f: "money" }, { k: "monto", l: "Total histórico", f: "money" },
				{ k: "ultima", l: "Última", f: "date" }, { k: "estado", l: "Estado", f: "badge" }],
			riesgo: [...base, { k: "dias_sin_comprar", l: "Días sin comprar", f: "int" }, { k: "intervalo", l: "Compraba cada", f: "int" },
				{ k: "compras", l: "Compras", f: "int" }, { k: "ticket_prom", l: "Ticket prom.", f: "money" },
				{ k: "monto", l: "Total histórico", f: "money" }, { k: "ultima", l: "Última", f: "date" }],
			nuevos: [...base, { k: "primera", l: "Primera compra", f: "date" }, { k: "compras_periodo", l: "Compras", f: "int" },
				{ k: "monto_periodo", l: "Monto", f: "money" }, { k: "estado", l: "Estado", f: "badge" }],
			una: [...base, { k: "ultima", l: "Compró el", f: "date" }, { k: "dias_sin_comprar", l: "Hace (días)", f: "int" },
				{ k: "monto", l: "Monto", f: "money" }],
		};
		this.$body.append(this.tabs("clientes", [
			{ id: "rec", label: "Recompran", n: d.recompran.length, render: this.pane(($c) => this.table($c, cols.recompran, d.recompran, { sort: "compras" })) },
			{ id: "rie", label: "En riesgo", n: d.en_riesgo.length, render: this.pane(($c) => this.table($c, cols.riesgo, d.en_riesgo, { sort: "monto", empty: "Ningún cliente atrasado. ¡Bien!" })) },
			{ id: "dej", label: "Dejaron de comprar", n: d.dejaron.length, render: this.pane(($c) => this.table($c, cols.riesgo, d.dejaron, { sort: "monto", empty: "Ningún cliente perdido." })) },
			{ id: "nue", label: "Nuevos", n: d.nuevos.length, render: this.pane(($c) => this.table($c, cols.nuevos, d.nuevos, { sort: "monto_periodo" })) },
			{ id: "una", label: "Una sola compra", n: d.una_compra.length, render: this.pane(($c) => this.table($c, cols.una, d.una_compra, { sort: "monto" })) },
		]));
	}

	// ── 3. Horarios ────────────────────────────────────────────────────────
	r_horarios(d) {
		const k = d.kpis;
		this.$body.html(this.kpis([
			{ l: "Hora de más venta", v: _an_esc(k.hora_pico), s: this.money(k.hora_pico_monto), tone: "pri", sm: true },
			{ l: "Día de más venta", v: _an_esc(k.dia_pico), s: this.money(k.dia_pico_monto), tone: "ok", sm: true },
			{ l: "Mejor franja de la semana", v: _an_esc(k.mejor_franja), s: "Día y hora con más venta", sm: true },
			{ l: "Hora más floja (con ventas)", v: _an_esc(k.hora_baja), s: "Buena para promociones", tone: "warn", sm: true },
		]));
		const heat = ($c, mat, fmt, numeros) => {
			const horas = d.horas;
			if (!horas.length) return $c.html('<div class="an-empty">Sin ventas en el período.</div>');
			const max = Math.max(...mat.flat(), 0) || 1;
			const color = (v) => (v ? `rgba(0,112,242,${0.12 + (0.88 * v) / max})` : "#f3f4f6");
			$c.html(`<div style="overflow-x:auto"><table class="an-heat"><thead><tr><th></th>${horas.map((h) => `<th>${String(h).padStart(2, "0")}</th>`).join("")}</tr></thead>
				<tbody>${d.dias.map((dia, i) => `<tr><th style="text-align:right">${_an_esc(dia.slice(0, 3))}</th>${horas.map((h) => {
					const v = mat[i][h];
					const tip = `${dia} ${String(h).padStart(2, "0")}:00 · ${fmt(v)}`;
					return `<td style="background:${color(v)};color:${v / max > 0.55 ? "#fff" : "#0f172a"}" title="${_an_esc(tip)}" data-tip="${_an_esc(tip)}">${v && numeros ? v : ""}</td>`;
				}).join("")}</tr>`).join("")}</tbody></table></div>
				<div class="an-legend">Menos <i style="background:#f3f4f6"></i><i style="background:rgba(0,112,242,.35)"></i><i style="background:rgba(0,112,242,.65)"></i><i style="background:rgba(0,112,242,1)"></i> Más · toque una celda para ver el detalle</div>
				<div class="an-tip"></div>`);
		};
		const horas = d.por_hora.filter((h) => d.horas.includes(h.hora)).map((h) => ({ ...h, label: `${String(h.hora).padStart(2, "0")}:00` }));
		this.$body.append(this.tabs("horarios", [
			{ id: "heat", label: "Mapa (monto)", render: this.pane(($c) => heat($c, d.monto, (v) => this.money(v), false)) },
			{ id: "heatt", label: "Mapa (tickets)", render: this.pane(($c) => heat($c, d.tickets, (v) => `${v} ticket(s)`, true)) },
			{ id: "hora", label: "Por hora", html: `<div class="an-card">${this.bars(horas, "label", "monto", (v, r) => `${this.money(v)} · ${this.int(r.tickets)} t.`)}</div>` },
			{ id: "dia", label: "Por día", html: `<div class="an-card">${this.bars(d.por_dia, "dia", "monto", (v, r) => `${this.money(v)} · ${this.int(r.tickets)} t.`, "ok")}</div>` },
		]));
	}

	// ── 4. Condición de pago ───────────────────────────────────────────────
	r_pago(d) {
		const k = d.kpis;
		this.$body.html(this.kpis([
			{ l: "Pedidos contra entrega", v: `${this.num(k.pct_ce)}%`, s: `${this.int(k.ce_tickets)} tickets · ${this.money(k.ce_monto)}`, tone: "warn" },
			{ l: "Clientes que usan CE", v: this.int(k.clientes_ce), s: "Al menos un pedido contra entrega" },
			{ l: "Venta al crédito", v: `${this.num(k.pct_credito)}%`, s: "Del monto vendido", tone: "pri" },
			{ l: "Venta de contado", v: `${this.num(k.pct_contado)}%`, s: "Del monto vendido", tone: "ok" },
		]));
		const tono = (r) => ({ "Contado": "ok", "Crédito": "", "Contra Entrega": "warn" }[r.condicion]);
		this.$body.append(this.tabs("pago", [
			{ id: "res", label: "Resumen", render: this.pane(($c) => {
				$c.html(`<div class="an-grid2"><div><h4>Monto</h4>${this.bars(d.resumen, "condicion", "monto", (v, r) => `${this.money(v)} · ${this.num(r.pct)}%`, tono)}</div>
					<div><h4>Tickets</h4>${this.bars(d.resumen, "condicion", "tickets", (v, r) => `${this.int(v)} · ${this.num(r.pct_tickets)}%`, tono)}</div></div>
					<div style="margin-top:12px"></div>`);
				this.table($('<div>').appendTo($c), [{ k: "condicion", l: "Condición", f: "badge" }, { k: "tickets", l: "Tickets", f: "int" },
					{ k: "monto", l: "Monto", f: "money" }, { k: "ticket_prom", l: "Ticket prom.", f: "money" }, { k: "clientes", l: "Clientes", f: "int" }], d.resumen);
			}) },
			{ id: "mes", label: "Por mes", render: this.pane(($c) => this.table($c, [{ k: "mes", l: "Mes" },
				{ k: "Contado", l: "Contado", f: "money" }, { k: "Crédito", l: "Crédito", f: "money" }, { k: "Contra Entrega", l: "Contra entrega", f: "money" }], d.meses)) },
			{ id: "ce", label: "Clientes contra entrega", n: d.clientes_ce.length, render: this.pane(($c) => this.table($c, [
				{ k: "nombre", l: "Cliente" }, { k: "pedidos_ce", l: "Pedidos CE", f: "int" }, { k: "tickets", l: "Compras totales", f: "int" },
				{ k: "pct_ce", l: "% en CE", f: "pct" }, { k: "monto_ce", l: "Monto CE", f: "money" }], d.clientes_ce, { sort: "pedidos_ce" })) },
		]));
	}

	// ── 5. Productos ───────────────────────────────────────────────────────
	r_productos(d) {
		const k = d.kpis;
		this.$body.html(this.kpis([
			{ l: "Producto estrella", v: _an_esc(k.top), sm: true, tone: "ok" },
			{ l: "Productos vendidos", v: this.int(k.vendidos), s: "Distintos en el período" },
			{ l: "Con stock y sin venta", v: this.int(k.sin_venta), s: `${this.money(k.valor_sin_venta)} inmovilizados`, tone: "bad" },
			{ l: "Para ofertar", v: this.int(k.para_ofertar), s: `${this.money(k.valor_ofertar)} en stock`, tone: "warn" },
		]));
		this.$body.append(this.tabs("productos", [
			{ id: "top", label: "Más vendidos", n: d.vendidos.length, render: this.pane(($c) => this.table($c, [
				{ k: "nombre", l: "Producto" }, { k: "grupo", l: "Grupo" }, { k: "cantidad", l: "Cantidad", f: "num" },
				{ k: "monto", l: "Monto", f: "money" }, { k: "tickets", l: "Tickets", f: "int" }, { k: "clientes", l: "Clientes", f: "int" },
				{ k: "var_cantidad", l: "vs anterior", f: (r) => r.var_cantidad === null ? '<span class="an-muted">nuevo</span>' : `<span class="${r.var_cantidad >= 0 ? "an-up" : "an-down"}">${r.var_cantidad >= 0 ? "▲" : "▼"} ${this.num(Math.abs(r.var_cantidad))}%</span>`, num: true },
				{ k: "stock", l: "Stock", f: "num" }], d.vendidos, { sort: "monto" })) },
			{ id: "sin", label: "Sin venta", n: d.sin_venta.length, render: this.pane(($c) => this.table($c, [
				{ k: "nombre", l: "Producto" }, { k: "grupo", l: "Grupo" }, { k: "stock", l: "Stock", f: "num" }, { k: "uom", l: "UdM" },
				{ k: "valor_stock", l: "Valor en stock", f: "money" }, { k: "ultima_venta", l: "Última venta", f: (r) => r.ultima_venta ? this.date(r.ultima_venta) : '<span class="an-badge an-b-bad">Nunca</span>' },
				{ k: "dias_sin_venta", l: "Días sin venta", f: "int" }], d.sin_venta, { sort: "valor_stock", empty: "Todo lo que tiene stock se vendió en el período." })) },
			{ id: "ofe", label: "Para ofertar", n: d.ofertar.length, render: this.pane(($c) => this.table($c, [
				{ k: "nombre", l: "Producto" }, { k: "stock", l: "Stock", f: "num" }, { k: "vendido", l: "Vendido", f: "num" },
				{ k: "dias_inventario", l: "Días de inventario", f: "int" }, { k: "valor_stock", l: "Valor en stock", f: "money" },
				{ k: "motivo", l: "Por qué" }], d.ofertar, { sort: "valor_stock", empty: "Nada que ofertar: el stock va al ritmo de la venta." })) },
		]));
	}

	// ── 6. Venta cruzada ───────────────────────────────────────────────────
	r_cruzada(d) {
		const k = d.kpis;
		this.$body.html(this.kpis([
			{ l: "Tickets con 2+ productos", v: `${this.num(k.pct_multi)}%`, s: `${this.int(k.tickets_multi)} de ${this.int(k.tickets)}`, tone: "pri" },
			{ l: "Combinaciones frecuentes", v: this.int(k.pares), s: "Pares que se repiten en 2 tickets o más" },
		]));
		this.$body.append(this.tabs("cruzada", [
			{ id: "pares", label: "Se compran juntos", n: d.pares.length, render: this.pane(($c) => this.table($c, [
				{ k: "a_nombre", l: "Producto A" }, { k: "b_nombre", l: "Producto B" }, { k: "juntos", l: "Tickets juntos", f: "int" },
				{ k: "pct_a", l: "Quien lleva A, lleva B", f: "pct" }, { k: "pct_b", l: "Quien lleva B, lleva A", f: "pct" }],
				d.pares, { sort: "juntos", empty: "Todavía no hay combinaciones que se repitan." })) },
			{ id: "cli", label: "Sugerencias por cliente", render: ($p) => this._cruzada_cliente($p, d) },
		]));
	}

	_cruzada_cliente($p, d) {
		const $c = $('<div class="an-card"></div>').appendTo($p);
		$c.html(`<div class="an-tbar"><div style="flex:1;min-width:220px"><label class="an-muted" style="font-size:11px;font-weight:700">CLIENTE</label>
			<input list="an-cli-list" id="an-cli" placeholder="Escriba el nombre del cliente…" style="width:100%" value="${_an_esc((d.cliente || {}).nombre || "")}">
			<datalist id="an-cli-list">${d.clientes.map((c) => `<option value="${_an_esc(c.nombre)}">`).join("")}</datalist></div></div>
			<div id="an-cli-res"></div>`);
		const $res = $c.find("#an-cli-res");
		if (!d.cliente) {
			$res.html('<div class="an-empty">Elija un cliente para ver qué compran sus clientes parecidos que él todavía no compra.</div>');
		} else {
			$res.html(`<div class="an-grid2"><div class="an-sug"></div><div class="an-par"></div></div>
				<div class="an-muted" style="margin-top:8px">Compra ${this.int(d.cliente.productos.length)} producto(s) en el período.</div>`);
			this.table($res.find(".an-sug"), [{ k: "nombre", l: "Le puede interesar" }, { k: "clientes_parecidos", l: "Lo compran clientes parecidos", f: "int" }],
				d.sugerencias, { title: "Sugerencias", sort: "clientes_parecidos", empty: "Sin sugerencias: no hay clientes con compras parecidas." });
			this.table($res.find(".an-par"), [{ k: "nombre", l: "Cliente parecido" }, { k: "en_comun", l: "Productos en común", f: "int" }, { k: "similitud", l: "Parecido", f: "pct" }],
				d.parecidos, { title: "Clientes con compras parecidas", sort: "similitud" });
		}
		$c.find("#an-cli").on("change", (e) => {
			const c = d.clientes.find((x) => x.nombre === e.target.value);
			if (c) this.load(false, { customer: c.cliente });
		});
	}

	// ── 7. Crédito y pronóstico ────────────────────────────────────────────
	r_credito(d) {
		const k = d.kpis;
		this.$body.html(this.kpis([
			{ l: "Cartera real", v: this.money(k.cartera), s: `${this.int(k.clientes_con_saldo)} cliente(s) con saldo`, tone: "pri" },
			{ l: "Vencido", v: this.money(k.vencido), s: `${this.num(k.pct_vencido)}% de la cartera`, tone: k.vencido ? "bad" : "ok" },
			{ l: "Por cobrar próximos 30 días", v: this.money(k.por_vencer_30), s: "Según fecha de vencimiento", tone: "ok" },
			{ l: "Venta al crédito esperada (30 días)", v: this.money(k.esperado_30), s: `${this.int(k.clientes_activos)} clientes al crédito activos`, title: "Ticket promedio × compras que haría en 30 días a su ritmo" },
		]));
		const semanas = d.cobros.map((c) => ({ ...c, label: c.semana === "Vencido" ? "Vencido (ya)" : `Semana del ${this.date(c.semana)}` }));
		this.$body.append(this.tabs("credito", [
			{ id: "pron", label: "Pronóstico por cliente", n: d.pronostico.length, render: this.pane(($c) => this.table($c, [
				{ k: "nombre", l: "Cliente" }, { k: "celular", l: "Celular", f: (r) => this.wa(r.celular, r.nombre) },
				{ k: "estado", l: "Estado", f: "badge" }, { k: "compras", l: "Compras crédito", f: "int" }, { k: "intervalo", l: "Cada (días)", f: "int" },
				{ k: "ticket_prom", l: "Ticket prom.", f: "money" }, { k: "proxima", l: "Próxima compra (est.)", f: "date" },
				{ k: "esperado_30", l: "Esperado 30 días", f: "money" }, { k: "saldo", l: "Saldo", f: "money" },
				{ k: "vencido", l: "Vencido", f: (r) => r.vencido ? `<span class="an-down">${this.money(r.vencido)}</span>` : this.money(0), num: true },
				{ k: "atraso_prom", l: "Paga con atraso (días)", f: (r) => r.atraso_prom === null ? "—" : (r.atraso_prom > 0 ? `<span class="an-down">${this.int(r.atraso_prom)}</span>` : `<span class="an-up">${this.int(r.atraso_prom)}</span>`), num: true }],
				d.pronostico, { sort: "esperado_30", empty: "No hay ventas al crédito." })) },
			{ id: "cob", label: "Cobros esperados", html: `<div class="an-card">${this.bars(semanas, "label", "monto", (v) => this.money(v), (r) => r.semana === "Vencido" ? "bad" : "ok")}</div>` },
			{ id: "ant", label: "Antigüedad", html: `<div class="an-card">${this.bars(d.antiguedad, "rango", "monto", (v) => this.money(v),
				(r) => ({ rojo: "bad", ambar: "warn", azul: "", verde: "ok" }[r.tono]))}</div>` },
		]));
	}

	// ── 8. Tickets ─────────────────────────────────────────────────────────
	r_tickets(d) {
		const k = d.kpis;
		this.$body.html(this.kpis([
			{ l: "Tickets", v: this.int(k.tickets), tone: "pri" },
			{ l: "Ticket promedio", v: this.money(k.ticket_prom), s: `La mitad de las ventas es menor a ${this.money(k.ticket_mediana)}` },
			{ l: "Productos por ticket", v: this.num(k.productos_ticket), s: `${this.num(k.pct_un_producto)}% lleva un solo producto`, tone: "ok" },
			{ l: "Ticket más alto", v: this.money(k.ticket_max) },
		]));
		const g = [{ k: "nombre", l: "Nombre" }, { k: "tickets", l: "Tickets", f: "int" }, { k: "monto", l: "Monto", f: "money" },
			{ k: "ticket_prom", l: "Ticket prom.", f: "money" }, { k: "productos_prom", l: "Productos/ticket", f: "num" }];
		this.$body.append(this.tabs("tickets", [
			{ id: "monto", label: "Por monto", html: `<div class="an-card">${this.bars(d.rangos, "rango", "tickets", (v, r) => `${this.int(v)} · ${this.num(r.pct)}%`)}</div>` },
			{ id: "art", label: "Por productos", html: `<div class="an-card">${this.bars(d.articulos.map((a) => ({ ...a, label: `${a.productos} producto(s)` })), "label", "tickets", (v, r) => `${this.int(v)} · ${this.num(r.pct)}%`, "ok")}</div>` },
			{ id: "vend", label: "Por vendedor", n: d.vendedores.length, render: this.pane(($c) => this.table($c, g, d.vendedores, { sort: "monto" })) },
			{ id: "usr", label: "Por usuario", n: d.usuarios.length, render: this.pane(($c) => this.table($c, g, d.usuarios, { sort: "monto" })) },
			{ id: "dia", label: "Por día", html: `<div class="an-card">${this.bars(d.por_dia, "dia", "ticket_prom", (v, r) => `${this.money(v)} prom. · ${this.int(r.tickets)} t.`)}</div>` },
		]));
	}
}
