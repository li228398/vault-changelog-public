/**
 * jsdom 下补 Obsidian 注入到 HTMLElement 原型上的方法。
 * 供 sim-dataset / sim-render 等「合成数据模拟跑」测试复用（勿在业务代码引用）。
 *
 * 两个关键点（踩过的坑）：
 *  1. Obsidian 的 createDiv/createEl 是原型方法，jsdom 原生没有 → 必须补，否则 B 类渲染函数直接抛；
 *  2. cls 支持**空格分隔的多类名**（如 "vc-tm-toggle-btn is-active"），必须逐 token classList.add，
 *     整串直接 add 会被 jsdom 以 InvalidCharacterError 拒绝（HTML 空格非法 token）——别误判成源码 bug。
 */

export function polyfillDom(): void {
	const P: any = (globalThis as any).HTMLElement.prototype;
	const mk = (tag: string, o: any): HTMLElement => {
		const el = document.createElement(tag);
		if (o && typeof o === "object") {
			if (o.text != null) el.textContent = String(o.text);
			if (o.cls) {
				(Array.isArray(o.cls) ? o.cls : [o.cls]).forEach((c: string) =>
					String(c).split(/\s+/).filter(Boolean).forEach((t) => t && el.classList.add(t)),
				);
			}
			if (o.attr) {
				for (const [k, v] of Object.entries(o.attr)) el.setAttribute(k, String(v));
			}
			if (o.title != null) el.setAttribute("title", String(o.title));
			if (o.href != null) el.setAttribute("href", String(o.href));
			if (o.type != null) el.setAttribute("type", String(o.type));
			if (o.placeholder != null) el.setAttribute("placeholder", String(o.placeholder));
		}
		return el;
	};
	const withCls = (el: HTMLElement, cls: any) => {
		(Array.isArray(cls) ? cls : [cls]).forEach((c: string) =>
			String(c).split(/\s+/).filter(Boolean).forEach((t) => t && el.classList.add(t)),
		);
		return el;
	};
	if (!P.createDiv) {
		P.createDiv = function (this: HTMLElement, cls?: any, opts?: any) {
			const el = mk("div", typeof cls === "object" ? cls : opts);
			if (typeof cls !== "object") withCls(el, cls);
			this.appendChild(el);
			return el;
		};
	}
	if (!P.createSpan) {
		P.createSpan = function (this: HTMLElement, cls?: any, opts?: any) {
			const el = mk("span", typeof cls === "object" ? cls : opts);
			if (typeof cls !== "object") withCls(el, cls);
			this.appendChild(el);
			return el;
		};
	}
	if (!P.createEl) {
		P.createEl = function (this: HTMLElement, tag: string, opts?: any) {
			const el = mk(tag, opts);
			this.appendChild(el);
			return el;
		};
	}
	if (!P.empty) P.empty = function (this: HTMLElement) { this.innerHTML = ""; };
	if (!P.setText) P.setText = function (this: HTMLElement, t: unknown) { this.textContent = String(t); return this; };
	if (!P.addClass) P.addClass = function (this: HTMLElement, c: string) { this.classList.add(c); return this; };
	if (!P.removeClass) P.removeClass = function (this: HTMLElement, c: string) { this.classList.remove(c); return this; };
	if (!P.toggleClass) P.toggleClass = function (this: HTMLElement, c: string, on?: boolean) { this.classList.toggle(c, on); return this; };
	if (!P.setAttr) P.setAttr = function (this: HTMLElement, k: string, v: unknown) { this.setAttribute(k, String(v)); return this; };
	if (!P.setAttrs) P.setAttrs = function (this: HTMLElement, o: Record<string, unknown>) { for (const [k, v] of Object.entries(o)) this.setAttribute(k, String(v)); return this; };
	if (!P.detach) P.detach = function (this: HTMLElement) { this.remove(); };
	// Obsidian 的 appendText 在 jsdom 里没有同名方法（原生只有 append），落成文本节点即可。
	if (!(P as any).appendText) {
		(P as any).appendText = function (this: HTMLElement, t: unknown) { this.appendChild(document.createTextNode(String(t))); return this; };
	}
}

/** 渲染产物体检：不应出现模板插值漏出的脏值。 */
export function expectCleanRender(el: HTMLElement, label: string): void {
	expect(el).toBeInstanceOf(HTMLElement);
	const txt = el.textContent ?? "";
	for (const bad of ["NaN", "undefined", "Infinity", "[object Object]"]) {
		expect(txt.includes(bad)).toBe(false);
	}
}
