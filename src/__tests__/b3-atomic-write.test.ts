import { writeTextAtomic, writeJsonAtomic } from "../core/atomic-write";
import { EventsStore, type ChangelogEvent } from "../events";

// 内存 adapter：支持 exists/read/write/remove/rename/mkdir/stat
function memAdapter(fs: Map<string, string>, opts: { noRename?: boolean } = {}) {
	const a: any = {
		exists: async (p: string) => fs.has(p),
		read: async (p: string) => {
			const v = fs.get(p);
			if (v === undefined) throw new Error("not found: " + p);
			return v;
		},
		write: async (p: string, c: string) => {
			fs.set(p, c);
		},
		remove: async (p: string) => {
			fs.delete(p);
		},
		mkdir: async () => {},
		stat: async (p: string) => {
			const v = fs.get(p);
			if (v === undefined) throw new Error("not found: " + p);
			return { size: v.length, ctime: 0, mtime: 1, type: "file" };
		},
	};
	if (!opts.noRename) {
		a.rename = async (from: string, to: string) => {
			const v = fs.get(from);
			if (v === undefined) throw new Error("not found: " + from);
			fs.delete(from);
			fs.set(to, v);
		};
	}
	return a;
}

function ev(id: string): ChangelogEvent {
	return {
		id,
		type: "merge",
		date: "2026-12-06",
		paths: ["a.md"],
		createdAt: Date.now(),
		source: "manual",
	};
}

describe("B-3 原子落盘", () => {
	it("有 rename：走 tmp → rename，旧内容被替换，且不留 .tmp", async () => {
		const fs = new Map<string, string>([["d/x.json", '{"old":true}']]);
		await writeJsonAtomic(memAdapter(fs), "d/x.json", { ok: 1 });
		expect(JSON.parse(fs.get("d/x.json")!)).toEqual({ ok: 1 });
		expect(fs.has("d/x.json.tmp")).toBe(false);
	});

	it("rename 抛错：退回覆盖写，内容仍然正确（不把异常抛给调用方）", async () => {
		const fs = new Map<string, string>();
		const adapter = memAdapter(fs);
		adapter.rename = async () => {
			throw new Error("rename unsupported");
		};
		await writeJsonAtomic(adapter, "d/x.json", { ok: 2 });
		expect(JSON.parse(fs.get("d/x.json")!)).toEqual({ ok: 2 });
	});

	it("适配器没有 rename（窄接口）：直接覆盖写，不报错", async () => {
		const fs = new Map<string, string>();
		const adapter = memAdapter(fs, { noRename: true });
		await writeTextAtomic(adapter, "d/x.txt", "hello");
		expect(fs.get("d/x.txt")).toBe("hello");
	});

	it("读回校验失败：重试后抛错，不吞掉", async () => {
		const fs = new Map<string, string>();
		const adapter = memAdapter(fs);
		adapter.rename = async () => {
			throw new Error("nope");
		};
		// 写进去的内容被截断 → 读回 parse 必然失败
		adapter.write = async (p: string, c: string) => {
			fs.set(p, c.slice(0, Math.max(0, c.length - 2)));
		};
		await expect(writeJsonAtomic(adapter, "d/x.json", { ok: 3 })).rejects.toBeTruthy();
	});
});

describe("B-3 events.json 损坏留证", () => {
	const DIR = ".repo-dashboard";
	const PATH = DIR + "/events.json";

	it("读到半截 JSON：改名留证，返回空历史", async () => {
		const fs = new Map<string, string>([[PATH, '[{"id":"e1",']]);
		const store = new EventsStore(memAdapter(fs) as any, DIR);
		await expect(store.load()).resolves.toEqual([]);
		expect(fs.has(PATH)).toBe(false);
		expect([...fs.keys()].some((k) => k.startsWith(PATH + ".corrupt-"))).toBe(true);
	});

	it("留证后再 add：新文件只有新事件，坏文件仍留着原文", async () => {
		const fs = new Map<string, string>([[PATH, 'not json at all']]);
		const store = new EventsStore(memAdapter(fs) as any, DIR);
		await store.load();
		await store.add(ev("e2"));
		const saved = JSON.parse(fs.get(PATH)!) as ChangelogEvent[];
		expect(saved.map((e) => e.id)).toEqual(["e2"]);
		const kept = [...fs.entries()].find(([k]) => k.startsWith(PATH + ".corrupt-"));
		expect(kept?.[1]).toBe("not json at all");
	});

	it("文件不存在：不产生 .corrupt 文件", async () => {
		const fs = new Map<string, string>();
		const store = new EventsStore(memAdapter(fs) as any, DIR);
		await expect(store.load()).resolves.toEqual([]);
		expect([...fs.keys()].some((k) => k.includes(".corrupt-"))).toBe(false);
	});
});
