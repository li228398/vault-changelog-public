import { pickCenter, buildReorgPlan, executeReorg, REORG_BACKUP_DIR } from "../reorg-executor";
import type { ChangelogEvent } from "../events";

// 共享存储的内存 adapter（文件内容与备份目录都落同一个 Map，便于断言）
function sharedAdapter(fs: Map<string, string>) {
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
		mkdir: async () => {},
		list: async () => ({ files: [], folders: [] }),
		stat: async () => ({ size: 1, ctime: 0, mtime: 0, type: "file" }),
	} as any;
}

function fakeApp(fs: Map<string, string>) {
	return { vault: { adapter: sharedAdapter(fs) } } as any;
}

function ev(type: ChangelogEvent["type"], paths: string[]): ChangelogEvent {
	return {
		id: "ev-test",
		type,
		date: "2026-08-07",
		paths,
		createdAt: Date.now(),
		source: "auto",
		status: "pending",
	};
}

describe("reorg-executor 保守版", () => {
	it("pickCenter：merge 取最老、split 取最新、reorg 取居中", () => {
		const paths = ["a.md", "b.md", "c.md", "d.md"];
		expect(pickCenter(ev("merge", paths))).toBe("a.md");
		expect(pickCenter(ev("split", paths))).toBe("d.md");
		expect(pickCenter(ev("reorg", paths))).toBe("c.md");
	});

	it("buildReorgPlan：非中心文件各生成一条 wikilink，中心不含自身", () => {
		const plan = buildReorgPlan(ev("merge", ["a.md", "b.md", "c.md"]));
		expect(plan.center).toBe("a.md");
		expect(plan.appends.map((a) => a.path)).toEqual(["b.md", "c.md"]);
		expect(plan.appends[0].link).toBe("> 相关：[[a]]");
	});

	it("executeReorg：非中心文件末尾追加链接，源内容其余部分不变", async () => {
		const fs = new Map<string, string>([
			["a.md", "# 中心\n主体内容"],
			["b.md", "# B\n原有内容"],
		]);
		const r = await executeReorg(ev("merge", ["a.md", "b.md"]), fakeApp(fs));
		expect(r.appended).toEqual(["b.md"]);
		expect(fs.get("b.md")).toContain("# B\n原有内容");
		expect(fs.get("b.md")).toContain("> 相关：[[a]]");
		expect(fs.get("a.md")).toBe("# 中心\n主体内容"); // 中心文件不动
	});

	it("executeReorg：幂等——重复执行不重复追加同一链接", async () => {
		const fs = new Map<string, string>([
			["a.md", "center"],
			["b.md", "b"],
		]);
		await executeReorg(ev("merge", ["a.md", "b.md"]), fakeApp(fs));
		const once = fs.get("b.md")!;
		expect(once).toBe("b\n> 相关：[[a]]\n");
		await executeReorg(ev("merge", ["a.md", "b.md"]), fakeApp(fs));
		const twice = fs.get("b.md")!;
		expect(twice).toBe(once); // 第二次未重复追加
		expect(twice.match(/相关：\[\[a\]\]/g)?.length).toBe(1);
	});

	it("executeReorg：执行前把所有涉及文件备份到 _重组备份/", async () => {
		const fs = new Map<string, string>([
			["a.md", "center"],
			["b.md", "b"],
		]);
		const r = await executeReorg(ev("merge", ["a.md", "b.md"]), fakeApp(fs));
		expect(r.backedUp.length).toBe(2);
		for (const bp of r.backedUp) {
			expect(bp.startsWith(REORG_BACKUP_DIR + "/")).toBe(true);
			expect(fs.has(bp)).toBe(true); // 备份内容已写入
		}
	});

	it("executeReorg：中心文件缺失也容错不崩（仍追加链接，不备份缺失文件）", async () => {
		const fs = new Map<string, string>([["b.md", "b"]]); // a.md 不存在
		const r = await executeReorg(ev("merge", ["a.md", "b.md"]), fakeApp(fs));
		expect(r.appended).toEqual(["b.md"]); // 链接仍写（指向可能日后续建的中心）
		expect(r.backedUp.length).toBe(1); // 仅 b 备份，a 缺失跳过
	});

	it("B-3：中途写入失败 → 已改文件回滚原文，并在错误里带上回滚计数", async () => {
		const fs = new Map<string, string>([
			["a.md", "center"],
			["b.md", "b-original"],
			["c.md", "c-original"],
			["d.md", "d-original"],
		]);
		const app = fakeApp(fs);
		const rawWrite = app.vault.adapter.write;
		app.vault.adapter.write = async (p: string, c: string) => {
			if (p === "d.md") throw new Error("disk full");
			return rawWrite(p, c);
		};

		await expect(executeReorg(ev("merge", ["a.md", "b.md", "c.md", "d.md"]), app)).rejects.toThrow(
			/已回滚 2\/2/,
		);
		// b、c 已写入又被回滚，原文一字不差
		expect(fs.get("b.md")).toBe("b-original");
		expect(fs.get("c.md")).toBe("c-original");
		// 失败的那个文件没被改
		expect(fs.get("d.md")).toBe("d-original");
		// 备份仍然保留（回滚失败的兜底）
		expect([...fs.keys()].some((k) => k.startsWith(REORG_BACKUP_DIR + "/"))).toBe(true);
	});
});
