/**
 * 局部关系纯函数护栏（2026-11-17）。
 * 锁住规格 §13 的核心验收：共享数排序、同领域降权、大小写不碎裂、自己不入榜、
 * 共变下限/去重、跨来源合并取强度、空节过滤/truncated。
 */
import {
	buildCochangeIndexFromLog,
	buildCochangeNeighbors,
	buildKeywordNeighbors,
	buildNeighborSections,
	mergeNeighbors,
	type CochangeIndex,
	type NeighborItem,
} from "../core/doc-neighborhood-build";

const ROOTS = ["关键词"];
const note = (path: string, tags: string[], ts = 0) => ({ path, tags, ts });

describe("buildKeywordNeighbors — 关键词邻居", () => {
	const target = note("current.md", [
		"关键词/联邦/州际贸易",
		"关键词/联邦/制宪会议",
	]);

	it("按共享关键词数排序，证据显示原名，自己不入榜", () => {
		const { keyword } = buildKeywordNeighbors(
			target,
			[
				note("two.md", ["关键词/联邦/州际贸易", "关键词/联邦/制宪会议"], 100),
				note("one.md", ["关键词/联邦/制宪会议"], 999),
				note("none.md", ["关键词/经济/关税"], 9999),
				target,
			],
			{ roots: ROOTS },
		);
		expect(keyword.map((n) => n.path)).toEqual(["two.md", "one.md"]);
		expect(keyword[0].score).toBe(2);
		expect(keyword[0].evidence).toEqual(["州际贸易", "制宪会议"]);
		expect(keyword[1].score).toBe(1);
		expect(keyword.every((n) => n.path !== "current.md")).toBe(true);
	});

	it("同分时按 ts 降序（新的在前）", () => {
		const { keyword } = buildKeywordNeighbors(
			note("c.md", ["关键词/联邦/州际贸易"]),
			[
				note("old.md", ["关键词/联邦/州际贸易"], 100),
				note("new.md", ["关键词/联邦/州际贸易"], 200),
			],
			{ roots: ROOTS },
		);
		expect(keyword.map((n) => n.path)).toEqual(["new.md", "old.md"]);
	});

	it("大小写变体归一化到同一关键词（联邦/Federal 不碎裂）", () => {
		const { keyword } = buildKeywordNeighbors(
			note("c.md", ["关键词/联邦/Federal"]),
			[note("n.md", ["关键词/联邦/federal"])],
			{ roots: ROOTS },
		);
		expect(keyword.length).toBe(1);
		expect(keyword[0].score).toBe(1);
	});

	it("同领域但无共享关键词 → 落 domain 节、score=1、证据带领域名", () => {
		const { keyword, domain } = buildKeywordNeighbors(
			note("c.md", ["关键词/联邦/州际贸易"]),
			[
				note("same.md", ["关键词/联邦/制宪会议"], 50),
				note("other.md", ["关键词/经济/关税"], 50),
			],
			{ roots: ROOTS },
		);
		expect(keyword).toEqual([]);
		expect(domain.map((n) => n.path)).toEqual(["same.md"]);
		expect(domain[0].score).toBe(1);
		expect(domain[0].evidence).toEqual(["同领域：联邦"]);
		expect(domain.some((n) => n.path === "other.md")).toBe(false);
	});

	it("includeDomain=false 时不返回同领域弱关系", () => {
		const { domain } = buildKeywordNeighbors(
			note("c.md", ["关键词/联邦/州际贸易"]),
			[note("same.md", ["关键词/联邦/制宪会议"])],
			{ roots: ROOTS, includeDomain: false },
		);
		expect(domain).toEqual([]);
	});

	it("中心笔记无关键词 → 两节皆空（视图层据此显示引导文案）", () => {
		const { keyword, domain } = buildKeywordNeighbors(
			note("c.md", ["待整理"]),
			[note("n.md", ["关键词/联邦/州际贸易"])],
			{ roots: ROOTS },
		);
		expect(keyword).toEqual([]);
		expect(domain).toEqual([]);
	});

	it("同一笔记重复标签不重复计分", () => {
		const { keyword } = buildKeywordNeighbors(
			note("c.md", ["关键词/联邦/州际贸易"]),
			[note("n.md", ["关键词/联邦/州际贸易", "关键词/联邦/州际贸易"])],
			{ roots: ROOTS },
		);
		expect(keyword[0].score).toBe(1);
		expect(keyword[0].evidence).toEqual(["州际贸易"]);
	});

	it("路径反斜杠归一化，且不会把自己（不同写法）算进榜", () => {
		const { keyword } = buildKeywordNeighbors(
			note("dir\\current.md", ["关键词/联邦/x"]),
			[
				note("dir/current.md", ["关键词/联邦/x"]), // 同一篇，只写法不同
				note("dir/other.md", ["关键词/联邦/x"]),
			],
			{ roots: ROOTS },
		);
		expect(keyword.map((n) => n.path)).toEqual(["dir/other.md"]);
	});
});

describe("buildCochangeNeighbors — 共变邻居", () => {
	const idx: CochangeIndex = {
		commits: new Map([
			["h1", ["a.md", "b.md", "c.md"]],
			["h2", ["a.md", "b.md"]],
			["h3", ["a.md", "b.md"]],
			["h4", ["a.md", "d.md"]],
		]),
		pathToCommits: new Map([
			["a.md", ["h1", "h2", "h3", "h4"]],
			["b.md", ["h1", "h2", "h3"]],
			["c.md", ["h1"]],
			["d.md", ["h4"]],
		]),
		head: "HEAD",
		since: "2025-11-17",
	};

	it("按共同提交次数排序，默认 minShared=2 过滤巧合", () => {
		const got = buildCochangeNeighbors(idx, "a.md");
		expect(got.map((n) => n.path)).toEqual(["b.md"]);
		expect(got[0].score).toBe(3);
		expect(got[0].evidence).toEqual(["一起改过 3 次"]);
	});

	it("minShared=1 时单次共变也可入榜", () => {
		const got = buildCochangeNeighbors(idx, "a.md", { minShared: 1 });
		expect(got.map((n) => n.path)).toEqual(["b.md", "c.md", "d.md"]);
	});

	it("目标路径不在索引里 → 空数组，不抛错", () => {
		expect(buildCochangeNeighbors(idx, "missing.md")).toEqual([]);
	});
});

describe("buildCochangeIndexFromLog — 共变噪音过滤（规格 §6）", () => {
	it("超宽提交（>20 文件）整条丢弃，不产生任何邻居", () => {
		const wide = Array.from({ length: 21 }, (_, i) => `n${i}.md`);
		const idx = buildCochangeIndexFromLog([
			{ hash: "batch", paths: wide, message: "批量整理" },
			{ hash: "normal", paths: ["a.md", "b.md"], message: "写点东西" },
		]);
		expect(idx.commits.has("batch")).toBe(false);
		expect(idx.commits.has("normal")).toBe(true);
		expect(buildCochangeNeighbors(idx, "a.md")).toEqual([]); // 只有 1 次共变，minShared=2
	});

	it("纯配置提交（全在 .obsidian/）丢弃", () => {
		const idx = buildCochangeIndexFromLog([
			{ hash: "cfg", paths: [".obsidian/app.json", ".obsidian/workspace.json"], message: "settings" },
		]);
		expect(idx.commits.size).toBe(0);
	});

	it("chore/style/批量 等弱信息提交丢弃", () => {
		const idx = buildCochangeIndexFromLog([
			{ hash: "c1", paths: ["a.md", "b.md"], message: "chore: 清理" },
			{ hash: "c2", paths: ["a.md", "b.md"], message: "整理格式" },
			{ hash: "ok", paths: ["a.md", "b.md"], message: "补充联邦章节" },
		]);
		expect(idx.commits.has("c1")).toBe(false);
		expect(idx.commits.has("c2")).toBe(false);
		expect(idx.commits.has("ok")).toBe(true);
	});

	it("重命名两段路径都记到同一提交（前后都能连上）", () => {
		const idx = buildCochangeIndexFromLog([
			{ hash: "ren", paths: ["old.md", "new.md", "other.md"], message: "git mv 之后改了别篇" },
		]);
		expect(idx.pathToCommits.get("old.md")).toEqual(["ren"]);
		expect(idx.pathToCommits.get("new.md")).toEqual(["ren"]);
		expect(buildCochangeNeighbors(idx, "old.md", { minShared: 1 }).map((n) => n.path)).toContain("new.md");
		expect(buildCochangeNeighbors(idx, "new.md", { minShared: 1 }).map((n) => n.path)).toContain("old.md");
	});
});

describe("mergeNeighbors — 跨来源合并", () => {
	it("同 path 去重，vias 叠加，score 取最大，via 取强度最高", () => {
		const merged = mergeNeighbors([
			{ via: "keyword", items: [{ path: "n.md", via: "keyword", vias: ["keyword"], score: 2, evidence: ["联邦"] }] },
			{
				via: "cochange",
				items: [{ path: "n.md", via: "cochange", vias: ["cochange"], score: 5, evidence: ["一起改过 5 次"] }],
			},
		]);
		expect(merged.length).toBe(1);
		expect(merged[0].via).toBe("cochange");
		expect(merged[0].vias).toEqual(["keyword", "cochange"]);
		expect(merged[0].score).toBe(5);
		expect(merged[0].evidence).toEqual(["联邦", "一起改过 5 次"]);
	});

	it("limit 截断按分数降序", () => {
		const items: NeighborItem[] = [1, 3, 2].map((s) => ({
			path: `n${s}.md`, via: "keyword", vias: ["keyword"], score: s, evidence: [],
		}));
		const merged = mergeNeighbors([{ via: "keyword", items }], { limit: 2 });
		expect(merged.map((n) => n.score)).toEqual([3, 2]);
	});
});

describe("buildNeighborSections — UI 节装配", () => {
	const item = (path: string): NeighborItem => ({
		path, via: "keyword", vias: ["keyword"], score: 1, evidence: ["x"],
	});

	it("空节过滤，顺序 cochange → keyword → domain", () => {
		const sections = buildNeighborSections({
			cochange: [],
			keyword: [item("k.md")],
			domain: [item("d.md")],
			links: [],
		});
		expect(sections.map((s) => s.key)).toEqual(["keyword", "domain"]);
	});

	it("超过 limitPerSection 标注 truncated", () => {
		const items = Array.from({ length: 5 }, (_, i) => item(`n${i}.md`));
		const [sec] = buildNeighborSections(
			{ cochange: items, keyword: [], domain: [], links: [] },
			{ limitPerSection: 3 },
		);
		expect(sec.items.length).toBe(3);
		expect(sec.truncated).toBe(2);
	});

	it("全空 → 空数组（视图层据此显示引导说明条）", () => {
		expect(buildNeighborSections({ cochange: [], keyword: [], domain: [], links: [] })).toEqual([]);
	});
});
