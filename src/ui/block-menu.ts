// 块操作动作条（报告 §5.4 信息架构 + §6.3 移动端贴底）。
// ------------------------------------------------------------------
// **一套 DOM、两套 CSS**：桌面 = 触点处浮层（视口夹持），移动端 = 贴底 + 遮罩 + safe-area。
// 靠容器类 `.is-mobile` 切形态，**不在 JS 里分叉两套 UI**（规范 §10：两套 DOM 共用一个字段
// → 后建的覆盖先建的，某处永不更新；这里只有一个 el、一个 mask，各自独立判空）。
//
// 与 `underline-menu.ts` 同款单例与关闭逻辑，差异只有三处（都是移动端要求）：
//   ① 移动端**不随滚动关闭**（用户在正文里翻着看，同时还要操作 —— §6.3）；
//   ② 移动端多一层遮罩（点遮罩即关）；
//   ③ 多选开关这类动作 `keepOpen`：点完不关条子，因为还要接着点别的行。
//
// 本文件只负责"摆动作 / 定位 / 关闭"，**动作本身由 B5 的命令层注入**。

import { Notice } from "obsidian";
import { swallow } from '../core/swallow'

/**
 * 四组信息架构（报告 §5.4）：动作不能再平铺，高频置顶。
 * 「区间」= 两点定区间的三颗按钮（设为起点 / 选到这块 / 清除起点）。
 * 2026-11-05 用户反馈「首行缩进没用 —— 手柄本身就站在缩进里」→ 原「排」组整组撤掉，
 * 用区间选择占这个位置：它既不是"读"（不产出文本）、也不是"标"（不贴标记）。
 */
export type BlockMenuGroup = "读" | "标" | "区间" | "改";

/** 组顺序固定：先读、再标、再区间、最后改（改是破坏性的，放最后）。 */
const GROUP_ORDER: BlockMenuGroup[] = ["读", "标", "区间", "改"];

export interface BlockMenuAction {
	id: string;
	label: string;
	group: BlockMenuGroup;
	/** 说明；置灰时这里必须写清原因（§10#3：不静默失败）。 */
	title?: string;
	disabled?: boolean;
	/** 危险动作（删除）→ 单独描边，不藏在中间。 */
	danger?: boolean;
	/** 点完**不关**动作条（多选开关 / 连续操作用）。 */
	keepOpen?: boolean;
	/** 开关类动作的当前态（渲染 `is-on`，如"多选：开"）。 */
	on?: boolean;
	run: () => void | Promise<void>;
}

export interface BlockMenuOptions {
	/** 标题：块形态，或多选时的"已选 N 块"。 */
	title: string;
	/** 块内容预览（一眼确认点的是哪一块）。 */
	preview?: string;
	actions: BlockMenuAction[];
	/** 桌面定位用的视口坐标；移动端忽略（贴底）。 */
	x?: number;
	y?: number;
	/** 移动端贴底形态（由宿主用 body.is-mobile 判定后传入）。 */
	mobile: boolean;
	/** 读屏用的名字；缺省"块操作"（选段菜单等同款浮层会传自己的名字）。 */
	ariaLabel?: string;
	/** 关闭回调：清手柄高亮 / 退出多选。 */
	onClose?: () => void;
}

interface OpenMenu {
	el: HTMLElement;
	mask: HTMLElement | null;
	teardown: () => void;
	opts: BlockMenuOptions;
}

/** 移动端贴底条开着时给 body 挂的类：CSS 靠它给正文底部留白（见 styles.css 注释）。 */
export const BODY_OPEN_CLS = "vc-bmenu-open";

let openMenu: OpenMenu | null = null;

/** 动作条是否开着（B3/B5 用来判断"要不要再弹一个"）。 */
export function isBlockMenuOpen(): boolean {
	return openMenu !== null;
}

/** 关掉当前动作条（幂等）。 */
export function closeBlockMenu(): void {
	// 先撤"正文底部留白"：贴底条不在了就不该再占着滚动空间（幂等，无条子时也无害）
	document.body.classList.remove(BODY_OPEN_CLS);
	if (!openMenu) return;
	const { el, mask, teardown, opts } = openMenu;
	openMenu = null;
	teardown();
	el.remove();
	mask?.remove();
	try {
		opts.onClose?.();
	} catch (e) {
	  /* 关闭回调不该把关闭流程打断 */
	  swallow('ui/block-menu:silent', e)
	}
}

/**
 * 就地更新标题 / 预览 / 动作态（多选时"已选 N 块"要实时变，不能整个重建 ——
 * 重建会丢焦点、也会让遮罩闪一下）。
 */
export function updateBlockMenu(patch: {
	title?: string;
	preview?: string;
	actions?: BlockMenuAction[];
}): void {
	if (!openMenu) return;
	if (patch.title !== undefined || patch.preview !== undefined || patch.actions) {
		openMenu.opts = {
			...openMenu.opts,
			title: patch.title ?? openMenu.opts.title,
			preview: patch.preview ?? openMenu.opts.preview,
			actions: patch.actions ?? openMenu.opts.actions,
		};
	}
	const head = openMenu.el.querySelector<HTMLElement>(".vc-bmenu-title");
	if (head && patch.title !== undefined) head.textContent = patch.title;
	const prev = openMenu.el.querySelector<HTMLElement>(".vc-bmenu-preview");
	if (prev) {
		if (patch.preview !== undefined) prev.textContent = patch.preview;
	}
	if (patch.actions) {
		const body = openMenu.el.querySelector<HTMLElement>(".vc-bmenu-body");
		if (body) {
			body.empty();
			renderActions(body, openMenu.opts);
		}
	}
}

/** 建一个动作按钮（含置灰与说明）。 */
function mkButton(a: BlockMenuAction): HTMLElement {
	const b = document.createElement("button");
	b.className = "vc-bmenu-btn";
	if (a.danger) b.classList.add("is-danger");
	if (a.on) b.classList.add("is-on");
	b.setAttribute("type", "button");
	b.setAttribute("role", "menuitem");
	if (a.title) b.setAttribute("title", a.title);
	if (a.disabled) {
		b.setAttribute("disabled", "true");
		b.setAttribute("aria-disabled", "true");
	}
	b.createSpan({ cls: "vc-bmenu-btn-label", text: a.label });
	b.addEventListener("click", (ev: MouseEvent) => {
		ev.preventDefault();
		ev.stopPropagation();
		if (a.disabled) return; // 置灰 = 不响应，且 title 已经写清原因
		if (!a.keepOpen) closeBlockMenu();
		// 动作失败必须有反馈：静默失败会让人以为"点了没用"（§10#4）
		void Promise.resolve(a.run()).catch(() => new Notice("操作失败"));
	});
	return b;
}

/** 按 读 / 标 / 改 三组渲染（顺序固定，不依赖传入顺序）。 */
function renderActions(body: HTMLElement, opts: BlockMenuOptions): void {
	for (const g of GROUP_ORDER) {
		const items = opts.actions.filter((a) => a.group === g);
		if (!items.length) continue;
		const sec = body.createDiv({ cls: "vc-bmenu-group" });
		sec.createDiv({ cls: "vc-bmenu-group-label", text: g });
		const row = sec.createDiv({ cls: "vc-bmenu-row" });
		for (const a of items) row.appendChild(mkButton(a));
	}
}

/**
 * 弹出动作条。
 * 桌面：优先落在触点下方、水平居中，整体夹在视口内；下方不够就翻到上方。
 * 移动端：贴底（CSS 负责 `env(safe-area-inset-bottom)`），并加一层遮罩。
 */
export function showBlockMenu(opts: BlockMenuOptions): void {
	closeBlockMenu();

	const mask = opts.mobile ? document.body.createDiv({ cls: "vc-bmenu-mask" }) : null;
	// 贴底条会盖住正文最后几行 → 打开期间给 body 挂类，CSS 给 .cm-scroller 留底部空白。
	// **不随滚动关闭**（§6.3：翻着正文还要操作）必须配合它，否则"能操作"的那几行永远看不见。
	if (opts.mobile) document.body.classList.add(BODY_OPEN_CLS);
	const el = document.body.createDiv({ cls: "vc-bmenu" });
	el.setAttribute("role", "menu");
	el.setAttribute("aria-label", opts.ariaLabel ?? "块操作");
	if (opts.mobile) el.classList.add("is-mobile");

	const head = el.createDiv({ cls: "vc-bmenu-head" });
	head.createDiv({ cls: "vc-bmenu-title", text: opts.title });
	if (opts.preview) head.createDiv({ cls: "vc-bmenu-preview", text: opts.preview });
	const body = el.createDiv({ cls: "vc-bmenu-body" });
	renderActions(body, opts);

	if (opts.mobile) {
		// 移动端给一个显眼的"完成"（键盘/读屏用户也需要一个明确的出口）
		const foot = el.createDiv({ cls: "vc-bmenu-foot" });
		const done = foot.createEl("button", { cls: "vc-bmenu-done", text: "完成" });
		done.setAttribute("type", "button");
		done.addEventListener("click", (ev: MouseEvent) => {
			ev.preventDefault();
			ev.stopPropagation();
			closeBlockMenu();
		});
	}

	if (!opts.mobile) {
		// 先移出视口测量再定位，否则第一帧会闪在左上角
		el.style.left = "-9999px";
		el.style.top = "0px";
		const w = el.offsetWidth;
		const h = el.offsetHeight;
		const pad = 8;
		const x = opts.x ?? window.innerWidth / 2;
		const y = opts.y ?? 0;
		const left = Math.max(pad, Math.min(x - w / 2, window.innerWidth - w - pad));
		let top = y + 14;
		if (top + h + pad > window.innerHeight) top = Math.max(pad, y - h - 14);
		el.style.left = `${Math.round(left)}px`;
		el.style.top = `${Math.round(top)}px`;
	}

	const onOutside = (e: Event): void => {
		const t = e.target as Node | null;
		if (t && el.contains(t)) return;
		// 块手柄 / 已选块勾选框在浮层之外，但点它们是**接着在正文里操作块**
		// （「选择区间」上膛后正要去找起点 / 终点）—— 不能算"点外"把条子关掉。
		// 2026-11-05 修：本监听挂在 capture 阶段，原先按下的瞬间就关条 → onClose 复位上膛，
		// 于是"点终点"退化成普通追加、起点被挪走，用户看到的现象就是"起点被刷新"。
		if (t instanceof Element && t.closest(".vc-bh-handle, .vc-bh-check")) return;
		closeBlockMenu();
	};
	const onKey = (e: KeyboardEvent): void => {
		if (e.key !== "Escape") return;
		e.preventDefault();
		closeBlockMenu();
	};
	// 桌面：滚动即关（浮层会跟着错位）。**移动端不关** —— 翻着正文还要操作（§6.3）
	const onScroll = (): void => {
		if (!opts.mobile) closeBlockMenu();
	};
	const teardown = (): void => {
		document.removeEventListener("pointerdown", onOutside, true);
		document.removeEventListener("mousedown", onOutside, true);
		document.removeEventListener("keydown", onKey, true);
		window.removeEventListener("scroll", onScroll, true);
	};

	// 延迟到下一轮再挂"点外关闭"：本次触发的那个 mousedown / touchstart 还在冒泡路上，
	// 立刻挂监听会被它自己立刻关掉（点了手柄但动作条一闪就没）。
	window.setTimeout(() => {
		if (openMenu?.el !== el) return;
		document.addEventListener("pointerdown", onOutside, true);
		document.addEventListener("mousedown", onOutside, true);
		document.addEventListener("keydown", onKey, true);
		window.addEventListener("scroll", onScroll, true);
	}, 0);

	openMenu = { el, mask, teardown, opts };
}
