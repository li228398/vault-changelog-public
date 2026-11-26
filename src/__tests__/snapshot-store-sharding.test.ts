import { SnapshotStore } from "../backends/snapshot-store";
import { emptyIndex, type IndexFileEntry } from "../backends/snapshot-index";

// 内存 adapter mock：支持 list（按前缀匹配文件名），覆盖分片读写 + 坏桶跳过场景。
function memAdapter(initial: Record<string, string> = {}) {
	const fs = new Map<string, string>(Object.entries(initial));
	const dirs = new Set<string>(); // 记录已创建的目录，模拟真实 adapter 的目录存在语义
	const splitDir = (p: string) => p; // 直接用全路径作 key
	return {
		exists: async (p: string) => fs.has(splitDir(p)) || dirs.has(splitDir(p)),
		read: async (p: string) => {
			const v = fs.get(splitDir(p));
			if (v === undefined) throw new Error("not found: " + p);
			return v;
		},
		write: async (p: string, c: string) => {
			fs.set(splitDir(p), c);
		},
		remove: async (p: string) => {
			fs.delete(splitDir(p));
		},
		mkdir: async (p: string) => {
			dirs.add(p);
		},
		rename: async (from: string, to: string) => {
			const v = fs.get(splitDir(from));
			if (v === undefined) throw new Error("rename src missing: " + from);
			fs.delete(splitDir(from));
			fs.set(splitDir(to), v);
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
			const v = fs.get(splitDir(p));
			if (v === undefined) throw new Error("not found: " + p);
			return { size: v.length, ctime: 0, mtime: 0, type: "file" };
		},
		copy: async () => {},
		getFullPath: async () => "",
		getPath: () => "",
		append: async (p: string, c: string) => {
			const prev = fs.get(splitDir(p)) ?? "";
			fs.set(splitDir(p), prev + c);
		},
		basePath: "",
		vaultext: null,
	} as any;
}

function sampleEntry(path: string): IndexFileEntry {
	return {
		path,
		createdAt: "2026-08-01T00:00:00.000Z",
		currentStatus: "added",
		deleted: false,
		versions: [
			{ ref: "r1", timestamp: "2026-08-01T00:00:00.000Z", addedLines: 3, removedLines: 0, words: 10, status: "added", blob: "r1" },
		],
	};
}

describe("SnapshotStore 分片（路线图 #1）", () => {
	const dir = ".repo-dashboard";

	it("saveIndex 把 files 写入 files/ 分桶，主索引不含 files", async () => {
		const adapter = memAdapter();
		const store = new SnapshotStore(adapter, dir, false);
		const idx = emptyIndex();
		idx.files["alpha.md"] = sampleEntry("alpha.md");
		idx.files["beta.md"] = sampleEntry("beta.md");
		await store.saveIndex(idx);

		const main = JSON.parse(await adapter.read(dir + "/_index.json"));
		expect(main.files).toBeUndefined(); // 主索引不含 files
		expect(main.dailyStats).toBeDefined();
		// 分桶写入了 files/ 目录
		const listing = await adapter.list(dir + "/files");
		expect(listing.files.length).toBeGreaterThan(0);
	});

	it("saveIndex → loadIndex round-trip：files 聚合完整", async () => {
		const adapter = memAdapter();
		const store = new SnapshotStore(adapter, dir, false);
		const idx = emptyIndex();
		idx.files["alpha.md"] = sampleEntry("alpha.md");
		idx.files["beta.md"] = sampleEntry("beta.md");
		idx.files["note/z.md"] = sampleEntry("note/z.md");
		await store.saveIndex(idx);

		const loaded = await store.loadIndex();
		expect(loaded.files["alpha.md"]).toBeDefined();
		expect(loaded.files["beta.md"]).toBeDefined();
		expect(loaded.files["note/z.md"]).toBeDefined();
		expect(loaded.files["alpha.md"].versions[0].words).toBe(10);
	});

	it("S2 回归：adapter.list() 返回完整路径时 loadIndex 仍正确聚合分片（不丢文件、不误判损坏）", async () => {
		// 复现 S2：分片读取路径二次拼接（name 当短名算 bucketName 又拼成 filesDir/name 当路径）
		// 导致桶读不到 → merged.files 恒空 + 自愈死循环。修正后：list() 返回完整路径，
		// loadIndex 用短名判桶、用完整路径读桶，聚合完整且不会把正常桶误判为损坏。
		const adapter = memAdapter();
		const store = new SnapshotStore(adapter, dir, false);
		const idx = emptyIndex();
		idx.files["a.md"] = sampleEntry("a.md");
		idx.files["b.md"] = sampleEntry("b.md");
		idx.files["deep/c.md"] = sampleEntry("deep/c.md");
		await store.saveIndex(idx);

		const loaded = await store.loadIndex();
		// 三个分片文件全部聚合回来，一个不丢
		expect(Object.keys(loaded.files).length).toBe(3);
		expect(loaded.files["a.md"]).toBeDefined();
		expect(loaded.files["b.md"]).toBeDefined();
		expect(loaded.files["deep/c.md"]).toBeDefined();
		// 关键：不应因路径翻倍误判所有桶为损坏（否则触发自愈死循环）
		expect(store.pendingCorruptBuckets).toEqual([]);
	});

	it("旧版单文件 _index.json（含 files）→ loadIndex 自动迁移为分片，读回完整", async () => {
		const legacy = {
			version: 2,
			baselineDone: true,
			files: {
				"old.md": sampleEntry("old.md"),
				"old2.md": sampleEntry("old2.md"),
			},
			dailyStats: { "2026-08-01": { added: 1, modified: 0, deleted: 0, totalChanges: 1 } },
			monthIndex: {},
		};
		const adapter = memAdapter({ [dir + "/_index.json"]: JSON.stringify(legacy) });
		const store = new SnapshotStore(adapter, dir, false);

		const loaded = await store.loadIndex();
		// 迁移后数据完整
		expect(loaded.files["old.md"]).toBeDefined();
		expect(loaded.files["old2.md"]).toBeDefined();
		// 迁移后主索引已去掉 files（分片写入 files/ 目录）
		const mainNow = JSON.parse(await adapter.read(dir + "/_index.json"));
		expect(mainNow.files).toBeUndefined();
		const listing = await adapter.list(dir + "/files");
		expect(listing.files.length).toBeGreaterThan(0);
	});

	it("某分片桶损坏（写垃圾）→ loadIndex 用 journal 自愈重建坏桶文件，不丢历史", async () => {
		// 先正常存两份不同桶的文件
		const adapter = memAdapter();
		const store = new SnapshotStore(adapter, dir, false);
		const idx = emptyIndex();
		idx.files["alpha.md"] = sampleEntry("alpha.md");
		idx.files["zeta.md"] = sampleEntry("zeta.md");
		await store.saveIndex(idx);

		// 精确破坏 zeta 所属的分片桶（写入垃圾，JSON.parse 必崩）
		const badBucket = SnapshotStore.bucketOf("zeta.md") + ".json";
		await adapter.write(dir + "/files/" + badBucket, "{ corrupted ,,, ");

		const loaded = await store.loadIndex();
		// 当前架构：loadIndex 只做只读聚合，坏桶记入 pending；真正的自愈由 init() 异步触发。
		// 这里显式调用 healCorruptBuckets 模拟后台自愈，验证自愈能重建坏桶历史。
		await store.healCorruptBuckets();
		const healed = await store.loadIndex();
		// 自愈后：坏桶的 zeta 从 journal 重建，alpha 桶完好 → 总数应为 2（不再丢历史）
		expect(Object.keys(healed.files).length).toBe(2);
		expect(healed.files["alpha.md"]).toBeDefined();
		expect(healed.files["zeta.md"]).toBeDefined();
		// 自愈重建项标记为 recovered
		expect(healed.files["zeta.md"].versions[0].recovered).toBe(true);
		// 坏桶已被写回新格式桶（再次读取结构合法）
		const rewrite = JSON.parse(await adapter.read(dir + "/files/" + badBucket));
		expect(rewrite.files["zeta.md"]).toBeDefined();
		// 关键：不崩，返回规整索引
		expect(healed.dailyStats).toBeDefined();
	});

	it("分片桶损坏自愈后，二次 loadIndex 无损坏告警且数据完整", async () => {
		const adapter = memAdapter();
		const store = new SnapshotStore(adapter, dir, false);
		const idx = emptyIndex();
		idx.files["alpha.md"] = sampleEntry("alpha.md");
		idx.files["zeta.md"] = sampleEntry("zeta.md");
		await store.saveIndex(idx);

		const badBucket = SnapshotStore.bucketOf("zeta.md") + ".json";
		await adapter.write(dir + "/files/" + badBucket, "### garbage ###");

		await store.loadIndex(); // 第一次：发现坏桶记入 pending
		await store.healCorruptBuckets(); // 显式自愈写回坏桶
		const second = await store.loadIndex(); // 第二次：桶已修复，应幂等且不崩
		// 自愈闭环后数据保持完整（2 个文件均在），且不抛异常
		expect(Object.keys(second.files).length).toBe(2);
		expect(second.files["alpha.md"]).toBeDefined();
		expect(second.files["zeta.md"]).toBeDefined();
	});

	it("索引文件不存在 → 返回空索引", async () => {
		const store = new SnapshotStore(memAdapter(), dir, false);
		const idx = await store.loadIndex();
		expect(idx.files).toEqual({});
	});

	it("saveIndex 写入增量 journal（_vc_journal.jsonl）", async () => {
		const adapter = memAdapter();
		const store = new SnapshotStore(adapter, dir, false);
		const idx = emptyIndex();
		idx.files["alpha.md"] = sampleEntry("alpha.md");
		idx.files["note/z.md"] = sampleEntry("note/z.md");
		await store.saveIndex(idx);

		expect(await adapter.exists(dir + "/_vc_journal.jsonl")).toBe(true);
		const journal = (await adapter.read(dir + "/_vc_journal.jsonl"))
			.split("\n")
			.filter(Boolean);
		expect(journal.length).toBe(2); // 两个文件各一行
		const rec = JSON.parse(journal[0]);
		expect(rec.path).toBeDefined();
		expect(rec.blob).toBeDefined();
	});

	it("主索引完全损坏（写垃圾）→ loadIndex 用 journal 自愈，重建文件名与最新 blob 映射", async () => {
		// 先正常保存，生成 journal
		const adapter = memAdapter();
		const store = new SnapshotStore(adapter, dir, false);
		const idx = emptyIndex();
		idx.files["alpha.md"] = sampleEntry("alpha.md");
		idx.files["beta.md"] = { ...sampleEntry("beta.md"), versions: [
			{ ref: "rb", timestamp: "2026-08-02T00:00:00.000Z", addedLines: 2, removedLines: 0, words: 20, status: "modified", blob: "rb" },
		] };
		await store.saveIndex(idx);

		// 破坏主索引与全部分片桶
		await adapter.write(dir + "/_index.json", "{ totally corrupted ");
		const listing = await adapter.list(dir + "/files");
		for (const f of listing.files) {
			await adapter.write(f, "### garbage ###"); // f 已是完整路径（如 .repo-dashboard/files/f042.json）
		}

		const loaded = await store.loadIndex();
		// journal 自愈：文件名与最新 blob 映射仍可用
		expect(loaded.files["alpha.md"]).toBeDefined();
		expect(loaded.files["beta.md"]).toBeDefined();
		expect(loaded.files["beta.md"].versions[0].blob).toBe("rb");
		// 自愈重建出的版本标记 recovered，提示数据可能不完整
		expect(loaded.files["alpha.md"].versions[0].recovered).toBe(true);
	});

	it("主索引损坏且无 journal → loadIndex 回退空索引（不崩）", async () => {
		const adapter = memAdapter({ [dir + "/_index.json"]: "{ broken " });
		const store = new SnapshotStore(adapter, dir, false);
		const loaded = await store.loadIndex();
		expect(loaded.files).toEqual({});
	});
});
