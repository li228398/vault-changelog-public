import type { DataAdapter } from "obsidian";
import {
	planDomainInsert,
	applyDomainInsert,
	findDomainMarkerLine,
	countShiftedBookmarks,
} from "../core/domain-insert";
import { DomainInsertUndoStore, DOMAIN_INSERT_UNDO_FILE } from "../core/domain-insert-undo";
import { parseCaptureHeadings } from "../core/outline-capture";

function memory(): { files: Map<string, string>; adapter: DataAdapter } {
	const files = new Map<string, string>();
	const adapter = {
		exists: async (p: string) => files.has(p),
		read: async (p: string) => {
			if (!files.has(p)) throw new Error(`missing ${p}`);
			return files.get(p)!;
		},
		write: async (p: string, d: string) => { files.set(p, d); },
		remove: async (p: string) => { files.delete(p); },
	} as unknown as DataAdapter;
	return { files, adapter };
}

const D = { id: "d-1", name: "联邦司法" };

describe("S2 插入领域 · 计划与应用", () => {
	it("插在光标行的下一行之前，带 H1 + 隐藏标记 + 空行", () => {
		const lines = ["## 文章A", "正文", "## 文章B"];
		const p = planDomainInsert(lines, 1, D);
		expect(p.line).toBe(2);
		expect(p.existingAt).toBeNull();
		expect(p.insertLines).toEqual(["", "# 联邦司法", "%%hd-domain:d-1%%", ""]);
		expect(p.delta).toBe(4);
	});

	it("上一行是空行时不重复补空行", () => {
		const lines = ["## 文章A", "", "## 文章B"];
		const p = planDomainInsert(lines, 1, D);
		expect(p.insertLines).toEqual(["# 联邦司法", "%%hd-domain:d-1%%", ""]);
		expect(p.delta).toBe(3);
	});

	it("光标在最后一行也能插到文末", () => {
		const lines = ["## 文章A"];
		const p = planDomainInsert(lines, 0, D);
		expect(p.line).toBe(1);
		expect(applyDomainInsert(lines.join("\n"), p).split("\n").slice(-3)).toEqual([
			"# 联邦司法", "%%hd-domain:d-1%%", "",
		]);
	});

	it("已有该领域标记时不重复插入", () => {
		const lines = ["# 联邦司法", "%%hd-domain:d-1%%", "## 文章A"];
		expect(findDomainMarkerLine(lines, "d-1")).toBe(1);
		const p = planDomainInsert(lines, 2, D);
		expect(p.existingAt).toBe(1);
		expect(p.delta).toBe(0);
		expect(applyDomainInsert(lines.join("\n"), p)).toBe(lines.join("\n"));
	});

	it("应用后新增行数与 delta 一致，且保留 CRLF", () => {
		const text = "## A\r\n正文\r\n";
		const p = planDomainInsert(text.split(/\r?\n/), 0, D);
		const after = applyDomainInsert(text, p);
		expect(after.split(/\r?\n/).length - text.split(/\r?\n/).length).toBe(p.delta);
		expect(after.includes("\r\n")).toBe(true);
		expect(after.includes("%%hd-domain:d-1%%")).toBe(true);
	});

	it("收藏行号影响面只数本文件插入点之后的条目", () => {
		const items = [
			{ path: "A.md", line: 1 },
			{ path: "A.md", line: 9 },
			{ path: "B.md", line: 20 },
		];
		expect(countShiftedBookmarks(items, "A.md", 2)).toBe(1);
		expect(countShiftedBookmarks(items, "B.md", 2)).toBe(1);
	});
});

describe("S2 撤销快照（独立 json，不进 data.json）", () => {
	it("保存 / 重启装载 / 清空", async () => {
		const mem = memory();
		const s = new DomainInsertUndoStore(mem.adapter);
		expect(s.filePath).toBe(`.repo-dashboard/${DOMAIN_INSERT_UNDO_FILE}`);
		expect(await s.load()).toBeNull();
		await s.save({ path: "A.md", before: "原文", after: "原文\n# 领域", at: 1, domainId: "d-1", domainName: "联邦司法" });
		expect(await new DomainInsertUndoStore(mem.adapter).load()).toMatchObject({
			path: "A.md", before: "原文", domainName: "联邦司法",
		});
		await s.clear();
		expect(await s.load()).toBeNull();
	});

	it("损坏文件按「无可撤销」处理，不抛异常", async () => {
		const mem = memory();
		mem.files.set(`.repo-dashboard/${DOMAIN_INSERT_UNDO_FILE}`, "{坏掉");
		expect(await new DomainInsertUndoStore(mem.adapter).load()).toBeNull();
	});
});

describe("S3 自动收录跳过领域 H1", () => {
	it("带隐藏标记的 H1 不进条目，其下 H2 照常收录", () => {
		const text = [
			"# 联邦司法",
			"%%hd-domain:d-1%%",
			"## 文章A",
			"## 文章B",
			"",
			"# 别的领域",
			"%%hd-domain:d-2%%",
			"## 文章C",
		].join("\n");
		const heads = parseCaptureHeadings(text);
		expect(heads.map((h) => `${h.level}|${h.title}`)).toEqual([
			"2|文章A", "2|文章B", "2|文章C",
		]);
	});

	it("真有一篇文章就叫《联邦司法》时不误伤", () => {
		const heads = parseCaptureHeadings("# 联邦司法\n正文\n## 小节");
		expect(heads.map((h) => h.title)).toEqual(["联邦司法", "小节"]);
	});

	it("H1 与标记之间隔一个空行也能识别", () => {
		const heads = parseCaptureHeadings("# 联邦司法\n\n%%hd-domain:d-1%%\n## 文章A");
		expect(heads.map((h) => h.title)).toEqual(["文章A"]);
	});
});
