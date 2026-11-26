/**
 * @jest-environment jsdom
 */
/**
 * 跨插件只读 API（T8，2026-10-15）：`getApi()` 暴露「文件导出批次」读取，
 * 供超级大纲（heading-duplicate-detector）做再导入判重。
 *
 * 锁定：
 *  - `getExportBatch` 把 frontmatter 字段（数组 / 单串 / 缺失）解析成结构化条目（旧→新）；
 *  - `getLastExportBatch` 取末条；
 *  - `isUnchangedSinceExport` 的三态：true / false / null（无从判断）；
 *  - 全部**只读**：不写盘、不改 frontmatter。
 */
import VaultChangelog from "../main";
import { TFile } from "obsidian";
import { DEFAULT_EXPORT_BATCH_FIELD } from "../core/export-batch-field";

const F = DEFAULT_EXPORT_BATCH_FIELD;

function makePlugin(
	settings: Record<string, unknown>,
	fm: Record<string, Record<string, unknown>>,
	present: string[],
	history?: Record<string, { versionNo?: number }[]>,
) {
	const p = Object.create(VaultChangelog.prototype) as any;
	const tfiles: Record<string, TFile> = {};
	for (const path of present) {
		tfiles[path] = Object.assign(new TFile(), {
			path,
			extension: "md",
			stat: { size: 10, ctime: 0, mtime: 0 },
		});
	}
	p.settings = settings;
	p.app = {
		vault: { getAbstractFileByPath: (path: string) => tfiles[path] ?? null },
		metadataCache: { getFileCache: (f: TFile) => ({ frontmatter: fm[f.path] }) },
	};
	// 只有传了 history 才给后端，方便测「后端不可用 → null」
	p.changeSource = history
		? {
				getFileHistory: async (path: string) => ({
					path,
					currentStatus: "modified",
					versions: (history[path] ?? []).map((v) => ({
						ref: "r",
						timestamp: "t",
						addedLines: 0,
						removedLines: 0,
						words: 0,
						...v,
					})),
				}),
			}
		: null;
	return p;
}

describe("getApi().getExportBatch · 解析「文件导出批次」受管字段", () => {
	it("数组字段 → 结构化条目（旧→新，含 date/versionNo/words）", () => {
		const p = makePlugin(
			{ exportBatchFieldName: F },
			{ "a.md": { [F]: ["2026-10-01 · v1 · 1.2k字", "2026-10-15 · v3 · 900字"] } },
			["a.md"],
		);
		const list = p.getApi().getExportBatch("a.md");
		expect(list).toHaveLength(2);
		expect(list[0]).toEqual({ date: "2026-10-01", versionNo: 1, words: "1.2k" });
		expect(list[1]).toEqual({ date: "2026-10-15", versionNo: 3, words: "900" });
	});

	it("单串字段（旧数据 / 手写）也认", () => {
		const p = makePlugin({}, { "a.md": { [F]: "2026-10-15 · v2 · 500字" } }, ["a.md"]);
		const list = p.getApi().getExportBatch("a.md");
		expect(list).toHaveLength(1);
		expect(list[0].versionNo).toBe(2);
	});

	it("无字段 / 文件不存在 / 空路径 → []（保守降级）", () => {
		const p = makePlugin({}, { "a.md": {} }, ["a.md"]);
		const api = p.getApi();
		expect(api.getExportBatch("a.md")).toEqual([]);
		expect(api.getExportBatch("missing.md")).toEqual([]);
		expect(api.getExportBatch("")).toEqual([]);
	});

	it("字段名可自定义（设置改名后仍读得到）", () => {
		const p = makePlugin(
			{ exportBatchFieldName: "我的批次" },
			{ "a.md": { 我的批次: ["2026-10-15 · v1 · 10字"] } },
			["a.md"],
		);
		const api = p.getApi();
		expect(api.exportBatchFieldName()).toBe("我的批次");
		expect(api.getExportBatch("a.md")).toHaveLength(1);
	});

	it("getLastExportBatch：取末条；无记录 → null", () => {
		const p = makePlugin({}, { "a.md": { [F]: ["2026-10-01 · v1 · 1字", "2026-10-15 · v4 · 2字"] } }, ["a.md"]);
		expect(p.getApi().getLastExportBatch("a.md")!.versionNo).toBe(4);
		expect(p.getApi().getLastExportBatch("missing.md")).toBeNull();
	});
});

describe("getApi().isUnchangedSinceExport · 三态判重", () => {
	it("批次末条版本号 == 当前最新版本号 → true", async () => {
		const p = makePlugin({}, { "a.md": { [F]: ["2026-10-15 · v3 · 900字"] } }, ["a.md"], {
			"a.md": [{ versionNo: 3 }, { versionNo: 2 }], // 时间倒序：最新在前
		});
		expect(await p.getApi().isUnchangedSinceExport("a.md")).toBe(true);
	});

	it("导出后又改过（版本号变了）→ false", async () => {
		const p = makePlugin({}, { "a.md": { [F]: ["2026-10-15 · v3 · 900字"] } }, ["a.md"], {
			"a.md": [{ versionNo: 5 }],
		});
		expect(await p.getApi().isUnchangedSinceExport("a.md")).toBe(false);
	});

	it("无批次记录 / 旧数据无 versionNo / 后端不可用 → null（无从判断）", async () => {
		const noBatch = makePlugin({}, { "a.md": {} }, ["a.md"], { "a.md": [{ versionNo: 1 }] });
		expect(await noBatch.getApi().isUnchangedSinceExport("a.md")).toBeNull();

		const noNo = makePlugin({}, { "a.md": { [F]: ["2026-10-15 · 900字"] } }, ["a.md"], {
			"a.md": [{ versionNo: 1 }],
		});
		expect(await noNo.getApi().isUnchangedSinceExport("a.md")).toBeNull();

		const noBackend = makePlugin({}, { "a.md": { [F]: ["2026-10-15 · v1 · 900字"] } }, ["a.md"]);
		expect(await noBackend.getApi().isUnchangedSinceExport("a.md")).toBeNull();
	});
});
