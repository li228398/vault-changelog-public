// P3 性能基准：核心数据通路的回归护栏。
// 在合成大数据集上断言关键热路径耗时低于预算阈值，防止未来改动引入数量级回归。
// 注意：基准阈值按本机（Node 25 / 普通 SSD 内存盘）经验值设定，留 2~3x 余量避免 CI 抖动误报；
// 目的是抓住「慢 10 倍」级别的真回归，而非精确压测。
import { SnapshotStore } from "../backends/snapshot-store";
import { emptyIndex } from "../backends/snapshot-index";
import type { SnapshotIndex } from "../models";
import { netByDay, groupSum, topByAbs, uniquePaths } from "../utils/agg";
import type { FileChange } from "../models";

// 与 snapshot-store.test.ts 同款内存 DataAdapter mock（脱离 Obsidian 真环境）。
function memAdapter(initial: Record<string, string> = {}) {
	const fs = new Map<string, string>(Object.entries(initial));
	const dirs = new Set<string>();
	const split = (p: string) => p;
	return {
		exists: async (p: string) => fs.has(split(p)) || dirs.has(split(p)),
		read: async (p: string) => {
			const v = fs.get(split(p));
			if (v === undefined) throw new Error("not found: " + p);
			return v;
		},
		write: async (p: string, c: string) => {
			fs.set(split(p), c);
		},
		remove: async (p: string) => {
			fs.delete(split(p));
		},
		mkdir: async (p: string) => {
			dirs.add(p);
		},
		rename: async (from: string, to: string) => {
			const v = fs.get(split(from));
			if (v === undefined) throw new Error("rename src missing: " + from);
			fs.delete(split(from));
			fs.set(split(to), v);
		},
		list: async (dir: string) => {
			const prefix = dir.endsWith("/") ? dir : dir + "/";
			const files: string[] = [];
			for (const key of fs.keys()) {
				if (key.startsWith(prefix) && key.length > prefix.length) {
					const rest = key.slice(prefix.length);
					if (!rest.includes("/")) files.push(key); // 返回完整路径，与 Obsidian DataAdapter.list 真实语义一致（S2 修复）
				}
			}
			return { files, folders: [] };
		},
		stat: async (p: string) => {
			const v = fs.get(split(p));
			if (v === undefined) throw new Error("not found: " + p);
			return { size: v.length, ctime: 0, mtime: 0, type: "file" };
		},
		copy: async () => {},
		getFullPath: async () => "",
		rmdir: async () => {},
		readBinary: async () => new ArrayBuffer(0),
		writeBinary: async () => {},
		append: async () => {},
		getPath: () => "",
		basePath: "",
		vaultext: null,
	} as any;
}

// 构造含 N 个文件、每文件 M 个版本的合成索引（贴近「大 vault 长周期」量级）。
function bigIndex(fileCount: number, versionsPerFile: number): SnapshotIndex {
	const idx = emptyIndex();
	const now = Date.now();
	for (let i = 0; i < fileCount; i++) {
		const path = `folder${i % 50}/note-${i}.md`;
		const versions = [];
		for (let v = 0; v < versionsPerFile; v++) {
			const ts = new Date(now - (versionsPerFile - v) * 86400000).toISOString();
			versions.push({
				ref: `r${i}-${v}`,
				timestamp: ts,
				addedLines: 3,
				removedLines: 1,
				words: 10 + v,
				netWords: 9,
				status: v === 0 ? "added" : "modified",
				blob: `r${i}-${v}.txt`,
			});
		}
		idx.files[path] = {
			path,
			createdAt: versions[0].timestamp,
			currentStatus: "modified",
			deleted: false,
			versions,
		};
		const day = versions[versions.length - 1].timestamp.slice(0, 10);
		idx.dailyStats[day] = idx.dailyStats[day] ?? {
			added: 0,
			modified: 0,
			deleted: 0,
			renamed: 0,
			totalChanges: 0,
		};
		idx.dailyStats[day].modified += 1;
	}
	return idx;
}

function fc(path: string, timestamp: string, net: number): FileChange {
	return {
		path,
		timestamp,
		status: "modified",
		addedLines: 0,
		removedLines: 0,
		netWords: net,
	} as FileChange;
}

// 构造大批 FileChange（贴近「整库一年净字数聚合」量级）。
function bigChanges(n: number): FileChange[] {
	const list: FileChange[] = [];
	for (let i = 0; i < n; i++) {
		const day = `2026-${String((i % 12) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`;
		list.push(fc(`note-${i % 500}.md`, day + "T10:00:00", (i % 7) - 3));
	}
	return list;
}

describe("P3 性能基准（回归护栏，阈值留 2~3x 余量）", () => {
	const FILES = 1500;
	const VERSIONS = 12; // 约 1.8 万版本，贴近大 vault 长周期
	const CHANGES = 50000;

	it(`SnapshotStore.saveIndex 写入 ${FILES} 文件×${VERSIONS} 版本 < 2500ms`, async () => {
		const store = new SnapshotStore(memAdapter(), ".vc-snap", true);
		const idx = bigIndex(FILES, VERSIONS);
		const t0 = performance.now();
		await store.saveIndex(idx);
		const dt = performance.now() - t0;
		expect(dt).toBeLessThan(2500);
	}, 20000);

	it(`SnapshotStore.loadIndex 分片聚合读取 ${FILES} 文件×${VERSIONS} 版本 < 2000ms`, async () => {
		const adapter = memAdapter();
		const store = new SnapshotStore(adapter, ".vc-snap", true);
		await store.saveIndex(bigIndex(FILES, VERSIONS)); // 先写
		const store2 = new SnapshotStore(adapter, ".vc-snap", true);
		const t0 = performance.now();
		const idx = await store2.loadIndex();
		const dt = performance.now() - t0;
		expect(dt).toBeLessThan(2000);
		// 完整性：聚合后文件数正确
		expect(Object.keys(idx.files).length).toBe(FILES);
	}, 20000);

	it(`agg 聚合 ${CHANGES} 条 FileChange（netByDay/groupSum/topByAbs/uniquePaths）< 300ms`, () => {
		const changes = bigChanges(CHANGES);
		const t0 = performance.now();
		const byDay = netByDay(changes);
		const byPath = groupSum(changes, (c) => c.path, (c) => c.netWords ?? 0);
		const top = topByAbs(byPath, 10);
		const uniq = uniquePaths(changes);
		const dt = performance.now() - t0;
		expect(dt).toBeLessThan(300);
		expect(byDay.size).toBeGreaterThan(0);
		expect(top.length).toBeLessThanOrEqual(10);
		expect(uniq).toBeGreaterThan(0);
	}, 10000);
});
