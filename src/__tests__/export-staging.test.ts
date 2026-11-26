import {
	ExportStagingStore,
	computeStaged,
	exportableItems,
	advanceBaseline,
	clearStaging,
	resetExcluded,
	saveExcluded,
	shiftBaselineTo,
	isoDaysAgo,
	type StagingState,
	type StagedItem,
} from "../ui/export-staging";
import type { ChangeSource, FileChange } from "../models";

/** 内存版 DataAdapter，仅实现 ExportStagingStore 实际用到的方法。 */
class MemAdapter {
	files = new Map<string, string>();
	dirs = new Set<string>();
	async exists(p: string): Promise<boolean> {
		return this.files.has(p) || this.dirs.has(p);
	}
	async read(p: string): Promise<string> {
		const c = this.files.get(p);
		if (c === undefined) throw new Error("ENOENT: " + p);
		return c;
	}
	async write(p: string, data: string): Promise<void> {
		this.files.set(p, data);
	}
	async mkdir(p: string): Promise<void> {
		this.dirs.add(p);
	}
}

/** 按 month 桶返回变动的假 ChangeSource。 */
function fakeSrc(monthChanges: Record<string, FileChange[]>): ChangeSource {
	return {
		type: "snapshot",
		getFileChanges: async (opts: { month: string }) => monthChanges[opts.month] ?? [],
	} as unknown as ChangeSource;
}

function ch(p: Partial<FileChange> & Pick<FileChange, "path" | "timestamp" | "ref">): FileChange {
	return {
		status: "modified",
		addedLines: 0,
		removedLines: 0,
		netWords: 0,
		...p,
	} as FileChange;
}

const BASELINE_AT = "2026-09-01T00:00:00.000Z";
const NOW = "2026-09-05T00:00:00.000Z";

describe("export-staging（增量导出暂存内核）", () => {
	describe("computeStaged：聚合 / 基线过滤 / 排序", () => {
		it("同文件多次变动聚合为一行，累计行数与净字数", async () => {
			const src = fakeSrc({
				"2026-09": [
					ch({ path: "a.md", timestamp: "2026-09-02T10:00:00.000Z", ref: "r1", addedLines: 5, removedLines: 2, netWords: 30 }),
					ch({ path: "a.md", timestamp: "2026-09-04T10:00:00.000Z", ref: "r2", addedLines: 3, removedLines: 1, netWords: 20 }),
					ch({ path: "b.md", status: "added", timestamp: "2026-09-03T10:00:00.000Z", ref: "r3", addedLines: 10, removedLines: 0, netWords: 100 }),
					ch({ path: "c.md", timestamp: "2026-08-31T10:00:00.000Z", ref: "r0" }), // 早于整体基线 → 跳过
				],
			});
			const items = await computeStaged(src, { baselineAt: BASELINE_AT, baseline: {}, excluded: [] }, NOW);
			expect(items).toHaveLength(2);
			const a = items.find((i) => i.path === "a.md")!;
			expect(a.addedLines).toBe(8);
			expect(a.removedLines).toBe(3);
			expect(a.netWords).toBe(50);
			expect(a.timestamp).toBe("2026-09-04T10:00:00.000Z"); // 末态取最新
			expect(a.ref).toBe("r2");
			const b = items.find((i) => i.path === "b.md")!;
			expect(b.status).toBe("added");
			expect(b.netWords).toBe(100);
			expect(items.find((i) => i.path === "c.md")).toBeUndefined();
		});

		it("按 timestamp 降序排列（最新在前）", async () => {
			const src = fakeSrc({
				"2026-09": [
					ch({ path: "old.md", timestamp: "2026-09-02T10:00:00.000Z", ref: "r1" }),
					ch({ path: "new.md", timestamp: "2026-09-04T10:00:00.000Z", ref: "r2" }),
				],
			});
			const items = await computeStaged(src, { baselineAt: BASELINE_AT, baseline: {}, excluded: [] }, NOW);
			expect(items.map((i) => i.path)).toEqual(["new.md", "old.md"]);
		});

		it("跨月扫描：基线之前的月份不扫、基线当月及之后都纳入", async () => {
			const src = fakeSrc({
				"2026-07": [ch({ path: "w.md", timestamp: "2026-07-15T10:00:00.000Z", ref: "r-1" })], // 早于基线 → 跳过
				"2026-08": [ch({ path: "x.md", timestamp: "2026-08-15T10:00:00.000Z", ref: "r0" })],
				"2026-09": [ch({ path: "y.md", timestamp: "2026-09-03T10:00:00.000Z", ref: "r1" })],
			});
			const items = await computeStaged(src, { baselineAt: "2026-08-01T00:00:00.000Z", baseline: {}, excluded: [] }, NOW);
			expect(items.map((i) => i.path).sort()).toEqual(["x.md", "y.md"]);
		});

		it("逐文件基线指纹：版本时间未越过已导出版本的变动被跳过，且返回 baselineTimestamp", async () => {
			const state: StagingState = {
				baselineAt: BASELINE_AT,
				baseline: { "b.md": "2026-09-03T12:00:00.000Z" },
				excluded: [],
			};
			const src = fakeSrc({
				"2026-09": [
					ch({ path: "a.md", timestamp: "2026-09-04T10:00:00.000Z", ref: "r2" }),
					ch({ path: "b.md", timestamp: "2026-09-03T10:00:00.000Z", ref: "r1" }), // <= 逐文件基线 → 跳过
				],
			});
			const items = await computeStaged(src, state, NOW);
			expect(items.find((i) => i.path === "b.md")).toBeUndefined();
			const a = items.find((i) => i.path === "a.md")!;
			expect(a.baselineTimestamp).toBeUndefined(); // a.md 无逐文件基线
		});

		it("取数抛出时该月被跳过而非整体崩（异常隔离）", async () => {
			const src = {
				type: "snapshot",
				getFileChanges: async (opts: { month: string }) => {
					if (opts.month === "2026-09") throw new Error("boom");
					return [] as FileChange[];
				},
			} as unknown as ChangeSource;
			await expect(
				computeStaged(src, { baselineAt: BASELINE_AT, baseline: {}, excluded: [] }, NOW),
			).resolves.toEqual([]);
		});
	});

	describe("exportableItems：删除文件不可导出", () => {
		it("过滤掉 status === deleted 的项", () => {
			const items: StagedItem[] = [
				{ path: "a.md", status: "modified", timestamp: "t1", ref: "r1", addedLines: 1, removedLines: 1, netWords: 0 },
				{ path: "b.md", status: "deleted", timestamp: "t2", ref: "r2", addedLines: 0, removedLines: 0, netWords: 0 },
				{ path: "c.md", status: "added", timestamp: "t3", ref: "r3", addedLines: 5, removedLines: 0, netWords: 50 },
			];
			const got = exportableItems(items);
			expect(got.map((i) => i.path)).toEqual(["a.md", "c.md"]);
		});
	});

	describe("advanceBaseline：仅推进成功导出的文件", () => {
		it("被勾选并导出的文件推进基线；未导出的手动排除项保留", async () => {
			const mem = new MemAdapter();
			const store = new ExportStagingStore(mem as any, ".repo-dashboard");
			const state: StagingState = { baselineAt: BASELINE_AT, baseline: {}, excluded: ["x.md"] };
			const exported: StagedItem[] = [
				{ path: "a.md", status: "modified", timestamp: "2026-09-04T10:00:00.000Z", ref: "r2", addedLines: 8, removedLines: 3, netWords: 50 },
			];
			const next = await advanceBaseline(store, state, exported, NOW);
			expect(next.baselineAt).toBe(BASELINE_AT);
			expect(next.baseline["a.md"]).toBe("2026-09-04T10:00:00.000Z");
			expect(next.excluded).toEqual(["x.md"]); // 未导出 → 保留
		});

		it("被导出的路径从手动排除中移除", async () => {
			const mem = new MemAdapter();
			const store = new ExportStagingStore(mem as any, ".repo-dashboard");
			const state: StagingState = { baselineAt: BASELINE_AT, baseline: {}, excluded: ["a.md"] };
			const exported: StagedItem[] = [
				{ path: "a.md", status: "modified", timestamp: NOW, ref: "r", addedLines: 0, removedLines: 0, netWords: 0 },
			];
			const next = await advanceBaseline(store, state, exported, NOW);
			expect(next.excluded).toEqual([]);
		});
	});

	describe("clearStaging：全部推进基线且清空排除（不可逆）", () => {
		it("把暂存项全部推进基线、排除项清零", async () => {
			const mem = new MemAdapter();
			const store = new ExportStagingStore(mem as any, ".repo-dashboard");
			const state: StagingState = { baselineAt: BASELINE_AT, baseline: {}, excluded: ["x.md"] };
			const staged: StagedItem[] = [
				{ path: "a.md", status: "modified", timestamp: "2026-09-04T10:00:00.000Z", ref: "r2", addedLines: 1, removedLines: 1, netWords: 0 },
				{ path: "b.md", status: "added", timestamp: "2026-09-03T10:00:00.000Z", ref: "r3", addedLines: 1, removedLines: 0, netWords: 0 },
			];
			const next = await clearStaging(store, state, staged, NOW);
			expect(next.baselineAt).toBe(BASELINE_AT);
			expect(next.baseline["a.md"]).toBe("2026-09-04T10:00:00.000Z");
			expect(next.baseline["b.md"]).toBe("2026-09-03T10:00:00.000Z");
			expect(next.excluded).toEqual([]);
		});
	});

	describe("重置 / 保存排除项", () => {
		it("resetExcluded：清空手动排除但不动基线", async () => {
			const mem = new MemAdapter();
			const store = new ExportStagingStore(mem as any, ".repo-dashboard");
			const state: StagingState = { baselineAt: BASELINE_AT, baseline: { "a.md": "t" }, excluded: ["a.md"] };
			const next = await resetExcluded(store, state);
			expect(next.excluded).toEqual([]);
			expect(next.baseline).toEqual({ "a.md": "t" });
		});
		it("saveExcluded：写入给定排除列表", async () => {
			const mem = new MemAdapter();
			const store = new ExportStagingStore(mem as any, ".repo-dashboard");
			const state: StagingState = { baselineAt: BASELINE_AT, baseline: {}, excluded: [] };
			const next = await saveExcluded(store, state, ["p.md"]);
			expect(next.excluded).toEqual(["p.md"]);
		});
	});

	describe("ExportStagingStore：load/save 持久化", () => {
		it("文件不存在 → 返回空状态", async () => {
			const mem = new MemAdapter();
			const store = new ExportStagingStore(mem as any, ".repo-dashboard");
			const s = await store.load();
			expect(s.baseline).toEqual({});
			expect(s.excluded).toEqual([]);
			expect(typeof s.baselineAt).toBe("string");
		});

		it("save 后 load 往返一致", async () => {
			const mem = new MemAdapter();
			const store = new ExportStagingStore(mem as any, ".repo-dashboard");
			const state: StagingState = {
				baselineAt: BASELINE_AT,
				baseline: { "a.md": "2026-09-04T10:00:00.000Z" },
				excluded: ["b.md"],
			};
			await store.save(state);
			const got = await store.load();
			expect(got).toEqual(state);
		});

		it("坏 JSON → 返回空状态（不崩）", async () => {
			const mem = new MemAdapter();
			mem.files.set(".repo-dashboard/export-staging.json", "{not json");
			const store = new ExportStagingStore(mem as any, ".repo-dashboard");
			const s = await store.load();
			expect(s.baseline).toEqual({});
		});

		it("字段类型异常被规整：baseline 非对象 → {}，excluded 非数组 → []", async () => {
			const mem = new MemAdapter();
			mem.files.set(
				".repo-dashboard/export-staging.json",
				JSON.stringify({ baselineAt: 123, baseline: "oops", excluded: "x" }),
			);
			const store = new ExportStagingStore(mem as any, ".repo-dashboard");
			const s = await store.load();
			expect(s.baseline).toEqual({});
			expect(s.excluded).toEqual([]);
			expect(typeof s.baselineAt).toBe("string");
		});
	});

	describe("基线 bootstrap（回归：文件缺失 → 暂存区恒空的死锁）", () => {
		it("首次 load 立刻落盘，不再每次都返回新的「此刻」", async () => {
			const mem = new MemAdapter();
			const store = new ExportStagingStore(mem as any, ".repo-dashboard");
			const s = await store.load();
			expect(mem.files.has(".repo-dashboard/export-staging.json")).toBe(true);
			const written = JSON.parse(mem.files.get(".repo-dashboard/export-staging.json")!);
			expect(written.baselineAt).toBe(s.baselineAt);
		});

		it("同一会话多次 load 基线不漂移", async () => {
			const mem = new MemAdapter();
			const store = new ExportStagingStore(mem as any, ".repo-dashboard");
			const a = await store.load();
			const b = await store.load();
			expect(b.baselineAt).toBe(a.baselineAt);
		});

		it("save 后 load 拿到的是写入的新基线（缓存不遮蔽后续写入）", async () => {
			const mem = new MemAdapter();
			const store = new ExportStagingStore(mem as any, ".repo-dashboard");
			await store.load();
			await store.save({ baselineAt: BASELINE_AT, baseline: {}, excluded: [] });
			const got = await store.load();
			expect(got.baselineAt).toBe(BASELINE_AT);
		});

		it("磁盘不可写时不抛异常，会话内基线仍稳定", async () => {
			const mem = new MemAdapter();
			mem.write = async () => {
				throw new Error("EACCES");
			};
			const store = new ExportStagingStore(mem as any, ".repo-dashboard");
			const a = await store.load();
			const b = await store.load();
			expect(a.baselineAt).toBe(b.baselineAt);
		});
	});

	describe("shiftBaselineTo：回看更早历史", () => {
		it("只动 baselineAt，保留逐文件指纹与排除项", async () => {
			const mem = new MemAdapter();
			const store = new ExportStagingStore(mem as any, ".repo-dashboard");
			const state: StagingState = { baselineAt: NOW, baseline: { "a.md": "t1" }, excluded: ["x.md"] };
			const next = await shiftBaselineTo(store, state, BASELINE_AT);
			expect(next.baselineAt).toBe(BASELINE_AT);
			expect(next.baseline).toEqual({ "a.md": "t1" });
			expect(next.excluded).toEqual(["x.md"]);
		});

		it("基线前移后，早于原基线的变动重新进入暂存区", async () => {
			const src = fakeSrc({
				"2026-08": [ch({ path: "old.md", timestamp: "2026-08-20T10:00:00.000Z", ref: "r0", addedLines: 4 })],
				"2026-09": [ch({ path: "new.md", timestamp: "2026-09-04T10:00:00.000Z", ref: "r1" })],
			});
			const before = await computeStaged(src, { baselineAt: BASELINE_AT, baseline: {}, excluded: [] }, NOW);
			expect(before.map((i) => i.path)).toEqual(["new.md"]);

			const older = await shiftBaselineTo(
				new ExportStagingStore(new MemAdapter() as any, ".repo-dashboard"),
				{ baselineAt: BASELINE_AT, baseline: {}, excluded: [] },
				"2026-08-01T00:00:00.000Z",
			);
			const after = await computeStaged(src, older, NOW);
			expect(after.map((i) => i.path).sort()).toEqual(["new.md", "old.md"]);
		});

		it("isoDaysAgo：按整天回退", () => {
			expect(isoDaysAgo(30, Date.parse(NOW))).toBe("2026-08-06T00:00:00.000Z");
		});
	});
});

describe("T3 · 导出后未勾选项仍留在暂存区（2026-11-10 复现）", () => {
	it("勾选 1/3 导出后，另外 2 项仍在 computeStaged 结果里", async () => {
		const src = fakeSrc({
			"2026-09": [
				ch({ path: "a.md", timestamp: "2026-09-02T10:00:00.000Z", ref: "r1" }),
				ch({ path: "b.md", timestamp: "2026-09-03T10:00:00.000Z", ref: "r2" }),
				ch({ path: "c.md", timestamp: "2026-09-04T10:00:00.000Z", ref: "r3" }),
			],
		});
		const state: StagingState = { baselineAt: BASELINE_AT, baseline: {}, excluded: ["b.md", "c.md"] };
		const before = await computeStaged(src, state, NOW);
		expect(before.map((i) => i.path).sort()).toEqual(["a.md", "b.md", "c.md"]);

		const store = new ExportStagingStore(new MemAdapter() as any, ".repo-dashboard");
		const exported = before.filter((i) => i.path === "a.md");
		const next = await advanceBaseline(store, state, exported, NOW);
		const after = await computeStaged(src, next, NOW);
		expect(after.map((i) => i.path).sort()).toEqual(["b.md", "c.md"]);
	});
});
