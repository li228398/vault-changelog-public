/**
 * 2026-11-20 审计 S1 / S2 的安全护栏单测：
 *   S1：索引为空 / 有损坏分片时跳过孤儿清理；正常清理改为隔离而非物理删除。
 *   S2：清缓存拒绝危险 storageDir，且保留整库还原备份 / 时间胶囊 / 替换撤销清单。
 *
 * 用 Object.create(prototype) 注入最小依赖，避免拉起整个 Obsidian 插件实例。
 */
import VaultChangelog from "../main";
import { SnapshotBackend } from "../backends/snapshot-backend";
import { SnapshotStore } from "../backends/snapshot-store";

function memAdapter(initial: Record<string, string> = {}, initialDirs: string[] = []) {
	const files = new Map<string, string>(Object.entries(initial));
	const dirs = new Set<string>(initialDirs);
	const rmdirCalls: Array<[string, boolean]> = [];
	return {
		exists: async (p: string) => files.has(p) || dirs.has(p),
		read: async (p: string) => files.get(p),
		write: async (p: string, c: string) => void files.set(p, c),
		remove: async (p: string) => void files.delete(p),
		rename: async (from: string, to: string) => {
			const v = files.get(from);
			if (v === undefined) throw new Error("rename src missing: " + from);
			files.delete(from);
			files.set(to, v);
		},
		mkdir: async (p: string) => void dirs.add(p),
		rmdir: async (p: string, recursive: boolean) => {
			rmdirCalls.push([p, recursive]);
			if (!recursive) dirs.delete(p);
		},
		list: async (dir: string) => {
			const prefix = dir.replace(/\/$/, "") + "/";
			const listedFiles: string[] = [];
			const listedFolders: string[] = [];
			for (const k of files.keys()) {
				const rest = k.startsWith(prefix) ? k.slice(prefix.length) : "";
				if (rest && !rest.includes("/")) listedFiles.push(k);
			}
			for (const d of dirs) {
				const rest = d.startsWith(prefix) ? d.slice(prefix.length) : "";
				if (rest && !rest.includes("/")) listedFolders.push(d);
			}
			return { files: listedFiles, folders: listedFolders };
		},
		files,
		dirs,
		rmdirCalls,
	};
}

describe("S1 · 孤儿快照清理安全闸", () => {
	it("索引没有任何版本引用时不清理（索引损坏走 emptyIndex 的老坑）", async () => {
		const backend = Object.create(SnapshotBackend.prototype) as any;
		backend.index = { files: {} };
		const prune = jest.fn(async () => 7);
		backend.store = { pendingCorruptBuckets: [], pruneOrphans: prune };
		expect(await backend.pruneOrphanBlobs()).toBe(0);
		expect(prune).not.toHaveBeenCalled();
	});

	it("存在待自愈的损坏分片时不清理", async () => {
		const backend = Object.create(SnapshotBackend.prototype) as any;
		backend.index = { files: { "a.md": { versions: [{ blob: "b1" }] } } };
		const prune = jest.fn(async () => 7);
		backend.store = { pendingCorruptBuckets: ["b1"], pruneOrphans: prune };
		expect(await backend.pruneOrphanBlobs()).toBe(0);
		expect(prune).not.toHaveBeenCalled();
	});

	it("索引健康时按引用集合清理", async () => {
		const backend = Object.create(SnapshotBackend.prototype) as any;
		backend.index = { files: { "a.md": { versions: [{ blob: "b1" }] } } };
		const prune = jest.fn(async () => 1);
		backend.store = { pendingCorruptBuckets: [], pruneOrphans: prune };
		await backend.pruneOrphanBlobs();
		expect(prune).toHaveBeenCalledWith(new Set(["b1"]));
	});

	it("清理是移入隔离区，不是物理删除", async () => {
		const adapter = memAdapter(
			{
				".repo-dashboard/snapshots/keep": "K",
				".repo-dashboard/snapshots/orphan": "O",
			},
			[".repo-dashboard/snapshots"],
		);
		const store = Object.create(SnapshotStore.prototype) as any;
		store.adapter = adapter;
		store.snapshotsDir = ".repo-dashboard/snapshots";

		expect(await store.pruneOrphans(new Set(["keep"]))).toBe(1);
		expect(adapter.files.has(".repo-dashboard/snapshots/keep")).toBe(true);
		expect(adapter.files.has(".repo-dashboard/snapshots/orphan")).toBe(false);
		expect(adapter.files.get(".repo-dashboard/snapshots/_orphans/orphan")).toBe("O");
	});
});

describe("S2 · 清缓存保留回滚副本 + 路径下界", () => {
	const ROOT = ".repo-dashboard";
	const initial = () => ({
		[`${ROOT}/snapshots/i.json`]: "{}",
		[`${ROOT}/other.md`]: "user-ish",
		[`${ROOT}/time-travel/backup-2026-11-20`]: "backup",
		[`${ROOT}/time-travel/2026-11-18/capsule.md`]: "capsule",
		[`${ROOT}/replace-undo-2026-11-20.json`]: "{}",
	});
	const dirs = () => [`${ROOT}`, `${ROOT}/snapshots`, `${ROOT}/time-travel`, `${ROOT}/time-travel/2026-11-18`];

	function pluginWith(storageDir: string, adapter: ReturnType<typeof memAdapter>) {
		const plugin = Object.create(VaultChangelog.prototype) as any;
		plugin.settings = { storageDir };
		plugin.app = { vault: { adapter } };
		plugin.snapshot = undefined;
		return plugin;
	}

	it.each(["", ".", "..", "a/../b", "C:/temp", "/tmp", "\\tmp"])(
		"拒绝危险 storageDir：%s",
		async (storageDir) => {
			const adapter = memAdapter(initial(), dirs());
			await pluginWith(storageDir, adapter).clearCache();
			expect(adapter.rmdirCalls).toHaveLength(0);
			expect(adapter.files.get(`${ROOT}/snapshots/i.json`)).toBe("{}");
		},
	);

	it("正常清缓存：删快照与临时文件，保留备份 / 时间胶囊 / 撤销清单", async () => {
		const adapter = memAdapter(initial(), dirs());
		await pluginWith(ROOT, adapter).clearCache();
		expect(adapter.files.has(`${ROOT}/snapshots/i.json`)).toBe(false);
		expect(adapter.files.has(`${ROOT}/other.md`)).toBe(false);
		expect(adapter.files.get(`${ROOT}/time-travel/backup-2026-11-20`)).toBe("backup");
		expect(adapter.files.get(`${ROOT}/time-travel/2026-11-18/capsule.md`)).toBe("capsule");
		expect(adapter.files.get(`${ROOT}/replace-undo-2026-11-20.json`)).toBe("{}");
		// 空目录才 rmdir，从不递归删根
		expect(adapter.rmdirCalls.every(([, recursive]) => recursive === false)).toBe(true);
		expect(adapter.files.size).toBe(3);
	});
});
