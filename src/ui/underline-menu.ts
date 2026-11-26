// 编辑器内点划线后的浮层动作条（仿微信点中文字后弹出的那排动作）。
//
// 为什么要有它（用户 2026-10-06 反馈）：
//   ① 「点击文档编辑器内的划线类似微信划线的交互：复制 / 移除划线 / 引用」；
//   ② 「目前点击似乎是变成源代码」—— 旧实现是「点一下 → 选中整段内文」，
//      光标随之落进行内 HTML 的 <u> 区间，Live Preview 就把源码摊开成 `<u>…</u>`。
//      故现在改成：点划线**不移动光标**（在 mousedown 阶段 preventDefault），改为弹出本动作条。
//
// 动作条本身不碰业务（怎么移除、复制什么由调用方给），只负责：摆出动作、定位、关闭。
import { Notice } from "obsidian";
import { swallow } from '../core/swallow'

export interface UnderlineMenuActions {
	/** 复制划线内容 */
	copy: () => void | Promise<void>;
	/** 移除这一处标记（去标签、留文字） */
	remove: () => void | Promise<void>;
	/** 引用复制：大纲名称 + 划线内容 */
	quote: () => void | Promise<void>;
}

/** 当前正显示的动作条（同时只允许一个） */
let openMenu: { el: HTMLElement; teardown: () => void } | null = null;

/** 关掉当前动作条（幂等）。 */
export function closeUnderlineMenu(): void {
	if (!openMenu) return;
	openMenu.teardown();
	openMenu.el.remove();
	openMenu = null;
}

export interface UnderlineMenuOptions {
	/** 触点坐标（clientX / clientY；动作条是 position: fixed，故直接用视口坐标） */
	x: number;
	y: number;
	/** 标记内容（做预览，避免点错一处就"移除"） */
	text: string;
	/** 所在大纲名称（可无：文档开头没有标题时） */
	heading?: string;
	/** 中间那颗「去标记」按钮的文案：默认为划线，删除线传「移除删除线」 */
	removeLabel?: string;
	/**
	 * 次要动作（排在主动作**下面一行**，不与三颗主动作挤在一起 ——
	 * 五颗并排既挤又会让"删除"这种不可逆动作混在中间点得到）。
	 */
	extra?: { label: string; title: string; run: () => void }[];
	actions: UnderlineMenuActions;
}

/**
 * 弹出动作条。定位规则：优先在触点**下方**、以触点水平居中，并整体夹在视口内；
 * 下方空间不够就翻到触点上方（移动端在屏幕下半部点划线时很常见）。
 */
export function showUnderlineMenu(opts: UnderlineMenuOptions): void {
	closeUnderlineMenu();

	const el = document.body.createDiv({ cls: "vc-ulmenu" });
	el.setAttribute("role", "menu");
	el.setAttribute("aria-label", "划线操作");

	// 头部：大纲名称 + 划线内容预览（2 行截断）—— "我点的是哪一段"必须一眼可辨
	const head = el.createDiv({ cls: "vc-ulmenu-head" });
	if (opts.heading) {
		head.createDiv({ cls: "vc-ulmenu-heading", text: opts.heading });
	}
	head.createDiv({ cls: "vc-ulmenu-preview", text: opts.text });

	const bar = el.createDiv({ cls: "vc-ulmenu-actions" });
	const mkBtn = (label: string, cls: string, run: () => void | Promise<void>): void => {
		const b = bar.createEl("button", { cls: `vc-ulmenu-btn${cls ? " " + cls : ""}`, text: label });
		b.setAttribute("type", "button");
		b.addEventListener("click", (e: MouseEvent) => {
			e.preventDefault();
			e.stopPropagation();
			closeUnderlineMenu();
			// 动作失败必须有反馈：静默失败会让人以为"点了没用"
			void Promise.resolve(run()).catch(() => new Notice("操作失败"));
		});
	};
	mkBtn("复制", "", opts.actions.copy);
	mkBtn(opts.removeLabel ?? "移除划线", "vc-ulmenu-del", opts.actions.remove);
	mkBtn("引用", "vc-ulmenu-quote", opts.actions.quote);

	// 次要动作行（可选）：与主动作分开一行，样式更轻
	if (opts.extra?.length) {
		const extra = el.createDiv({ cls: "vc-ulmenu-extra" });
		for (const e of opts.extra) {
			const b = extra.createEl("button", { cls: "vc-ulmenu-xbtn", text: e.label });
			b.setAttribute("type", "button");
			b.setAttribute("title", e.title);
			b.addEventListener("click", (ev: MouseEvent) => {
				ev.preventDefault();
				ev.stopPropagation();
				closeUnderlineMenu();
				e.run();
			});
		}
	}

	// 先移出视口测量尺寸，再定位（否则第一帧会闪在左上角）
	el.style.left = "-9999px";
	el.style.top = "0px";
	const w = el.offsetWidth;
	const h = el.offsetHeight;
	const pad = 8;
	const left = Math.max(pad, Math.min(opts.x - w / 2, window.innerWidth - w - pad));
	let top = opts.y + 14;
	if (top + h + pad > window.innerHeight) top = Math.max(pad, opts.y - h - 14);
	el.style.left = `${Math.round(left)}px`;
	el.style.top = `${Math.round(top)}px`;

	const onPointerDown = (e: MouseEvent | PointerEvent): void => {
		const t = e.target as Node | null;
		if (t && el.contains(t)) return; // 点的是动作条自己 → 交给按钮的 click
		closeUnderlineMenu();
	};
	const onKey = (e: KeyboardEvent): void => {
		if (e.key !== "Escape") return;
		e.preventDefault();
		closeUnderlineMenu();
	};
	const onScroll = (): void => closeUnderlineMenu();
	const teardown = (): void => {
		document.removeEventListener("pointerdown", onPointerDown, true);
		document.removeEventListener("mousedown", onPointerDown, true);
		document.removeEventListener("keydown", onKey, true);
		window.removeEventListener("scroll", onScroll, true);
	};

	// 延迟到下一轮再挂"点外关闭"：本次触发用的那个 mousedown / click 还在冒泡路上，
	// 立刻挂监听会被它自己立刻关掉（点了划线但动作条一闪就没）。
	window.setTimeout(() => {
		if (openMenu?.el !== el) return;
		document.addEventListener("pointerdown", onPointerDown, true);
		document.addEventListener("mousedown", onPointerDown, true);
		document.addEventListener("keydown", onKey, true);
		window.addEventListener("scroll", onScroll, true);
	}, 0);

	openMenu = { el, teardown };
}

/**
 * 写剪贴板：先走标准 API，失败再退回 textarea + execCommand（移动端 / 受限 WebView 兜底）。
 * 返回是否成功 —— 调用方据此给出「已复制」或「复制失败」的明确反馈。
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
	try {
		if (navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(text);
			return true;
		}
	} catch (e) {
	  /* 落到下方兜底 */
	  swallow('ui/underline-menu:silent', e)
	}
	try {
		const ta = document.createElement("textarea");
		ta.value = text;
		ta.setAttribute("readonly", "true");
		ta.style.position = "fixed";
		ta.style.top = "-1000px";
		ta.style.opacity = "0";
		document.body.appendChild(ta);
		ta.select();
		const ok = document.execCommand("copy");
		ta.remove();
		return ok;
	} catch {
		return false;
	}
}
