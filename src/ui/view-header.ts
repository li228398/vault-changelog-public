// 统一视图头部（2026-10-30 · BX-27「头部控件区过高」）
//
// 病根不是按钮太胖，而是**每个视图各写一套「标题行 + 工具行 + 概要行」**：
//   大纲视图两行（vc-obd-head + vc-obd-sum）≈ 70px，变动浏览器三行最高到 204px，
//   侧栏只有 300–400px 宽，头部吃掉 1/5 屏幕、列表只剩一两张卡。
// 默认形态是**一行**：`[概要文本 flex:1] [≤4 颗直给操作] [⋯]`，
//   信息先让位（单行省略 + title 兜底），操作不被挤到第二行。
//
// ⚠️ 但「一行」不是规矩（用户 2026-10-30 原话：「其它几个视图可以按需，不必要强制一行，两行也可以」）：
//   控件确实多的视图（变动浏览器 / 书架）**两行是允许的**，只要第一行是标题+主 CTA、
//   第二行是次级控件，而不是"标题一行 + 工具一行 + 概要一行"三层叠罗汉。
//   需要两行的视图自己给根加 `.is-wrap`（`flex-wrap: wrap`）或自行排版，别为了凑一行把功能塞进「⋯」。
//
// 设计约束（来自既有血案，别改回去）：
//   1. 一屏只留一颗实心主 CTA（`primary`），其余是幽灵按钮；
//   2. 低频项一律进「⋯」（`more`），直给项 ≤4；
//   3. 单行模式下操作不换行：宁可让概要省略，也不让按钮自己掉到第二行（那才是"头部过高"复发）；
//   4. 纯图标按钮必须带 aria-label（移动端/读屏靠它），这里统一用 `label || title`；
//   5. 概要文本容器是**单个可 setText 的元素**，视图可先占位再异步补内容（如"… 字"）。
//
// 迁移策略（渐进，不一次改 5+ 个视图）：
//   组件输出 `vc-vh*` 结构与默认样式；调用方传 `cls / summaryCls / buttonCls / labelCls /
//   moreCls` 叠加**视图既有类名**，这样旧 CSS、旧测试、旧 DOM 断言在迁移期都还能对上。
//   一个视图迁完、验完，再删它自己的旧头部规则 —— 别倒过来做。

import { setIcon } from "obsidian";
import { openMoreMenu, type MoreMenuItem } from "./more-menu";

/** 头部里的一颗直给操作。 */
export interface ViewHeaderButtonSpec {
	/** Lucide 图标名；不给就是纯文字按钮。 */
	icon?: string;
	/** 可见短文案（两字最佳）。留空 = 纯图标，此时 title 必须能说清动作。 */
	label?: string;
	/** 悬停说明 / 纯图标按钮的读屏名。 */
	title: string;
	onClick: () => void;
	/** 主 CTA：一屏只传一颗（实心底）。 */
	primary?: boolean;
	/** 当前生效态（如"日历已展开"），用弱底标记而不是多一个胶囊。 */
	on?: boolean;
	/**
	 * 当前不可用（如"已全部展开"时的「展开全部」）。
	 * 用**禁用**而不是"把按钮变脸执行相反动作"—— 后者正是 2026-12-03 用户反馈的
	 * 「点展开也能折叠、不符合图标含义」：一颗按钮两种语义，用户永远猜不到点下去会怎样。
	 */
	disabled?: boolean;
	/** 写到按钮上的 data-*（如 `{ vcHead: "today" }`），便于测试与外部定位。 */
	dataset?: Record<string, string>;
}

export interface ViewHeaderSummarySpec {
	/** 初始文本；通常是"日期 · N 条 · … 字"这类一句话。 */
	text: string;
	/** 悬停补充：完整口径写这里，正文才能保持单行。 */
	title?: string;
	/** 写到概要元素上的 data-*（如 `{ wcTotal: "1", wcHead: prefix }`）。 */
	dataset?: Record<string, string>;
}

export interface ViewHeaderSpec {
	/** 左侧概要；不传则不占位（操作靠左）。 */
	summary?: ViewHeaderSummarySpec | null;
	/** 直给操作（建议 ≤4 颗，不含「⋯」）。 */
	buttons?: ViewHeaderButtonSpec[];
	/** 「⋯」里的低频项；传空数组/不传则不渲染「⋯」。 */
	more?: MoreMenuItem[];
	/** 「⋯」的读屏名 / 悬停说明。 */
	moreTitle?: string;
	/** 根元素附加类（迁移期沿用视图既有类，如 `vc-obd-head`）。 */
	cls?: string;
	/** 概要元素附加类（如 `vc-obd-sum`）。 */
	summaryCls?: string;
	/** 操作按钮附加类（如 `vc-obd-btn`）。 */
	buttonCls?: string;
	/** 按钮文字附加类（如 `vc-obd-btn-label`，移动端针对它调字号）。 */
	labelCls?: string;
	/** 「⋯」按钮附加类（如 `vc-obd-more`）。 */
	moreCls?: string;
}

export interface ViewHeaderHandle {
	/** 根元素 `.vc-vh`。 */
	el: HTMLElement;
	/** 概要元素（可能为 null）。 */
	summary: HTMLElement | null;
	/** 右侧操作容器（想追加按钮可挂这里）。 */
	actions: HTMLElement;
	/** 「⋯」按钮（没有低频项时为 null）。 */
	moreBtn: HTMLElement | null;
	/** 更新概要文本（保留 title / dataset）。 */
	setSummary: (text: string) => void;
}

function joinCls(base: string, extra?: string): string {
	const e = (extra ?? "").trim();
	return e ? `${base} ${e}` : base;
}

function applyDataset(el: HTMLElement, ds?: Record<string, string>): void {
	if (!ds) return;
	for (const k of Object.keys(ds)) el.dataset[k] = ds[k];
}

/**
 * 建一行视图头部。
 *
 * @example
 * const h = buildViewHeader(root, {
 *   summary: { text: `${day} · 共 ${n} 条`, title: "只显示这一天新增的条目" },
 *   buttons: [
 *     { icon: "calendar-check", label: "今天", title: "跳到今天", onClick: goToday },
 *     { icon: "plus", label: "新建", title: "新建一条", primary: true, onClick: add },
 *   ],
 *   more: [{ label: "设置…", icon: "settings", onClick: openSettings }],
 * });
 */
export function buildViewHeader(parent: HTMLElement, spec: ViewHeaderSpec = {}): ViewHeaderHandle {
	const root = document.createElement("div");
	root.className = joinCls("vc-vh", spec.cls);

	// ── 概要：单行省略。它是 flex item，宽度先让位给右侧操作。──
	let summaryEl: HTMLElement | null = null;
	if (spec.summary) {
		summaryEl = document.createElement("span");
		summaryEl.className = joinCls("vc-vh-sum", spec.summaryCls);
		summaryEl.textContent = spec.summary.text;
		if (spec.summary.title) summaryEl.title = spec.summary.title;
		applyDataset(summaryEl, spec.summary.dataset);
		root.appendChild(summaryEl);
	}

	const actions = document.createElement("div");
	actions.className = "vc-vh-acts";
	root.appendChild(actions);

	for (const b of spec.buttons ?? []) {
		actions.appendChild(buildHeaderButton(b, spec));
	}

	// ── ⋯：只在真有低频项时才渲染，不留空按钮占位（老规矩：空按钮比没按钮更让人困惑）──
	let moreBtn: HTMLButtonElement | null = null;
	const moreItems = (spec.more ?? []).filter((it) => !!it && !!String(it.label ?? "").trim());
	if (moreItems.length) {
		moreBtn = document.createElement("button");
		moreBtn.type = "button";
		moreBtn.className = joinCls(joinCls("vc-vh-btn vc-vh-more", spec.buttonCls), spec.moreCls);
		// 可读名挂在按钮自身上，图标也直接画在按钮里：
		// S8 护栏要求高危纯图标（⋯）的**宿主元素**上必须有 aria-label / title。
		const moreTitle = spec.moreTitle ?? "更多操作";
		moreBtn.title = moreTitle;
		moreBtn.setAttribute("aria-label", moreTitle);
		moreBtn.setAttribute("aria-haspopup", "menu");
		setIcon(moreBtn, "more-horizontal");
		moreBtn.addEventListener("click", (e) => {
			// 卡片/行常绑着"打开笔记"，不拦会连带触发
			e.stopPropagation();
			openMoreMenu(moreItems, { evt: e as MouseEvent, anchorEl: moreBtn });
		});
		actions.appendChild(moreBtn);
	}

	parent.appendChild(root);

	return {
		el: root,
		summary: summaryEl,
		actions,
		moreBtn,
		setSummary: (text: string) => {
			if (summaryEl) summaryEl.textContent = text;
		},
	};
}

/**
 * 建一颗头部按钮（`.vc-vh-btn`）。
 * 导出是给 `ui/header-card.ts` 复用 —— 卡片头与单行头共用同一套按钮视觉，
 * 免得又长出"大实心 + 小胶囊 + 方框图标"三层混排（BH-24 / BX-13 的老病）。
 */
export function buildHeaderButton(
	b: ViewHeaderButtonSpec,
	spec: Pick<ViewHeaderSpec, "buttonCls" | "labelCls"> = {},
): HTMLButtonElement {
	const btn = document.createElement("button");
	btn.type = "button";
	const cls = ["vc-vh-btn"];
	if (b.primary) cls.push("is-primary");
	if (b.on) cls.push("is-on");
	if (b.disabled) cls.push("is-disabled");
	btn.className = joinCls(cls.join(" "), spec.buttonCls);
	if (b.disabled) {
		btn.disabled = true;
		btn.setAttribute("aria-disabled", "true");
	}

	// 纯图标按钮没有可读文本，aria-label 必须由 title 兜底 —— 否则读屏只念"按钮"。
	// 放在 setIcon 之前，S8 护栏才能就近看到说法。
	btn.title = b.title;
	btn.setAttribute("aria-label", b.label || b.title);

	if (b.icon) {
		const ico = document.createElement("span");
		ico.className = "vc-vh-btn-icon";
		setIcon(ico, b.icon);
		btn.appendChild(ico);
	}
	if (b.label) {
		const lb = document.createElement("span");
		lb.className = joinCls("vc-vh-btn-label", spec.labelCls);
		lb.textContent = b.label;
		btn.appendChild(lb);
	}
	applyDataset(btn, b.dataset);
	btn.addEventListener("click", b.onClick);
	return btn;
}
