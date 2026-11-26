// 视图「头部卡」（2026-11-01）
//
// 由来：未完成笔记的头部原来是一条**没有边界**的横条 —— 标题、指标胶囊、筛选工具条
// 三段平铺在同一片背景上，和下方列表行卡（secondary 底 + 1px 边）不是一个物种，
// 用户原话「头部也可以设计为卡片，作为头部卡片并且支持收起」。
//
// 定位：`.vc-vh`（单行工具条，BX-27）管**一行控件**；`.vc-hcard` 管**一整块头部**：
//
//   ┌ .vc-hcard ─────────────────────────────┐
//   │ [icon] 标题   概要一句话   [主CTA] [收起] [⋯] │  ← .vc-hcard-head（恒在）
//   │ ────────────────────────────────────── │
//   │ 调用方自定义的卡片体（指标胶囊 / 筛选 / 搜索）  │  ← .vc-hcard-body（可收）
//   └────────────────────────────────────────┘
//
// 三条设计约束（沿用既有血案，别改回去）：
//   1. 头部恒占一行、**最多两行**：概要先省略（`flex:1` + ellipsis），操作贴着右边不掉行；
//   2. 一屏只留一颗实心主 CTA，其余是 `.vc-vh-btn` 幽灵按钮 —— 卡片本身就是底色，
//      再给次按钮加底会变成"卡中卡"（规范 §6 背景三层）；
//   3. 收起状态**由调用方持久化**（组件只回报 collapsed 值）：各视图的设置字段不一样，
//      组件不碰 plugin.settings，也就不必为了测试去 mock 存储。
//
// 复用方式（其它视图照抄这段就能用）：
//   const card = buildHeaderCard(root, {
//     icon: "clipboard-list",
//     title: "未完成笔记",
//     summary: { text: "未达标 477 · 总 607" },
//     buttons: [{ icon: "pen-line", label: "继续最缺", title: "…", primary: true, onClick }],
//     more: [{ label: "设置…", icon: "settings", onClick }],
//     collapsed: cfg.headerCollapsed === true,
//     onToggleCollapsed: (c) => save(c),
//     buildBody: (body) => { /* 往 body 里塞胶囊 / 工具条 */ },
//   });

import { setIcon } from "obsidian";
import { buildHeaderButton, type ViewHeaderButtonSpec } from "./view-header";
import { openMoreMenu, type MoreMenuItem } from "./more-menu";

export interface HeaderCardSpec {
	/** 卡片标题（如「未完成笔记」）。 */
	title: string;
	/** 标题左侧图标（Lucide 名）。 */
	icon?: string;
	/** 标题右侧一句话概要；空间不够时按 short → 隐藏降档，绝不靠 ellipsis 兜底。 */
	summary?: { text: string; short?: string; title?: string } | null;
	/** 标题左侧槽（视图切换 ☰ 等系统按钮由注入器塞这里，不会被右侧操作区挤掉）。 */
	lead?: HTMLElement[];
	/** 直给操作（不含「⋯」与「收起」）。建议 ≤3 颗。 */
	buttons?: ViewHeaderButtonSpec[];
	more?: MoreMenuItem[];
	moreTitle?: string;
	/** 当前是否收起。 */
	collapsed?: boolean;
	/**
	 * 点「收起 / 展开」时回调。
	 * 不传 = 不渲染收起按钮（没有卡片体的头部本就没什么可收的）。
	 */
	onToggleCollapsed?: (collapsed: boolean) => void;
	/** 卡片体（指标胶囊 / 筛选工具条 / 搜索）。不传则不渲染 body。 */
	buildBody?: (body: HTMLElement) => void;
	/** 根附加类（迁移期沿用视图旧类名）。 */
	cls?: string;
	/** 卡片体附加类。 */
	bodyCls?: string;
}

export interface HeaderCardHandle {
	/** 根元素 `.vc-hcard`。 */
	el: HTMLElement;
	/** 标题行。 */
	head: HTMLElement;
	/** 卡片体（没有 buildBody 时为 null）。 */
	body: HTMLElement | null;
	/** 更新概要文本（保留 title）。 */
	setSummary: (text: string) => void;
	/** 直接切换收起态（不回调，纯 DOM）—— 调用方自己管持久化时用。 */
	setCollapsed: (collapsed: boolean) => void;
}

function joinCls(base: string, extra?: string): string {
	const e = (extra ?? "").trim();
	return e ? `${base} ${e}` : base;
}

/**
 * 全局 ⋯ 项（R1-c3）：由插件 activate 时注册一次，所有头部卡自动追加。
 * 组件本身不 import 任何业务 Modal，避免循环依赖；也不让 10 个视图各写一份入口。
 */
let headerGlobalMore: MoreMenuItem[] = [];
export function setHeaderGlobalMore(items: MoreMenuItem[]): void {
	headerGlobalMore = items;
}

/** 建一张视图头部卡。 */
export function buildHeaderCard(parent: HTMLElement, spec: HeaderCardSpec): HeaderCardHandle {
	const root = parent.createDiv({ cls: joinCls("vc-hcard", spec.cls) });

	const head = root.createDiv({ cls: "vc-hcard-head" });

	const lead = head.createDiv({ cls: "vc-hcard-lead" });
	for (const el of spec.lead ?? []) lead.appendChild(el);

	if (spec.icon) {
		const ico = head.createSpan({ cls: "vc-hcard-icon" });
		setIcon(ico, spec.icon);
		const svg = ico.querySelector("svg");
		if (!svg || svg.children.length === 0) ico.textContent = spec.icon;
	}

	const title = head.createSpan({ cls: "vc-hcard-title", text: spec.title });

	let summaryEl: HTMLElement | null = null;
	if (spec.summary) {
		summaryEl = head.createSpan({ cls: "vc-hcard-sum", text: spec.summary.text });
		if (spec.summary.title) summaryEl.title = spec.summary.title;
	}

	// R1-c2（2026-11-25）：摘要按头部宽度三档降位。
	// 宽 → 全文；中 → short；窄 → 整段隐藏。绝不靠 ellipsis 把中文压成竖排/几个字。
	const applySummaryTier = (w: number): void => {
		if (!summaryEl || !spec.summary) return;
		if (w < 280) {
			summaryEl.textContent = "";
			summaryEl.classList.add("vc-sum-hidden");
			return;
		}
		summaryEl.classList.remove("vc-sum-hidden");
		const short = spec.summary.short;
		summaryEl.setText(w < 420 && short ? short : spec.summary.text);
	};
	applySummaryTier(head.clientWidth || 999);
	if (typeof ResizeObserver !== "undefined") {
		const ro = new ResizeObserver((entries) => applySummaryTier(entries[0]?.contentRect.width ?? 999));
		ro.observe(head);
	}

	const acts = head.createDiv({ cls: "vc-hcard-acts" });
	for (const b of spec.buttons ?? []) acts.appendChild(buildHeaderButton(b));

	// ── 收起 / 展开 ──
	// 放在明面上（不塞进「⋯」）：它直接决定列表能看几条，藏起来等于没人发现。
	let toggleBtn: HTMLButtonElement | null = null;
	let toggleIco: HTMLElement | null = null;
	let toggleLabel: HTMLElement | null = null;
	if (spec.buildBody) {
		toggleBtn = acts.createEl("button", { cls: "vc-vh-btn vc-hcard-toggle" });
		toggleBtn.setAttribute("aria-label", "收起 / 展开头部");
		// ⚠️ 图标必须挂在一个**每次先清空**的容器里（2026-11-02 血案）。
		// Obsidian 的 `setIcon(parent, name)` 是 **appendChild**，不清旧节点 —— 在同一个按钮上
		// 反复 setIcon 就会一层层叠图标：用户连点几次收起/展开后，卡头出现 4 个折叠箭头
		// （读书日历 / 同步块 / 变动面板一起中招，因为都走这个组件）。
		// jsdom 桩的 setIcon 只写 data-icon、不插节点，所以 3075 条单测全绿也发现不了，
		// 只有真机反复点才暴露 —— 这条只能靠出图/真机验收。
		toggleIco = toggleBtn.createSpan({ cls: "vc-hcard-toggle-ico" });
		toggleLabel = toggleBtn.createSpan({ cls: "vc-hcard-toggle-label" });
		toggleBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			const next = !root.classList.contains("is-collapsed");
			applyCollapsed(next);
			spec.onToggleCollapsed?.(next);
		});
	}

	// ── ⋯ ──
	const moreItems = [...(spec.more ?? []), ...headerGlobalMore]
		.filter((it) => !!it && !!String(it.label ?? "").trim());
	if (moreItems.length) {
		const moreBtn = acts.createEl("button", { cls: "vc-vh-btn vc-vh-more" });
		const moreTitle = spec.moreTitle ?? "更多操作";
		moreBtn.title = moreTitle;
		moreBtn.setAttribute("aria-label", moreTitle);
		moreBtn.setAttribute("aria-haspopup", "menu");
		setIcon(moreBtn, "more-horizontal");
		// 卡头不绑点击，但仍拦一层：以后谁给卡头加"点击展开"也不会连带弹出菜单
		moreBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			openMoreMenu(moreItems, { evt: e as MouseEvent, anchorEl: moreBtn });
		});
	}

	let body: HTMLElement | null = null;
	if (spec.buildBody) {
		body = root.createDiv({ cls: joinCls("vc-hcard-body", spec.bodyCls) });
		spec.buildBody(body);
	}

	/**
	 * 应用收起态。**幂等**：反复调用只会换掉图标与文案，不会往 DOM 里叠东西。
	 * 各视图每次 render 都会重建卡片、并在点按钮后回调，所以这个方法一天要被调很多次。
	 */
	function applyCollapsed(collapsed: boolean): void {
		root.toggleClass("is-collapsed", collapsed);
		if (!toggleBtn) return;
		toggleBtn.setAttribute("aria-expanded", String(!collapsed));
		toggleBtn.title = collapsed ? "展开头部（指标 + 筛选）" : "收起头部，把高度让给列表";
		if (toggleIco) {
			toggleIco.empty(); // ← 先清空：setIcon 只 append 不清旧节点，不 empty 就会叠图标
			setIcon(toggleIco, collapsed ? "chevrons-down" : "chevrons-up");
		}
		toggleLabel?.setText(collapsed ? "展开" : "收起");
	}
	applyCollapsed(spec.collapsed === true);

	return {
		el: root,
		head,
		body,
		setSummary: (text: string) => {
			if (spec.summary) spec.summary.text = text;
			applySummaryTier(head.clientWidth || 999);
		},
		setCollapsed: applyCollapsed,
	};
}

/** 标题行是否处于收起态（供需要做样式微调的视图用）。 */
export function isHeaderCardCollapsed(el: HTMLElement): boolean {
	return el.classList.contains("is-collapsed");
}

export type { ViewHeaderButtonSpec };
