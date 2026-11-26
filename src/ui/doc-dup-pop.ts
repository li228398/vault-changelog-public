// 文档内点击「重复片段高亮」弹出的动作面板（编辑模式 / CM6 Live Preview）。
// ------------------------------------------------------------------
// 为什么要有它（用户 2026-10-06）：原先点击/悬停只有一枚浏览器原生 `title`
// ——只有行号、单行、**不可点**（承载不了任何动作）、还要等约 1 秒才出现、移动端基本不出现。
// 现在改成**点按**弹出自建面板：一行一条列出其余出现，可跳转 / 复制 / 删除这一处。
//
// 交互取舍：
//   · **点按**触发，不用 hover —— 移动端没有 hover（血案：纯 hover 门控在触屏等于功能不存在）。
//   · 不 `preventDefault` —— 重复片段是 `Decoration.mark`（不是行内 HTML），不涉及"源码外露"，
//     所以**不抢光标**：用户仍可把光标放进去正常编辑。
//   · 位置 `position: fixed` + 视口夹取；点外部 / Esc / **面板外**滚动关闭；同一时刻只有一个。
//     （与 `ui/underline-menu.ts` 的划线动作条同语义；两处定位/关闭逻辑重复，
//      后续可抽公共 helper，本轮先不改动已在用的稳定组件。）
//
// 2026-10-16 移动端血案（用户实机报障）：引用 / 重复处一多（十来个位置）面板列表就要滚，
//   而"滚动关闭"用的是 window 捕获监听 → **滚面板自己的列表也会把它关掉**，
//   用户看到的是「一点开、一滑就没了，甚至碰到就消失」= 整条面板不可交互。
//   口径改成与 `ui/block-menu.ts` 一致：滚面板内部**永不关**；桌面滚外面关、移动端滚外面也不关。
import { type DocDupResult, type DupGroup, type DupOccurrence } from "../core/doc-dup";
import { isMobile } from "./responsive";

/** 摘录在面板里最多显示多少字（单行，超出省略号）。 */
const ROW_PREVIEW = 42;

/**
 * 一行一条的文案：`第 92 行 · 摘录…`。
 * 摘录压掉换行与连续空白（面板是单行，多行会被截得看不出是什么）。
 */
export function dupRowLabel(line: number, raw: string, max = ROW_PREVIEW): string {
	const flat = (raw ?? "").replace(/\s+/g, " ").trim();
	const body = flat.length > max ? `${flat.slice(0, max)}…` : flat;
	return body ? `第 ${line} 行 · ${body}` : `第 ${line} 行`;
}

/**
 * 点中的位置落在哪一处出现上（`[from, to)` 命中即算，含标签无关 —— 区间装饰没有标签）。
 * 纯函数，便于单测。
 */
export function occurrenceAt(
	result: DocDupResult | null,
	from: number,
	to: number,
): { group: DupGroup; occ: DupOccurrence } | null {
	if (!result?.groups?.length) return null;
	for (const group of result.groups) {
		for (const occ of group.occurrences) {
			if (from >= occ.from && to <= occ.to) return { group, occ };
		}
	}
	return null;
}

export interface DupPopItem {
	/** 行号（1 起） */
	line: number;
	/** 该处的原文摘录 */
	raw: string;
	/** 点这一条做什么（一般是跳到该处） */
	onPick: () => void;
	/** 这一条是不是就是当前点中的那处（面板里做视觉区分） */
	current?: boolean;
}

let openEl: HTMLElement | null = null;
let teardown: (() => void) | null = null;

/** 关掉面板（幂等）。 */
export function closeDupPop(): void {
	if (!openEl) return;
	teardown?.();
	teardown = null;
	openEl.remove();
	openEl = null;
}

/**
 * 弹出面板。`x/y` 是点击坐标（clientX/clientY）。
 * `canDelete=false` 时「删除这一处」置灰（如阅读模式 / 没打开编辑器）。
 * **不传 `onDelete` 则完全不渲染删除按钮** —— 只读面板（如「同步块被 N 处引用」）不该出现一颗点不动的按钮。
 */
export function showDupPop(opts: {
	x: number;
	y: number;
	/** 头部标题，如「重复片段 2/3 · 另见 2 处」 */
	title: string;
	/** 其余出现，一行一条 */
	items: DupPopItem[];
	/** 复制整段重复内容 */
	onCopy: () => void;
	/** 删除当前点中的那一处；**不传则不显示**该按钮 */
	onDelete?: () => void;
	canDelete?: boolean;
	/**
	 * 引用化：把其余各处换成对基准的引用（**不传则不渲染该按钮** ——
	 * 手动基准这类还不知道基准锚点的场景就不给按钮，避免一颗点了没反应的按钮）。
	 */
	onLink?: () => void;
	/** 引用化按钮的补充提示（默认已有一句通用说明）。 */
	linkTitle?: string;
	/** 引用化按钮文案（默认「引用化」；可写成「以这一处为基准」点明基准是谁）。 */
	linkLabel?: string;
}): void {
	closeDupPop();

	const el = document.body.createDiv({ cls: "vc-dup-pop" });
	el.setAttribute("role", "menu");
	el.setAttribute("aria-label", "重复片段操作");

	el.createDiv({ cls: "vc-dup-pop-head", text: opts.title });

	const list = el.createDiv({ cls: "vc-dup-pop-list" });
	for (const it of opts.items) {
		const row = list.createDiv({
			cls: "vc-dup-pop-row" + (it.current ? " is-current" : ""),
		});
		row.createSpan({ cls: "vc-dup-pop-pos", text: `第 ${it.line} 行` });
		const body = (it.raw ?? "").replace(/\s+/g, " ").trim();
		row.createSpan({
			cls: "vc-dup-pop-text",
			text: body.length > ROW_PREVIEW ? `${body.slice(0, ROW_PREVIEW)}…` : body,
		});
		row.setAttribute("role", "button");
		row.setAttribute("tabindex", "0");
		row.setAttribute("title", "跳到这一处");
		row.addEventListener("click", () => {
			closeDupPop();
			it.onPick();
		});
		row.addEventListener("keydown", (e: KeyboardEvent) => {
			if (e.key !== "Enter" && e.key !== " ") return;
			e.preventDefault();
			closeDupPop();
			it.onPick();
		});
	}

	const bar = el.createDiv({ cls: "vc-dup-pop-actions" });
	const mk = (label: string, cls: string, run: () => void, title: string) => {
		const b = bar.createEl("button", { cls: `vc-dup-pop-btn ${cls}`, text: label });
		b.setAttribute("type", "button");
		b.setAttribute("title", title);
		b.addEventListener("click", (e: MouseEvent) => {
			e.preventDefault();
			e.stopPropagation();
			closeDupPop();
			run();
		});
		return b;
	};
	mk("复制这段", "is-copy", opts.onCopy, "复制这组重复片段的全文");
	if (opts.onLink) {
		mk(
			opts.linkLabel ?? "引用化",
			"is-link",
			opts.onLink,
			opts.linkTitle ??
				"保留基准那一处，其余各处换成对它的引用（改一个地方，别处跟着变）。会改动文件，需确认一次",
		);
	}
	// 只读面板（如「被 N 处引用」）不传 onDelete → 不渲染删除按钮，避免出现一颗永远点不动的按钮
	if (opts.onDelete) {
		const del = mk(
			"删除这一处",
			"is-del",
			opts.onDelete,
			"只删除当前点中的这一处，同组其余保留（可 Ctrl / Cmd + Z 撤销）",
		);
		del.disabled = !opts.canDelete;
		if (!opts.canDelete) del.setAttribute("title", "当前模式无法安全改动正文（请在编辑模式使用）");
	}

	// 定位：先移出视口量尺寸，再夹在视口内（下方不够则翻到上方 —— 移动端下半屏常见）
	el.style.left = "-9999px";
	el.style.top = "0px";
	const w = el.offsetWidth;
	const h = el.offsetHeight;
	const pad = 8;
	const left = Math.max(pad, Math.min(opts.x - w / 2, window.innerWidth - w - pad));
	let top = opts.y + 16;
	if (top + h + pad > window.innerHeight) top = Math.max(pad, opts.y - h - 16);
	el.style.left = `${Math.round(left)}px`;
	el.style.top = `${Math.round(top)}px`;

	const onDown = (e: MouseEvent | PointerEvent): void => {
		const t = e.target as Node | null;
		if (t && el.contains(t)) return;
		closeDupPop();
	};
	const onKey = (e: KeyboardEvent): void => {
		if (e.key !== "Escape") return;
		e.preventDefault();
		closeDupPop();
	};
	/**
	 * 滚动关闭（**必须用捕获**：scroll 不冒泡，只有捕获能在 window 上听到任意元素滚）。
	 * 但滚动的来源要分开判：面板自己的列表滚动**绝不能关**（2026-10-16 血案，见文件头）。
	 */
	const onScroll = (e: Event): void => {
		const t = e.target as Node | null;
		if (t && (t === el || el.contains(t))) return; // 滚的是面板内部（列表）→ 不关
		if (isMobile()) return; // 移动端滚外面也不关（§6.3：翻着正文还要能操作；顺带躲开触摸误触）
		closeDupPop();
	};
	// 延后一轮再挂「点外关闭」：本次触发它的那个 mousedown 还在冒泡路上，立刻挂会被自己关掉
	const timer = window.setTimeout(() => {
		if (openEl !== el) return;
		document.addEventListener("pointerdown", onDown, true);
		document.addEventListener("mousedown", onDown, true);
		document.addEventListener("keydown", onKey, true);
		window.addEventListener("scroll", onScroll, true);
	}, 0);

	teardown = () => {
		window.clearTimeout(timer);
		document.removeEventListener("pointerdown", onDown, true);
		document.removeEventListener("mousedown", onDown, true);
		document.removeEventListener("keydown", onKey, true);
		window.removeEventListener("scroll", onScroll, true);
	};
	openEl = el;
}
