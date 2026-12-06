// 纯图标按钮（2026-12-02 任务③：全局展开 / 折叠 / 定位统一成图标）。
//
// 背景：用户「之前设计的那种带文字的展开和收起按钮太占空间了」—— 侧栏 360px 里
// 「全部展开」「全部折叠」两颗文字钮要吃掉约 150px，把「共 N 条」挤没了。
// 统一换成 26px 方形图标钮（手机 34px，见 styles.css 的 .vc-icon-btn）。
//
// 铁律：纯图标按钮**必须**同时给 aria-label 与 title —— 手机没有 hover，
// 一个没有说明的 ⌃⌄ 用户无从判断它干什么（阅读/巡检反复踩过）。

import { setIcon } from "obsidian";

/**
 * 在 parent 里建一颗纯图标按钮。
 * @param cls 额外类名（各视图保留自己的钩子类，便于 CSS 微调与测试定位）
 */
export function iconBtn(
	parent: HTMLElement,
	icon: string,
	tip: string,
	cls: string,
	run: (ev: MouseEvent) => void,
): HTMLButtonElement {
	const b = parent.createEl("button", { cls: `vc-icon-btn ${cls}`.trim() });
	b.type = "button";
	setIcon(b, icon);
	b.setAttribute("aria-label", tip);
	b.title = tip;
	b.addEventListener("click", (ev) => {
		ev.stopPropagation();
		ev.preventDefault();
		run(ev);
	});
	return b;
}

/** 全局「展开全部」图标：双箭头向外（与用户参考图的第一个图标一致）。 */
export const ICON_EXPAND_ALL = "chevrons-up-down";
/** 全局「折叠全部」图标：双箭头向内。 */
export const ICON_COLLAPSE_ALL = "chevrons-down-up";
/** 「聚焦 / 定位到当前」图标：靶心。 */
export const ICON_FOCUS = "target";
