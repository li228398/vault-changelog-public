/**
 * 视图切换器「☰ 视图」（2026-11-17 建，2026-11-19 第五轮）
 *
 * 血案链：
 *  ① 注入 `.view-header .view-actions` → 平台把侧栏 view-header 写死 display:none，0×0。
 *  ② 改挂 `.view-content` 之前的自建导航条，但仍按 `meta.side === 当前所在侧` 过滤 → 主区/另一侧没入口。
 *  ③ 去掉位置过滤，仍看不到 → 诊断命令显示 `iterateAllLeaves` 只数到 3 个 leaf、本插件 0 个，
 *     说明 workspace 枚举在这个场景不可靠（浮窗/延迟实例化/多窗口）。
 *  ④ 现增加**直接扫 DOM** 的兜底：按 `.workspace-leaf-content[data-type]` 匹配本插件视图，
 *     2 秒轮询一次，不依赖 workspace leaf 枚举。两条路径共用同一套导航条与按钮。
 */
import { setIcon } from "obsidian";
import { VIEW_CATALOG, type ViewSide } from "../views/catalog";
import { openMoreMenu } from "./more-menu";
import { FunctionMenuModal } from "./function-menu-modal";

const BTN_CLASS = "vc-side-switcher";
const MARK = "data-vc-side-switcher";
const STRIP_CLASS = "vc-switch-strip";
const STRIP_MARK = "data-vc-switch-strip";
const HOST_CLASS = "vc-has-switch-strip";
const SIDE_LABEL: Record<ViewSide, string> = { left: "左侧栏", right: "右侧栏", main: "主区" };

function viewTypeOf(leaf: any): string {
	try {
		return String(leaf?.view?.getViewType?.() ?? leaf?.getViewState?.()?.type ?? "");
	} catch {
		return "";
	}
}

function findContentEl(leaf: any): HTMLElement | null {
	const pick = (el: any): HTMLElement | null => {
		if (!el || typeof el.querySelector !== "function") return null;
		if (el.classList?.contains?.("view-content")) return el as HTMLElement;
		return (el.querySelector(".view-content") as HTMLElement | null) ?? null;
	};
	return pick(leaf?.view?.containerEl) ?? pick(leaf?.containerEl);
}

/** 导航条挂在 `.workspace-leaf-content` 里、`.view-content` 之前；不放进 view-content（会被 contentEl.empty() 清掉）。 */
function stripOf(contentEl: HTMLElement): HTMLElement | null {
	const leafContent = contentEl.parentElement;
	if (!leafContent) return null;
	let strip = leafContent.querySelector(`[${STRIP_MARK}]`) as HTMLElement | null;
	if (!strip) {
		strip = document.createElement("div");
		strip.className = STRIP_CLASS;
		strip.setAttribute(STRIP_MARK, "1");
		leafContent.insertBefore(strip, contentEl);
	}
	return strip;
}

/**
 * 视图自己的头部操作区：能塞进去就塞这里（跟「展开 / ⋯」同一行，不多占一行）。
 * 顺序很重要：先找专门的动作容器，最后才退到整个 `.vc-card-head`。
 */
function headerActionsOf(content: HTMLElement): HTMLElement | null {
	const selectors = [
		".vc-hcard-acts",
		".vc-card-actions",
		".vc-card-acts",
		".vc-vh-acts",
		".vc-vh-actions",
		".vc-wcc-actions",
		".vc-card-head",
	];
	for (const sel of selectors) {
		const el = content.querySelector(sel) as HTMLElement | null;
		if (el) return el;
	}
	return null;
}

/**
 * Obsidian 原生视图头部操作区（仅在**可见**时才用）。
 * 血案①：侧栏 `.view-header` 被平台写死 display:none，0×0 —— 那里注入等于没注入；
 * 主区的 view-header 是可见的，放这里就不会再单独占一行自建导航条（2026-11-23）。
 */
function nativeHeaderActionsOf(leafContent: HTMLElement): HTMLElement | null {
	const header = leafContent.querySelector<HTMLElement>(":scope > .view-header");
	if (!header) return null;
	try {
		// 侧栏平台 CSS 写死 display:none；主区是可见的。不用 getClientRects()：
		// jsdom 里恒为 0，会把主区分支也误判掉。
		if (getComputedStyle(header).display === "none") return null;
	} catch {
		return null;
	}
	return header.querySelector<HTMLElement>(".view-actions");
}

/** 统一注入：优先塞进视图头部操作区；没有头部卡才退到自建导航条。 */
function injectInto(plugin: any, type: string, content: HTMLElement, leafContent: HTMLElement): boolean {
	// R1 剩余（2026-11-25）：下滑收起头部卡、上滑回来。挂在 leaf 的捕获阶段，
	// 一次覆盖视图内部多个滚动体（视图自己的 `.view-content` / 列表容器），不必逐个绑定。
	if (!(leafContent as any).__vcHeadScrollBound) {
		(leafContent as any).__vcHeadScrollBound = true;
		let lastY = 0;
		leafContent.addEventListener(
			"scroll",
			(evt) => {
				const scroller = evt.target as HTMLElement | null;
				if (!scroller || scroller === leafContent) return;
				const card = leafContent.querySelector<HTMLElement>(".vc-nav-card")
					?? leafContent.querySelector<HTMLElement>(".vc-hcard");
				if (!card) return;
				const y = scroller.scrollTop ?? 0;
				if (y > 30 && y > lastY + 2) {
					card.style.setProperty("--vc-head-h", `${card.offsetHeight}px`);
					card.classList.add("is-head-away");
				} else if (y < lastY - 2) {
					card.classList.remove("is-head-away");
				}
				lastY = y;
			},
			true,
		);
	}

	// R3-b：侧栏公共导航卡——左 ☰ 切视图 / 中视图名 / 右 ⋯ 模态入口。
	// 所有侧栏视图共用这一张（由注入器统一建），不再往各视图内容头卡塞 ☰。
	// 保留 vc-switch-strip class 兼容诊断/旧契约；主区有原生 header 时仍走旧路径。
	const useNavCard = plugin.settings?.useNavCard !== false && !nativeHeaderActionsOf(leafContent);
	if (useNavCard) {
		if (leafContent.querySelector(".vc-nav-card")) return false;
		const nav = document.createElement("div");
		nav.className = "vc-switch-strip vc-nav-card";
		const btn = createSideSwitcherButton(plugin, type);
		const label = document.createElement("span");
		label.className = "vc-nav-title";
		// 2026-11-25 真机反馈：视图名会在内容头卡再出现一次，导航卡中间留空即可。
		label.textContent = "";
		const more = document.createElement("button");
		more.className = "vc-vh-btn vc-vh-more vc-nav-more";
		more.type = "button";
		more.title = "更多：模态页面 / 设置";
		more.textContent = "⋯";
		more.addEventListener("click", () => new FunctionMenuModal(plugin, "模态页面").open());
		nav.append(btn, label, more);
		// 必须插在 .view-content 之前：视图渲染会清空 contentEl，插里面会被一起清掉。
		leafContent.insertBefore(nav, content);
		return true;
	}

	// ⚠️ 2026-11-19 血案：早期轮询可能在头部卡还没渲染时退到 .vc-card-head，
	// 之后头部卡出现又注入第二颗 → 一颗在头部、一颗变成正文标题旁的紫色实心圆。
	// R3-b 强行统一：不再认领视图内的标题槽，同一视图永远只留注入器这一颗。
	const existing = Array.from(leafContent.querySelectorAll<HTMLElement>(`[${MARK}]`));
	let only = existing[0] ?? null;
	for (const b of existing) if (b !== only) b.remove();

	const headerActions = headerActionsOf(content);
	const cleanup = () => {
		leafContent.querySelector(`[${STRIP_MARK}]`)?.remove();
		leafContent.classList.remove(HOST_CLASS);
		headerActions?.classList.remove("vc-acts-has-switcher");
	};

	// 2026-11-23：主区优先用 Obsidian 原生 view-header 的 actions（可见时），
	// 不再单独占一行自建导航条。侧栏 view-header 被平台隐藏 → 这里自动跳过。
	const nativeActions = nativeHeaderActionsOf(leafContent);
	if (nativeActions) {
		cleanup();
		if (only && nativeActions.contains(only)) return false;
		only?.remove();
		nativeActions.appendChild(createSideSwitcherButton(plugin, type));
		return true;
	}

	// 2026-11-21：优先挂到头部卡**最左侧**（图标之前），不再挤进右侧操作区。
	// 之前塞在 .vc-hcard-acts 里有两个连带毛病：
	//  ① .vc-hcard{overflow:hidden} 会把最外侧那颗裁掉一半（截图里 ☰ 只剩半个圆）；
	//  ② 为给 ☰ 让位加了 vc-acts-has-switcher，把「全部 / 孤儿」这类**纯文字**按钮的 label
	//     也一起隐藏了 —— 它们本来就没有图标，于是只剩两个空胶囊（用户报「被挤扁」）。
	// 放到标题左边既不会被裁，也不再挤压任何操作按钮。
	const headerCard = content.querySelector(".vc-hcard-head") as HTMLElement | null;
	if (headerCard) {
		leafContent.querySelector(`[${STRIP_MARK}]`)?.remove();
		leafContent.classList.remove(HOST_CLASS);
		headerActions?.classList.remove("vc-acts-has-switcher");
		if (only && headerCard.contains(only)) return false;
		only?.remove();
		// R1-c2（2026-11-25）：☰ 进标题左侧 lead 槽，不再挤进右侧操作区；
		// 老视图还没生成 lead 槽时退回原位置，保证零回归。
		const lead = headerCard.querySelector<HTMLElement>(".vc-hcard-lead") ?? headerCard;
		lead.insertBefore(createSideSwitcherButton(plugin, type), lead.firstChild);
		return true;
	}

	if (headerActions) {
		leafContent.querySelector(`[${STRIP_MARK}]`)?.remove();
		leafContent.classList.remove(HOST_CLASS);
		// 2026-11-21：不再加 vc-acts-has-switcher。那条「隐藏其它按钮文字」的规则会把
		// 「全部 / 孤儿」这类没有图标的纯文字按钮清空成空胶囊；宁可让它换行也不清空文字。
		if (only && headerActions.contains(only)) return false;
		only?.remove();
		headerActions.insertBefore(createSideSwitcherButton(plugin, type), headerActions.firstChild);
		return true;
	}
	leafContent.classList.add(HOST_CLASS);
	const host = stripOf(content);
	if (!host) return false;
	if (only && host.contains(only)) return false;
	only?.remove();
	host.appendChild(createSideSwitcherButton(plugin, type));
	return true;
}

/** 造一颗 ☰ 按钮：公共导航卡与旧注入路径共用。 */
export function createSideSwitcherButton(plugin: any, type: string): HTMLButtonElement {
	const btn = document.createElement("button");
	btn.type = "button";
	btn.className = `${BTN_CLASS} clickable-icon`;
	btn.setAttribute(MARK, "1");
	// 2026-11-19：纯 ☰ 图标（用户要求省空间）；说明移入 title / aria-label。
	btn.setAttribute("aria-label", "切换全部视图");
	btn.setAttribute("aria-haspopup", "menu");
	btn.title = `切换全部视图（${VIEW_CATALOG.length} 个：主区 / 左 / 右）`;
	const ico = document.createElement("span");
	ico.className = "vc-side-switcher-ico";
	setIcon(ico, "menu");
	// 2026-11-23：个别视图里 setIcon 静默失败 → 只剩一个黑色空圆按钮。
	// 图标是固定三段横线，直接内联一份兜底，保证按钮永远看得出是「切换视图」。
	const svg = ico.querySelector("svg");
	if (!svg || svg.children.length === 0) {
		ico.innerHTML =
			'<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="7" x2="20" y2="7"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="17" x2="20" y2="17"/></svg>';
	}
	btn.append(ico);
	btn.addEventListener("click", (evt) => {
		evt.preventDefault();
		evt.stopPropagation();
		openMoreMenu(buildSideSwitcherItems(plugin, type), { evt });
	});
	return btn;
}

/** 菜单列全部视图按位置分组，勾当前；位置只做标签，不用来过滤。 */
export function buildSideSwitcherItems(plugin: any, currentType: string) {
	const items = VIEW_CATALOG.map((v) => ({
		label: v.name,
		icon: v.icon,
		checked: v.type === currentType,
		group: SIDE_LABEL[v.side],
		onClick: () => {
			// 261202 V-09：卡片工作台从 ☰ 切换器打开时落左侧栏（主区形态仍走命令面板入口）。
			const target = v.switcherSide ?? v.side;
			void plugin.activateView(v.type, target === "main" ? undefined : target);
		},
	}));
	items.push({
		label: "全部视图（功能菜单）",
		icon: "layout-grid",
		checked: false,
		group: "更多",
		onClick: () => new FunctionMenuModal(plugin).open(),
	});
	return items;
}

/** 路径 A：按 workspace leaf 注入。 */
export function injectSidebarSwitchers(plugin: any): number {
	const ws = plugin?.app?.workspace;
	if (!ws) return 0;
	const leaves: any[] = [];
	if (typeof ws.iterateAllLeaves === "function") ws.iterateAllLeaves((l: any) => leaves.push(l));
	let added = 0;
	for (const leaf of leaves) {
		const type = viewTypeOf(leaf);
		if (!VIEW_CATALOG.some((v) => v.type === type)) continue;
		const content = findContentEl(leaf);
		const leafContent = content?.parentElement ?? null;
		if (!content || !leafContent) continue;
		if (injectInto(plugin, type, content, leafContent)) added++;
	}
	return added;
}

/**
 * 路径 B（兜底）：直接扫真实 DOM。
 * `data-type` 是 Obsidian 写在 `.workspace-leaf-content` 上的视图类型，
 * 不依赖 workspace 枚举，浮窗 / 多窗口 / 延迟实例化都能覆盖。
 */
export function injectFromDom(plugin: any): number {
	const docs: Document[] = [document];
	const wins = (plugin?.app?.workspace as any)?.windows;
	if (Array.isArray(wins)) {
		for (const w of wins) if (w?.document && w.document !== document) docs.push(w.document as Document);
	}
	let added = 0;
	for (const doc of docs) {
		for (const leafContent of Array.from(doc.querySelectorAll<HTMLElement>(".workspace-leaf-content"))) {
			// 视图工厂打的自有属性最可靠：官方 data-type 在延迟实例化视图上是 undefined。
			const type = leafContent.getAttribute("data-vc-view-type") ?? leafContent.getAttribute("data-type") ?? "";
			if (!VIEW_CATALOG.some((v) => v.type === type)) continue;
			const content = leafContent.querySelector(".view-content") as HTMLElement | null;
			if (!content) continue;
			if (injectInto(plugin, type, content, leafContent)) added++;
		}
	}
	return added;
}

/** 诊断文本：命令面板可唤起，直接区分"JS 没加载 / 视图没识别 / 注入失败"。 */
export function diagnoseSwitcher(plugin: any): string {
	const ws = plugin?.app?.workspace;
	const leaves: any[] = [];
	if (typeof ws?.iterateAllLeaves === "function") ws.iterateAllLeaves((l: any) => leaves.push(l));
	const known = leaves.filter((l) => VIEW_CATALOG.some((v) => v.type === viewTypeOf(l)));
	const withButton = known.filter((l) => {
		const c = findContentEl(l);
		return !!c?.parentElement?.querySelector(`[${STRIP_MARK}] [${MARK}]`);
	});
	const domLeaves = Array.from(document.querySelectorAll<HTMLElement>(".workspace-leaf-content"));
	const owned = Array.from(document.querySelectorAll<HTMLElement>(".vc-owned-view"));
	const ownedWithButton = owned.filter((el) => el.querySelector(`[${MARK}]`));
	const dataTypeDefined = domLeaves.filter((el) => el.getAttribute("data-type")).length;
	const btn = document.querySelector<HTMLElement>(`${owned.length ? ".vc-owned-view " : ""}[${MARK}]`);
	const rect = btn?.getBoundingClientRect();
	const btnInfo = btn
		? `按钮父级=${String(btn.parentElement?.className ?? "?").slice(0, 60)} 尺寸=${rect?.width.toFixed(0)}x${rect?.height.toFixed(0)} top=${rect?.top.toFixed(0)} display=${getComputedStyle(btn).display}`
		: "按钮节点=无";
	return `视图切换诊断 v${plugin.manifest?.version ?? "?"}\nworkspace leaf=${leaves.length} 本插件=${known.length} 有按钮=${withButton.length}\nDOM leaf=${domLeaves.length} 官方data-type有值=${dataTypeDefined}\n自有标记=${owned.length} 有按钮=${ownedWithButton.length} 独立导航条=${document.querySelectorAll(`.${STRIP_CLASS}`).length}\n自有类型=${owned.map((el) => el.getAttribute("data-vc-view-type") ?? "?").join(",")}\n${btnInfo}`;
}

/** 空闲降频：连续多少轮没新增后再降频。 */
const POLL_HOT_TICKS = 15;
/** 降频后每几轮真跑一次（2s × 4 = 8s）。 */
const POLL_COLD_EVERY = 4;

/**
 * E-2c（2026-12-06）：兜底轮询的节流器。
 *
 * ② 原来的问题：`setInterval(run, 2000)` 无条件跑两条注入路径——`iterateAllLeaves()` 全量枚举
 *    + 一次 `querySelectorAll(".workspace-leaf-content")` 全 DOM 扫描，窗口在后台（最小化、
 *    切走）也照跑，纯烧 CPU/电。
 *
 * 现在两条闸：① `document.hidden` 时整轮跳过（后台不工作，切回来由 visibilitychange 补一次）；
 * ② 空闲降频：连续 15 轮（约 30s）都没有新增注入，就降成每 4 轮跑一次（8s）。
 *
 * **兜底语义不变**：真正保证"及时"的是 layout-change / active-leaf-change 的 120ms 防抖调用，
 * 事件路径始终是热的；这里只是④那条"不依赖 leaf 枚举"的保险，最坏情况晚 8s，且仍然成立。
 */
export function createSwitcherPoller(plugin: any): { tick: () => number; run: (force?: boolean) => number; idle: () => number } {
	let idleTicks = 0;
	let skipped = 0;
	const run = (force = false): number => {
		if (!force && typeof document !== "undefined" && document.hidden) return 0;
		const added = injectSidebarSwitchers(plugin) + injectFromDom(plugin);
		skipped = 0;
		idleTicks = added > 0 || force ? 0 : idleTicks + 1;
		return added;
	};
	const tick = (): number => {
		if (typeof document !== "undefined" && document.hidden) return 0;
		if (idleTicks >= POLL_HOT_TICKS) {
			skipped += 1;
			if (skipped % POLL_COLD_EVERY !== 0) return 0;
		}
		return run();
	};
	return { tick, run, idle: () => idleTicks };
}

/** 在 onload 里调用：布局事件防抖 + 2 秒双路径兜底轮询（带 E-2c 节流）。 */
export function registerSidebarViewSwitcher(plugin: any): void {
	let timer: number | undefined;
	const poller = createSwitcherPoller(plugin);
	const schedule = () => {
		if (timer !== undefined) window.clearTimeout(timer);
		timer = window.setTimeout(() => {
			timer = undefined;
			poller.run(true);
		}, 120);
	};
	// 从后台切回前台：隐藏期间布局可能已经变过，事件未必补发，这里强制补一轮。
	const onVisibility = () => {
		if (typeof document !== "undefined" && !document.hidden) poller.run(true);
	};
	plugin.registerEvent(plugin.app.workspace.on("layout-change", schedule));
	plugin.registerEvent(plugin.app.workspace.on("active-leaf-change", schedule));
	plugin.app.workspace.onLayoutReady(schedule);
	document.addEventListener("visibilitychange", onVisibility);
	plugin.registerInterval(window.setInterval(() => poller.tick(), 2000));
	plugin.register(() => {
		if (timer !== undefined) window.clearTimeout(timer);
		document.removeEventListener("visibilitychange", onVisibility);
	});
}
