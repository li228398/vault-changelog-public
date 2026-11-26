/**
 * 属性「值级编辑」护栏（2026-10-23，卡片工作台第 2 批）。
 *
 * 用户要的是：在属性树里直接改一个值 / 删一个值，且"评分"这种列表属性
 * **只动命中的那个元素**，不能整键覆盖。这里锁死三件事：
 *  ① rename-value：标量替换、列表按元素替换、不匹配就跳过（不产生快照）
 *  ② delete + 值匹配：标量删键、列表删元素、删空后按 deleteIfEmpty 删键
 *  ③ 两者都能被 undoBulk 按快照整体还原
 */
import { TFile } from "obsidian";
import {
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

function valueReq(files: any[], over: Partial<BulkApplyRequest> = {}): BulkApplyRequest {
	return {
		files,
		kind: "property",
		mode: "rename-value",
		propName: "评分",
		propMatchValue: "3",
		propValue: "4",
		forceText: true,
		...over,
	};
}

describe("rename-value：改「属性里的某一个值」", () => {
	it("标量属性：只把匹配的值换掉", async () => {
		const f = mkFile("a.md", { 评分: "3" });
		const app = mockApp([f]);
		const { applied } = await applyBulk(app, valueReq([f]));
		expect(applied).toBe(1);
		expect(fmOf(f)["评分"]).toBe("4");
	});

	it("列表属性：只替换命中的元素，其它元素原样保留", async () => {
		const f = mkFile("b.md", { 评分: ["1", "3", "5"] });
		const app = mockApp([f]);
		await applyBulk(app, valueReq([f]));
		expect(fmOf(f)["评分"]).toEqual(["1", "4", "5"]);
	});

	it("不含该值 → 跳过，且不产生快照（撤销不会误伤）", async () => {
		const f = mkFile("c.md", { 评分: ["1", "2"] });
		const app = mockApp([f]);
		const { applied, record } = await applyBulk(app, valueReq([f]));
		expect(applied).toBe(0);
		expect(record.snapshots).toHaveLength(0);
		expect(fmOf(f)["评分"]).toEqual(["1", "2"]);
	});

	it("预览口径与实际一致", async () => {
		const hit = mkFile("d.md", { 评分: "3" });
		const miss = mkFile("e.md", { 评分: "9" });
		const app = mockApp([hit, miss]);
		const pv = await previewBulkApply(app, valueReq([hit, miss]));
		expect(pv.willAffect).toBe(1);
		expect(pv.skipped).toBe(1);
	});

	it("撤销把列表整体还原（不是只删新值）", async () => {
		const f = mkFile("f.md", { 评分: ["1", "3"] });
		const app = mockApp([f]);
		const req = valueReq([f]);
		const { record } = await applyBulk(app, req);
		expect(fmOf(f)["评分"]).toEqual(["1", "4"]);
		const n = await undoBulk(app, record, req);
		expect(n).toBe(1);
		expect(fmOf(f)["评分"]).toEqual(["1", "3"]);
	});
});

describe("delete + 值匹配：删「属性里的某一个值」", () => {
	const delReq = (files: any[]): BulkApplyRequest => ({
		files,
		kind: "property",
		mode: "delete",
		propName: "评分",
		propMatchValue: "3",
		listOp: "remove-element",
		deleteIfEmpty: true,
	});

	it("标量属性匹配 → 整个键消失", async () => {
		const f = mkFile("g.md", { 评分: "3" });
		const app = mockApp([f]);
		await applyBulk(app, delReq([f]));
		expect(fmOf(f)).not.toHaveProperty("评分");
	});

	it("列表属性 → 只移除元素；删空后整键消失", async () => {
		const f = mkFile("h.md", { 评分: ["1", "3"] });
		const g = mkFile("i.md", { 评分: ["3"] });
		const app = mockApp([f, g]);
		await applyBulk(app, delReq([f, g]));
		expect(fmOf(f)["评分"]).toEqual(["1"]);
		expect(fmOf(g)).not.toHaveProperty("评分");
	});

	it("撤销能把这个值加回来", async () => {
		const f = mkFile("j.md", { 评分: ["1", "3"] });
		const app = mockApp([f]);
		const req = delReq([f]);
		const { record } = await applyBulk(app, req);
		await undoBulk(app, record, req);
		expect(fmOf(f)["评分"]).toEqual(["1", "3"]);
	});
});

describe("add + append：给带此属性的笔记加一个新值", () => {
	it("已有标量值 → 并入数组且去重", async () => {
		const f = mkFile("k.md", { 评分: "3" });
		const app = mockApp([f]);
		await applyBulk(app, {
			files: [f],
			kind: "property",
			mode: "add",
			propName: "评分",
			propValue: "4",
			existing: "append",
			forceText: true,
		});
		expect(fmOf(f)["评分"]).toEqual(["3", "4"]);
	});

	it("再写同值 → 跳过（不重复堆元素）", async () => {
		const f = mkFile("l.md", { 评分: ["3", "4"] });
		const app = mockApp([f]);
		const { applied } = await applyBulk(app, {
			files: [f],
			kind: "property",
			mode: "add",
			propName: "评分",
			propValue: "4",
			existing: "append",
			forceText: true,
		});
		expect(applied).toBe(0);
		expect(fmOf(f)["评分"]).toEqual(["3", "4"]);
	});
});
