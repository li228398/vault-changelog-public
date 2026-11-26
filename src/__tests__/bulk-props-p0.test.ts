/**
 * P0 引擎改造回归测试（2026-10-08）：E1 归一化匹配 / E2 列表操作分离 /
 * E3 set 改值 + 撤销 / E4 rename 单事务 + 撤销 / E5 进度与中止 / E6 受管字段。
 *
 * 模型说明：mock 的 cachedRead/modify 处理「含 frontmatter 的完整文件」，
 * 与 bulk-props-delete.test.ts 同一套 harness（frontmatter 由正文解析得出）。
 */
import { TFile } from "obsidian";
import {
	applyBulk,
	isManagedField,
	isPrivateField,
	MANAGED_FIELDS,
	PRIVATE_FIELDS,
	previewBulkApply,
	undoBulk,
	type BulkApplyRequest,
} from "../commands/bulk-props";
import { READING_MANAGED_FIELDS } from "../reading-status";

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

function propReq(files: any[], over: Partial<BulkApplyRequest> = {}): BulkApplyRequest {
	return { files, mode: "delete", kind: "property", propName: "标签组", ...over };
}

/* ── E1 归一化匹配 ── */

describe("E1 归一化匹配", () => {
	it("日期写法归一：库里 2026-9-25 能被 2026-09-25 命中", async () => {
		const f = mkFile("a.md", { 截止: "2026-9-25" }, "x");
		const pv = await previewBulkApply(mockApp([f]), propReq([f], { propName: "截止", propMatchValue: "2026-09-25" }));
		expect(pv.willAffect).toBe(1);
		await applyBulk(mockApp([f]), propReq([f], { propName: "截止", propMatchValue: "2026-09-25" }));
		expect(fmOf(f)).not.toHaveProperty("截止");
	});

	it("exact 模式不归一：2026-9-25 不被 2026-09-25 命中", async () => {
		const f = mkFile("a.md", { 截止: "2026-9-25" }, "x");
		const pv = await previewBulkApply(
			mockApp([f]),
			propReq([f], { propName: "截止", propMatchValue: "2026-09-25", matchMode: "exact" }),
		);
		expect(pv.willAffect).toBe(0);
	});
});

/* ── E2 列表操作分离 ── */

describe("E2 列表操作分离（修 C2）", () => {
	it("remove-element：多值列表只掉元素、不掉键", async () => {
		const f = mkFile("a.md", { 标签组: ["a", "b"] }, "x");
		await applyBulk(
			mockApp([f]),
			propReq([f], { propName: "标签组", propMatchValue: "a", listOp: "remove-element" }),
		);
		expect(fmOf(f).标签组).toEqual(["b"]);
	});

	it("remove-element：单元素列表删空 → **保留空数组、绝不删键**（C2 回归）", async () => {
		const f = mkFile("a.md", { 标签组: ["a"] }, "x");
		await applyBulk(
			mockApp([f]),
			propReq([f], { propName: "标签组", propMatchValue: "a", listOp: "remove-element" }),
		);
		expect(fmOf(f)).toHaveProperty("标签组");
		expect(fmOf(f).标签组).toEqual([]);
	});

	it("remove-element + deleteIfEmpty：删空才顺带删键", async () => {
		const f = mkFile("a.md", { 标签组: ["a"] }, "x");
		await applyBulk(
			mockApp([f]),
			propReq([f], { propName: "标签组", propMatchValue: "a", listOp: "remove-element", deleteIfEmpty: true }),
		);
		expect(fmOf(f)).not.toHaveProperty("标签组");
	});

	it("remove-key（默认）：值命中即整键删除（旧实现 String(['a','b']) 永不命中）", async () => {
		const f = mkFile("a.md", { 标签组: ["a", "b"] }, "x");
		const pv = await previewBulkApply(mockApp([f]), propReq([f], { propName: "标签组", propMatchValue: "a" }));
		expect(pv.keyRemovals).toBe(1);
		expect(pv.elementRemovals).toBe(0);
		await applyBulk(mockApp([f]), propReq([f], { propName: "标签组", propMatchValue: "a" }));
		expect(fmOf(f)).not.toHaveProperty("标签组");
	});

	it("预览分列：整键删除 vs 元素移除", async () => {
		const f = mkFile("a.md", { 标签组: ["a", "b"] }, "x");
		const pv = await previewBulkApply(
			mockApp([f]),
			propReq([f], { propName: "标签组", propMatchValue: "a", listOp: "remove-element" }),
		);
		expect(pv.elementRemovals).toBe(1);
		expect(pv.keyRemovals).toBe(0);
	});
});

/* ── E3 set 改值 + 撤销 ── */

describe("E3 set 改值（成对撤销）", () => {
	it("改值 → 撤销 → 原文一字不差", async () => {
		const original = serialize({ 评分: "3", 保留: "yes" }, "正文");
		const f = mkFile("a.md", { 评分: "3", 保留: "yes" }, "正文");
		const app = mockApp([f]);
		const req = propReq([f], { mode: "set", propName: "评分", propValue: "5" });
		const { applied, record } = await applyBulk(app, req);
		expect(applied).toBe(1);
		expect(fmOf(f).评分).toBe("5");

		await undoBulk(app, record, req);
		expect(f.__text).toBe(original);
	});

	it("set 撤销还原旧值、不影响其它字段", async () => {
		const f = mkFile("a.md", { 评分: "3", 保留: "yes" }, "正文");
		const app = mockApp([f]);
		const req = propReq([f], { mode: "set", propName: "评分", propValue: "5" });
		const { record } = await applyBulk(app, req);
		await undoBulk(app, record, req);
		expect(fmOf(f).评分).toBe("3");
		expect(fmOf(f).保留).toBe("yes");
	});

	it("set 新增（原不存在）→ 撤销后属性消失", async () => {
		const f = mkFile("a.md", {}, "正文");
		const app = mockApp([f]);
		const req = propReq([f], { mode: "set", propName: "评分", propValue: "5" });
		const { record } = await applyBulk(app, req);
		expect(fmOf(f).评分).toBe("5");
		await undoBulk(app, record, req);
		expect(fmOf(f)).not.toHaveProperty("评分");
	});
});

/* ── E4 rename 单事务 + 撤销 ── */

describe("E4 rename 单事务", () => {
	it("改名：旧键消失、新键带原值", async () => {
		const f = mkFile("a.md", { 旧名: "v", 保留: "yes" }, "正文");
		const app = mockApp([f]);
		const req = propReq([f], { mode: "rename", propName: "旧名", propNewName: "新名" });
		const { applied } = await applyBulk(app, req);
		expect(applied).toBe(1);
		expect(fmOf(f).新名).toBe("v");
		expect(fmOf(f)).not.toHaveProperty("旧名");
		expect(fmOf(f).保留).toBe("yes");
	});

	it("撤销 rename：还原旧键 + 删掉新键（不留残影）", async () => {
		const f = mkFile("a.md", { 旧名: "v" }, "正文");
		const app = mockApp([f]);
		const req = propReq([f], { mode: "rename", propName: "旧名", propNewName: "新名" });
		const { record } = await applyBulk(app, req);
		await undoBulk(app, record, req);
		expect(fmOf(f).旧名).toBe("v");
		expect(fmOf(f)).not.toHaveProperty("新名");
	});

	it("目标不存在则跳过（不计入 applied）", async () => {
		const f = mkFile("a.md", { 其它: "x" }, "正文");
		const app = mockApp([f]);
		const { applied } = await applyBulk(app, propReq([f], { mode: "rename", propName: "旧名", propNewName: "新名" }));
		expect(applied).toBe(0);
	});
});

/* ── E5 进度与中止 ── */

describe("E5 onProgress / signal", () => {
	it("每处理一篇回报一次，末次为 (total,total)", async () => {
		const files = [mkFile("a.md", {}, "x"), mkFile("b.md", {}, "x"), mkFile("c.md", {}, "x")];
		const app = mockApp(files);
		const seen: Array<[number, number]> = [];
		const { applied } = await applyBulk(app, {
			...propReq(files, { mode: "add", propName: "标记", propValue: "1" }),
			onProgress: (d, t) => seen.push([d, t]),
		});
		expect(applied).toBe(3);
		expect(seen).toEqual([
			[1, 3],
			[2, 3],
			[3, 3],
		]);
	});

	it("signal.abort 后停止后续文件（已完成的可撤销）", async () => {
		const files = [mkFile("a.md", {}, "x"), mkFile("b.md", {}, "x"), mkFile("c.md", {}, "x")];
		const app = mockApp(files);
		const ctrl = new AbortController();
		const { applied } = await applyBulk(app, {
			...propReq(files, { mode: "add", propName: "标记", propValue: "1" }),
			signal: ctrl.signal,
			onProgress: (d) => {
				if (d >= 1) ctrl.abort();
			},
		});
		expect(applied).toBe(1);
		expect(files[0].__text).toContain("标记");
		expect(files[2].__text).not.toContain("标记");
	});
});

/* ── E6 受管字段 ── */

describe("E6 受管字段统一", () => {
	it("MANAGED_FIELDS = 私有字段 ∪ 阅读状态体系字段", () => {
		expect(MANAGED_FIELDS).toEqual(expect.arrayContaining([...PRIVATE_FIELDS, ...READING_MANAGED_FIELDS]));
	});

	it("isManagedField 覆盖阅读字段与私有字段，不误伤普通属性", () => {
		expect(isManagedField("阅读状态")).toBe(true);
		expect(isManagedField("开始日期")).toBe(true);
		expect(isManagedField("笔记状态")).toBe(true);
		expect(isManagedField("评分")).toBe(false);
		// 私有字段判定不回归
		expect(isPrivateField("笔记状态")).toBe(true);
	});
});
