/**
 * 摘录分流 · 可回滚记录与撤销栈单测。
 *
 * 这一层守的是"误点不可逆"：分流一次动 1 源 + N 目标，撤不回来就是真丢内容。
 * 所以重点钉两件事：
 *  ① 撤销栈按深度裁剪、连按可逐批回退；
 *  ② 撤销前必须认出"分流之后又被改过"的文件并**整个拒绝**，绝不静默覆盖。
 */

import {
	buildUndoSteps,
	describeUndoConflicts,
	findUndoConflicts,
	makeRefactorRecord,
	pushRefactorUndoRecord,
	type FileSnapshot,
	type RefactorRecord,
} from "../core/refactor-transaction";

function rec(targets: FileSnapshot[], source?: FileSnapshot): RefactorRecord {
	return makeRefactorRecord({
		id: "r1",
		at: 1_700_000_000_000,
		label: "摘录分流：260926 → 2 个文件",
		source: source ?? { path: "收件箱/2026/260926.md", before: "旧源", after: "新源" },
		targets,
	});
}

describe("记录构造 · makeRefactorRecord", () => {
	it("id / at 可注入（便于单测与日志对齐）", () => {
		const r = rec([{ path: "a.md", before: null, after: "块" }]);
		expect(r.id).toBe("r1");
		expect(r.at).toBe(1_700_000_000_000);
		expect(r.label).toContain("260926");
	});

	it("不注入时也能拿到非空 id", () => {
		const r = makeRefactorRecord({
			label: "x",
			source: { path: "s.md", before: "a", after: "b" },
			targets: [],
		});
		expect(r.id).toMatch(/^rf-/);
	});
});

describe("撤销栈 · pushRefactorUndoRecord", () => {
	const mk = (id: string): RefactorRecord =>
		makeRefactorRecord({
			id,
			at: 1,
			label: id,
			source: { path: "s.md", before: "a", after: "b" },
			targets: [],
		});

	it("超深度丢最旧，保留最近的", () => {
		let stack: RefactorRecord[] = [];
		for (const id of ["1", "2", "3", "4"]) stack = pushRefactorUndoRecord(stack, mk(id), 3);
		expect(stack.map((r) => r.id)).toEqual(["2", "3", "4"]);
	});

	it("深度非法时至少保留 1 条（不会把栈清空）", () => {
		const stack = pushRefactorUndoRecord([], mk("1"), 0);
		expect(stack.map((r) => r.id)).toEqual(["1"]);
	});
});

describe("撤销前拦截 · findUndoConflicts", () => {
	const record = rec([
		{ path: "收件箱/联邦/联邦.md", before: "旧联邦", after: "新联邦" },
		{ path: "收件箱/文史/文史.md", before: null, after: "新建的文史" },
	]);

	it("全部与 after 一致 → 无冲突", () => {
		const current = new Map<string, string | null>([
			["收件箱/2026/260926.md", "新源"],
			["收件箱/联邦/联邦.md", "新联邦"],
			["收件箱/文史/文史.md", "新建的文史"],
		]);
		expect(findUndoConflicts(record, current)).toEqual([]);
	});

	it("事后又被改过 → 报冲突（撤销会吞掉新内容，必须拦）", () => {
		const current = new Map<string, string | null>([
			["收件箱/2026/260926.md", "新源"],
			["收件箱/联邦/联邦.md", "新联邦 + 我后来又写的一段"],
			["收件箱/文史/文史.md", "新建的文史"],
		]);
		const conflicts = findUndoConflicts(record, current);
		expect(conflicts).toHaveLength(1);
		expect(conflicts[0].path).toBe("收件箱/联邦/联邦.md");
	});

	it("文件被删掉不算冲突（新建的被用户删了 / 追加的删了都能安全回退）", () => {
		const current = new Map<string, string | null>([
			["收件箱/2026/260926.md", null],
			["收件箱/联邦/联邦.md", null],
			["收件箱/文史/文史.md", null],
		]);
		expect(findUndoConflicts(record, current)).toEqual([]);
	});

	it("描述里的文件名一眼可辨，超过 5 个折叠成计数", () => {
		const many = rec(
			Array.from({ length: 7 }, (_, i) => ({
				path: `收件箱/联邦/联邦-${i + 1}.md`,
				before: null,
				after: "x",
			})),
		);
		const current = new Map<string, string | null>(
			many.targets.map((t) => [t.path, "改过了"]),
		);
		const text = describeUndoConflicts(findUndoConflicts(many, current));
		expect(text).toContain("收件箱/联邦/联邦-1.md");
		expect(text).toContain("等共 7 个文件");
	});
});

describe("撤销步骤 · buildUndoSteps", () => {
	it("before 为 null → 删除；否则写回原文；源文档排在最前", () => {
		const record = rec([
			{ path: "收件箱/联邦/联邦.md", before: "旧联邦", after: "新联邦" },
			{ path: "收件箱/文史/文史.md", before: null, after: "新建的文史" },
		]);
		expect(buildUndoSteps(record)).toEqual([
			{ path: "收件箱/2026/260926.md", action: "restore", content: "旧源" },
			{ path: "收件箱/联邦/联邦.md", action: "restore", content: "旧联邦" },
			{ path: "收件箱/文史/文史.md", action: "delete" },
		]);
	});
});
