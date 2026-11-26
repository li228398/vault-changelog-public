// 搜索结果 → 打开笔记 → 「回到搜索」回程入口（2026-10-31）
// ------------------------------------------------------------------
// 痛点：从高级搜索点开一篇笔记后，搜索标签页其实还在，但
//   · 桌面：要在一排标签里重新找出那个搜索标签；
//   · 移动端：标签栏收起后基本没有"回得去"的显式入口。
// 于是「看一眼原文 → 继续看下一条」这个循环每次都要手动找路。
//
// 为什么是**浮动胶囊**而不是「文档内顶部横幅」：
//   · 插件里没有文档内横幅组件（grep 过 doc-banner / banner 均无）；
//   · 正文容器在阅读模式（preview）与编辑模式（CM6 scroller）是两套 DOM，
//     往正文里插条子会被重渲染吞掉（fragment-badge 的教训：装饰必须在 CM6 层里）；
//   · body 级固定定位一份实现同时覆盖两种模式、桌面与移动端，且**不占正文**。
//
// 三条硬约束：
//   ① 只在「打开的那篇笔记是当前活动文档」时显示 —— 切到别的笔记立刻隐藏，不当噪音；
//   ② 用户可以 ✕ 关掉，关掉后**同一篇**不再弹（换一篇打开/重新搜索才复位）；
//   ③ 搜索视图关掉后胶囊自动失效，绝不留下点了没反应的按钮（见 leafAlive）。

import { MarkdownView, Notice, WorkspaceLeaf, setIcon } from "obsidian";
import type VaultChangelog from "../main";

export interface SearchReturnState {
	/** 回程目标：搜索结果视图所在的 leaf。 */
	searchLeaf: WorkspaceLeaf;
	/** 该视图的 viewType（用于判断搜索结果标签页是否还开着，避免循环 import）。 */
	viewType: string;
	/** 从哪篇笔记打开的（只有它是当前活动文档时才显示胶囊）。 */
	path: string;
	/** 当时的检索条件（展示用，过长由 CSS 截断）。 */
	query: string;
	/** 当时的结果条数（0 = 不显示计数）。 */
	hits: number;
}

const CLS = "vc-search-return";

let el: HTMLElement | null = null;
let labelEl: HTMLElement | null = null;
let countEl: HTMLElement | null = null;
let state: SearchReturnState | null = null;
/** 用户手动 ✕ 掉的那篇笔记；同一篇不再弹，换一篇即复位。 */
let dismissedPath: string | null = null;

/** 记下「从哪次搜索、打开哪篇笔记」，并按当前活动文档刷新显隐。 */
export function showSearchReturn(plugin: VaultChangelog, next: SearchReturnState): void {
	// 换了一篇笔记 → 清掉上一篇的"手动关闭"记忆（每篇各关各的）
	if (state && state.path !== next.path) dismissedPath = null;
	if (dismissedPath === next.path) return;
	state = next;
	if (!el) el = build(plugin);
	renderLabel();
	refreshSearchReturn(plugin);
}

/** 按「当前活动文档是否就是打开的那篇」决定显示/隐藏（active-leaf-change 调它）。 */
export function refreshSearchReturn(plugin: VaultChangelog): void {
	if (!el || !state) return;
	const on = isTargetActive(plugin) && leafAlive(plugin, state);
	el.classList.toggle("is-on", on);
}

/** 移除胶囊并清空状态（回到搜索、搜索视图关闭、视图卸载时调）。 */
export function hideSearchReturn(): void {
	if (el) el.remove();
	el = null;
	labelEl = null;
	countEl = null;
	state = null;
}

/** 用户点 ✕：移除 + 记住这一篇不再提示（本次会话内）。 */
export function dismissSearchReturn(): void {
	if (state) dismissedPath = state.path;
	hideSearchReturn();
}

/** 仅供测试：当前胶囊是否在屏上（可见态）。 */
export function isSearchReturnOn(): boolean {
	return !!el && el.classList.contains("is-on");
}

/** 仅供测试：清空全部模块级状态（含"手动关闭过哪篇"的记忆）。 */
export function resetSearchReturnForTest(): void {
	hideSearchReturn();
	dismissedPath = null;
}

// ─────────────────────────── 内部 ───────────────────────────

function build(plugin: VaultChangelog): HTMLElement {
	const box = document.body.createDiv({ cls: CLS });
	box.setAttribute("role", "status");
	box.setAttribute("aria-live", "polite");

	const go = box.createEl("button", { cls: `${CLS}-go` });
	go.setAttribute("type", "button");
	go.setAttribute("aria-label", "回到高级搜索结果");
	go.title = "回到刚才的高级搜索结果（结果与滚动位置都还在）";
	// setIcon 只放图标；文字标签随后追加，按钮仍然有可读文本（不是纯图标按钮）
	setIcon(go, "arrow-left");
	labelEl = go.createSpan({ cls: `${CLS}-label` });
	countEl = go.createSpan({ cls: `${CLS}-count` });
	go.addEventListener("click", (ev: MouseEvent) => {
		ev.preventDefault();
		ev.stopPropagation();
		void returnToSearch(plugin);
	});

	const close = box.createEl("button", { cls: `${CLS}-close`, text: "✕" });
	close.setAttribute("type", "button");
	close.setAttribute("aria-label", "关闭「回到搜索」提示");
	close.title = "关闭（这篇笔记本次不再提示）";
	close.addEventListener("click", (ev: MouseEvent) => {
		ev.preventDefault();
		ev.stopPropagation();
		dismissSearchReturn();
	});

	return box;
}

function renderLabel(): void {
	if (!state || !labelEl || !countEl) return;
	const q = state.query.trim();
	// 检索条件为空但靠筛选出结果时，退回一句通用文案（不要出现「」空引号）
	labelEl.setText(q ? `回到搜索「${q}」` : "回到搜索结果");
	countEl.setText(state.hits > 0 ? `${state.hits} 条` : "");
}

async function returnToSearch(plugin: VaultChangelog): Promise<void> {
	const s = state;
	if (!s) return;
	hideSearchReturn();
	try {
		// 后台标签页可能被内核延迟加载：先唤醒，否则 setActiveLeaf 后视图是空的
		const lazy = s.searchLeaf as unknown as { loadIfDeferred?: () => Promise<void> };
		await lazy.loadIfDeferred?.();
		await plugin.app.workspace.revealLeaf(s.searchLeaf);
		plugin.app.workspace.setActiveLeaf(s.searchLeaf, { focus: true });
		// 被卸载重建过的搜索结果会丢掉列表 → 让视图按原条件补跑一次
		const v = s.searchLeaf.view as unknown as { ensureResults?: () => void };
		v?.ensureResults?.();
	} catch (e) {
		new Notice(`回到搜索结果失败：${e instanceof Error ? e.message : String(e)}`);
	}
}

/** 打开的那篇笔记此刻是不是活动文档（阅读 / 编辑模式都算）。 */
function isTargetActive(plugin: VaultChangelog): boolean {
	if (!state) return false;
	try {
		const active = plugin.app.workspace.getActiveViewOfType(MarkdownView);
		return !!active && active.file?.path === state.path;
	} catch {
		// 精简的 workspace 桩没有 getActiveViewOfType：当作"不显示"，绝不因此抛错
		return false;
	}
}

/** 搜索结果的标签页是否还开着（关掉后胶囊就不该再出现）。 */
function leafAlive(plugin: VaultChangelog, s: SearchReturnState): boolean {
	try {
		return plugin.app.workspace.getLeavesOfType(s.viewType).includes(s.searchLeaf);
	} catch {
		return false;
	}
}
