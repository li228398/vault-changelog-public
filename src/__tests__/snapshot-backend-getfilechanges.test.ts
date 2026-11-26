/**
 * SnapshotBackend.getFileChanges 派生映射单测（P3 性能优化护栏）
 * ------------------------------------------------------------------
 * 聚焦两点：
 *  1. prevTimestamp / versionNo 推导正确（上一版本时间、单调递增版本号）；
 *  2. 实例级缓存按「版本长度+末版 ref」签名失效：finishRecord 走 entry.versions.push()
 *     原地追加后，最新版的 prevTimestamp 必须被正确重建出来，绝不能拿到 undefined（过期缓存回归）。
 * 使用内存 adapter，不触碰真实 vault。
 */
import { SnapshotBackend } from "../backends/snapshot-backend";

function fakeApp() {
	return {
		vault: {
			adapter: {
				exists: async () => false,
				read: async () => "",
				write: async () => {},
				writeBinary: async () => {},
				readBinary: async () => new ArrayBuffer(0),
				remove: async () => {},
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
			},
			getAbstractFileByPath: () => null,
			modify: async () => {},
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

function mkIndex() {
	const versions = [
		{ ref: "r1", timestamp: "2026-09-01T10:00:00.000Z", versionNo: 1, words: 10, addedLines: 10, removedLines: 0 },
		{ ref: "r2", timestamp: "2026-09-02T10:00:00.000Z", versionNo: 2, words: 20, addedLines: 10, removedLines: 0 },
		{ ref: "r3", timestamp: "2026-09-03T10:00:00.000Z", versionNo: 3, words: 30, addedLines: 10, removedLines: 0 },
	];
	return {
		version: 2,
		files: { "note.md": { path: "note.md", versions } },
		monthIndex: {
			"2026-09": [
				{ path: "note.md", ref: "r1", timestamp: "2026-09-01T10:00:00.000Z", status: "modified" },
				{ path: "note.md", ref: "r2", timestamp: "2026-09-02T10:00:00.000Z", status: "modified" },
				{ path: "note.md", ref: "r3", timestamp: "2026-09-03T10:00:00.000Z", status: "modified" },
			],
		},
		dailyStats: {},
		baselineDone: true,
	};
}

describe("SnapshotBackend.getFileChanges 派生映射（P3）", () => {
	it("prevTimestamp / versionNo 推导正确（按时间倒序）", async () => {
		const backend = new SnapshotBackend(fakeApp(), minimalSettings());
		(backend as any).index = mkIndex();

		const items = await backend.getFileChanges({ month: "2026-09" });
		expect(items.map((i) => i.ref)).toEqual(["r3", "r2", "r1"]);

		const r3 = items.find((i) => i.ref === "r3")!;
		expect(r3.prevTimestamp).toBe("2026-09-02T10:00:00.000Z");
		expect(r3.versionNo).toBe(3);

		const r2 = items.find((i) => i.ref === "r2")!;
		expect(r2.prevTimestamp).toBe("2026-09-01T10:00:00.000Z");
		expect(r2.versionNo).toBe(2);

		const r1 = items.find((i) => i.ref === "r1")!;
		expect(r1.prevTimestamp).toBeUndefined();
		expect(r1.versionNo).toBe(1);
	});

	it("缓存对原地 push 失效：新版本 prevTimestamp 必须被正确重建（非 undefined）", async () => {
		const backend = new SnapshotBackend(fakeApp(), minimalSettings());
		(backend as any).index = mkIndex();

		// 先调一次，把 note.md 的映射缓存起来（模拟多月份重复取数场景）
		await backend.getFileChanges({ month: "2026-09" });

		// 模拟 finishRecord 的 entry.versions.push() 原地追加一个新版
		const idx = (backend as any).index;
		idx.files["note.md"].versions.push({
			ref: "r4",
			timestamp: "2026-09-04T10:00:00.000Z",
			versionNo: 4,
			words: 40,
			addedLines: 10,
			removedLines: 0,
		});
		idx.monthIndex["2026-09"].push({
			path: "note.md",
			ref: "r4",
			timestamp: "2026-09-04T10:00:00.000Z",
			status: "modified",
		});

		const items = await backend.getFileChanges({ month: "2026-09" });
		const r4 = items.find((i) => i.ref === "r4")!;
		// 关键护栏：若缓存只按 path 失效（无结构签名），r4 会错误拿到 undefined；
		// 带「长度+末版 ref」签名，应重建并给出 r3 的时间。
		expect(r4.prevTimestamp).toBe("2026-09-03T10:00:00.000Z");
		expect(r4.versionNo).toBe(4);
	});
});
