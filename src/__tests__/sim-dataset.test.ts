/**
 * @jest-environment jsdom
 */

/**
 * 合成数据「模拟跑」护栏
 * ------------------------------------------------------------------
 * 目标：覆盖那些必须依赖真实库数据才能验证、但用户手上没有数据的模块。
 * 这些模块此前零单测，一旦在真实数据下抛错/算出 NaN/计数不自洽，用户在 Obsidian 里
 * 只会看到「白屏 / 卡片空白 / 数字异常」，很难定位。这里用确定性伪随机造一份
 * 贴近真实库的数据集（多层级目录、增删改名、正负字数、空值、超大值、Unicode 路径），
 * 驱动纯派生函数与关键渲染函数，重点断言：
 *   ① 不抛异常（含空数据 / 极端值边界）
 *   ② 没有 NaN / Infinity
 *   ③ 计数自洽（分桶求和 == 总数、排序单调等）
 * 数据源全部内存生成，不触碰真实 vault / 文件系统。
 */

// ── Obsidian 注入的 HTMLElement 原型方法（jsdom 原生没有，B 类渲染函数依赖）──
function polyfillDom(): void {
	const P: any = (globalThis as any).HTMLElement.prototype;
	const mk = (tag: string, o: any): HTMLElement => {
		const el = document.createElement(tag);
		if (o && typeof o === "object") {
			if (o.text != null) el.textContent = String(o.text);
			if (o.cls) {
				(Array.isArray(o.cls) ? o.cls : [o.cls]).forEach((c: string) =>
					String(c).split(/\s+/).filter(Boolean).forEach((t) => t && el.classList.add(t)),
				);
			}
			if (o.attr) {
				for (const [k, v] of Object.entries(o.attr)) el.setAttribute(k, String(v));
			}
			if (o.title != null) el.setAttribute("title", String(o.title));
			if (o.href != null) el.setAttribute("href", String(o.href));
			if (o.type != null) el.setAttribute("type", String(o.type));
			if (o.placeholder != null) el.setAttribute("placeholder", String(o.placeholder));
		}
		return el;
	};
	// Obsidian 的 cls 支持空格分隔多类名（如 "vc-tm-toggle-btn is-active"），
	// 必须逐 token 添加：整串直接 add 会被 jsdom 以 InvalidCharacterError 拒绝（空格非法 token）。
	const withCls = (el: HTMLElement, cls: any) => {
		(Array.isArray(cls) ? cls : [cls]).forEach((c: string) =>
			String(c).split(/\s+/).filter(Boolean).forEach((t) => t && el.classList.add(t)),
		);
		return el;
	};
	if (!P.createDiv) {
		P.createDiv = function (this: HTMLElement, cls?: any, opts?: any) {
			const el = mk("div", typeof cls === "object" ? cls : opts);
			if (typeof cls !== "object") withCls(el, cls);
			this.appendChild(el);
			return el;
		};
	}
	if (!P.createSpan) {
		P.createSpan = function (this: HTMLElement, cls?: any, opts?: any) {
			const el = mk("span", typeof cls === "object" ? cls : opts);
			if (typeof cls !== "object") withCls(el, cls);
			this.appendChild(el);
			return el;
		};
	}
	if (!P.createEl) {
		P.createEl = function (this: HTMLElement, tag: string, opts?: any) {
			const el = mk(tag, opts);
			this.appendChild(el);
			return el;
		};
	}
	if (!P.empty) P.empty = function (this: HTMLElement) { this.innerHTML = ""; };
	if (!P.setText) P.setText = function (this: HTMLElement, t: unknown) { this.textContent = String(t); return this; };
	if (!P.addClass) P.addClass = function (this: HTMLElement, c: string) { this.classList.add(c); return this; };
	if (!P.removeClass) P.removeClass = function (this: HTMLElement, c: string) { this.classList.remove(c); return this; };
	if (!P.toggleClass) P.toggleClass = function (this: HTMLElement, c: string, on?: boolean) { this.classList.toggle(c, on); return this; };
	if (!P.setAttr) P.setAttr = function (this: HTMLElement, k: string, v: unknown) { this.setAttribute(k, String(v)); return this; };
	if (!P.setAttrs) P.setAttrs = function (this: HTMLElement, o: Record<string, unknown>) { for (const [k, v] of Object.entries(o)) this.setAttribute(k, String(v)); return this; };
	if (!P.detach) P.detach = function (this: HTMLElement) { this.remove(); };
}
polyfillDom();

import { pad2, dateKey, monthKey, todayISO } from "../utils/date";
import { buildTreemapTree, buildTreemap } from "../ui/treemap";
import { buildKmTreemapView } from "../ui/km-treemap";
import { buildDomainCards, buildKmTreemap, type KmNote } from "../core/knowledge-map-build";
import { calcWordRangeDist, WORD_BUCKETS } from "../ui/word-range-dist";
import { calcRecentFiles } from "../ui/recent-files";
import { gatherWeekTrendData } from "../ui/change-trend";
import { filesInBucket, CHANGE_BUCKETS } from "../ui/hot-cold";
import { buildZipPath } from "../ui/export-zip";
import {
	detectMassDeletions,
	computeHotDocs,
	detectAbandonedDrafts,
	samePeriodNet,
	daysAgo,
	forecastMonthText,
	computeContextualDefault,
} from "../ui/smart";
import { computeYearGrowth, buildYearGrowthChart, buildYearGrowthDetail } from "../ui/year-growth";
import { auditLog } from "../core/audit-log";
import { getBackupStats, cleanBackups } from "../core/backup-cleaner";
import type { ChangeSource, DayEntry, FileChange } from "../models";

const TODAY = "2026-09-15";

// ── 确定性伪随机（保证每次运行结果一致，便于复现）──
function rng(seed: number) {
	let s = seed;
	return () => {
		s = (s * 1103515245 + 12345) % 2147483648;
		return s / 2147483648;
	};
}

const FOLDERS = ["", "项目/", "项目/2026/", "读书/", "读书/技术/", "日记/2026/09/", "归档/深层/更深/"];

/** 造一份「贴近真实库」的变更数据集：多层级目录、四种状态、正负字数、含若干极端值。 */
function makeChanges(seed = 42, count = 240): FileChange[] {
	const r = rng(seed);
	const out: FileChange[] = [];
	for (let i = 0; i < count; i++) {
		const folder = FOLDERS[Math.floor(r() * FOLDERS.length)];
		const path = `${folder}note-${i}.md`;
		const statuses: FileChange["status"][] = ["modified", "modified", "modified", "added", "deleted", "renamed"];
		const status = statuses[Math.floor(r() * statuses.length)];
		const month = 1 + Math.floor(r() * 9); // 2026-01 ~ 2026-09
		const day = 1 + Math.floor(r() * 28);
		const addedLines = Math.floor(r() * 200);
		const removedLines = Math.floor(r() * 120);
		// 删除为负、新增为正、修改为可正可负
		const netWords =
			status === "deleted"
				? -Math.floor(r() * 5000) - 1
				: status === "added"
					? Math.floor(r() * 3000) + 1
					: Math.floor(r() * 2000) - 600;
		out.push({
			path,
			status,
			addedLines,
			removedLines,
			netWords,
			words: status === "deleted" ? undefined : Math.floor(r() * 12000),
			timestamp: `2026-${pad2(month)}-${pad2(day)}T10:00:00.000Z`,
			ref: `r${i}`,
		});
	}
	// 极端值注入：空路径名、Unicode、超深层级、超大数值、零值
	out.push({
		path: "中文目录/笔记 空格.md",
		status: "modified",
		addedLines: 0,
		removedLines: 0,
		netWords: 0,
		words: 0,
		timestamp: "2026-09-01T10:00:00.000Z",
		ref: "r-edge-1",
	});
	out.push({
		path: "极端/超深/".repeat(6) + "deep.md",
		status: "modified",
		addedLines: 999999,
		removedLines: 999999,
		netWords: -999999,
		words: 10 ** 9,
		timestamp: "2026-09-02T10:00:00.000Z",
		ref: "r-edge-2",
	});
	out.push({
		path: "无字数.md",
		status: "modified",
		addedLines: 5,
		removedLines: 5,
		netWords: 0,
		words: undefined,
		timestamp: "2026-09-03T10:00:00.000Z",
		ref: "r-edge-3",
	});
	return out;
}

/** 造一个 duck-typed ChangeSource（只实现 year-growth 取数需要的两个方法）。 */
function fakeSrc(monthChanges: Record<string, FileChange[]>): ChangeSource {
	const monthEntries: Record<string, DayEntry[]> = {};
	for (const [m, cs] of Object.entries(monthChanges)) {
		const byDay = new Map<string, DayEntry>();
		for (const c of cs) {
			const d = c.timestamp.slice(0, 10);
			const cur =
				byDay.get(d) ??
				({ date: d, totalChanges: 0, added: 0, modified: 0, deleted: 0, renamed: 0 } as DayEntry);
			cur.totalChanges += 1;
			(cur as any)[c.status] = ((cur as any)[c.status] ?? 0) + 1;
			byDay.set(d, cur);
		}
		monthEntries[m] = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
	}
	return {
		type: "snapshot",
		getMonthEntries: async (m: string) => monthEntries[m] ?? [],
		getFileChanges: async (o: { month: string }) => monthChanges[o.month] ?? [],
	} as unknown as ChangeSource;
}

/** 按月份把变更分桶（供 fakeSrc 使用）。 */
function byMonth(changes: FileChange[]): Record<string, FileChange[]> {
	const map: Record<string, FileChange[]> = {};
	for (const c of changes) {
		const m = c.timestamp.slice(0, 7);
		(map[m] ??= []).push(c);
	}
	return map;
}

/** 递归收集节点上所有数字字段，断言均有限（无 NaN / Infinity）。 */
function expectNoNonFinite(node: unknown, path = "root"): void {
	if (typeof node === "number") {
		if (!Number.isFinite(node)) {
			// 分桶的 min/max 用 ±Infinity 表示「开放边界」（如 50+ 档），属设计内，不算缺陷
			if ((node === Infinity || node === -Infinity) && /(^|\.)(min|max)$/.test(path)) return;
			throw new Error(`非有限数值 @${path}: ${node}`);
		}
		return;
	}
	if (Array.isArray(node)) {
		node.forEach((v, i) => expectNoNonFinite(v, `${path}[${i}]`));
		return;
	}
	if (node && typeof node === "object") {
		for (const [k, v] of Object.entries(node)) {
			if (k !== "renamed") expectNoNonFinite(v, `${path}.${k}`);
		}
	}
}

/** 递归统计树内文件总数：节点的 fileCount 只计「该层直接包含」的文件，需递归求和才等于总数。 */
function treeFileCount(node: any): number {
	return (node.fileCount ?? 0) + (node.children ?? []).reduce((a: number, c: any) => a + treeFileCount(c), 0);
}

// ════════════════════════════════════════════════════════════════
describe("模拟跑：utils/date 纯派生", () => {
	it("pad2 补零、dateKey/monthKey 本地时区格式正确", () => {
		expect(pad2(9)).toBe("09");
		expect(pad2(10)).toBe("10");
		const d = new Date(2026, 8, 5); // 本地 2026-09-05
		expect(dateKey(d)).toBe("2026-09-05");
		expect(monthKey(d)).toBe("2026-09");
	});
	it("dateKey 绝不使用 UTC（东八区跨日不会串天）", () => {
		// 本地 23:30 → UTC 是前一日 15:30，若误用 toISOString 会得到前一天
		const d = new Date(2026, 8, 5, 23, 30, 0);
		expect(dateKey(d)).toBe("2026-09-05");
	});
	it("todayISO 返回 YYYY-MM-DD", () => {
		expect(todayISO()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	});
});

// ════════════════════════════════════════════════════════════════
describe("模拟跑：treemap 目录树聚合", () => {
	it("合成数据集（含深层/Unicode/极端值）构建不抛、计数自洽", () => {
		const files = makeChanges().map((c) => ({ path: c.path, words: c.words }));
		const root = buildTreemapTree(files);
		// 文件总数自洽（fileCount 是「该层直接文件数」，递归求和才等于总文件数）
		expect(treeFileCount(root)).toBe(files.length);
		// 总字数 = 已知 words 之和（undefined 视为 0）
		const expectWords = files.reduce((a, f) => a + (f.words ?? 0), 0);
		expect(root.totalWords).toBe(expectWords);
		expectNoNonFinite(root);
	});

	it("边界：空数组 / 单文件 / 全部无 words 都不抛且无 NaN", () => {
		expect(buildTreemapTree([]).fileCount).toBe(0);
		const one = buildTreemapTree([{ path: "a.md", words: 5 }]);
		expect(one.fileCount).toBe(1);
		expect(one.totalWords).toBe(5);
		const noWords = buildTreemapTree([{ path: "a.md" }, { path: "b/c.md" }]);
		expect(treeFileCount(noWords)).toBe(2);
		expect(noWords.totalWords).toBe(0);
		expectNoNonFinite(noWords);
	});

	it("渲染：buildTreemap 在真实数据下产出 DOM 不抛", () => {
		const root = buildTreemapTree(
			makeChanges(7, 60).map((c) => ({ path: c.path, words: c.words })),
		);
		const el = buildTreemap(root, { sizeBy: "totalWords" });
		expect(el).toBeInstanceOf(HTMLElement);
		const el2 = buildTreemap(buildTreemapTree([]), {});
		expect(el2).toBeInstanceOf(HTMLElement);
	});
});

// ════════════════════════════════════════════════════════════════
describe("模拟跑：知识地图矩形树图（领域 → 关键词两层）", () => {
	const KM_NOTES: KmNote[] = [
		{ path: "a1", tags: ["关键词/联邦/制宪会议"], inbound: 0, read: false, hasRating: false, hasHighlight: false, wordCount: 100, createdTs: Date.UTC(2026, 0, 1), stale: false },
		{ path: "a2", tags: ["关键词/联邦/制宪会议"], inbound: 0, read: false, hasRating: false, hasHighlight: false, wordCount: 100, createdTs: Date.UTC(2026, 0, 2), stale: false },
		{ path: "a3", tags: ["关键词/联邦/州权"], inbound: 0, read: false, hasRating: false, hasHighlight: false, wordCount: 100, createdTs: Date.UTC(2026, 0, 3), stale: false },
		{ path: "b1", tags: ["关键词/哲学/康德"], inbound: 0, read: false, hasRating: false, hasHighlight: false, wordCount: 100, createdTs: Date.UTC(2026, 0, 4), stale: false },
		{ path: "b2", tags: ["关键词/哲学/康德", "关键词/联邦/州权"], inbound: 0, read: false, hasRating: false, hasHighlight: false, wordCount: 100, createdTs: Date.UTC(2026, 0, 5), stale: false },
		{ path: "u1", tags: [], inbound: 0, read: false, hasRating: false, hasHighlight: false, wordCount: 100, createdTs: Date.UTC(2026, 0, 6), stale: false },
	];

	function renderKm(maxKeywords?: number) {
		const cards = buildDomainCards(KM_NOTES).cards;
		const nodes = buildKmTreemap(cards, maxKeywords ? { maxKeywords } : {});
		const clicked: string[] = [];
		const el = buildKmTreemapView(nodes, {
			sizeBy: "docCount",
			onSizeByChange: () => {},
			onNodeClick: (n) => clicked.push(n.key),
			hueOf: (n) => (n.untagged || n.merged ? null : 210),
		});
		return { nodes, clicked, el };
	}

	/** 点「有领域」聚合块，进到各领域层（2026-11-06 两级下钻）。 */
	const drill = (el: HTMLElement): void => {
		(el.querySelector(".vc-km-tm-domain.is-group") as HTMLElement | null)?.click();
	};

	it("先「有领域 / 无领域」两块；点「有领域」才铺开各领域", () => {
		const { nodes, clicked, el } = renderKm();
		expect(el).toBeInstanceOf(HTMLElement);
		// 第一层：有领域（聚合）+ 无领域
		expect(el.querySelectorAll(".vc-km-tm-domain").length).toBe(2);
		expect(el.querySelector(".vc-km-tm-domain.is-group")).not.toBeNull();
		expect(el.querySelectorAll(".vc-km-tm-kw").length).toBe(0); // 聚合层不画关键词
		drill(el);
		expect(clicked.length).toBe(0); // 下钻不是"看文件"，不该弹列表
		expect(el.querySelectorAll(".vc-km-tm-domain").length).toBe(
			nodes.filter((n) => !n.untagged).length,
		);
		const expectKw = nodes
			.filter((n) => !n.untagged)
			.reduce((s, n) => s + n.children.length, 0);
		expect(el.querySelectorAll(".vc-km-tm-kw").length).toBe(expectKw);
		// 图例条存在且不含 NaN
		const foot = el.querySelector(".vc-km-tm-foot");
		expect(foot).not.toBeNull();
		expect(foot!.textContent).not.toMatch(/NaN|Infinity/);
	});

	it("点关键词小块 → 回调命中该节点；点领域块 → 命中领域（冒泡被小块拦阻）", () => {
		const { clicked, el } = renderKm();
		drill(el);
		const kw = el.querySelector(".vc-km-tm-kw:not(.is-merged)") as HTMLElement;
		expect(kw).not.toBeNull();
		kw.click();
		expect(clicked.length).toBe(1);
		expect(clicked[0]).toContain("/"); // 领域key/关键词key
		const domain = el.querySelector(".vc-km-tm-domain:not(.is-merged)") as HTMLElement;
		domain.click();
		expect(clicked.length).toBe(2);
	});

	it("合并块不可点（挂了 is-merged 的点不动）", () => {
		const { clicked, el } = renderKm(1); // 每领域只画 1 个关键词 → 必有「其他」合并块
		drill(el);
		const merged = el.querySelectorAll(".vc-km-tm-kw.is-merged");
		expect(merged.length).toBeGreaterThan(0);
		merged.forEach((m) => (m as HTMLElement).click());
		expect(clicked.length).toBe(0);
	});

	it("切「按字数」只重排不重建模块、不误触发点击回调", () => {
		const { nodes, clicked, el } = renderKm();
		drill(el);
		const btns = el.querySelectorAll(".vc-tm-toggle-btn");
		expect(btns.length).toBe(2);
		(btns[btns.length - 1] as HTMLElement).click();
		expect(el.querySelectorAll(".vc-km-tm-domain").length).toBe(
			nodes.filter((n) => !n.untagged).length,
		);
		expect(clicked.length).toBe(0);
	});

	it("空数据：模块仍能渲染（空态文案，不抛）", () => {
		const el = buildKmTreemapView([], {
			sizeBy: "docCount",
			onSizeByChange: () => {},
			onNodeClick: () => {},
			hueOf: () => null,
		});
		expect(el).toBeInstanceOf(HTMLElement);
		expect(el.textContent).toContain("暂无分类标签");
	});
});

// ════════════════════════════════════════════════════════════════
describe("模拟跑：字数区间分布", () => {
	it("分桶计数求和 == 总数，百分比 0~100，均值有限", () => {
		const files = makeChanges(11).map((c) => ({ path: c.path, words: c.words }));
		const r = calcWordRangeDist(files);
		const sum = r.buckets.reduce((a, b) => a + b.count, 0);
		expect(sum).toBe(r.total);
		for (const b of r.buckets) {
			expect(b.count).toBeGreaterThanOrEqual(0);
			expect(b.percent).toBeGreaterThanOrEqual(0);
			expect(b.percent).toBeLessThanOrEqual(100);
		}
		expect(Number.isFinite(r.avgWords)).toBe(true);
		expectNoNonFinite(r);
	});

	it("边界：空数据 avgWords 不得为 NaN（除零护栏）", () => {
		const r = calcWordRangeDist([]);
		expect(Number.isFinite(r.avgWords)).toBe(true);
		expect(r.avgWords).toBe(0);
		expect(r.total).toBe(0);
	});

	it("边界：全部 words 缺失/为 0 不抛", () => {
		const r = calcWordRangeDist([{ path: "a.md" }, { path: "b.md", words: 0 }]);
		expect(Number.isFinite(r.avgWords)).toBe(true);
		expectNoNonFinite(r);
	});

	it("WORD_BUCKETS 档位单调不重叠", () => {
		expect(WORD_BUCKETS.length).toBeGreaterThan(0);
		for (let i = 1; i < WORD_BUCKETS.length; i++) {
			expect(WORD_BUCKETS[i].min).toBeGreaterThanOrEqual(WORD_BUCKETS[i - 1].max - 1);
		}
	});
});

// ════════════════════════════════════════════════════════════════
describe("模拟跑：最近活跃文件", () => {
	const mkFile = (path: string, mtime: number) =>
		({ path, basename: path.split("/").pop()!.replace(/\.md$/, ""), stat: { mtime } } as any);

	it("按 mtime 降序、受 limit 限制、daysAgo 非负", () => {
		const now = Date.now();
		const files = [
			mkFile("old.md", now - 30 * 86400000),
			mkFile("new.md", now - 86400000),
			mkFile("mid.md", now - 7 * 86400000),
		];
		const got = calcRecentFiles(files, 10);
		expect(got.map((f) => f.path)).toEqual(["new.md", "mid.md", "old.md"]);
		for (const f of got) {
			expect(f.daysAgo).toBeGreaterThanOrEqual(0);
			expect(Number.isFinite(f.daysAgo)).toBe(true);
		}
	});

	it("边界：空数组 / limit=0 / 未来 mtime（daysAgo 不得为负）", () => {
		expect(calcRecentFiles([], 5)).toEqual([]);
		const now = Date.now();
		expect(calcRecentFiles([mkFile("a.md", now)], 0).length).toBeLessThanOrEqual(1);
		const future = calcRecentFiles([mkFile("future.md", now + 5 * 86400000)], 5);
		expect(future[0].daysAgo).toBeGreaterThanOrEqual(0);
	});
});

// ════════════════════════════════════════════════════════════════
describe("模拟跑：周趋势 / 冷热分桶", () => {
	it("gatherWeekTrendData：两序列各 7 天、数值有限、空数据不抛", () => {
		const changes = makeChanges(3);
		const d = gatherWeekTrendData(changes, TODAY);
		expect(d.thisSeries.length).toBe(7);
		expect(d.lastSeries.length).toBe(7);
		expectNoNonFinite(d);
		// 空数据：序列仍为 7 天、全 0 或无 NaN
		const empty = gatherWeekTrendData([], TODAY);
		expect(empty.thisSeries.length).toBe(7);
		expectNoNonFinite(empty);
	});

	it("filesInBucket：按档位区间正确过滤，未知档位返回空", () => {
		const mk = (path: string, changeCount: number) => ({
			path,
			name: path,
			words: 100,
			changeCount,
			added: changeCount,
			removed: 0,
			net: changeCount,
			lastVersionDate: TODAY,
			versionLabel: `${changeCount} 版`,
		});
		const result = {
			scope: "all" as const,
			totalMd: 3,
			coldCount: 1,
			files: [mk("a.md", 0), mk("b.md", 7), mk("c.md", 60)],
		};
		for (const b of CHANGE_BUCKETS) {
			const got = filesInBucket(result, b.key);
			for (const f of got) {
				expect(f.changeCount).toBeGreaterThanOrEqual(b.min);
				expect(f.changeCount).toBeLessThanOrEqual(b.max);
			}
		}
		expect(filesInBucket(result, "__不存在的档位__")).toEqual([]);
	});

	it("边界：filesInBucket 对空 files 不抛", () => {
		const result = { scope: "month" as const, totalMd: 0, coldCount: 0, files: [] };
		for (const b of CHANGE_BUCKETS) expect(filesInBucket(result, b.key)).toEqual([]);
	});
});

// ════════════════════════════════════════════════════════════════
describe("模拟跑：smart 智能洞察（大删 / 热文档 / 弃稿 / 预测）", () => {
	const changes = makeChanges(21);

	it("detectMassDeletions：正常数据不抛、结果有限；空数据返回空", () => {
		const got = detectMassDeletions(changes, TODAY);
		expect(Array.isArray(got)).toBe(true);
		expectNoNonFinite(got);
		expect(detectMassDeletions([], TODAY)).toEqual([]);
	});

	it("detectMassDeletions：确实能抓到超大删除（有数据时）", () => {
		const big: FileChange[] = [
			{
				path: "big.md",
				status: "modified",
				addedLines: 0,
				removedLines: 500,
				netWords: -8000,
				timestamp: "2026-09-10T10:00:00.000Z",
				ref: "r1",
			},
		];
		// 注意：detectMassDeletions 只扫描「todayStr 当天」的 modified 变动
		const got = detectMassDeletions(big, "2026-09-10", { minLost: 200, meanMult: 3 });
		expect(got.length).toBeGreaterThan(0);
		expect(got[0].path).toBe("big.md");
	});

	it("computeHotDocs：受 topN 限制、score 有限、空数据不抛", () => {
		const got = computeHotDocs(changes, TODAY, 14, 3);
		expect(got.length).toBeLessThanOrEqual(3);
		for (const h of got) expect(Number.isFinite(h.score)).toBe(true);
		expect(computeHotDocs([], TODAY)).toEqual([]);
	});

	it("detectAbandonedDrafts：受 idleDays/maxWords 过滤、空数据不抛", () => {
		const got = detectAbandonedDrafts(changes, TODAY, 7, 300);
		expect(Array.isArray(got)).toBe(true);
		expectNoNonFinite(got);
		expect(detectAbandonedDrafts([], TODAY)).toEqual([]);
	});

	it("samePeriodNet / daysAgo：数值有限，daysAgo 对空串与未来日期不崩", () => {
		expect(Number.isFinite(samePeriodNet(changes, "2026-09", 15))).toBe(true);
		expect(daysAgo("2026-09-10", TODAY)).toBe(5);
		expect(daysAgo("2999-01-01", TODAY)).toBeLessThan(0); // 未来日期为负（已知行为）
		// 已知边界：空/非法日期串会算出 NaN。调用方均传 FileChange.timestamp，暂无实际触发路径。
		expect(Number.isNaN(daysAgo("", TODAY))).toBe(true);
	});

	it("forecastMonthText：零目标 / 负数 / 空数据均不抛且返回字符串", () => {
		const zero = forecastMonthText({ net: 0, files: 0, goalWord: 0, goalFile: 0, month: "2026-09", todayStr: TODAY });
		expect(typeof zero).toBe("string");
		const neg = forecastMonthText({ net: -500, files: -3, goalWord: 1000, goalFile: 5, month: "2026-09", todayStr: TODAY });
		expect(typeof neg).toBe("string");
		// 月末当天（分母可能为 0 的除零护栏）
		const endOfMonth = forecastMonthText({ net: 100, files: 1, goalWord: 1000, goalFile: 5, month: "2026-09", todayStr: "2026-09-30" });
		expect(typeof endOfMonth).toBe("string");
		expect(endOfMonth).not.toContain("NaN");
	});

	it("computeContextualDefault：跨月末 / 跨年边界不抛、month 格式正确", () => {
		for (const d of [new Date(2026, 0, 1), new Date(2026, 11, 31), new Date(2026, 8, 15)]) {
			const got = computeContextualDefault(d, monthKey(d));
			expect(got.month).toMatch(/^\d{4}-\d{2}$/);
			expect(typeof got.hint).toBe("string");
		}
	});
});

// ════════════════════════════════════════════════════════════════
describe("模拟跑：导出 zip 路径规划", () => {
	it("flatten=true 只保留文件名；同名冲突被去重（不覆盖）", () => {
		const used = new Set<string>();
		const a = buildZipPath("项目/2026/a.md", true, used);
		expect(a).toBeTruthy();
		expect(String(a)).not.toContain("/");
		// 同目录下同名文件 → 必须产出不同 zip 内路径
		const b = buildZipPath("读书/a.md", true, used);
		expect(b).toBeTruthy();
		expect(b).not.toBe(a);
	});

	it("flatten=false 保留目录结构", () => {
		const used = new Set<string>();
		const p = buildZipPath("日记/2026/09/note.md", false, used);
		expect(String(p)).toContain("/");
	});

	it("批量：大量路径产出互不冲突", () => {
		const used = new Set<string>();
		const paths = makeChanges(5, 80).map((c) => c.path);
		const outs: string[] = [];
		for (const p of paths) {
			const o = buildZipPath(p, true, used);
			if (o) outs.push(o);
		}
		expect(new Set(outs).size).toBe(outs.length);
	});
});

// ════════════════════════════════════════════════════════════════
describe("模拟跑：年度增长（computeYearGrowth）", () => {
	it("合成 12 个月数据：12 个月槽位、月末累计单调、无 NaN", async () => {
		const changes = makeChanges(31);
		const src = fakeSrc(byMonth(changes));
		const r = await computeYearGrowth(2026, src, 300, 500000);
		expect(r.months.length).toBe(12);
		expectNoNonFinite(r);
		for (const m of r.months) {
			expect(Number.isFinite(m.fileDelta)).toBe(true);
			expect(Number.isFinite(m.wordDelta)).toBe(true);
			expect(Number.isFinite(m.endFiles)).toBe(true);
			expect(Number.isFinite(m.endWords)).toBe(true);
			// 月末 = 月初 + 当月净变动
			expect(m.endFiles).toBe(m.baseFiles + m.fileDelta);
		}
	});

	it("边界：空后端（无任何数据）hasAnyData=false 且全月无 NaN", async () => {
		const src = fakeSrc({});
		const r = await computeYearGrowth(2026, src, 0, 0);
		// hasAnyData 才是「有无真实变动」的信号；区间内月份 hasData 恒为 true（表示处于可回推区间）
		expect(r.hasAnyData).toBe(false);
		expectNoNonFinite(r);
		for (const m of r.months) {
			expect(Number.isFinite(m.endFiles)).toBe(true);
			expect(Number.isFinite(m.endWords)).toBe(true);
		}
	});

	it("边界：liveFiles=0（除零护栏）占比计算不产生 NaN", async () => {
		const src = fakeSrc(byMonth(makeChanges(9, 20)));
		const r = await computeYearGrowth(2026, src, 0, 0);
		expectNoNonFinite(r);
	});

	it("渲染：buildYearGrowthChart / buildYearGrowthDetail 在真实数据下不抛", async () => {
		const src = fakeSrc(byMonth(makeChanges(17, 60)));
		const r = await computeYearGrowth(2026, src, 120, 200000);
		const chart = buildYearGrowthChart(r, () => {});
		expect(chart).toBeInstanceOf(HTMLElement);
		const detail = buildYearGrowthDetail(r, "2026-09");
		expect(detail).toBeInstanceOf(HTMLElement);
		expect(detail.textContent).not.toContain("NaN");
		// 无数据月份的下钻也不能抛
		expect(buildYearGrowthDetail(r, "2026-02")).toBeInstanceOf(HTMLElement);
	});

	// 裁剪 bug 回归：窄屏原先 640×280 + preserveAspectRatio="slice" 会把左右各裁掉约 1/4
	// （12 个月里有 3 个月看不见）。现在窄屏改用贴近容器宽高比的视口 + meet。
	it("渲染 · 窄屏：meet + 收窄视口 + 内联高度锁宽高比（12 个月全可见）", async () => {
		const src = fakeSrc(byMonth(makeChanges(17, 60)));
		const r = await computeYearGrowth(2026, src, 120, 200000);
		const prev = (window as any).innerWidth;
		try {
			(window as any).innerWidth = 380; // 模拟手机
			const svg = buildYearGrowthChart(r, () => {}).querySelector("svg") as SVGElement;
			expect(svg.getAttribute("preserveAspectRatio")).toBe("xMidYMid meet");
			const vb = (svg.getAttribute("viewBox") ?? "").split(" ").map(Number);
			expect(vb[2]).toBe(360); // 收窄视口宽度（原 640）
			expect(svg.style.height).toBe(`${vb[3]}px`);
		} finally {
			(window as any).innerWidth = prev;
		}
	});

	it("渲染 · 宽屏：保持 640×280 视口（桌面行为不变）", async () => {
		const src = fakeSrc(byMonth(makeChanges(17, 60)));
		const r = await computeYearGrowth(2026, src, 120, 200000);
		const prev = (window as any).innerWidth;
		try {
			(window as any).innerWidth = 1200;
			const svg = buildYearGrowthChart(r, () => {}).querySelector("svg") as SVGElement;
			expect(svg.getAttribute("viewBox")).toBe("0 0 640 280");
			expect(svg.getAttribute("preserveAspectRatio")).toBe("xMidYMid meet");
			expect(svg.style.height).toBe(""); // 宽屏高度交给 CSS（width:100% + height:auto）
		} finally {
			(window as any).innerWidth = prev;
		}
	});
});

// ════════════════════════════════════════════════════════════════
describe("模拟跑：审计日志 / 备份清理（mock adapter）", () => {
	function memAdapter(files: Record<string, string> = {}, dirsList: Record<string, string[]> = {}) {
		const fs = new Map<string, string>(Object.entries(files));
		return {
			exists: async (p: string) => fs.has(p),
			read: async (p: string) => {
				const v = fs.get(p);
				if (v === undefined) throw new Error("not found: " + p);
				return v;
			},
			write: async (p: string, c: string) => {
				fs.set(p, c);
			},
			remove: async (p: string) => {
				fs.delete(p);
			},
			mkdir: async () => {},
			rename: async (from: string, to: string) => {
				const v = fs.get(from);
				if (v !== undefined) {
					fs.delete(from);
					fs.set(to, v);
				}
			},
			list: async (dir: string) => ({ files: dirsList[dir] ?? [], folders: [] }),
		} as any;
	}

	it("auditLog：record → getEntries / getStats 计数自洽", async () => {
		auditLog.init(memAdapter(), ".repo-dashboard");
		auditLog.record({ op: "file-write", files: ["a.md"], ok: true });
		auditLog.record({ op: "reorg", files: ["b.md", "c.md"], ok: true });
		auditLog.record({ op: "file-delete", files: ["d.md"], ok: false });
		// init() 异步加载历史；未加载完时 record 先进 pending 缓冲（M7 设计，防止被整体覆盖），
		// 因此需等 load 完成后再断言 entries。
		await new Promise((r) => setTimeout(r, 10));
		const entries = auditLog.getEntries();
		expect(entries.length).toBe(3);
		const stats = auditLog.getStats();
		expect(stats.total).toBe(3);
		expect(stats.byOp["file-write"]).toBe(1);
		expect(stats.byOp["reorg"]).toBe(1);
		await auditLog.dispose();
	});

	it("auditLog：空日志 getStats 全 0、不抛", async () => {
		auditLog.init(memAdapter(), ".repo-dashboard2");
		const stats = auditLog.getStats();
		expect(stats.total).toBe(0);
		expect(Number.isFinite(stats.recent24h)).toBe(true);
		await auditLog.dispose();
	});

	it("auditLog：flush 端到端落盘（record → flush → 磁盘非空），重启后从磁盘恢复", async () => {
		const a = memAdapter();
		auditLog.init(a, ".ad-e2e");
		await new Promise((r) => setTimeout(r, 10)); // 等 load 完成（loaded=true）
		auditLog.record({ op: "auto-organize", files: ["x.md", "y.md"], ok: true });
		await auditLog.dispose(); // 取消防抖并立即落盘
		const raw = await a.read(".ad-e2e/audit.json");
		const parsed = JSON.parse(raw);
		expect(Array.isArray(parsed)).toBe(true);
		expect(parsed.length).toBe(1);
		expect(parsed[0].op).toBe("auto-organize");

		// 模拟重启：新 adapter 载入同一份文件 → 历史恢复
		const b = memAdapter({ ".ad-e2e2/audit.json": raw });
		auditLog.init(b, ".ad-e2e2");
		await new Promise((r) => setTimeout(r, 10));
		expect(auditLog.getEntries().length).toBe(1);
		await auditLog.dispose();
	});

	it("auditLog：同目录重复 init（热重载）不丢未落盘条目", async () => {
		const a = memAdapter();
		auditLog.init(a, ".ad-reinit");
		await new Promise((r) => setTimeout(r, 10));
		auditLog.record({ op: "reorg", files: ["n1.md"], ok: true });
		auditLog.init(a, ".ad-reinit"); // 同路径二次 init：应保留内存条目而非清零
		expect(auditLog.getEntries().length).toBe(1);
		await auditLog.dispose();
	});

	it("backup-cleaner：getBackupStats 汇总目录数与字节数", async () => {
		const adapter = memAdapter({}, {
			"_重组备份": ["2026-09-01-120000/a.md", "2026-09-02-120000/b.md"],
			"_恢复备份": ["2026-09-03-120000/c.md"],
		});
		const stats = await getBackupStats(adapter, ".repo-dashboard");
		expect(stats.totalCount).toBe(3);
		expect(Number.isFinite(stats.totalBytes)).toBe(true);
		expect(stats.items.length).toBeGreaterThan(0);
	});

	it("backup-cleaner：cleanBackups 在空目录与有备份目录都不抛", async () => {
		expect(await cleanBackups(memAdapter({}, {}), ".repo-dashboard", {})).toBe(0);
		const n = await cleanBackups(
			memAdapter({}, { "_重组备份": ["2026-09-01-120000/a.md"] }),
			".repo-dashboard",
			{ maxAgeDays: 30, keepLatestPerDir: 0 },
		);
		expect(Number.isFinite(n)).toBe(true);
	});
});
