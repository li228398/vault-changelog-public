/**
 * @jest-environment jsdom
 */

/**
 * 随机漫游笔记 · 范围筛选契约（roamCandidates）
 * ------------------------------------------------------------------
 * 判定顺序：排除文件夹 → 指定文件夹 → 排除标签 → 指定标签。
 * 覆盖：全库 / 指定文件夹（含子路径）/ 排除文件夹 / 指定标签（**含子标签**）/ 排除标签 / 组合。
 */

import { polyfillDom } from "./_sim-dom";
import { roamCandidates, openRandomNote, pickRoamPath, roamWeight } from "../commands/roam";
import type { RoamScope } from "../settings";

polyfillDom();

const FILES = [
	{ path: "明清/甲.md", tags: ["明清"] },
	{ path: "明清/制度/乙.md", tags: ["明清/制度"] },
	{ path: "素材/丙.md", tags: ["素材"] },
	{ path: "札记/丁.md", tags: ["日记"] },
];

function mkApp(): any {
	const byPath = new Map(FILES.map((f) => [f.path, f.tags]));
	return {
		vault: {
			getMarkdownFiles: () =>
				FILES.map((f) => ({
					path: f.path,
					basename: f.path.replace(/^.*\//, "").replace(/\.md$/, ""),
					extension: "md",
				})),
		},
		metadataCache: {
			getFileCache: (file: any) => ({ frontmatter: { tags: byPath.get(file.path) ?? [] } }),
		},
		workspace: { getLeaf: () => ({ openFile: () => undefined }) },
	};
}

const scope = (over: Partial<RoamScope> = {}): RoamScope => ({
	includeFolders: [],
	excludeFolders: [],
	includeTags: [],
	excludeTags: [],
	...over,
});

const paths = (app: any, s: RoamScope): string[] =>
	roamCandidates(app, s).map((f: any) => f.path).sort();

describe("随机漫游 · 范围筛选", () => {
	it("四项都为空 = 全库", () => {
		expect(paths(mkApp(), scope())).toEqual(FILES.map((f) => f.path).sort());
	});

	it("指定文件夹：含子路径（明清 → 明清/甲、明清/制度/乙）", () => {
		expect(paths(mkApp(), scope({ includeFolders: ["明清"] }))).toEqual([
			"明清/制度/乙.md",
			"明清/甲.md",
		]);
	});

	it("排除文件夹：含子路径", () => {
		const got = paths(mkApp(), scope({ excludeFolders: ["明清", "素材"] }));
		expect(got).toEqual(["札记/丁.md"]);
	});

	it("指定标签：含子标签（填 明清 时 #明清/制度 也算命中）", () => {
		expect(paths(mkApp(), scope({ includeTags: ["明清"] }))).toEqual([
			"明清/制度/乙.md",
			"明清/甲.md",
		]);
	});

	it("排除标签：含子标签", () => {
		const got = paths(mkApp(), scope({ excludeTags: ["明清"] }));
		// 与 paths() 一样按默认序排序后再比对（中文按 UTF-16 码点，「札」<「素」）
		expect(got).toEqual(["素材/丙.md", "札记/丁.md"].sort());
	});

	it("组合：指定文件夹 + 排除标签", () => {
		const got = paths(
			mkApp(),
			scope({ includeFolders: ["明清"], excludeTags: ["明清/制度"] }),
		);
		expect(got).toEqual(["明清/甲.md"]);
	});

	it("范围互斥时得到空集合（面板会据此提示 0 篇，而不是静默）", () => {
		const got = paths(
			mkApp(),
			scope({ includeFolders: ["明清"], includeTags: ["日记"] }),
		);
		expect(got).toEqual([]);
	});
});

describe("随机漫游 · 防重复 + 越久未看权重越高", () => {
	const now = 1_700_000_000_000;

	it("权重：从没抽过最高；越久没抽越高（但永不超过没抽过的）", () => {
		expect(roamWeight("a", {}, now)).toBe(100);
		const just = roamWeight("a", { a: now }, now);
		const week = roamWeight("a", { a: now - 7 * 86400000 }, now);
		const month = roamWeight("a", { a: now - 30 * 86400000 }, now);
		expect(week).toBeGreaterThan(just);
		expect(month).toBeGreaterThan(week);
		expect(month).toBeLessThan(roamWeight("a", {}, now));
	});

	it("防重复：本轮已抽过的不会被再抽到", () => {
		for (const rnd of [0, 0.1, 0.4, 0.7, 0.99]) {
			expect(pickRoamPath({ paths: ["a", "b", "c"], round: ["a", "b"], now, rnd })).toBe("c");
		}
	});

	it("一轮抽完 → 退回全集（由调用方清空记录重开）", () => {
		const p = pickRoamPath({ paths: ["a", "b"], round: ["a", "b"], now, rnd: 0.5 });
		expect(["a", "b"]).toContain(p);
	});

	it("越久未看的更容易被抽中（轮盘赌分布）", () => {
		let hitOld = 0;
		for (let i = 0; i < 100; i++) {
			const p = pickRoamPath({
				paths: ["old", "new"],
				seen: { old: now - 60 * 86400000, new: now },
				now,
				rnd: i / 100,
			});
			if (p === "old") hitOld++;
		}
		expect(hitOld).toBeGreaterThan(80);
	});

	it("关掉开关 = 纯随机（不防重复）", () => {
		expect(pickRoamPath({ paths: ["a", "b"], round: ["a"], smart: false, now, rnd: 0 })).toBe("a");
	});

	it("连抽 3 次互不重复，并写入本轮记录与抽中时间", () => {
		const app = mkApp();
		const plugin: any = {
			app,
			settings: { roam: scope(), roamSmart: true, roamRound: [], roamSeen: {} },
			saveSettings: async () => {},
		};
		const picks = [0, 1, 2].map(() => openRandomNote(plugin, plugin.settings.roam)!.path);
		expect(new Set(picks).size).toBe(3);
		expect(plugin.settings.roamRound.length).toBe(3);
		for (const p of picks) expect(typeof plugin.settings.roamSeen[p]).toBe("number");
	});

	it("一轮抽完后自动重开（第 N+1 次重新开始计）", () => {
		const app = mkApp();
		const plugin: any = {
			app,
			settings: { roam: scope(), roamSmart: true, roamRound: [], roamSeen: {} },
			saveSettings: async () => {},
		};
		for (let i = 0; i < 4; i++) openRandomNote(plugin, plugin.settings.roam);
		expect(plugin.settings.roamRound.length).toBe(4); // 全库 4 篇
		const fifth = openRandomNote(plugin, plugin.settings.roam);
		expect(fifth).toBeTruthy();
		expect(plugin.settings.roamRound).toEqual([fifth!.path]);
	});
});
