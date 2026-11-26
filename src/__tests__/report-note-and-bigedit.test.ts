/**
 * @jest-environment jsdom
 */

/**
 * #16 周/月报「存为笔记」+ #17 大改/重构主动提醒 的契约
 * - 大改阈值可覆盖（设置项 bigEditWords），且重命名永远不算大改
 * - detectBigEdits：同一文件只留净字数最大的一条，按绝对值降序
 * - 周报 Markdown 与看板 DOM 版同源（都基于 buildWeeklyDigestModel），避免两处重复维护
 */

import { polyfillDom } from "./_sim-dom";
import { detectBigEdits, isMajorChange } from "../ui/classify";
import { buildWeeklyDigestMd, buildWeeklyDigestModel } from "../ui/smart";

polyfillDom();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ch = (over: Partial<Record<string, unknown>> = {}): any => ({
	path: "库/笔记.md",
	status: "modified",
	netWords: 0,
	addedLines: 0,
	removedLines: 0,
	timestamp: "2026-09-30 10:00",
	words: 1000,
	...over,
});

describe("大改判定与拾取（#17）", () => {
	it("默认阈值：净字数 500 算大改，499 不算", () => {
		expect(isMajorChange(ch({ netWords: 500 }))).toBe(true);
		expect(isMajorChange(ch({ netWords: 499 }))).toBe(false);
	});

	it("阈值可被设置项覆盖（bigEditWords）", () => {
		expect(isMajorChange(ch({ netWords: 300 }), { words: 200 })).toBe(true);
		expect(isMajorChange(ch({ netWords: 300 }), { words: 400 })).toBe(false);
	});

	it("重命名只是路径迁移，永远不算大改", () => {
		expect(isMajorChange(ch({ status: "renamed", netWords: 9999 }))).toBe(false);
	});

	it("detectBigEdits：同一文件只留净字数最大的一条，整体按绝对值降序", () => {
		const out = detectBigEdits(
			[
				ch({ path: "a.md", netWords: 600 }),
				ch({ path: "a.md", netWords: 900 }),
				ch({ path: "b.md", netWords: -1200 }),
				ch({ path: "c.md", netWords: 10 }),
			],
			{ words: 500 },
		);
		expect(out.map((c) => c.path)).toEqual(["b.md", "a.md"]);
		expect(out[1].netWords).toBe(900);
	});

	it("没有大改时返回空数组（不打扰）", () => {
		expect(detectBigEdits([ch({ netWords: 10 })], { words: 500 }).length).toBe(0);
	});
});

describe("周报存为笔记（#16）", () => {
	it("buildWeeklyDigestMd 输出带标题的 Markdown，含模型每一行", () => {
		const md = buildWeeklyDigestMd(
			{
				weekChanges: [
					ch({ netWords: 300 }),
					ch({ status: "added", path: "库/新.md", netWords: 800 }),
				],
				todayStr: "2026-09-30",
			},
			"仓库周报-2026-W40",
		);
		expect(md.startsWith("# 仓库周报-2026-W40")).toBe(true);
		expect(md).toContain("📊");
		expect(md).toContain("无 AI");
	});

	it("模型是单一真相源：空变更时只有一条提示（DOM 与 MD 同源）", () => {
		const model = buildWeeklyDigestModel({ weekChanges: [], todayStr: "2026-09-30" });
		expect(model.length).toBe(1);
		expect(model[0].text).toContain("还没有变更记录");
	});
});
