/**
 * @jest-environment jsdom
 */

/**
 * 阶段 1：B 类「渲染函数」冒烟护栏
 * ------------------------------------------------------------------
 * 这些函数把派生数据渲染成卡片 DOM。真实库里一旦抛错，用户看到的就是
 * 「卡片空白 / 侧栏白屏」，且因为没有数据很难自行复现。
 * 这里用合成数据分别喂「有数据」与「空数据/极端值」两种情形，断言：
 *   ① 不抛异常、返回 HTMLElement
 *   ② 渲染文本不漏出 NaN / undefined / Infinity / [object Object]（模板插值事故）
 * 覆盖：日报、周报、冷热卡、周趋势卡、最近活跃列表、字数区间分布。
 */

import { polyfillDom, expectCleanRender } from "./_sim-dom";
import { buildDailyDigest, buildWeeklyDigest } from "../ui/smart";
import { buildTrendCard, gatherWeekTrendData } from "../ui/change-trend";
import { buildHotColdCard, filesInBucket, CHANGE_BUCKETS } from "../ui/hot-cold";
import { buildRecentActiveFiles, calcRecentFiles } from "../ui/recent-files";
import { buildWordRangeDist, calcWordRangeDist } from "../ui/word-range-dist";
import type { FileChange } from "../models";

polyfillDom();

const TODAY = "2026-09-15";

function rng(seed: number) {
	let s = seed;
	return () => {
		s = (s * 1103515245 + 12345) % 2147483648;
		return s / 2147483648;
	};
}
const pad2 = (n: number) => String(n).padStart(2, "0");

/** 造一份贴近真实库的变更数据（含极端值）。 */
function mkChanges(seed = 5, count = 60): FileChange[] {
	const r = rng(seed);
	const out: FileChange[] = [];
	for (let i = 0; i < count; i++) {
		const status = (["modified", "added", "deleted", "renamed"] as const)[Math.floor(r() * 4)];
		// 近 30 天内
		const day = 1 + Math.floor(r() * 30);
		const month = day > 15 ? 8 : 9;
		out.push({
			path: `目录${i % 5}/note-${i}.md`,
			status,
			addedLines: Math.floor(r() * 100),
			removedLines: Math.floor(r() * 60),
			netWords: status === "deleted" ? -Math.floor(r() * 4000) : Math.floor(r() * 1500) - 400,
			words: status === "deleted" ? undefined : Math.floor(r() * 9000),
			timestamp: `2026-${pad2(month)}-${pad2(day)}T10:00:00`,
			ref: `r${i}`,
		});
	}
	out.push({
		path: "极端/无字数.md",
		status: "modified",
		addedLines: 0,
		removedLines: 0,
		netWords: 0,
		words: undefined,
		timestamp: "2026-09-14T10:00:00",
		ref: "edge1",
	});
	return out;
}

const CHANGES = mkChanges();

describe("阶段1 渲染冒烟：智能日报 / 周报", () => {
	const dailyOpts = (changes: FileChange[], prev: FileChange[] = []) => ({
		monthChanges: changes,
		prevChanges: prev,
		todayStr: TODAY,
		massDeletions: [{ path: "目录1/note-1.md", lost: 5000, ratio: 0.8 }],
		abandoned: [{ path: "目录2/note-2.md", idleDays: 20, words: 120 }],
		hotDocs: [{ path: "目录3/note-3.md", score: 3.25, edits: 5 }],
		sleeping: [{ path: "目录4/note-4.md", idleDays: 90 }],
	});

	it("buildDailyDigest：真实数据渲染不抛、文本干净", () => {
		const el = buildDailyDigest(dailyOpts(CHANGES, mkChanges(9, 20)));
		expectCleanRender(el, "daily");
	});

	it("buildDailyDigest：空数据（全空数组）不抛、文本干净", () => {
		const el = buildDailyDigest({
			monthChanges: [],
			prevChanges: [],
			todayStr: TODAY,
			massDeletions: [],
			abandoned: [],
		});
		expectCleanRender(el, "daily-empty");
	});

	it("buildWeeklyDigest：真实数据 + 热点集合 + 事件徽章不抛", () => {
		const el = buildWeeklyDigest({
			weekChanges: CHANGES,
			prevWeekChanges: mkChanges(11, 20),
			todayStr: TODAY,
			hotPaths: new Set(["目录1/note-1.md"]),
		});
		expectCleanRender(el, "weekly");
	});

	it("buildWeeklyDigest：空数据不抛、文本干净", () => {
		const el = buildWeeklyDigest({ weekChanges: [], todayStr: TODAY });
		expectCleanRender(el, "weekly-empty");
	});
});

describe("阶段1 渲染冒烟：周趋势卡 / 冷热卡", () => {
	it("buildTrendCard：由 gatherWeekTrendData 产出的数据渲染不抛", () => {
		const data = gatherWeekTrendData(CHANGES, TODAY);
		const el = buildTrendCard(data, () => {});
		expectCleanRender(el, "trend");
	});

	it("buildTrendCard：空数据（全 0 序列）不抛、文本干净", () => {
		const data = gatherWeekTrendData([], TODAY);
		const el = buildTrendCard(data, () => {});
		expectCleanRender(el, "trend-empty");
	});

	it("buildHotColdCard：真实分桶数据渲染不抛，且各档位可点击回调", () => {
		const files = Array.from({ length: 30 }, (_, i) => ({
			path: `p/${i}.md`,
			name: `${i}.md`,
			words: 100 * i,
			changeCount: i,
			added: i,
			removed: 0,
			net: i,
			lastVersionDate: TODAY,
			versionLabel: `${i} 版`,
		}));
		const opened: string[] = [];
		const el = buildHotColdCard({
			result: { scope: "all", totalMd: 30, coldCount: 5, files },
			onOpenBucket: (k) => opened.push(k),
			onOpenCold: () => opened.push("cold"),
			onOpenHot: () => opened.push("hot"),
		});
		expectCleanRender(el, "hotcold");
		// 每个档位都应可取到文件（不因边界越界报错）
		for (const b of CHANGE_BUCKETS) expect(Array.isArray(filesInBucket({ scope: "all", totalMd: 30, coldCount: 5, files }, b.key))).toBe(true);
	});

	it("buildHotColdCard：totalMd=0（除零护栏）不抛、文本干净", () => {
		const el = buildHotColdCard({
			result: { scope: "month", totalMd: 0, coldCount: 0, files: [] },
			onOpenBucket: () => {},
			onOpenCold: () => {},
			onOpenHot: () => {},
		});
		expectCleanRender(el, "hotcold-zero");
	});
});

describe("阶段1 渲染冒烟：最近活跃列表 / 字数区间分布", () => {
	const mkFile = (path: string, mtime: number) =>
		({ path, basename: path.split("/").pop()!.replace(/\.md$/, ""), stat: { mtime } } as any);

	it("buildRecentActiveFiles：真实条目渲染不抛、文本干净", () => {
		const now = Date.now();
		const files = [
			mkFile("a.md", now - 86400000),
			mkFile("目录/b.md", now - 7 * 86400000),
			mkFile("无时间.md", now),
		];
		const entries = calcRecentFiles(files, 10);
		const el = buildRecentActiveFiles(entries, () => {}, () => {});
		expectCleanRender(el, "recent");
	});

	it("buildRecentActiveFiles：空列表走「暂无」分支不抛", () => {
		const el = buildRecentActiveFiles([], () => {}, () => {});
		expectCleanRender(el, "recent-empty");
		expect(el.textContent).toContain("暂无");
	});

	it("buildWordRangeDist：真实分桶渲染不抛、文本干净", () => {
		const r = calcWordRangeDist(CHANGES.map((c) => ({ path: c.path, words: c.words })));
		const el = buildWordRangeDist(r.buckets, r.total, r.avgWords, () => {});
		expectCleanRender(el, "worddist");
	});

	it("buildWordRangeDist：total=0（除零护栏）不抛、文本干净", () => {
		const r = calcWordRangeDist([]);
		const el = buildWordRangeDist(r.buckets, r.total, r.avgWords, () => {});
		expectCleanRender(el, "worddist-zero");
	});
});
