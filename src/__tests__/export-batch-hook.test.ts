/**
 * @jest-environment jsdom
 */
/**
 * 导出后置钩子 writeExportBatchField 集成测试（2026-10-15，方案 v2 / M3-T5）。
 * 锁定 glue：recordExport 之后，开启且 rec.files 非空 → 真的把字段写进笔记；
 *  关闭 / 无 files / 文件已不存在 → 不写。走真实 applyExportBatch + 内存 processFrontMatter。
 */
import VaultChangelog from "../main";
import { TFile } from "obsidian";
import { DEFAULT_EXPORT_BATCH_FIELD } from "../core/export-batch-field";

function makePlugin(
	settings: Record<string, unknown>,
	fm: Record<string, Record<string, unknown>>,
	present: string[],
) {
	const p = Object.create(VaultChangelog.prototype) as Record<string, unknown>;
	const tfiles: Record<string, TFile> = {};
	for (const path of present) {
		tfiles[path] = Object.assign(new TFile(), {
			path,
			extension: "md",
			stat: { size: 300, ctime: 0, mtime: 0 },
		});
	}
	p.settings = settings;
	p.app = {
		vault: { getAbstractFileByPath: (path: string) => tfiles[path] ?? null },
		metadataCache: { getFileCache: (f: TFile) => ({ frontmatter: fm[f.path] }) },
		fileManager: {
			processFrontMatter: async (f: TFile, fn: (x: Record<string, unknown>) => void) => {
				if (!fm[f.path]) fm[f.path] = {};
				fn(fm[f.path]);
			},
		},
	};
	return p;
}

const rec = {
	at: "2026-10-15T12:00:00.000Z",
	files: [
		{ path: "a.md", versionAt: "t1", versionNo: 3 },
		{ path: "b.md", versionAt: "t2", versionNo: 1 },
	],
};

describe("writeExportBatchField · 导出后置钩子", () => {
	it("开启 + 有 files → 给每篇写「导出日期 · 版本 · 字数」", async () => {
		const fm: Record<string, Record<string, unknown>> = { "a.md": {}, "b.md": {} };
		const p = makePlugin(
			{ exportBatchFieldEnabled: true, exportBatchFieldName: "文件导出批次", exportBatchFieldKeep: 20 },
			fm,
			["a.md", "b.md"],
		);
		await (p as any).writeExportBatchField(rec);
		expect(fm["a.md"][DEFAULT_EXPORT_BATCH_FIELD]).toEqual(["2026-10-15 · v3 · 100字"]);
		expect(fm["b.md"][DEFAULT_EXPORT_BATCH_FIELD]).toEqual(["2026-10-15 · v1 · 100字"]);
	});

	it("关闭 → 不写任何字段", async () => {
		const fm: Record<string, Record<string, unknown>> = { "a.md": {} };
		const p = makePlugin({ exportBatchFieldEnabled: false }, fm, ["a.md"]);
		await (p as any).writeExportBatchField(rec);
		expect(fm["a.md"][DEFAULT_EXPORT_BATCH_FIELD]).toBeUndefined();
	});

	it("无 files（聚合类导出）→ 不写", async () => {
		const fm: Record<string, Record<string, unknown>> = { "a.md": {} };
		const p = makePlugin({ exportBatchFieldEnabled: true }, fm, ["a.md"]);
		await (p as any).writeExportBatchField({ at: "2026-10-15T12:00:00.000Z", files: [] });
		expect(fm["a.md"][DEFAULT_EXPORT_BATCH_FIELD]).toBeUndefined();
	});

	it("文件已不存在 → 跳过该篇，其余照写", async () => {
		const fm: Record<string, Record<string, unknown>> = { "b.md": {} };
		const p = makePlugin(
			{ exportBatchFieldEnabled: true, exportBatchFieldName: "文件导出批次", exportBatchFieldKeep: 20 },
			fm,
			["b.md"], // a.md 不在场（已删除）
		);
		await (p as any).writeExportBatchField(rec);
		expect(fm["b.md"][DEFAULT_EXPORT_BATCH_FIELD]).toEqual(["2026-10-15 · v1 · 100字"]);
	});
});
