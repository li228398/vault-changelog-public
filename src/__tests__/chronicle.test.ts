// 编年史 ledger 单测：锁住「时光回廊」数据地基的四条核心保证 ——
//   1. 记录会真正落盘，且按月分片（不是只活在内存里）
//   2. 过滤口径与快照后端一致（不混入附件与插件自身数据）
//   3. 重载后读得到历史、新记录是追加而不是覆盖
//   4. 跨月分片能合并并按时间升序
//
// 内存 adapter 沿用 snapshot-store.test.ts 的语义：list() 返回**完整路径**
// （对齐真实 Obsidian DataAdapter.list，见 S2 分片路径缺陷的教训）。
import { chronicle } from "../core/chronicle";

function memAdapter(initial: Record<string, string> = {}) {
	const fs = new Map<string, string>(Object.entries(initial));
	const dirs = new Set<string>();
	const split = (p: string) => p;
	// 父目录名（.repo-dashboard/chronicle）
	const parentOf = (p: string) => p.split("/").slice(0, -1).join("/");
	return {
		fs,
		dirs,
		// 目录也算「存在」（对齐真实 DataAdapter：exists 对文件夹返回 true）
		exists: async (p: string) => fs.has(split(p)) || dirs.has(split(p)),
		read: async (p: string) => {
			const v = fs.get(split(p));
			if (v === undefined) throw new Error("not found: " + p);
			return v;
		},
		mkdir: async (p: string) => {
			dirs.add(split(p));
		},
		// 严格模拟真实 Obsidian DataAdapter.write：**不会**自动创建父目录。
		// 这是「时光回廊一直空」的真实成因：.repo-dashboard 由别的模块建，
		// 但 chronicle/ 子目录无人创建 → tmp 写入必抛 → 回退覆盖写也必抛 → 一条都落不了盘。
		write: async (p: string, c: string) => {
			const parent = parentOf(split(p));
			if (parent && !dirs.has(parent)) {
				throw new Error("ENOENT: parent dir missing: " + parent);
			}
			fs.set(split(p), c);
		},
		remove: async (p: string) => {
			fs.delete(split(p));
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
					// 完整路径（如 .repo-dashboard/chronicle/2026-08.json），与真实 DataAdapter.list 一致
					if (!rest.includes("/")) files.push(key);
				}
			}
			return { files, folders: [] };
		},
	} as any;
}

const DIR = ".repo-dashboard";

/** init 后 loadCur 是异步的，等一拍让 loaded 置位（否则记录会先进 pending，仍不出错但落盘为空）。 */
const tick = () => new Promise((r) => setTimeout(r, 5));

function setup(adapter: any, cfg: { enabled?: boolean } = {}): void {
	chronicle.init(adapter, DIR);
	chronicle.configure({
		enabled: cfg.enabled === undefined ? true : cfg.enabled,
		trackExtensions: ["md"],
		ignoreFolders: [".obsidian", ".trash", ".repo-dashboard"],
	});
}

function shardPaths(adapter: any): string[] {
	return Array.from(adapter.fs.keys() as Iterable<string>).filter((k) =>
		/chronicle\/\d{4}-\d{2}\.json$/.test(k),
	);
}

describe("编年史 ledger（时光回廊数据地基）", () => {
	it("落盘前会自行创建 chronicle/ 分片目录（否则 write 必失败、回廊恒为空）", async () => {
		const a = memAdapter();
		setup(a);
		await tick();
		// init 阶段即建目录，不依赖后续是否有记录
		expect(a.dirs.has(".repo-dashboard/chronicle")).toBe(true);

		chronicle.fileCreated("日记/甲.md");
		await chronicle.dispose();
		// 目录存在的前提下才可能真正落盘
		expect(shardPaths(a).length).toBe(1);
	});

	it("目录被外部删掉后，下一次落盘会重新建目录（自愈）", async () => {
		const a = memAdapter();
		setup(a);
		await tick();
		a.dirs.clear(); // 模拟用户手删 .repo-dashboard/chronicle
		chronicle.fileCreated("日记/乙.md");
		await chronicle.dispose();
		expect(a.dirs.has(".repo-dashboard/chronicle")).toBe(true);
		expect(shardPaths(a).length).toBe(1);
	});

	it("记录会落盘到当月分片，字段完整", async () => {
		const a = memAdapter();
		setup(a);
		await tick();
		chronicle.fileCreated("日记/甲.md");
		chronicle.opBulk(3);
		await chronicle.dispose();

		const paths = shardPaths(a);
		expect(paths.length).toBe(1);
		const arr = JSON.parse(a.fs.get(paths[0]));
		expect(arr.length).toBe(2);
		expect(arr[0].k).toBe("file.new");
		expect(arr[0].p).toBe("日记/甲.md");
		expect(arr[1].k).toBe("op.bulk");
		expect(arr[1].n).toBe(3);
	});

	it("过滤口径与快照后端一致：非追踪扩展名与忽略文件夹不记账", async () => {
		const a = memAdapter();
		setup(a);
		await tick();
		chronicle.fileCreated("图片/a.png"); // 扩展名不在 trackExtensions
		chronicle.fileCreated(".repo-dashboard/index.md"); // 忽略文件夹
		chronicle.fileCreated(".obsidian/x.md"); // 忽略文件夹
		chronicle.fileCreated("日记/甲.md"); // 应记录
		await chronicle.dispose();

		const arr = JSON.parse(a.fs.get(shardPaths(a)[0]));
		expect(arr.length).toBe(1);
		expect(arr[0].p).toBe("日记/甲.md");
	});

	it("编辑活跃带小时数，且同文件 5 分钟内只记一次", async () => {
		const a = memAdapter();
		setup(a);
		await tick();
		chronicle.fileEdited("甲.md");
		chronicle.fileEdited("甲.md"); // 节流命中
		chronicle.fileEdited("乙.md"); // 不同文件
		await chronicle.dispose();

		const arr = JSON.parse(a.fs.get(shardPaths(a)[0]));
		expect(arr.length).toBe(2);
		expect(arr.every((r: any) => r.k === "act.edit")).toBe(true);
		expect(arr.map((r: any) => r.p).sort()).toEqual(["乙.md", "甲.md"]);
		for (const r of arr) {
			expect(Number.isInteger(r.h)).toBe(true);
			expect(r.h).toBeGreaterThanOrEqual(0);
			expect(r.h).toBeLessThanOrEqual(23);
		}
	});

	it("阅读变迁同时记录新旧值（可还原迁移轨迹）", async () => {
		const a = memAdapter();
		setup(a);
		await tick();
		chronicle.readingSet("书/甲.md", "在读", "未读");
		chronicle.readingSet("书/甲.md", "已读", "在读");
		await chronicle.dispose();

		const arr = JSON.parse(a.fs.get(shardPaths(a)[0]));
		expect(arr.length).toBe(2);
		expect(arr[0]).toMatchObject({ k: "read.set", p: "书/甲.md", v: "在读", r: "未读" });
		expect(arr[1]).toMatchObject({ k: "read.set", v: "已读", r: "在读" });
	});

	it("重载后读得到历史，新记录是追加而非覆盖（只追加不裁剪）", async () => {
		const a = memAdapter();
		setup(a);
		await tick();
		chronicle.fileCreated("甲.md");
		await chronicle.dispose();

		// 模拟插件重启：同一 adapter 重新 init
		setup(a);
		await tick();
		chronicle.fileCreated("乙.md");

		const all = await chronicle.getAll();
		expect(all.length).toBe(2);
		expect(all.map((r) => r.p)).toEqual(["甲.md", "乙.md"]);
	});

	it("跨月分片能合并，并按时间升序（旧月在前）", async () => {
		const now = new Date();
		const past = new Date(now.getFullYear(), now.getMonth() - 2, 15, 10, 0, 0);
		const pastKey = `${past.getFullYear()}-${String(past.getMonth() + 1).padStart(2, "0")}`;
		const a = memAdapter({
			[`.repo-dashboard/chronicle/${pastKey}.json`]: JSON.stringify([
				{ t: past.getTime(), k: "file.new", p: "旧/甲.md" },
			]),
		});
		setup(a);
		await tick();
		chronicle.fileCreated("新/乙.md");

		const all = await chronicle.getAll();
		expect(all.length).toBe(2);
		expect(all[0].p).toBe("旧/甲.md");
		expect(all[1].p).toBe("新/乙.md");

		const s = await chronicle.getStats();
		expect(s.total).toBe(2);
		expect(s.monthKeys.length).toBeGreaterThanOrEqual(2);
		expect(s.byKind["file.new"]).toBe(2);
	});

	it("关闭开关后不再记录，但不删除已有分片", async () => {
		const a = memAdapter();
		setup(a);
		await tick();
		chronicle.fileCreated("甲.md");
		await chronicle.dispose();
		const before = shardPaths(a).length;
		expect(before).toBe(1);

		setup(a, { enabled: false });
		await tick();
		chronicle.fileCreated("乙.md");
		chronicle.opBulk(5); // 无路径的操作同样受开关约束
		await chronicle.dispose();

		// 已有分片仍在，但内容没有新增
		expect(shardPaths(a).length).toBe(before);
		const arr = JSON.parse(a.fs.get(shardPaths(a)[0]));
		expect(arr.length).toBe(1);
	});

	it("未就绪（无 adapter）时所有写入口静默不抛", async () => {
		chronicle.init(null, DIR);
		await tick();
		expect(() => {
			chronicle.fileCreated("甲.md");
			chronicle.fileEdited("甲.md");
			chronicle.fileDeleted("甲.md");
			chronicle.fileRenamed("乙.md", "甲.md");
			chronicle.readingSet("甲.md", "已读", "在读");
			chronicle.opBulk(1);
			chronicle.opReplace(1);
			chronicle.opReorg(1);
			chronicle.opRecover("甲.md");
		}).not.toThrow();
		await expect(chronicle.getAll()).resolves.toEqual([]);
	});
});
