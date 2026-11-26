import { SnapshotStore } from "../backends/snapshot-store";

// 内存 DataAdapter mock：实现分片读写 + 目录语义（mkdir 记录、exists 查目录、list 前缀），
// 用于脱离 Obsidian 真环境验证索引读写与自愈护栏。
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
			const folders: string[] = [];
			for (const key of fs.keys()) {
				if (key.startsWith(prefix) && key.length > prefix.length) {
					const rest = key.slice(prefix.length);
					if (!rest.includes("/")) files.push(key); // 返回完整路径（如 .repo-dashboard/files/f042.json），与 Obsidian DataAdapter.list 真实语义一致
				}
			}
			return { files, folders };
		},
		stat: async (p: string) => {
			const v = fs.get(split(p));
			if (v === undefined) throw new Error("not found: " + p);
			return { size: v.length, ctime: 0, mtime: 0, type: "file" };
		},
		// 以下 loadIndex 不依赖，桩掉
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

describe("SnapshotStore.loadIndex 自愈 / round-trip", () => {
	const dir = ".repo-dashboard";

	it("索引文件不存在 → 返回空索引（不崩）", async () => {
		const store = new SnapshotStore(memAdapter(), dir, false);
		const idx = await store.loadIndex();
		expect(idx.files).toEqual({});
	});

	it("损坏的 JSON 文本 → 不再静默丢全部历史，返回规整的空索引而非抛异常", async () => {
		const store = new SnapshotStore(
			memAdapter({ [dir + "/_index.json"]: "{ broken json ,,, " }),
			dir,
			false,
		);
		// 不应抛；返回结构完整
		await expect(store.loadIndex()).resolves.toBeDefined();
		const idx = await store.loadIndex();
		expect(idx.files).toEqual({});
		expect(Array.isArray(Object.keys(idx.dailyStats))).toBe(true);
	});

	it("合法的残缺索引 → 规整后返回，缺失字段补默认", async () => {
		const partial = JSON.stringify({
			files: {
				"a.md": { path: "a.md", currentStatus: "added", versions: [{ ref: "r1", timestamp: "2026-08-01T00:00:00.000Z", status: "added", words: 10 }] },
			},
			// 缺 dailyStats / monthIndex / version
		});
		const store = new SnapshotStore(
			memAdapter({ [dir + "/_index.json"]: partial }),
			dir,
			false,
		);
		const idx = await store.loadIndex();
		expect(idx.files["a.md"]).toBeDefined();
		expect(idx.files["a.md"].versions[0].addedLines).toBe(0); // 缺字段补 0
		expect(idx.dailyStats).toEqual({}); // 顶层缺省补空对象
		expect(idx.monthIndex).toEqual({});
	});

	it("正常索引 round-trip：saveIndex 写入后 loadIndex 读回数据完整", async () => {
		const adapter = memAdapter();
		const store = new SnapshotStore(adapter, dir, false);
		const valid = {
			version: 2,
			baselineDone: true,
			files: {
				"note.md": {
					path: "note.md",
					createdAt: "2026-08-01T00:00:00.000Z",
					currentStatus: "modified",
					deleted: false,
					versions: [
						{ ref: "x1", timestamp: "2026-08-01T00:00:00.000Z", addedLines: 5, removedLines: 1, words: 100, status: "added", blob: "x1.gz" },
					],
				},
			},
			dailyStats: { "2026-08-01": { added: 1, modified: 0, deleted: 0, totalChanges: 1 } },
			monthIndex: {},
		};
		await store.saveIndex(valid as any);
		const idx = await store.loadIndex();
		expect(idx.files["note.md"].versions[0].words).toBe(100);
		expect(idx.dailyStats["2026-08-01"].totalChanges).toBe(1);
		expect(idx.baselineDone).toBe(true);
	});
});
