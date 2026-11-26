import { loadMonth } from "../ui/loader";
import { ChangelogStore } from "../store";
import { normalizeIndex, emptyIndex } from "../backends/snapshot-index";
import type { ChangeSource, DayEntry, FileChange } from "../models";

/**
 * 看板（Dashboard）渲染「数据源」冒烟护栏。
 *
 * 说明：完整 DOM 渲染冒烟需 jsdom + 完整 Obsidian mock（ItemView/app/canvas 等），
 * 当前测试基建为 node 环境，补齐该 mock 成本高且易假阳，列为后续 Todo。
 * 这里改为保护 dashboard 渲染最易崩溃的「取数层」：
 *   doRender 第一步即 loadMonth(src, state)，其底层从 SnapshotStore.loadIndex（已接 normalizeIndex 护栏）
 *   取数。只要 loadMonth 在 null 后端 / 坏索引规整后端下都不崩并返回结构完整数据，
 *   渲染主路径的「数据崩溃」风险即被兜住。
 */

// 一个「基于坏索引规整结果」的假 ChangeSource：模拟索引被 normalizeIndex 规整后取数不崩。
function fakeSrcFromRaw(raw: unknown): ChangeSource {
	const idx = normalizeIndex(raw);
	const entries: DayEntry[] = Object.keys(idx.dailyStats).map((date) => ({
		date,
		added: idx.dailyStats[date].added,
		modified: idx.dailyStats[date].modified,
		deleted: idx.dailyStats[date].deleted,
		totalChanges: idx.dailyStats[date].totalChanges,
		words: 0,
		addedWords: 0,
		removedWords: 0,
		versions: [],
	}));
	const changes: FileChange[] = Object.values(idx.files).flatMap((f) =>
		f.versions.map((v) => ({
			date: v.timestamp.slice(0, 10),
			path: f.path,
			status: v.status,
			timestamp: v.timestamp,
			ref: v.ref,
			addedLines: v.addedLines,
			removedLines: v.removedLines,
			words: v.words,
			netWords: v.netWords ?? 0,
			message: v.message ?? "",
			versionRef: v.ref,
			firstRef: f.renamedTo ? "" : "",
			firstStatus: "modified" as const,
			firstTs: "",
		})) as FileChange[],
	);
	// 测试用最小 ChangeSource：只实现 loadMonth 实际调用的三个方法，
	// 其余用 no-op 占位（运行时 loadMonth 不触发它们）。
	return {
		type: "snapshot",
		getMonthEntries: async () => entries,
		getFileChanges: async () => changes,
		getWorkingCount: async () => 0,
	} as unknown as ChangeSource;
}

describe("dashboard 数据源冒烟（loadMonth）", () => {
	it("src = null → 返回空数据不崩（后端不可用分支）", async () => {
		const store = new ChangelogStore();
		const data = await loadMonth(null, store.getState() as any);
		expect(data.entries).toEqual([]);
		expect(data.changes).toEqual([]);
		expect(data.workingCount).toBe(0);
	});

	it("坏索引（versions 缺字段/类型错）规整后取数不崩，返回结构完整", async () => {
		const broken = {
			files: {
				"a.md": { path: "a.md", currentStatus: "added", versions: "oops-not-array" },
				"b.md": { path: "b.md", versions: [{ status: "added", words: 10 }] }, // 缺 ref/timestamp
			},
			dailyStats: { "2026-08-01": { added: 1 } }, // 缺字段
		};
		const src = fakeSrcFromRaw(broken);
		const store = new ChangelogStore();
		const data = await loadMonth(src, store.getState() as any);
		// 不崩；缺字段已被 normalizeIndex 兜底
		expect(Array.isArray(data.changes)).toBe(true);
		expect(data.entries[0].totalChanges).toBe(0); // 缺 totalChanges 补 0
	});

	it("正常索引 → 取数完整", async () => {
		const idx = emptyIndex();
		idx.files["note.md"] = {
			path: "note.md",
			createdAt: "2026-08-01T00:00:00.000Z",
			currentStatus: "added",
			deleted: false,
			versions: [
				{ ref: "r1", timestamp: "2026-08-01T00:00:00.000Z", addedLines: 3, removedLines: 0, words: 10, status: "added", blob: "r1.txt" },
			],
		};
		idx.dailyStats["2026-08-01"] = { added: 1, modified: 0, deleted: 0, renamed: 0, totalChanges: 1 };
		const src = fakeSrcFromRaw(idx);
		const store = new ChangelogStore();
		const data = await loadMonth(src, store.getState() as any);
		expect(data.changes.length).toBe(1);
		expect(data.changes[0].path).toBe("note.md");
		expect(data.entries[0].totalChanges).toBe(1);
	});
});
