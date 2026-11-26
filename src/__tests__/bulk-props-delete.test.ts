/**
 * 批量操作「删除模式」+「撤销删除」护栏回归测试（2026-09-24）。
 *
 * 背景：用户 9-22 提的真实痛点——正文里一段话被格式错误变成 `#某段话`，
 * 平时要手动去文档里找位置删除，太麻烦。于是新增了删除模式（标签 / 属性）。
 * 删除是危险操作，必须有：① 三段护栏（正文内联清理不误伤）② 预览看清影响再确认
 * ③ 一键撤销能整篇还原 / 加回，且不影响撤销期间用户改过的其它字段。
 *
 * 本文件锁住以上三条，避免后续重构把这些护栏悄悄弄丢。
 *
 * 模型说明：Obsidian 的 cachedRead/modify 处理的是「包含 frontmatter 的完整文件」，
 * 因此本测试用单一 `__text` 承载整篇（frontmatter + 正文），frontmatter 由它解析得出，
 * 这样「整篇还原」才能真实地把正文与 frontmatter 一起还原回来。
 */
import { TFile } from "obsidian";
import {
	stripInlineTag,
	inlineTagMatches,
	previewBulkApply,
	applyBulk,
	undoBulk,
	type BulkApplyRequest,
} from "../commands/bulk-props";

const FM_RE = /^---\n([\s\S]*?)\n---\n?/;

/** 解析 frontmatter + 正文（极简 YAML：仅标量与 [a, b] 行内数组）。 */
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

/** 造一篇文件：fm 是 frontmatter、body 是正文；原型挂到 TFile 以通过 undo 的 instanceof。 */
function mkFile(path: string, fm: Record<string, unknown>, body = ""): any {
	const f: any = { path, __text: serialize(fm, body), extension: "md" };
	Object.setPrototypeOf(f, TFile.prototype);
	return f;
}

/** 读取某文件当前 frontmatter（从完整文本解析，与真实 Obsidian 一致）。 */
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

function delReq(files: any[], over: Partial<BulkApplyRequest> = {}): BulkApplyRequest {
	return { files, mode: "delete", kind: "tag", tag: "待办", ...over };
}

/* ───────────────────── stripInlineTag 三条护栏（纯函数，最该锁死） ───────────────────── */

describe("正文内联 #tag 清除：三条护栏", () => {
	it("护栏①：不碰 [[笔记#标题]] 里的 #（那是标题引用，不是标签）", () => {
		const text = "参见 [[某笔记#段落标题]] 这里 #待办";
		const r = stripInlineTag(text, "待办");
		expect(r.removed).toBe(1);
		expect(r.text).toContain("[[某笔记#段落标题]]");
		expect(r.text).not.toContain("#待办");
	});

	it("护栏②：整段跳过围栏代码块（``` / ~~~）", () => {
		const text = "```\n#错误标签\n```\n正文 #错误标签 后面";
		const r = stripInlineTag(text, "错误标签");
		expect(r.removed).toBe(1);
		expect(r.text).toContain("```\n#错误标签\n```");
		expect(r.text).not.toContain("#错误标签 后面");
	});

	it("护栏③：清除后并掉多余空格（前后都留空格时吃掉一个）", () => {
		expect(stripInlineTag("我 #待办 去", "待办").text).toBe("我 去");
		expect(stripInlineTag("开头 #待办 结尾", "待办").text).toBe("开头 结尾");
	});

	it("## 二级标题 / 行内 (...) / http 锚点 都不被误伤", () => {
		const text = "## 我的标题\n一行 (带#待办) 二行 http://x/#待办\n#待办 真标签";
		const r = stripInlineTag(text, "待办");
		expect(r.removed).toBe(1);
		expect(r.text).toContain("## 我的标题");
		expect(r.text).toContain("(带#待办)");
		expect(r.text).toContain("http://x/#待办");
		expect(r.text).not.toContain("#待办 真标签");
	});

	it("含子孙：includeDescendants 删除 a/b 时连带 a/b/c，精确模式不连带", () => {
		expect(inlineTagMatches("a/b", "a/b/c", true)).toBe(true);
		expect(inlineTagMatches("a/b", "a/b/c", false)).toBe(false);
		const r = stripInlineTag("x #a/b/c y", "a/b", true);
		expect(r.removed).toBe(1);
		expect(r.text).toBe("x y"); // 护栏③：删掉后前后空格归并，不留双空格
	});
});

/* ───────────────────── 删除模式：标签（正文 + frontmatter） ───────────────────── */

describe("删除模式：标签", () => {
	it("预览区分「正文」与「frontmatter」命中，用户先看清单再确认", async () => {
		const f = mkFile("a.md", { tags: ["待办", "其它"] }, "正文 #待办 结尾");
		const app = mockApp([f]);
		const pv = await previewBulkApply(app, delReq([f], { kind: "tag", tag: "待办" }));
		expect(pv.willAffect).toBe(1);
		expect(pv.skipped).toBe(0);
		expect(pv.rows[0].detail).toContain("frontmatter");
		expect(pv.rows[0].detail).toContain("正文");
	});

	it("执行：同时清掉正文内联标签与 frontmatter 标签", async () => {
		const f = mkFile("a.md", { tags: ["待办", "其它"] }, "正文 #待办 结尾");
		const app = mockApp([f]);
		const { applied } = await applyBulk(app, delReq([f], { kind: "tag", tag: "待办" }));
		expect(applied).toBe(1);
		expect(parseFrontmatter(f.__text).body).toBe("正文 结尾");
		expect(fmOf(f).tags).toEqual(["其它"]);
	});

	it("只删精确标签、不碰无关标签；都不命中则 skip，不计入 willAffect", async () => {
		const f = mkFile("a.md", { tags: ["其它"] }, "没有目标标签");
		const app = mockApp([f]);
		const pv = await previewBulkApply(app, delReq([f], { kind: "tag", tag: "待办" }));
		expect(pv.willAffect).toBe(0);
		expect(pv.skipped).toBe(1);

		const { applied } = await applyBulk(app, delReq([f], { kind: "tag", tag: "待办" }));
		expect(applied).toBe(0);
		expect(fmOf(f).tags).toEqual(["其它"]);
	});
});

/* ───────────────────── 删除模式：属性 ───────────────────── */

describe("删除模式：属性", () => {
	it("预览：属性存在时显示将删除；值不匹配时跳过（propMatchValue）", async () => {
		const hit = mkFile("a.md", { 专题: "长文" }, "x");
		const miss = mkFile("b.md", { 专题: "短篇" }, "x");
		const app = mockApp([hit, miss]);
		const pv = await previewBulkApply(
			app,
			delReq([hit, miss], { kind: "property", propName: "专题", propMatchValue: "长文" }),
		);
		expect(pv.willAffect).toBe(1);
		expect(pv.skipped).toBe(1);
		expect(pv.rows[0].detail).toContain("删除 专题");
		expect(pv.rows[1].detail).toContain("不匹配");
	});

	it("执行：按属性名（不填值匹配）整条删掉，不动其它属性", async () => {
		const f = mkFile("a.md", { 专题: "长文", 保留: "yes" }, "x");
		const app = mockApp([f]);
		const { applied } = await applyBulk(
			app,
			delReq([f], { kind: "property", propName: "专题" }),
		);
		expect(applied).toBe(1);
		expect(fmOf(f).专题).toBeUndefined();
		expect(fmOf(f).保留).toBe("yes");
	});

	it("填了值匹配时，只删值等于它的文件", async () => {
		const f = mkFile("a.md", { 专题: "长文" }, "x");
		const app = mockApp([f]);
		const { applied } = await applyBulk(
			app,
			delReq([f], { kind: "property", propName: "专题", propMatchValue: "短篇" }),
		);
		expect(applied).toBe(0);
		expect(fmOf(f).专题).toBe("长文");
	});
});

/* ───────────────────── 撤销删除：整篇还原 / 加回 ───────────────────── */

describe("撤销删除：整篇还原 / 加回", () => {
	it("撤销正文删除 → 整篇写回原文，一字不差", async () => {
		const f = mkFile("a.md", {}, "我 #待办 去");
		const app = mockApp([f]);
		const { record } = await applyBulk(app, delReq([f], { kind: "tag", tag: "待办" }));
		expect(parseFrontmatter(f.__text).body).toBe("我 去");

		const restored = await undoBulk(app, record, delReq([f], { kind: "tag", tag: "待办" }));
		expect(restored).toBe(1);
		expect(parseFrontmatter(f.__text).body).toBe("我 #待办 去");
	});

	it("撤销 frontmatter 标签删除 → 加回标签（不重复、不动其它标签）", async () => {
		const f = mkFile("a.md", { tags: ["待办", "其它"] }, "无内联");
		const app = mockApp([f]);
		const { record } = await applyBulk(app, delReq([f], { kind: "tag", tag: "待办" }));
		expect(fmOf(f).tags).toEqual(["其它"]);

		await undoBulk(app, record, delReq([f], { kind: "tag", tag: "待办" }));
		expect(fmOf(f).tags).toEqual(["其它", "待办"]);
	});

	it("撤销属性删除 → 原值写回", async () => {
		const f = mkFile("a.md", { 专题: "长文" }, "x");
		const app = mockApp([f]);
		const { record } = await applyBulk(
			app,
			delReq([f], { kind: "property", propName: "专题" }),
		);
		expect(fmOf(f)).not.toHaveProperty("专题");

		await undoBulk(app, record, delReq([f], { kind: "property", propName: "专题" }));
		expect(fmOf(f).专题).toBe("长文");
	});

	it("撤销不污染其它字段（合并还原：只还原本次涉及字段）", async () => {
		const f = mkFile("a.md", { 专题: "长文", 保留: "yes" }, "x");
		const app = mockApp([f]);
		const { record } = await applyBulk(
			app,
			delReq([f], { kind: "property", propName: "专题" }),
		);
		// 模拟撤销前用户又改了别的字段（直接改整篇文本，贴近真实）
		const { body } = parseFrontmatter(f.__text);
		f.__text = serialize({ ...fmOf(f), 保留: "changed" }, body);

		await undoBulk(app, record, delReq([f], { kind: "property", propName: "专题" }));
		expect(fmOf(f).专题).toBe("长文");
		expect(fmOf(f).保留).toBe("changed"); // 没被还原覆盖
	});

	it("正文中被删的标签连 frontmatter 一起撤销 → 整篇还原，标签与内联都回来", async () => {
		const f = mkFile("a.md", { tags: ["待办"] }, "正文 #待办 结尾");
		const app = mockApp([f]);
		const { record } = await applyBulk(app, delReq([f], { kind: "tag", tag: "待办" }));
		expect(parseFrontmatter(f.__text).body).toBe("正文 结尾");
		expect(fmOf(f)).not.toHaveProperty("tags");

		await undoBulk(app, record, delReq([f], { kind: "tag", tag: "待办" }));
		expect(parseFrontmatter(f.__text).body).toBe("正文 #待办 结尾");
		expect(fmOf(f).tags).toEqual(["待办"]);
	});
});
