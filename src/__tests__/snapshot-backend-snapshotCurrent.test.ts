import { SnapshotBackend } from "../backends/snapshot-backend";
import { TFile, normalizePath } from "obsidian";
import { emptyIndex } from "../backends/snapshot-index";

// 内存 adapter mock（仅实现 snapshotCurrent / safeRead / recordVersion 链路需要的子集）
function memAdapter(initial: Record<string, string> = {}) {
	const fs = new Map<string, string>(Object.entries(initial));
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
		writeBinary: async () => {},
		readBinary: async () => new ArrayBuffer(0),
		remove: async (p: string) => {
			fs.delete(p);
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

function fakeApp(files: Map<string, string>) {
	const adapter = memAdapter(Object.fromEntries(files));
	return {
		vault: {
			adapter,
			getAbstractFileByPath: (p: string) => (files.has(p) ? new TFile() : null),
		},
	} as any;
}

function minimalSettings() {
	return {
		storageDir: ".repo-dashboard",
		compressSnapshots: false,
		ignoreFolders: [],
		editorTimeTravelEmbed: false,
	} as any;
}

describe("SnapshotBackend.snapshotCurrent（恢复前安全网 #3）", () => {
	it("文件不存在 → 静默跳过，不抛且不新增版本", async () => {
		const app = fakeApp(new Map()); // 空 vault
		const backend = new SnapshotBackend(app, minimalSettings());
		// 直接注入最小索引，跳过 init 的重整理逻辑
		(backend as any).index = emptyIndex();
		await expect(backend.snapshotCurrent("missing.md")).resolves.toBeUndefined();
		expect((backend as any).index.files["missing.md"]).toBeUndefined();
	});

	it("文件存在 → 把当前内容固化为一条 modified 版本", async () => {
		const files = new Map<string, string>([["note.md", "current content"]]);
		const app = fakeApp(files);
		const backend = new SnapshotBackend(app, minimalSettings());
		(backend as any).index = emptyIndex();
		// 预置一条历史版本，验证 snapshotCurrent 是「追加」而非覆盖
		(backend as any).index.files["note.md"] = {
			path: "note.md",
			createdAt: "2026-08-01T00:00:00.000Z",
			currentStatus: "added",
			deleted: false,
			versions: [
				{ ref: "old", timestamp: "2026-08-01T00:00:00.000Z", addedLines: 1, removedLines: 0, words: 5, status: "added", blob: "old" },
			],
		};
		// 让 store.writeBlob 可用：注入一个内存 blob 存储
		const blobs = new Map<string, string>();
		(backend as any).store.writeBlob = async (ref: string, c: string) => {
			blobs.set(ref, c);
			return ref;
		};
		await backend.snapshotCurrent("note.md");
		const entry = (backend as any).index.files["note.md"];
		expect(entry.versions.length).toBe(2); // 追加一条
		expect(entry.versions[1].status).toBe("modified");
		// 备份内容正是当前内容
		const lastRef = entry.versions[1].ref;
		expect(blobs.get(lastRef)).toBe("current content");
	});
});
