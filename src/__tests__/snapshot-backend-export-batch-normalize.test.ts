/**
 * @jest-environment jsdom
 */
/**
 * 解法① 集成测试（2026-10-15，方案 v2 / 里程碑 M2 / T4）。
 * 锁定：导出批次受管字段的写入**不产生实质 diff**——
 *   - 仅改动「文件导出批次」字段 → 不记新版本（暂存/日志/总览条/时间旅行全无感）；
 *   - 真实内容改动 → 正常记新版本；
 *   - 存入快照的 blob 是**剥过字段**的内容（字段永不进快照）；
 *   - 迁移兼容：上一版快照本就带字段（旧数据）→ 仅重写字段仍判无变化。
 * 使用内存 adapter + 内存 blob，不触碰真实 vault。
 */
import { SnapshotBackend } from "../backends/snapshot-backend";
import { TFile } from "obsidian";
import { emptyIndex } from "../backends/snapshot-index";
import { SnapshotStore } from "../backends/snapshot-store";

function memAdapter(files: Map<string, string>) {
	return {
		exists: async (p: string) => files.has(p),
		read: async (p: string) => {
			const v = files.get(p);
			if (v === undefined) throw new Error("not found: " + p);
			return v;
		},
		write: async (p: string, c: string) => {
			files.set(p, c);
		},
		writeBinary: async () => {},
		readBinary: async () => new ArrayBuffer(0),
		remove: async (p: string) => {
			files.delete(p);
		},
		mkdir: async () => {},
		rmdir: async () => {},
		list: async () => ({ files: [], folders: [] }),
		stat: async () => ({ size: 1, ctime: 0, mtime: 0, type: "file" }),
		copy: async () => {},
		rename: async () => {},
		getFullPath: async () => "",
		getPath: () => "",
		append: async () => {},
		basePath: "",
		vaultext: null,
	} as any;
}

function makeBackend(files: Map<string, string>) {
	const app = {
		vault: {
			adapter: memAdapter(files),
			getAbstractFileByPath: (p: string) =>
				files.has(p) ? Object.assign(new TFile(), { path: p }) : null,
			modify: async () => {},
		},
	} as any;
	const backend = new SnapshotBackend(app, {
		storageDir: ".repo-dashboard",
		compressSnapshots: false,
		ignoreFolders: [],
		// exportBatchFieldName 缺省 → normalizeForDiff 回退剥默认名「文件导出批次」
	} as any);
	const blobs = new Map<string, string>();
	const store = new SnapshotStore(app.vault.adapter, ".repo-dashboard", false);
	store.writeBlob = async (ref: string, c: string) => {
		blobs.set(ref, c);
		return ref;
	};
	store.readBlob = async (ref: string) => blobs.get(ref) ?? "";
	store.removeBlob = async (ref: string) => {
		blobs.delete(ref);
	};
	(backend as any).store = store;
	(backend as any).index = emptyIndex();
	return { backend, blobs };
}

const BODY = "---\ntitle: 笔记\n---\n\n# 标题\n正文内容。";
const WITH_FIELD =
	'---\ntitle: 笔记\n文件导出批次:\n  - "2026-10-15 · v1 · 5字"\n---\n\n# 标题\n正文内容。';

const versionCount = (backend: SnapshotBackend, path: string): number =>
	(backend as any).index.files[path]?.versions.length ?? 0;

describe("解法① · 导出批次字段不产生实质 diff", () => {
	it("仅改动受管字段 → 不记新版本", async () => {
		const files = new Map<string, string>([["note.md", BODY]]);
		const { backend } = makeBackend(files);

		await backend.snapshotCurrent("note.md"); // v1（正文）
		expect(versionCount(backend, "note.md")).toBe(1);

		files.set("note.md", WITH_FIELD); // 只加了导出批次字段
		await backend.snapshotCurrent("note.md");
		expect(versionCount(backend, "note.md")).toBe(1); // 归一后相同 → 跳过
	});

	it("真实内容改动 → 正常记新版本", async () => {
		const files = new Map<string, string>([["note.md", BODY]]);
		const { backend } = makeBackend(files);
		await backend.snapshotCurrent("note.md");
		expect(versionCount(backend, "note.md")).toBe(1);

		files.set("note.md", "---\ntitle: 笔记\n---\n\n# 标题\n正文改动了。");
		await backend.snapshotCurrent("note.md");
		expect(versionCount(backend, "note.md")).toBe(2);
	});

	it("内容改动 + 带字段 → 记新版本，且存入快照的 blob 是剥过字段的内容", async () => {
		const files = new Map<string, string>([["note.md", BODY]]);
		const { backend } = makeBackend(files);
		await backend.snapshotCurrent("note.md");

		const changed = WITH_FIELD.replace("正文内容。", "正文又改了。");
		files.set("note.md", changed);
		await backend.snapshotCurrent("note.md");
		expect(versionCount(backend, "note.md")).toBe(2);

		const hist = await backend.getFileHistory("note.md");
		const latest = hist.versions[0];
		const stored = await backend.getFileContent(latest.ref, "note.md");
		expect(stored).not.toContain("文件导出批次"); // 字段永不进快照
		expect(stored).toContain("正文又改了。"); // 真实改动照常记录
	});

	it("迁移兼容：上一版快照本就带字段（旧数据）→ 仅重写字段仍判无变化", async () => {
		const files = new Map<string, string>([["note.md", WITH_FIELD]]);
		const { backend, blobs } = makeBackend(files);
		// 手工注入一条"升级前旧数据"版本：blob 里带字段
		blobs.set("oldref", WITH_FIELD);
		(backend as any).index.files["note.md"] = {
			path: "note.md",
			createdAt: "2026-10-01T00:00:00.000Z",
			currentStatus: "modified",
			deleted: false,
			versions: [
				{
					ref: "oldref",
					timestamp: "2026-10-01T00:00:00.000Z",
					versionNo: 1,
					words: 20,
					addedLines: 6,
					removedLines: 0,
					status: "modified",
					blob: "oldref",
				},
			],
		};
		// 用户又保存（仅字段值变化 / 原样）
		files.set("note.md", WITH_FIELD);
		await backend.snapshotCurrent("note.md");
		expect(versionCount(backend, "note.md")).toBe(1); // 归一后相同 → 不记
	});
});
