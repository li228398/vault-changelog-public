import type { DataAdapter } from "obsidian";
import { planNormalize, applyNormalize, type NormalizeChange } from "../core/format-normalize";
import {
	NormalizeTransactionStore,
	NORMALIZE_UNDO_FILE,
	withCaptureFrozen,
} from "../core/normalize-transaction";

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

function selectedHigh(changes: NormalizeChange[]): Set<number> {
	return new Set(changes.filter((c) => c.confidence === "high").map((c) => c.line));
}

describe("S4 格式归一 · 只读规划", () => {
	it("H1 书名降 H2、H3 书名升 H2，标题文本一字不动", () => {
		const lines = ["# 《法理中国论稿》", "正文", "### 《联邦论》"];
		const p = planNormalize(lines);
		expect(p.changes.filter((c) => c.kind === "level").map((c) => c.after)).toEqual([
			"## 《法理中国论稿》", "## 《联邦论》",
		]);
		expect(p.stats).toEqual({ bookTitles: 2, missingAuthor: 2, high: 2, low: 0 });
	});

	it("领域容器 H1 不降级，代码块与 frontmatter 里的假标题不动", () => {
		const lines = [
			"---", "title: 《假书名》", "---",
			"# 联邦司法", "%%hd-domain:d-1%%", "## 《法理中国论稿》",
			"```md", "# 《代码块里的书》", "```",
		];
		const p = planNormalize(lines);
		expect(p.changes.filter((c) => c.kind === "level")).toEqual([]);
		expect(p.stats.bookTitles).toBe(1);
	});

	it("纯文本疑似章节只提案、默认不勾", () => {
		const lines = ["# 《法理中国论稿》", "二 内与外：民族与中华民族", "（摘录正文…）"];
		const p = planNormalize(lines);
		expect(p.changes.some((c) => c.kind === "chapter" && c.confidence === "low")).toBe(true);
		const after = applyNormalize(lines.join("\n"), p.changes, selectedHigh(p.changes));
		expect(after).toContain("二 内与外：民族与中华民族\n");
		expect(after.startsWith("## 《法理中国论稿》")).toBe(true);
	});

	it("勾中低置信改动才写，且保留 CRLF", () => {
		const text = "# 《一本书》\r\n一 绪论\r\n正文\r\n";
		const p = planNormalize(text.split(/\r?\n/));
		const all = new Set(p.changes.map((c) => c.line));
		const after = applyNormalize(text, p.changes, all);
		expect(after.includes("\r\n")).toBe(true);
		expect(after).toContain("## 《一本书》");
		expect(after).toContain("### 一 绪论");
	});

	it("预览后行内容变了就跳过该行（基线守卫）", () => {
		const text = "# 《一本书》\n## 另一篇";
		const p = planNormalize(text.split("\n"));
		const changed = "# 用户刚手改成别的\n## 另一篇";
		expect(applyNormalize(changed, p.changes, selectedHigh(p.changes))).toBe(changed);
	});
});

describe("S4 整批撤销事务", () => {
	it("快照保存 / 重启装载 / 清空", async () => {
		const mem = memory();
		const s = new NormalizeTransactionStore(mem.adapter);
		expect(s.filePath).toBe(`.repo-dashboard/${NORMALIZE_UNDO_FILE}`);
		expect(await s.load()).toBeNull();
		await s.save({
			id: "b-1", at: 1,
			files: [{ path: "A.md", before: "原文", after: "改后" }],
			eventPatches: [{ id: "e-1", levelBefore: 1, levelAfter: 2 }],
			captureEnabledBefore: true,
		});
		const rec = await new NormalizeTransactionStore(mem.adapter).load();
		expect(rec?.files[0]).toEqual({ path: "A.md", before: "原文", after: "改后" });
		expect(rec?.eventPatches[0].levelAfter).toBe(2);
		await s.clear();
		expect(await s.load()).toBeNull();
	});

	it("损坏文件按「无可撤销」处理", async () => {
		const mem = memory();
		mem.files.set(`.repo-dashboard/${NORMALIZE_UNDO_FILE}`, "{坏掉");
		expect(await new NormalizeTransactionStore(mem.adapter).load()).toBeNull();
	});

	it("冻结写入正常结束时恢复原值", async () => {
		const settings = { outlineCaptureEnabled: true };
		await withCaptureFrozen(settings, async () => {
			expect(settings.outlineCaptureEnabled).toBe(false);
		});
		expect(settings.outlineCaptureEnabled).toBe(true);
	});

	it("写入中途抛异常也恢复原值（S0 要求的异常自动恢复）", async () => {
		const settings = { outlineCaptureEnabled: true };
		let threw = false;
		try {
			await withCaptureFrozen(settings, async () => { throw new Error("写盘炸了"); });
		} catch {
			threw = true;
		}
		expect(threw).toBe(true);
		expect(settings.outlineCaptureEnabled).toBe(true);
	});

	it("原本关着收录的，结束后仍然是关", async () => {
		const settings = { outlineCaptureEnabled: false };
		await withCaptureFrozen(settings, async () => {});
		expect(settings.outlineCaptureEnabled).toBe(false);
	});
});


describe("planNormalize：代码围栏按字符配对（G-3 回归）", () => {
	it("反引号围栏里出现波浪线围栏，块内井号行仍不算标题", () => {
		const lines = ["# 领域", "", "```md", "~~~", "# 代码里的井号", "~~~", "```", "", "## 真标题"];
		expect(planNormalize(lines).changes.map((c) => c.line)).not.toContain(4);
	});

	it("波浪线围栏里出现反引号围栏，块内井号行也不算标题", () => {
		const lines = ["# 领域", "", "~~~", "```", "# 代码里的井号", "```", "~~~"];
		expect(planNormalize(lines).changes.map((c) => c.line)).not.toContain(4);
	});
});
