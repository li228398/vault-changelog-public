/**
 * 批量属性的「追加」语义（2026-09-24 新增）。
 *
 * 用户诉求：已有属性（如「导入日期」）也要能批量补值 260925 ——
 * 既不能像 skip 那样被跳过，也不能像 overwrite 那样抹掉原值，
 * 而要「并入已有值」（标量 → 数组，数组 → 去重 push）。
 * 本文件同时守住：预览口径与执行结果一致、已含该值时不产生无谓改写。
 */
import { previewBulkApply, applyBulk, type BulkApplyRequest } from "../commands/bulk-props";
import { READING_STATUS_FIELD } from "../reading-status";

/** 造一个带 frontmatter 的假文件；mock app 通过 __fm 读写。 */
function mkFile(path: string, fm: Record<string, unknown>) {
	return { path, __fm: fm } as any;
}

function mockApp(files: any[]) {
	const byPath = new Map(files.map((f) => [f.path, f]));
	return {
		metadataCache: {
			getFileCache: (f: any) => ({ frontmatter: byPath.get(f.path)?.__fm ?? {} }),
		},
		fileManager: {
			async processFrontMatter(f: any, fn: (fm: any) => void) {
				const target = byPath.get(f.path);
				fn(target.__fm);
			},
		},
	} as any;
}

function req(files: any[], over: Partial<BulkApplyRequest> = {}): BulkApplyRequest {
	return { files, kind: "property", propName: "导入日期", propValue: "260925", ...over };
}

describe("批量属性：追加值（existing=append）", () => {
	it("已有标量属性 → 并入为数组，原值不丢", async () => {
		const f = mkFile("a.md", { 导入日期: "240101" });
		const app = mockApp([f]);

		const pv = await previewBulkApply(app, req([f], { existing: "append" }));
		expect(pv.willAffect).toBe(1);
		expect(pv.rows[0].action).toBe("update");
		// 预览必须显示合并前后的结果，方便执行前核对
		expect(pv.rows[0].detail).toContain("[240101, 260925]");

		const { applied } = await applyBulk(app, req([f], { existing: "append" }));
		expect(applied).toBe(1);
		expect(f.__fm["导入日期"]).toEqual(["240101", 260925]);
	});

	it("属性缺失 → 正常新增（不是追加）", async () => {
		const f = mkFile("b.md", {});
		const app = mockApp([f]);

		const pv = await previewBulkApply(app, req([f], { existing: "append" }));
		expect(pv.rows[0].action).toBe("add");
		expect(pv.willAffect).toBe(1);

		await applyBulk(app, req([f], { existing: "append" }));
		expect(f.__fm["导入日期"]).toBe(260925);
	});

	it("已含该值 → 跳过，不产生无谓改写", async () => {
		const f = mkFile("c.md", { 导入日期: ["240101", 260925] });
		const app = mockApp([f]);

		const pv = await previewBulkApply(app, req([f], { existing: "append" }));
		expect(pv.willAffect).toBe(0);
		expect(pv.skipped).toBe(1);
		expect(pv.rows[0].action).toBe("skip");

		const { applied } = await applyBulk(app, req([f], { existing: "append" }));
		expect(applied).toBe(0);
		expect(f.__fm["导入日期"]).toEqual(["240101", 260925]);
	});

	it("数组去重：字符串与数字同值不重复写入", async () => {
		const f = mkFile("d.md", { 专题: ["优先", "长文"] });
		const app = mockApp([f]);

		const { applied } = await applyBulk(
			app,
			req([f], { propName: "专题", propValue: "优先", existing: "append" }),
		);
		expect(applied).toBe(0);
		expect(f.__fm["专题"]).toEqual(["优先", "长文"]);
	});

	it("append 不覆盖、skip 仍跳过、overwrite 才替换（三策略对照）", async () => {
		const mk = () => mkFile("e.md", { 导入日期: "240101" });

		const a = mk();
		const appA = mockApp([a]);
		await applyBulk(appA, req([a], { existing: "append" }));
		expect(a.__fm["导入日期"]).toEqual(["240101", 260925]);

		const b = mk();
		const appB = mockApp([b]);
		await applyBulk(appB, req([b], { existing: "skip" }));
		expect(b.__fm["导入日期"]).toBe("240101");

		const c = mk();
		const appC = mockApp([c]);
		await applyBulk(appC, req([c], { existing: "overwrite" }));
		expect(c.__fm["导入日期"]).toBe(260925);
	});

	it("「阅读状态」是受管字段：append 退化为覆盖，不写成数组", async () => {
		const f = mkFile("f.md", { [READING_STATUS_FIELD]: "未读" });
		const app = mockApp([f]);

		const pv = await previewBulkApply(
			app,
			req([f], { propName: READING_STATUS_FIELD, propValue: "在读", existing: "append" }),
		);
		expect(pv.willAffect).toBe(1);

		await applyBulk(
			app,
			req([f], { propName: READING_STATUS_FIELD, propValue: "在读", existing: "append" }),
		);
		expect(f.__fm[READING_STATUS_FIELD]).toBe("在读");
		expect(Array.isArray(f.__fm[READING_STATUS_FIELD])).toBe(false);
	});

	it("按文本写入(forceText)：260925 保持字符串，不转成数字", async () => {
		const f = mkFile("i.md", {});
		const app = mockApp([f]);

		await applyBulk(app, req([f], { propValue: "260925", forceText: true }));
		expect(f.__fm["导入日期"]).toBe("260925");
		expect(typeof f.__fm["导入日期"]).toBe("string");
	});

	it("未勾选时数字串仍按数字写入（默认行为不变）", async () => {
		const f = mkFile("j.md", {});
		const app = mockApp([f]);

		await applyBulk(app, req([f], { propValue: "260925" }));
		expect(f.__fm["导入日期"]).toBe(260925);
		expect(typeof f.__fm["导入日期"]).toBe("number");
	});

	it("按文本写入：2026-09-25 保持字符串（不会被当日期处理）", async () => {
		const f = mkFile("k.md", { 导入日期: "240101" });
		const app = mockApp([f]);

		await applyBulk(
			app,
			req([f], { propValue: "2026-09-25", forceText: true, existing: "overwrite" }),
		);
		expect(f.__fm["导入日期"]).toBe("2026-09-25");
		expect(typeof f.__fm["导入日期"]).toBe("string");
	});

	it("兼容旧 skipExisting：true 等价 skip，false 等价 overwrite", async () => {
		const a = mkFile("g.md", { 导入日期: "240101" });
		const appA = mockApp([a]);
		await applyBulk(appA, req([a], { skipExisting: true }));
		expect(a.__fm["导入日期"]).toBe("240101");

		const b = mkFile("h.md", { 导入日期: "240101" });
		const appB = mockApp([b]);
		await applyBulk(appB, req([b], { skipExisting: false }));
		expect(b.__fm["导入日期"]).toBe(260925);
	});
});
