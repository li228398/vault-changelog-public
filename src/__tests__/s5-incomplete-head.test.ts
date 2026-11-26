/**
 * @jest-environment jsdom
 */

/**
 * S5 · 未完成笔记四条整改护栏（2026-10-29）
 *
 *  BH-24 头部优化 / BX-13 主次按钮尺寸层级 → 头部只留 1 主 + 1 统计开关 + 1 个「⋯」，
 *        其余（视图模式 / 分组管理 / 忽略规则 / 刷新 / 字数算法 / 设置）全部进菜单；
 *        所有头部按钮统一 26px 高、12px 字，不再「大实心 + 小胶囊 + 方框图标」三层混排。
 *  BX-12 6 张统计卡占两行（约 150px）→ 单行胶囊（约 30px），窄屏横向滚动不换行。
 *  BH-25 统计区仍可收起（原有契约见 sim-incomplete-cards-collapse.test.ts）。
 */

import { Menu } from "obsidian";
import { polyfillDom } from "./_sim-dom";
import { IncompleteNotesView } from "../views/incomplete-notes-view";

polyfillDom();

const EMPTY_SUMMARY = {
	total: 0, done: 0, recentDone: 0, incomplete: 0,
	excluded: 0, ignored: 0, avgProgress: 0, pendingWords: 0,
};

function mkView() {
	const cfg: any = {
		targetWords: 20000, excludeFolders: [], excludeTags: [], ignoredPaths: [],
	};
	const plugin: any = {
		settings: { incompleteNotes: cfg, incompleteGroups: [], pinnedGroups: {} },
		saveSettings: async () => undefined,
	};
	const view: any = Object.create(IncompleteNotesView.prototype);
	view.plugin = plugin;
	view.app = {};
	view.contentEl = document.createElement("div");
	view.stats = [];
	view.summary = { ...EMPTY_SUMMARY };
	view.filter = "incomplete";
	view.sort = "progress-asc";
	view.query = "";
	view.viewMode = "flat";
	view.collapsedGroups = new Set<string>();
	view.draggingPath = null;
	view.dragEndedAt = 0;
	view.useExact = false;
	view.renderDom();
	return { view };
}

/**
 * 头部按钮 = `.vc-hcard-head` 里的按钮。
 * 2026-11-01 起头部收进卡片（`ui/header-card.ts`）：卡头 = 图标 + 标题 + 概要 + 操作。
 */
function headerButtons(view: any): HTMLButtonElement[] {
	const head = view.contentEl.querySelector(".vc-hcard-head") as HTMLElement;
	return Array.from(head.querySelectorAll("button")) as HTMLButtonElement[];
}

describe("S5 · 未完成笔记头部与统计", () => {
	it("BH-24 / BX-13：头部只剩 3 颗可见按钮（主操作 + 收起 + ⋯）", () => {
		const { view } = mkView();
		const btns = headerButtons(view);
		expect(btns.length).toBe(3);
		const texts = btns.map((b) => b.textContent ?? "");
		expect(texts.some((t) => t.includes("继续最缺"))).toBe(true);
		// 2026-11-01：原来只收「统计胶囊」，现在收的是整张头部卡，文案随之变「收起 / 展开」
		expect(texts.some((t) => t.includes("收起"))).toBe(true);
		// ⋯ 是纯图标按钮，靠 aria-label 兜语义
		expect(btns.some((b) => (b.getAttribute("aria-label") ?? "").startsWith("更多"))).toBe(true);
	});

	it("BX-13：头部按钮全走统一按钮体系（.vc-vh-btn），只有主 CTA 实心", () => {
		const { view } = mkView();
		const btns = headerButtons(view);
		// 2026-11-01：尺寸由 `.vc-vh-btn` 一处定义（不再逐颗写内联 26px），
		// 关键是"不许再出现三层尺寸混排" —— 同一套类 = 同一档高度。
		for (const b of btns) {
			expect(b.classList.contains("vc-vh-btn")).toBe(true);
		}
		expect(btns.filter((b) => b.classList.contains("is-primary")).length).toBe(1);
	});

	it("BH-24：低频动作全部进「⋯」菜单（7 项，含视图模式与分组管理）", () => {
		const { view } = mkView();
		const more = headerButtons(view).find((b) =>
			(b.getAttribute("aria-label") ?? "").startsWith("更多"),
		)!;
		more.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		const items = ((Menu as any).__last?.items ?? []) as Array<{ title: string }>;
		// 桩把分组分隔线也记成一条 "---"，只数真实条目
		const titles = items.map((i) => i.title).filter((t) => t !== "---");
		expect(titles).toHaveLength(7);
		for (const t of [
			"切到分组视图",
			"＋ 新建分组",
			"管理分组（编辑 / 排序 / 删除）",
			"忽略的文件夹 / 标签…",
			"刷新",
			"精确重算字数",
			"设置…",
		]) {
			expect(titles).toContain(t);
		}
	});

	it("BX-12：6 个指标压成一行胶囊（flex + nowrap + 横向滚动）", () => {
		const { view } = mkView();
		const cards = view.contentEl.querySelector(".vc-inc-cards") as HTMLElement;
		expect(cards.querySelectorAll(".vc-inc-card").length).toBe(6);
		expect(cards.style.getPropertyValue("display")).toBe("flex");
		expect(cards.style.getPropertyValue("overflow-x")).toBe("auto");
		// 每个胶囊自身不换行、不参与压缩（否则会被挤成两个字宽）
		for (const chip of Array.from(cards.querySelectorAll(".vc-inc-card")) as HTMLElement[]) {
			expect(chip.style.getPropertyValue("white-space")).toBe("nowrap");
			expect(chip.style.getPropertyValue("flex")).toBe("0 0 auto");
		}
	});

	it("BX-12：标签用短名（一行才放得下 6 个），完整说明仍在 title", () => {
		const { view } = mkView();
		const cards = view.contentEl.querySelector(".vc-inc-cards") as HTMLElement;
		const labels = Array.from(cards.querySelectorAll(".vc-inc-card")).map(
			(c) => (c.textContent ?? "").replace(/^\d+%?/, "").trim(),
		);
		expect(labels).toEqual(["总", "近30达标", "未达标", "进度", "待补", "排除"]);
		const first = cards.querySelector(".vc-inc-card") as HTMLElement;
		expect(first.title.length).toBeGreaterThan(6);
	});
});
