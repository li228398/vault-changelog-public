/**
 * @jest-environment jsdom
 */

/**
 * 看板「仓库笔记分析」分布卡 · 渲染契约
 * ------------------------------------------------------------------
 * 血案：`.vc-rs-*` / `.vc-rate-*` / `.vc-prog-*` 三组分布卡此前没有任何 CSS，
 * 卡片塌成「数字 / 标签各自一行的竖排纯文本」。这里锁住结构契约：
 *   - 有网格容器（.vc-prog-cards / .vc-rate-cards）与卡片（.vc-*-card）
 *   - 阅读进度三档带语义类 is-zero / is-part / is-done（供配色）
 *   - 评分卡带 vc-dist-N（沿用字数分布渐变）
 *   - 空档卡不带 is-clickable（CSS 据此压暗、不可点）
 *   - 口径说明含统计篇数
 * 只注入 app.vault / app.metadataCache，不走全库真实 IO。
 */

import { TFile } from "obsidian";
import { polyfillDom } from "./_sim-dom";
import { ChangelogDashboardView } from "../views/changelog-dashboard-view";

polyfillDom();

let fmMap: Map<string, Record<string, unknown>>;

function mkFile(p: string, fm: Record<string, unknown>): any {
	const f: any = { path: p, basename: p.replace(/\.md$/, ""), extension: "md" };
	Object.setPrototypeOf(f, TFile.prototype);
	fmMap.set(p, fm);
	return f;
}

function mkView(files: any[]): any {
	const v = Object.create(ChangelogDashboardView.prototype) as any;
	v.app = {
		vault: { getMarkdownFiles: () => files },
		metadataCache: {
			getFileCache: (f: any) => ({ frontmatter: fmMap.get(f.path) ?? {} }),
		},
	};
	v.openFileListModal = () => {};
	return v;
}

const cls = (root: HTMLElement, sel: string) =>
	(root.querySelector(sel) as HTMLElement | null)?.className ?? "";

describe("看板 · 仓库笔记分析分布卡", () => {
	beforeEach(() => {
		fmMap = new Map();
	});

	it("阅读进度分布：3 张卡片 + 语义类名，无字段的笔记不计入", () => {
		const v = mkView([
			mkFile("a.md", { 阅读进度: 0 }),
			mkFile("b.md", { 阅读进度: 40 }),
			mkFile("c.md", { 阅读进度: 80 }),
			mkFile("d.md", { 阅读进度: 100 }),
			mkFile("e.md", {}), // 无「阅读进度」→ 不计入
		]);
		const wrap = v.buildReadingProgressDist();

		// 网格容器 + 恰好 3 张卡（卡片式布局的结构前提）
		expect(wrap.querySelectorAll(".vc-prog-cards > .vc-prog-card").length).toBe(3);
		expect(cls(wrap, ".vc-prog-card.is-zero")).toContain("is-zero");
		expect(cls(wrap, ".vc-prog-card.is-part")).toContain("is-part");
		expect(cls(wrap, ".vc-prog-card.is-done")).toContain("is-done");
		// 计数：0% / 部分 / 100% = 1 / 2 / 1
		expect(Array.from(wrap.querySelectorAll(".vc-prog-num")).map((e) => e.textContent)).toEqual([
			"1",
			"2",
			"1",
		]);
		// 口径说明：仅统计含该字段的 4 篇
		expect(wrap.textContent ?? "").toContain("4 篇");
	});

	it("空档卡不带 is-clickable（CSS 据此压暗、不可点）", () => {
		const v = mkView([mkFile("x.md", { 阅读进度: 50 })]); // 只有「部分」有数据
		const wrap = v.buildReadingProgressDist();
		expect(cls(wrap, ".vc-prog-card.is-zero")).not.toContain("is-clickable");
		expect(cls(wrap, ".vc-prog-card.is-done")).not.toContain("is-clickable");
		expect(cls(wrap, ".vc-prog-card.is-part")).toContain("is-clickable");
	});

	it("评分分布：6 张卡片带 vc-dist-N 渐变类，0/缺省不计入", () => {
		const v = mkView([
			mkFile("a.md", { 评分: 3 }),
			mkFile("b.md", { 评分: 6.5 }), // 小数向下取整 → 6
			mkFile("c.md", { 评分: 0 }), // 未评分 → 不计入
		]);
		const wrap = v.buildRatingDist();
		const cards = wrap.querySelectorAll(".vc-rate-cards > .vc-rate-card");
		expect(cards.length).toBe(6);
		expect((cards[2] as HTMLElement).className).toContain("vc-dist-3");
		expect((cards[5] as HTMLElement).className).toContain("vc-dist-6");
		expect((cards[2] as HTMLElement).className).toContain("is-clickable");
		expect((cards[0] as HTMLElement).className).not.toContain("is-clickable");
	});
});
