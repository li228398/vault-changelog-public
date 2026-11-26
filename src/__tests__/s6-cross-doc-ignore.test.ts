/**
 * @jest-environment jsdom
 */

/**
 * S6 · BH-38 跨文档「忽略某个片段」护栏（2026-10-29）
 *
 * 用户原文：「跨文档重复可以选择忽略某个片段」，并在 A/B 里选了 **B**：
 * 忽略的是**这段文字**（按归一化文本指纹），不是「只忽略这一处」。
 *
 * 三条不可回退的约束：
 *  ① 忽略后 `hitsIn`（装饰 + 面板共用）不再返回任何命中；
 *  ② 只是「静音」，**不删基准数据** —— unignore 后命中原样回来；
 *  ③ 已忽略的基准不再白跑全库扫描（`scanOne` 直接返回）。
 */
import { hashNormText } from "../core/doc-dup";
import { CrossDocManager, type CrossHitRef } from "../ui/cross-doc";

interface Base {
	id: string;
	path: string;
	line: number;
	rawText: string;
	normText: string;
	headingTrail: string;
	createdAt: string;
	linksStripped: boolean;
	hits: CrossHitRef[];
	scannedAt?: string;
	hitFiles?: number;
}

const mkBase = (id: string, text: string, hits: CrossHitRef[]): Base => ({
	id,
	path: "库/基准.md",
	line: 3,
	rawText: text,
	normText: text,
	headingTrail: "甲 › 乙",
	createdAt: "2026-10-29T00:00:00.000Z",
	linksStripped: true,
	hits,
	scannedAt: "2026-10-29T00:00:00.000Z",
	hitFiles: new Set(hits.map((h) => h.path)).size,
});

const hit = (path: string, line: number): CrossHitRef => ({
	path,
	line,
	from: 0,
	to: 10,
	excerpt: "同文片段……",
});

function mkManager(baselines: Base[], settings: Record<string, unknown>) {
	const s: any = {
		crossDocBaselines: baselines,
		crossDocIgnored: [],
		...settings,
	};
	const readCalls: string[] = [];
	const plugin: any = {
		settings: s,
		saveSettings: async () => undefined,
		app: {
			workspace: { iterateAllLeaves: () => undefined, getActiveFile: () => null },
			vault: {
				getMarkdownFiles: () => [{ path: "库/别处.md" }],
				cachedRead: async (f: { path: string }) => {
					readCalls.push(f.path);
					return "无关内容";
				},
			},
		},
	};
	const mgr = new CrossDocManager(plugin);
	return { mgr, settings: s, readCalls };
}

describe("BH-38 跨文档忽略片段（B 口径：忽略这段文字的所有出现）", () => {
	it("未忽略时 hitsIn 返回命中", () => {
		const { mgr } = mkManager([mkBase("b1", "一段会被反复引用的文字", [hit("库/别处.md", 7)])], {});
		expect(mgr.hitsIn("库/别处.md")).toHaveLength(1);
		expect(mgr.isIgnored(mgr.all()[0] as any)).toBe(false);
	});

	it("忽略后 hitsIn 不再返回（装饰与面板同源，一处过滤到位）", async () => {
		const { mgr } = mkManager([mkBase("b1", "一段会被反复引用的文字", [hit("库/别处.md", 7)])], {});
		await mgr.ignore("b1");
		expect(mgr.hitsIn("库/别处.md")).toHaveLength(0);
		expect(mgr.isIgnored(mgr.all()[0] as any)).toBe(true);
	});

	it("存储键是归一化文本指纹（与 docDupIgnored 同口径），不是 id / 行号", async () => {
		const text = "一段会被反复引用的文字";
		const { mgr, settings } = mkManager([mkBase("b1", text, [hit("库/别处.md", 7)])], {});
		await mgr.ignore("b1");
		expect(settings.crossDocIgnored).toHaveLength(1);
		expect(settings.crossDocIgnored[0].hash).toBe(hashNormText(text));
		expect(settings.crossDocIgnored[0].preview).toContain("一段会被反复引用");
	});

	it("两个基准含同一段文字时，忽略一次就都安静（B 口径的直接后果）", async () => {
		const text = "同一段文字被标了两次";
		const { mgr } = mkManager(
			[mkBase("b1", text, [hit("库/甲.md", 2)]), mkBase("b2", text, [hit("库/乙.md", 5)])],
			{},
		);
		await mgr.ignore("b1");
		expect(mgr.hitsIn("库/甲.md")).toHaveLength(0);
		expect(mgr.hitsIn("库/乙.md")).toHaveLength(0);
	});

	it("只静音不删数据：unignore 后命中原样回来", async () => {
		const { mgr } = mkManager([mkBase("b1", "一段会被反复引用的文字", [hit("库/别处.md", 7)])], {});
		await mgr.ignore("b1");
		expect(mgr.all()[0].hits).toHaveLength(1); // 数据仍在
		await mgr.unignore("b1");
		expect(mgr.hitsIn("库/别处.md")).toHaveLength(1);
	});

	it("已忽略的基准不再白跑全库扫描", async () => {
		const { mgr, readCalls } = mkManager(
			[mkBase("b1", "一段会被反复引用的文字", [hit("库/别处.md", 7)])],
			{},
		);
		await mgr.ignore("b1");
		await mgr.rescanAll();
		expect(readCalls).toEqual([]);
	});
});
