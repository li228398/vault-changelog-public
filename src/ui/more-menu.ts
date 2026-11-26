// 统一「更多菜单」（2026-10-28 · 验收 S0-G3；对应条目 BX-14 / BX-19 / BH-06 / BH-13 / BH-16 / BH-47 / BH-48）
//
// 为什么要抽：用户在同一次人工验收里说了 8 遍「按钮太多要收敛」「胶囊按钮随意堆叠」
// 「卡片上的方框按钮去掉」。可是全仓 `new Menu()` 散在 11 个文件里共 30+ 处，
// 每处各自拼 addItem / addSeparator / showAtMouseEvent —— 于是"收敛"只能逐个视图重复做，
// 而且做法各不相同（有的带图标、有的灰掉不写原因、有的位置算错跑到屏外）。
//
// 这个模块只做两件事，**不接管任何视图**（接入放在 S3–S7 各批，一次改 20 个视图必炸）：
//   1. `openMoreMenu(items, opts)`：按声明式条目建菜单，自动分组 / 灰项带原因 / 危险项标红。
//   2. `buildMoreButton(parent, items)`：一颗统一的 `⋯` 按钮，点击即开菜单（含键盘可达）。
//
// 约定（写进 S0 的地基规范）：
//   - 卡片 / 行内**最多留 1 个高频操作**，其余全进这里；
//   - 灰掉的项必须给 `reason`，否则用户不知道为什么不给点；
//   - 危险项（删除 / 清算）放最后一组，并用 `danger: true`。

import { Menu, setIcon } from "obsidian";

/** 菜单里的一条动作。 */
export interface MoreMenuItem {
	/** 显示文案（不含"更多"之类前缀）。 */
	label: string;
	/** Lucide 图标名，如 "trash" / "external-link"。 */
	icon?: string;
	/** 点击执行；不传则视为纯展示项（会被灰掉）。 */
	onClick?: () => void | Promise<void>;
	/** 手动置灰（如多选 >1 条时不允许的单项操作）。 */
	disabled?: boolean;
	/** 置灰原因：会拼在标题后（"删除（仅单选时可用）"）。灰项没原因 = 用户猜谜。 */
	reason?: string;
	/** 危险动作：标红（走 --vc-clay），放最后一组。 */
	danger?: boolean;
	/** 复选框态（用于"筛选 / 显示"类开关项）。 */
	checked?: boolean;
	/** 分组名：相邻两项 group 不同时自动插分隔线。 */
	group?: string;
}

export interface MoreMenuOptions {
	/** 触发事件：有 clientX/Y 时按鼠标 / 触点位置弹出（右键、长按都走这条）。 */
	evt?: MouseEvent | PointerEvent | TouchEvent | null;
	/** 无 evt 时的锚点元素：菜单弹在它左下（键盘触发、点击"⋯"都用这条）。 */
	anchorEl?: HTMLElement | null;
}

/** 有效条目：label 非空。 */
function usable(items: MoreMenuItem[]): MoreMenuItem[] {
	return items.filter((it) => !!it && !!String(it.label ?? "").trim());
}

/**
 * 建并弹出菜单。返回 Menu 实例便于测试与调用方补条目。
 *
 * ⚠️ 位置优先用 evt（`showAtMouseEvent`），没有 evt 才退回 anchorEl 的矩形。
 * 传裸 `{x,y}` 的写法在移动端会跑到屏外（本仓已有两处踩过），这里统一收口。
 */
export function openMoreMenu(items: MoreMenuItem[], opts: MoreMenuOptions = {}): Menu {
	const menu = new Menu();
	let lastGroup: string | undefined;
	for (const it of usable(items)) {
		if (lastGroup !== undefined && (it.group ?? "") !== lastGroup) menu.addSeparator();
		lastGroup = it.group ?? "";
		const disabled = it.disabled === true || typeof it.onClick !== "function";
		menu.addItem((mi) => {
			mi.setTitle(it.reason ? `${it.label}（${it.reason}）` : it.label);
			if (it.icon) mi.setIcon(it.icon);
			if (it.checked !== undefined) mi.setChecked(it.checked);
			mi.setDisabled(disabled);
			if (it.danger) {
				// setWarning 是 Obsidian 1.5+ 的 API；桩环境没有，用可选调用兜底
				(mi as { setWarning?: (v: boolean) => void }).setWarning?.(true);
			}
			if (!disabled) {
				mi.onClick(() => {
					void it.onClick?.();
				});
			}
			return mi;
		});
	}

	const evt = opts.evt ?? null;
	const hasPoint =
		!!evt &&
		typeof (evt as MouseEvent).clientX === "number" &&
		typeof (evt as MouseEvent).clientY === "number" &&
		((evt as MouseEvent).clientX !== 0 || (evt as MouseEvent).clientY !== 0);

	// 延后一 tick 再弹：同 tick 同步 show 会被「触发菜单的那一次点击」立刻关掉
	// （本仓已踩 3 次：同步块下拉 / 书架排序 / 文件历史视图切换）。
	// 菜单实例与条目仍是同步建好的（测试可直接断言 items），只有「弹出」这一步延后。
	const show = (): void => {
		// 这一拍内视图可能已被重建/关闭（锚点按钮脱离 DOM）→ 别把菜单弹在已经不存在的界面上
		if (opts.anchorEl && !opts.anchorEl.isConnected) return;
		if (hasPoint) {
			menu.showAtMouseEvent(evt as MouseEvent);
		} else if (opts.anchorEl) {
			const r = opts.anchorEl.getBoundingClientRect();
			menu.showAtPosition({ x: r.left, y: r.bottom + 2 });
		} else {
			menu.showAtPosition({ x: 0, y: 0 });
		}
	};
	window.setTimeout(show, 0);
	return menu;
}

export interface MoreButtonOptions extends MoreMenuOptions {
	/** 无障碍标签，默认「更多操作」。触摸端只有图标，读屏靠它。 */
	ariaLabel?: string;
}

/**
 * 建一颗统一 `⋯` 按钮并挂到 parent 上。
 *
 * - 点击时 `stopPropagation()`：卡片整卡点击常绑着"打开笔记"，不拦会连带触发；
 * - 键盘 Enter / Space 也能开（走 anchorEl 定位），避免只有鼠标可用；
 * - 视觉走 `.vc-btn.is-ghost.is-icon`（无框 + 正方形，见 styles.css 按钮三档）。
 */
export function buildMoreButton(
	parent: HTMLElement,
	items: MoreMenuItem[] | (() => MoreMenuItem[]),
	opts: MoreButtonOptions = {},
): HTMLElement {
	const el = document.createElement("span");
	el.className = "vc-btn is-ghost is-icon";
	el.setAttribute("role", "button");
	el.setAttribute("tabindex", "0");
	el.setAttribute("aria-label", opts.ariaLabel ?? "更多操作");
	el.setAttribute("aria-haspopup", "menu");
	setIcon(el, "more-horizontal");

	const resolve = () => (typeof items === "function" ? items() : items);
	const open = (evt: MouseEvent | null) => {
		const list = resolve().filter((it) => !!it);
		if (list.length === 0) return;
		openMoreMenu(list, { evt, anchorEl: el });
	};

	el.addEventListener("click", (e) => {
		e.stopPropagation();
		e.preventDefault();
		open(e);
	});
	el.addEventListener("keydown", (e) => {
		if (e.key !== "Enter" && e.key !== " ") return;
		e.preventDefault();
		e.stopPropagation();
		open(null);
	});
	parent.appendChild(el);
	return el;
}
