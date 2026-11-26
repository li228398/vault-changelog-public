import type { DataAdapter } from "obsidian";
import { DomainStore, DOMAIN_FILE, DOMAIN_BAK_FILE } from "../core/domain-store";

interface MemAdapter {
	files: Map<string, string>;
	adapter: DataAdapter;
}

function memory(): MemAdapter {
	const files = new Map<string, string>();
	const adapter = {
		exists: async (p: string) => files.has(p),
		read: async (p: string) => {
			if (!files.has(p)) throw new Error(`missing ${p}`);
			return files.get(p)!;
		},
		write: async (p: string, d: string) => { files.set(p, d); },
		remove: async (p: string) => { files.delete(p); },
		rename: async (a: string, b: string) => {
			if (!files.has(a)) throw new Error(`missing ${a}`);
			files.set(b, files.get(a)!);
			files.delete(a);
		},
		mkdir: async () => {},
	} as unknown as DataAdapter;
	return { files, adapter };
}

const MAIN = `.repo-dashboard/${DOMAIN_FILE}`;
const BAK = `.repo-dashboard/${DOMAIN_BAK_FILE}`;

describe("领域词表存储（S1 · 独立 json）", () => {
	it("新建后原子写落盘，重启可装载", async () => {
		const mem = memory();
		const a = new DomainStore(mem.adapter);
		await a.load();
		const d = await a.create("联邦司法");
		expect(mem.files.has(MAIN)).toBe(true);
		expect(mem.files.has(MAIN + ".tmp")).toBe(false);
		expect(d.id).toMatch(/^[A-Za-z0-9_-]+$/);

		const b = new DomainStore(mem.adapter);
		await b.load();
		expect(b.getAll().map((x) => x.name)).toEqual(["联邦司法"]);
		expect(b.findById(d.id)?.id).toBe(d.id);
	});

	it("重名 / 同名别名会拦住，避免变体", async () => {
		const mem = memory();
		const s = new DomainStore(mem.adapter);
		await s.load();
		await s.create("联邦司法");
		await expect(s.create("联邦司法")).rejects.toThrow(/已有同名/);
		await expect(s.create("美国联邦司法")).resolves.toBeTruthy();
		const first = s.getAll().find((x) => x.name === "联邦司法")!;
		await expect(s.addAlias(first.id, "美国联邦司法")).rejects.toThrow(/已有同名/);
	});

	it("重命名：id / tag 不变，旧名自动进别名，正文与日期数据不受影响", async () => {
		const mem = memory();
		const s = new DomainStore(mem.adapter);
		await s.load();
		const d = await s.create("联邦司法", { tag: "文章/联邦司法" });
		await s.rename(d.id, "联邦司法制度");
		const next = s.findById(d.id)!;
		expect(next.name).toBe("联邦司法制度");
		expect(next.id).toBe(d.id);
		expect(next.tag).toBe("文章/联邦司法");
		expect(next.aliases).toContain("联邦司法");
		expect(s.resolveByName("联邦司法")?.id).toBe(d.id);
		expect(mem.files.get(MAIN)).not.toContain("domainId");
	});

	it("停用代替删除：历史仍可查，启用列表里隐藏", async () => {
		const mem = memory();
		const s = new DomainStore(mem.adapter);
		await s.load();
		const d = await s.create("联邦司法");
		await s.setDisabled(d.id, true);
		expect(s.getActive()).toHaveLength(0);
		expect(s.getAll()).toHaveLength(1);
		expect(s.resolveByName("联邦司法")?.id).toBe(d.id);
		await s.setDisabled(d.id, false);
		expect(s.getActive()).toHaveLength(1);
	});

	it("合并：A 停用并指向 B，主名与别名并入 B", async () => {
		const mem = memory();
		const s = new DomainStore(mem.adapter);
		await s.load();
		const a = await s.create("联邦司法制度");
		await s.addAlias(a.id, "美国联邦司法");
		const b = await s.create("联邦司法");
		await s.merge(a.id, b.id);
		expect(s.findById(a.id)?.disabled).toBe(true);
		expect(s.findById(a.id)?.mergedInto).toBe(b.id);
		expect(s.findById(b.id)?.aliases).toContain("联邦司法制度");
		expect(s.findById(b.id)?.aliases).toContain("美国联邦司法");
		expect(s.resolveForView(a.id)?.id).toBe(b.id);
		await expect(s.merge(b.id, b.id)).rejects.toThrow(/自身/);
	});

	it("别名增删与升主名", async () => {
		const mem = memory();
		const s = new DomainStore(mem.adapter);
		await s.load();
		const d = await s.create("联邦司法");
		await s.addAlias(d.id, "联邦制");
		expect(s.findById(d.id)?.aliases).toContain("联邦制");
		await s.promoteAlias(d.id, "联邦制");
		expect(s.findById(d.id)?.name).toBe("联邦制");
		expect(s.findById(d.id)?.aliases).toContain("联邦司法");
		await s.removeAlias(d.id, "联邦司法");
		expect(s.findById(d.id)?.aliases).not.toContain("联邦司法");
	});

	it("撤销上一步可回滚", async () => {
		const mem = memory();
		const s = new DomainStore(mem.adapter);
		await s.load();
		await s.create("联邦司法");
		await s.create("欧盟");
		expect(s.getAll()).toHaveLength(2);
		expect(await s.undoLast()).toBe(true);
		expect(s.getAll()).toHaveLength(1);
		expect(s.getAll()[0].name).toBe("联邦司法");
	});

	it("主文件损坏时从 .bak 恢复上一次有效版本", async () => {
		const mem = memory();
		const s = new DomainStore(mem.adapter);
		await s.load();
		await s.create("联邦司法");
		await s.create("欧盟");
		expect(mem.files.has(BAK)).toBe(true);
		mem.files.set(MAIN, "{ 这不是 json");

		const recovered = new DomainStore(mem.adapter);
		await recovered.load();
		expect(recovered.getAll().length).toBeGreaterThanOrEqual(1);
		expect(() => JSON.parse(mem.files.get(MAIN)!)).not.toThrow();
		expect(recovered.getAll().every((d) => typeof d.name === "string")).toBe(true);
	});

	it("导出文本可解析，订阅能收到变更", async () => {
		const mem = memory();
		const s = new DomainStore(mem.adapter);
		await s.load();
		let hits = 0;
		const off = s.subscribe(() => { hits++; });
		await s.create("联邦司法");
		expect(hits).toBe(1);
		off();
		await s.create("欧盟");
		expect(hits).toBe(1);
		const parsed = JSON.parse(s.exportRegistry());
		expect(parsed.version).toBe(1);
		expect(parsed.domains).toHaveLength(2);
		await s.dispose();
	});
});
