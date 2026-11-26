/**
 * 集成测试骨架：SnapshotBackend 恢复闭环（上架前 E2E 自动化的核心链路）
 * ------------------------------------------------------------------
 * 范围：snapshotCurrent（恢复前安全网）→ getFileHistory → getFileContent → restoreVersion
 * 全程使用内存 adapter + 内存 blob 存储，不触碰真实 vault / 文件系统。
 *
 * 说明：
 * - 真实 Obsidian IO（Electron/移动端 adapter、vault 事件钩子、Sync 忽略）无法在 jest node 环境下跑，
 *   需放到「手动 E2E 检查清单」里在真机验证（见 文档储存/上架前E2E检查清单.md）。
 * - 本骨架聚焦可自动化的纯数据层闭环：恢复是否可逆、内容是否一致、无 blob 的已回收版本是否安全拒绝。
 */
import { SnapshotBackend } from "../backends/snapshot-backend";
import { TFile, normalizePath } from "obsidian";
import { emptyIndex } from "../backends/snapshot-index";
import { SnapshotStore } from "../backends/snapshot-store";

// 内存 adapter：接收可变的 files Map（与 SnapshotStore 共享同一份数据），并补全 store 用到的全部方法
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

function fakeApp(files: Map<string, string>) {
	const adapter = memAdapter(files);
	return {
		vault: {
			adapter,
			getAbstractFileByPath: (p: string) =>
				files.has(p) ? Object.assign(new TFile(), { path: p }) : null,
			// restoreVersion 经 vault.modify 回写；这里把内容同步回 files Map
			modify: async (file: any, content: string) => {
				files.set(file.path, content);
			},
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

/** 构造一个注入内存 blob 存储 + 空索引的 backend，便于直接驱动快照链路。 */
function makeBackend(files: Map<string, string>) {
	const app = fakeApp(files);
	const backend = new SnapshotBackend(app, minimalSettings());
	// 内存 blob 存储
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

describe("集成骨架：SnapshotBackend 恢复闭环", () => {
	it("snapshotCurrent → getFileHistory → getFileContent 内容一致", async () => {
		const files = new Map<string, string>([["note.md", "v1 content"]]);
		const { backend, blobs } = makeBackend(files);
		await backend.snapshotCurrent("note.md");

		const hist = await backend.getFileHistory("note.md");
		expect(hist.versions.length).toBe(1);
		const ref = hist.versions[0].ref;
		// 端到端断言：按 ref 取回的内容与写入一致（不依赖内部 blob 存储实现）
		const content = await backend.getFileContent(ref, "note.md");
		expect(content).toBe("v1 content");
	});

	it("恢复可逆：修改文件 → 再快照 → restoreVersion 回到旧版 → 再次可恢复到安全网快照", async () => {
		const files = new Map<string, string>([["note.md", "original"]]);
		const { backend } = makeBackend(files);

		// 初始快照（original）
		await backend.snapshotCurrent("note.md");

		// 用户把文件改成新内容
		files.set("note.md", "edited by user");

		// 恢复前先固化「当前实时内容」为安全网快照
		await backend.snapshotCurrent("note.md");
		const histBefore = await backend.getFileHistory("note.md");
		expect(histBefore.versions.length).toBe(2);
		const originalRef = histBefore.versions[1].ref; // 时间倒序，[1] 是较早的 original
		const safetyRef = histBefore.versions[0].ref; // 安全网（edited）

		// 还原到 original
		await backend.restoreVersion(originalRef, "note.md");
		expect(files.get("note.md")).toBe("original");

		// 不满意，再次恢复到安全网快照（edited）—— 证明恢复可逆
		await backend.restoreVersion(safetyRef, "note.md");
		expect(files.get("note.md")).toBe("edited by user");
	});

	it("无 blob 的已回收版本：restoreVersion 安全拒绝（不抛、不污染文件）", async () => {
		const files = new Map<string, string>([["note.md", "live"]]);
		const { backend } = makeBackend(files);
		// 手动注入一条「blob 已被回收」的版本
		(backend as any).index.files["note.md"] = {
			path: "note.md",
			versions: [
				{ ref: "recycled", timestamp: "2026-08-01T00:00:00.000Z", blob: "" },
			],
		};
		await expect(
			backend.restoreVersion("recycled", "note.md"),
		).resolves.toBeUndefined();
		// 文件未被清空/改写
		expect(files.get("note.md")).toBe("live");
	});
});
