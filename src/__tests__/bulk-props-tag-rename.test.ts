/**
 * 标签重命名 / 仅清内联 回归测试（P6，2026-10-08）。
 *
 * 背景：设计 §7 认定「标签改名的真实痛点」——用户把 `#待办` 想改成 `#已完成`，
 * 之前只能手改 frontmatter + 正文内联，或先删再加（会丢正文内联、还会误删）。
 * 引擎此前 `mode:"rename"` 只支持属性键，标签改名完全缺失。
 *
 * 本文件锁住四件事：
 *  ① `renameInlineTag` 三条护栏（wikilink 放行 / 代码块跳过 / 子孙后缀保留）
 *  ② 重命名同时改 frontmatter tags 与正文内联
 *  ③ 撤销能整篇还原（正文 + frontmatter 一次回来）
 *  ④ 「仅清内联」删除只动正文、保留 frontmatter（保留 frontmatter 的 tags）
 *
 * 模型同上一个测试：单 `__text` 承载整篇（frontmatter + 正文），贴近真实 cachedRead/modify。
 */
import { TFile } from "obsidian";
import {
	renameInlineTag,
	inlineTagMatches,
	previewBulkApply,
	applyBulk,
	undoBulk,
	type BulkApplyRequest,
} from "../commands/bulk-props";

const FM_RE = /^---\n([\s\S]*?)\n---\n?/;

function parseFrontmatter(text: string): { fm: Record<string, unknown>; body: string } {
	const m = FM_RE.exec(text);
	if (!m) return { fm: {}, body: text };
	const fm: Record<string, unknown> = {};
	for (const line of m[1].split("\n")) {
		const kv = /^([^:]+):\s*(.*)$/.exec(line);
		if (!kv) continue;
		const k = kv[1].trim();
		const v = kv[2].trim();
		if (v.startsWith("[") && v.endsWith("]")) {
			const inner = v.slice(1, -1).trim();
			fm[k] = inner ? inner.split(",").map((s) => s.trim()) : [];
		} else {
			fm[k] = v;
		}
	}
	return { fm, body: text.slice(m[0].length).replace(/^\r?\n/, "") };
}

function serialize(fm: Record<string, unknown>, body: string): string {
	const keys = Object.keys(fm);
	if (!keys.length) return body;
	const lines = ["---"];
	for (const k of keys) {
		const v = fm[k];
		if (Array.isArray(v)) lines.push(`${k}: [${v.map(String).join(", ")}]`);
		else lines.push(`${k}: ${String(v)}`);
	}
	lines.push("---", "", body);
	return lines.join("\n");
}

function mkFile(path: string, fm: Record<string, unknown>, body = ""): any {
	const f: any = { path, __text: serialize(fm, body), extension: "md" };
	Object.setPrototypeOf(f, TFile.prototype);
	return f;
}

function fmOf(f: any): Record<string, unknown> {
	return parseFrontmatter(f.__text).fm;
}

function mockApp(files: any[]) {
	const byPath = new Map(files.map((f) => [f.path, f]));
	return {
		metadataCache: {
			getFileCache: (f: any) => ({ frontmatter: parseFrontmatter(byPath.get(f.path)?.__text ?? "").fm }),
		},
		vault: {
			cachedRead: async (f: any) => byPath.get(f.path)?.__text ?? "",
			modify: async (f: any, text: string) => {
				const t = byPath.get(f.path);
				if (t) t.__text = text;
			},
			getAbstractFileByPath: (path: string) => byPath.get(path) ?? null,
		},
		fileManager: {
			async processFrontMatter(f: any, fn: (fm: any) => void) {
				const target = byPath.get(f.path);
				if (!target) return;
				const { fm, body } = parseFrontmatter(target.__text);
				fn(fm);
				target.__text = serialize(fm, body);
			},
		},
	} as any;
}

function renameReq(files: any[], over: Partial<BulkApplyRequest> = {}): BulkApplyRequest {
	return { files, mode: "rename", kind: "tag", tag: "待办", tagNewName: "已完成", ...over };
}

/* ───────────── renameInlineTag 三条护栏（纯函数） ───────────── */

describe("内联标签改名：护栏", () => {
	it("基本改名：#待办 → #已完成", () => {
		expect(renameInlineTag("我 #待办 去", "待办", "已完成").text).toBe("我 #已完成 去");
	});

	it("护栏①：不碰 [[笔记#待办]] 里的 #", () => {
		const r = renameInlineTag("参见 [[某笔记#待办]] 这里 #待办", "待办", "已完成");
		expect(r.changed).toBe(1);
		expect(r.text).toContain("[[某笔记#待办]]");
		expect(r.text).toContain("#已完成");
	});

	it("护栏②：整段跳过围栏代码块", () => {
		const r = renameInlineTag("```\n#待办\n```\n正文 #待办", "待办", "已完成");
		expect(r.changed).toBe(1);
		expect(r.text).toContain("```\n#待办\n```");
	});

	it("含子孙：a/b/c 改 a/b→x/y 时保留后缀 → #x/y/c", () => {
		expect(renameInlineTag("#a/b/c 尾", "a/b", "x/y", true).text).toBe("#x/y/c 尾");
		expect(renameInlineTag("#a/b/c 尾", "a/b", "x/y", false).changed).toBe(0);
	});

	it("大小写不敏感命中（内联匹配口径一致）", () => {
		expect(inlineTagMatches("Todo", "todo", false)).toBe(true);
		expect(renameInlineTag("#todo x", "Todo", "Done").text).toBe("#Done x");
	});
});

/* ───────────── 重命名标签：预览 + 执行 + 撤销 ───────────── */

describe("重命名标签：预览 / 执行 / 撤销", () => {
	it("预览：命中计数；无该标签则 skip", async () => {
		const hit = mkFile("a.md", { tags: ["待办"] }, "正文 #待办");
		const miss = mkFile("b.md", { tags: ["其它"] }, "无关");
		const app = mockApp([hit, miss]);
		const pv = await previewBulkApply(app, renameReq([hit, miss]));
		expect(pv.willAffect).toBe(1);
		expect(pv.skipped).toBe(1);
		expect(pv.rows[0].detail).toContain("重命名 #待办 → #已完成");
	});

	it("执行：同时改 frontmatter tags 与正文内联，其它标签不动", async () => {
		const f = mkFile("a.md", { tags: ["待办", "其它"] }, "我 #待办 去");
		const app = mockApp([f]);
		const { applied } = await applyBulk(app, renameReq([f]));
		expect(applied).toBe(1);
		expect(parseFrontmatter(f.__text).body).toBe("我 #已完成 去");
		expect(fmOf(f).tags).toEqual(["已完成", "其它"]);
	});

	it("frontmatter 子孙后缀保留：a/b/c → x/y/c", async () => {
		const f = mkFile("a.md", { tags: ["a/b/c", "其它"] }, "无内联");
		const app = mockApp([f]);
		const { applied } = await applyBulk(
			app,
			renameReq([f], { tag: "a/b", tagNewName: "x/y", includeDescendants: true }),
		);
		expect(applied).toBe(1);
		expect(fmOf(f).tags).toEqual(["x/y/c", "其它"]);
	});

	it("撤销：整篇写回原文，正文与 frontmatter 一起还原", async () => {
		const f = mkFile("a.md", { tags: ["待办"] }, "我 #待办 去");
		const app = mockApp([f]);
		const { record } = await applyBulk(app, renameReq([f]));
		expect(parseFrontmatter(f.__text).body).toBe("我 #已完成 去");

		const restored = await undoBulk(app, record, renameReq([f]));
		expect(restored).toBe(1);
		expect(parseFrontmatter(f.__text).body).toBe("我 #待办 去");
		expect(fmOf(f).tags).toEqual(["待办"]);
	});

	it("撤销仅 frontmatter 改名（无内联）→ newName 改回原名", async () => {
		const f = mkFile("a.md", { tags: ["待办", "其它"] }, "无内联");
		const app = mockApp([f]);
		const { record } = await applyBulk(app, renameReq([f]));
		expect(fmOf(f).tags).toEqual(["已完成", "其它"]);

		await undoBulk(app, record, renameReq([f]));
		expect(fmOf(f).tags).toEqual(["待办", "其它"]);
	});
});

/* ───────────── 仅清内联（保留 frontmatter） ───────────── */

describe("仅清内联：只动正文、保留 frontmatter", () => {
	it("执行：正文内联清掉，frontmatter tags 原样保留", async () => {
		const f = mkFile("a.md", { tags: ["待办", "其它"] }, "正文 #待办 结尾");
		const app = mockApp([f]);
		const { applied } = await applyBulk(
			app,
			{ files: [f], mode: "delete", kind: "tag", tag: "待办", inlineOnly: true } as BulkApplyRequest,
		);
		expect(applied).toBe(1);
		expect(parseFrontmatter(f.__text).body).toBe("正文 结尾");
		expect(fmOf(f).tags).toEqual(["待办", "其它"]);
	});

	it("预览：仅 frontmatter 命中（正文无内联）时不算影响", async () => {
		const f = mkFile("a.md", { tags: ["待办"] }, "无内联");
		const app = mockApp([f]);
		const pv = await previewBulkApply(app, {
			files: [f],
			mode: "delete",
			kind: "tag",
			tag: "待办",
			inlineOnly: true,
		} as BulkApplyRequest);
		expect(pv.willAffect).toBe(0);
		expect(pv.skipped).toBe(1);
	});
});
