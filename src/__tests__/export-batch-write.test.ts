/**
 * @jest-environment jsdom
 */
/**
 * 导出批次「写入 + 撤销」引擎测试（2026-10-15，方案 v2 / M1）。
 * 覆盖：追加/同版本去重、撤销还原、受保护字段护栏、无变化不写盘。
 */
import { TFile } from "obsidian";
import {
	applyExportBatch,
	undoLastExportBatch,
	hasExportBatchUndo,
	type ExportBatchItem,
} from "../commands/export-batch-write";
import { DEFAULT_EXPORT_BATCH_FIELD } from "../core/export-batch-field";

/** 内存 app：metadataCache + fileManager.processFrontMatter + vault.getAbstractFileByPath。 */
function makeApp(files: Record<string, Record<string, unknown>>) {
	const store: Record<string, Record<string, unknown>> = {};
	const tfiles: Record<string, TFile> = {};
	for (const p in files) {
		store[p] = JSON.parse(JSON.stringify(files[p]));
		tfiles[p] = Object.assign(new TFile(), { path: p, extension: "md" }) as TFile;
	}
	const app = {
		metadataCache: {
			getFileCache: (f: TFile) => ({ frontmatter: store[f.path] }),
		},
		fileManager: {
			processFrontMatter: async (f: TFile, fn: (fm: Record<string, unknown>) => void) => {
				if (!store[f.path]) store[f.path] = {};
				fn(store[f.path]);
			},
		},
		vault: {
			getAbstractFileByPath: (p: string) => tfiles[p] ?? null,
		},
	};
	return { app: app as unknown as import("obsidian").App, store, tfiles };
}

function item(path: string, versionNo: number, words: number, tfiles: Record<string, TFile>): ExportBatchItem {
	return { file: tfiles[path], versionNo, words };
}

describe("export-batch-write · 写入", () => {
	it("给多篇写入一条批次条目（日期 · 版本 · 字数）", async () => {
		const { app, store, tfiles } = makeApp({ "a.md": {}, "b.md": {} });
		const rec = await applyExportBatch(app, [item("a.md", 1, 800, tfiles), item("b.md", 3, 1240, tfiles)], {
			date: "2026-10-15",
		});
		expect(rec).not.toBeNull();
		expect(rec!.fileCount).toBe(2);
		expect(store["a.md"][DEFAULT_EXPORT_BATCH_FIELD]).toEqual(["2026-10-15 · v1 · 800字"]);
		expect(store["b.md"][DEFAULT_EXPORT_BATCH_FIELD]).toEqual(["2026-10-15 · v3 · 1.24k字"]);
	});

	it("已有字段 → 追加而非覆盖；同版本重复导出 → 更新不堆叠", async () => {
		const { app, store, tfiles } = makeApp({
			"a.md": { [DEFAULT_EXPORT_BATCH_FIELD]: ["2026-10-14 · v1 · 800字"] },
		});
		await applyExportBatch(app, [item("a.md", 1, 820, tfiles)], { date: "2026-10-15" }); // 同 v1 → 更新
		expect(store["a.md"][DEFAULT_EXPORT_BATCH_FIELD]).toEqual(["2026-10-15 · v1 · 820字"]);
		await applyExportBatch(app, [item("a.md", 2, 830, tfiles)], { date: "2026-10-16" }); // 新 v2 → 追加
		expect(store["a.md"][DEFAULT_EXPORT_BATCH_FIELD]).toEqual([
			"2026-10-15 · v1 · 820字",
			"2026-10-16 · v2 · 830字",
		]);
	});

	it("keep 截断：只留最近 N 条", async () => {
		const { app, store, tfiles } = makeApp({ "a.md": {} });
		for (let v = 1; v <= 5; v++) {
			await applyExportBatch(app, [item("a.md", v, 800, tfiles)], { date: `2026-10-1${v}`, keep: 3 });
		}
		expect((store["a.md"][DEFAULT_EXPORT_BATCH_FIELD] as string[])).toHaveLength(3);
		expect(store["a.md"][DEFAULT_EXPORT_BATCH_FIELD]).toEqual([
			"2026-10-13 · v3 · 800字",
			"2026-10-14 · v4 · 800字",
			"2026-10-15 · v5 · 800字",
		]);
	});
});

describe("export-batch-write · 撤销", () => {
	it("撤销：原本没有字段 → 删掉该字段", async () => {
		const { app, store, tfiles } = makeApp({ "a.md": { title: "笔记" } });
		await applyExportBatch(app, [item("a.md", 1, 800, tfiles)], { date: "2026-10-15" });
		expect(store["a.md"][DEFAULT_EXPORT_BATCH_FIELD]).toBeDefined();
		expect(hasExportBatchUndo()).toBe(true);
		await undoLastExportBatch(app);
		expect(store["a.md"][DEFAULT_EXPORT_BATCH_FIELD]).toBeUndefined();
		expect(store["a.md"].title).toBe("笔记"); // 其它字段不动
		expect(hasExportBatchUndo()).toBe(false);
	});

	it("撤销：原本已有字段 → 还原到写入前的值", async () => {
		const { app, store, tfiles } = makeApp({
			"a.md": { [DEFAULT_EXPORT_BATCH_FIELD]: ["旧条目"] },
		});
		await applyExportBatch(app, [item("a.md", 9, 800, tfiles)], { date: "2026-10-15" });
		expect(store["a.md"][DEFAULT_EXPORT_BATCH_FIELD]).toEqual(["旧条目", "2026-10-15 · v9 · 800字"]);
		await undoLastExportBatch(app);
		expect(store["a.md"][DEFAULT_EXPORT_BATCH_FIELD]).toEqual(["旧条目"]);
	});

	it("无写入可撤销时给出提示、不抛错", async () => {
		const { app } = makeApp({});
		await expect(undoLastExportBatch(app)).resolves.toBeUndefined();
	});
});

describe("export-batch-write · 护栏", () => {
	it("受保护字段（阅读状态 / 私有字段）→ 拒绝且不写盘", async () => {
		const { app, store, tfiles } = makeApp({ "a.md": {} });
		const r1 = await applyExportBatch(app, [item("a.md", 1, 800, tfiles)], { date: "2026-10-15", field: "阅读状态" });
		expect(r1).toBeNull();
		expect(store["a.md"]["阅读状态"]).toBeUndefined();
		const r2 = await applyExportBatch(app, [item("a.md", 1, 800, tfiles)], { date: "2026-10-15", field: "整理次数" });
		expect(r2).toBeNull();
		expect(store["a.md"]["整理次数"]).toBeUndefined();
	});

	it("完全无变化 → 不写盘、不记快照（返回 null）", async () => {
		const { app, store, tfiles } = makeApp({
			"a.md": { [DEFAULT_EXPORT_BATCH_FIELD]: ["2026-10-15 · v1 · 800字"] },
		});
		const rec = await applyExportBatch(app, [item("a.md", 1, 800, tfiles)], { date: "2026-10-15" });
		expect(rec).toBeNull();
		expect(store["a.md"][DEFAULT_EXPORT_BATCH_FIELD]).toEqual(["2026-10-15 · v1 · 800字"]);
	});
});
