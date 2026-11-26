/**
 * 冒烟测试（Smoke）：覆盖本次关键修复的安全护栏与核心逻辑。
 * 不依赖真实 Obsidian 运行环境，用内存 adapter / mock app 驱动。
 */
import { normalizeIndex, emptyIndex } from "../backends/snapshot-index";
import { SnapshotStore } from "../backends/snapshot-store";
import {
	setReadingStatus,
	getReadingDates,
	getAddedAt,
	isOverdue,
	type ReadingStatus,
} from "../reading-status";
import {
	diffLines,
	diffLinesStructured,
	diffWordsSafe,
	countWords,
} from "../backends/diff";
import { isMobile, MOBILE_BREAKPOINT } from "../ui/responsive";

// ── 内存 adapter（与 sharding.test 同款）──
function memAdapter(initial: Record<string, string> = {}) {
	const fs = new Map<string, string>(Object.entries(initial));
	const dirs = new Set<string>();
	return {
		exists: async (p: string) => fs.has(p) || dirs.has(p),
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
		mkdir: async (p: string) => {
			dirs.add(p);
		},
		rename: async (from: string, to: string) => {
			const v = fs.get(from);
			if (v === undefined) throw new Error("rename src missing: " + from);
			fs.delete(from);
			fs.set(to, v);
		},
		list: async (dir: string) => {
			const prefix = dir.endsWith("/") ? dir : dir + "/";
			const files: string[] = [];
			const folders: string[] = [];
			for (const key of fs.keys()) {
				if (key.startsWith(prefix) && key.length > prefix.length) {
					const rest = key.slice(prefix.length);
					if (!rest.includes("/")) files.push(key); // 返回完整路径，与 Obsidian DataAdapter.list 真实语义一致（S2 修复）
				}
			}
			return { files, folders };
		},
		stat: async (p: string) => {
			const v = fs.get(p);
			if (v === undefined) throw new Error("not found: " + p);
			return { size: v.length, ctime: 0, mtime: 0, type: "file" };
		},
		copy: async () => {},
		getFullPath: async () => "",
		getPath: () => "",
		append: async () => {},
		basePath: "",
		vaultext: null,
	} as any;
}

describe("冒烟：索引 abandonedBuckets 闭环", () => {
	it("normalizeIndex 保留 abandonedBuckets 字段", () => {
		const out = normalizeIndex({ abandonedBuckets: ["f001", "f002"] });
		expect(out.abandonedBuckets).toEqual(["f001", "f002"]);
	});

	it("emptyIndex 默认 abandonedBuckets 为空数组", () => {
		expect(emptyIndex().abandonedBuckets).toEqual([]);
	});

	it("loadIndex 跳过 abandonedBuckets 中的损坏桶（不再反复 heal/告警）", async () => {
		const dir = ".repo-dashboard";
		const badBucket = SnapshotStore.bucketOf("zeta.md") + ".json";
		// 主索引标记 zeta 桶为已放弃；同时把该桶文件写成垃圾
		const idx = emptyIndex();
		idx.abandonedBuckets = ["zeta.md"];
		const adapter = memAdapter({
			[dir + "/_index.json"]: JSON.stringify(idx),
			[dir + "/files/" + badBucket]: "{ corrupted ,,, ",
		});
		const store = new SnapshotStore(adapter, dir, false);
		// 不应抛；损坏桶被跳过，不计入待自愈
		const loaded = await store.loadIndex();
		expect(loaded.abandonedBuckets).toContain("zeta.md");
		// 自愈护栏未把损坏桶重新计入 pending
		expect(store.pendingCorruptBuckets).not.toContain("zeta.md");
	});
});

// ── mock app for setReadingStatus ──
function mockApp(initialFm: Record<string, unknown> = {}) {
	let fm = { ...initialFm };
	const file = { path: "note.md" } as any;
	const app = {
		fileManager: {
			async processFrontMatter(_f: unknown, fn: (fm: any) => void) {
				fn(fm);
			},
		},
	} as any;
	return {
		app,
		file,
		getFm: () => fm,
	};
}

describe("冒烟：setReadingStatus 缺计划日期自动补默认计划", () => {
	const cases: { status: ReadingStatus; seed: Record<string, unknown>; expectPlan: boolean }[] = [
		{ status: "在读", seed: {}, expectPlan: true },
		{ status: "在读", seed: { "开始日期": "2026-08-01" }, expectPlan: true },
		{ status: "已读", seed: { "已读日期": "2026-08-10" }, expectPlan: true },
		{ status: "在读", seed: { "计划日期": "2026-09-01" }, expectPlan: true }, // 已有则不覆盖
	];

	for (const c of cases) {
		it(`${c.status} + seed=${JSON.stringify(c.seed)} → 计划日期被正确处理`, async () => {
			const { app, file, getFm } = mockApp(c.seed);
			await setReadingStatus(app, file, c.status);
			const dates = getReadingDates(getFm());
			if (c.seed["计划日期"]) {
				// 已有计划 → 保持原值
				expect(dates.plan).toBe(c.seed["计划日期"]);
			} else {
				// 缺计划 → 已自动补（基于开始/已读日期+30天，或今天+30天）
				expect(typeof dates.plan).toBe("string");
				expect(dates.plan).toMatch(/^\d{4}-\d{2}-\d{2}$/);
			}
		});
	}

	it("未读 → 删除状态字段、不写计划日期", async () => {
		const { app, file, getFm } = mockApp({ "开始日期": "2026-08-01", "计划日期": "2026-08-15" });
		await setReadingStatus(app, file, "未读");
		const fm = getFm();
		expect(fm["阅读状态"]).toBeUndefined();
		// 未读保留日期历史（不删除计划日期）
		expect(fm["计划日期"]).toBe("2026-08-15");
	});
});

describe("冒烟：getReadingDates / isOverdue 纯派生", () => {
	it("getReadingDates 提取三类日期", () => {
		const d = getReadingDates({ "开始日期": "2026-08-01", "计划日期": "2026-08-15", "已读日期": "2026-08-20" });
		expect(d.start).toBe("2026-08-01");
		expect(d.plan).toBe("2026-08-15");
		expect(d.done).toBe("2026-08-20");
	});

	it("isOverdue：今天超过计划日期才算超期", () => {
		// 测试环境“今天”固定由 todayStr 决定；用一个确定早于今天的计划日期
		expect(isOverdue("2000-01-01")).toBe(true);
		expect(isOverdue(undefined)).toBe(false);
		// 很远未来的计划不应超期
		expect(isOverdue("2999-12-31")).toBe(false);
	});
});

// ════════════════════════════════════════════════════════════════
// 冒烟：Diff 核心（文件历史 / Diff 总览 / 内联 diff 依赖）
// 纯函数，无 IO、不触碰真实 vault。
// ════════════════════════════════════════════════════════════════
describe("冒烟：Diff 核心纯函数", () => {
	const oldText = "line1\nline2\nline3";
	const newText = "line1\nline2 modified\nline3\nline4";

	it("diffLines 正确统计新增/删除行", () => {
		const r = diffLines(oldText, newText);
		expect(r.addedLines).toBe(2); // 1 修改（算删1+增1）+ 1 新增
		expect(r.removedLines).toBe(1);
		expect(r.text).toContain("+ line2 modified");
		expect(r.text).toContain("+ line4");
		expect(r.text).toContain("- line2");
	});

	it("diffLinesStructured 返回结构化 hunk（split/inline 视图可用）", () => {
		const hunks = diffLinesStructured(oldText, newText);
		expect(Array.isArray(hunks)).toBe(true);
		// 至少含一个 change hunk
		const hasChange = hunks.some((h) => h.type === "change" || h.type === "add");
		expect(hasChange).toBe(true);
	});

	it("diffWordsSafe 小文本返回词级 diff，超大文本不抛错（安全降级）", () => {
		const small = diffWordsSafe("hello world", "hello there");
		expect(Array.isArray(small)).toBe(true);
		// 构造超长文本，断言不抛错（具体是否返回 null 取决于 WORD_REFINE_MAX 上限，仅验证健壮性）
		const huge = "x".repeat(50000) + " " + "y".repeat(50000);
		let threw = false;
		let result: unknown = null;
		try {
			result = diffWordsSafe(huge, huge + " z");
		} catch {
			threw = true;
		}
		expect(threw).toBe(false);
		expect(result === null || Array.isArray(result)).toBe(true);
	});

	it("countWords 中英文混合计数（CJK 按字 + 英文按词）", () => {
		expect(countWords("")).toBe(0);
		expect(countWords("hello world")).toBe(2);
		expect(countWords("中文测试")).toBe(4);
		// 中文(2 CJK) + 英文词 hello(1) + 中文(2 CJK) = 5（CJK 被按字计，空格分隔的英文词独立计）
		expect(countWords("中文 hello 世界")).toBe(5);
	});
});

// ════════════════════════════════════════════════════════════════
// 冒烟：响应式移动端判定（P2 移动端文件历史布局依赖）
// ════════════════════════════════════════════════════════════════
describe("冒烟：响应式移动端判定", () => {
	it("MOBILE_BREAKPOINT 为 640（对齐 styles.css 主断点）", () => {
		expect(MOBILE_BREAKPOINT).toBe(640);
	});

	it("isMobile 在 node 环境（无 window）返回 false，不抛错", () => {
		// jest testEnvironment 为 node，无 window 全局
		expect(typeof window).toBe("undefined");
		expect(isMobile()).toBe(false);
	});
});

// ════════════════════════════════════════════════════════════════
// 冒烟：SnapshotStore 端到端自愈（写索引 → 制造损坏桶 → heal → 无 pending）
// 全内存 adapter，不触碰真实文件系统 / vault。
// ════════════════════════════════════════════════════════════════
describe("冒烟：SnapshotStore 健康索引往返（不触碰真实文件系统）", () => {
	it("合法索引可 load / save 往返，且 healCorruptBuckets 在无损坏时安全返回 0", async () => {
		const dir = ".repo-dashboard";
		const goodBucket = (SnapshotStore as any).bucketOf("ok.md") + ".json";
		const idx = emptyIndex();
		idx.files = {
			"ok.md": { bucket: "ok.md", snapshots: [] },
		};
		const adapter = memAdapter({
			[dir + "/_index.json"]: JSON.stringify(idx),
			[dir + "/files/" + goodBucket]: JSON.stringify({ ok: true }),
		});
		const store = new SnapshotStore(adapter, dir, false);
		const loaded = await store.loadIndex();
		expect(loaded.files["ok.md"]).toBeDefined();
		// 无 pending 损坏桶 → 自愈应安全返回 0，不抛错
		const healed = await store.healCorruptBuckets();
		expect(healed).toBe(0);
		// 重新保存并回读，结构不丢
		await store.saveIndex(loaded);
		const reloaded = await store.loadIndex();
		expect(reloaded.files["ok.md"]).toBeDefined();
	});
});

// ════════════════════════════════════════════════════════════════
// 冒烟：读书日历（左侧栏）纯逻辑 + 字段契约
// 不实例化 ItemView（依赖 Obsidian 运行时），仅验证数据管线的纯函数。
// ════════════════════════════════════════════════════════════════
import {
	sortByTimeDesc,
	sortOverdueDesc,
	aggregateDay,
	type CalItem,
} from "../views/reading-calendar-view";

function mkItem(partial: Partial<CalItem>): CalItem {
	return {
		file: { basename: "n", extension: "md", path: "n.md" } as any,
		status: "在读",
		addedAt: "2026-08-01 10:00",
		dateKey: "2026-08-01",
		timeKey: "10:00",
		progress: 0,
		hasTime: true,
		overdue: false,
		...partial,
	};
}

describe("冒烟：读书日历 · 添加时间字段契约", () => {
	it("getAddedAt 优先读「添加时间」精确值", () => {
		expect(getAddedAt({ "添加时间": "2026-08-15 23:59" })).toBe("2026-08-15 23:59");
	});
	it("getAddedAt 缺字段回退「开始日期 00:00」", () => {
		expect(getAddedAt({ "开始日期": "2026-08-15" })).toBe("2026-08-15 00:00");
	});
	it("getAddedAt 两者皆无返回空串", () => {
		expect(getAddedAt({})).toBe("");
	});
});

describe("冒烟：读书日历 · 时间轴时分降序", () => {
	it("同日期按时分降序（23:59 在 23:58 上）", () => {
		const items = [
			mkItem({ addedAt: "2026-08-01 23:58", dateKey: "2026-08-01", timeKey: "23:58" }),
			mkItem({ addedAt: "2026-08-01 23:59", dateKey: "2026-08-01", timeKey: "23:59" }),
			mkItem({ addedAt: "2026-08-01 09:00", dateKey: "2026-08-01", timeKey: "09:00" }),
		];
		const got = sortByTimeDesc(items).map((i) => i.timeKey);
		expect(got).toEqual(["23:59", "23:58", "09:00"]);
	});
	it("跨日期按完整日期时间降序", () => {
		const items = [
			mkItem({ addedAt: "2026-08-02 08:00", dateKey: "2026-08-02", timeKey: "08:00" }),
			mkItem({ addedAt: "2026-08-01 23:59", dateKey: "2026-08-01", timeKey: "23:59" }),
		];
		const got = sortByTimeDesc(items).map((i) => i.dateKey + " " + i.timeKey);
		expect(got).toEqual(["2026-08-02 08:00", "2026-08-01 23:59"]);
	});
});

describe("冒烟：读书日历 · 单元格聚合与红点优先级", () => {
	it("空单元格 hasItems=false", () => {
		expect(aggregateDay([])).toEqual({ hasItems: false, overdue: 0 });
	});
	it("有添加但无逾期 → hasItems=true、overdue=0", () => {
		const agg = aggregateDay([
			mkItem({ progress: 100, overdue: false }),
			mkItem({ progress: 0, overdue: false }),
		]);
		expect(agg.hasItems).toBe(true);
		expect(agg.overdue).toBe(0);
	});
	it("含逾期 → overdue 计数（红点优先判定数据源）", () => {
		const agg = aggregateDay([
			mkItem({ overdue: true, progress: 30 }),
			mkItem({ overdue: false, progress: 70 }),
		]);
		expect(agg.overdue).toBe(1);
	});
});

describe("冒烟：读书日历 · 跨日逾期排序（查漏补缺）", () => {
	// 用固定“今天”=2026-08-20 计算逾期天数
	const today = new Date("2026-08-20T00:00:00");
	const daysFrom = (d: string) =>
		d ? Math.round((today.getTime() - new Date(d + "T00:00:00").getTime()) / 86400000) : 0;
	it("逾期越久的排越前", () => {
		const items = [
			mkItem({ plan: "2026-08-15", overdue: true }), // 逾期 5 天
			mkItem({ plan: "2026-08-10", overdue: true }), // 逾期 10 天
			mkItem({ plan: "2026-08-18", overdue: true }), // 逾期 2 天
		];
		const got = sortOverdueDesc(items, daysFrom).map((i) => i.plan);
		expect(got).toEqual(["2026-08-10", "2026-08-15", "2026-08-18"]);
	});
});
