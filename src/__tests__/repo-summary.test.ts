/** 仓库级汇总纯函数契约（面板「仓库级汇总条」的口径来源） */

import { repoSummary } from "../utils/agg";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ch = (over: Partial<Record<string, unknown>> = {}): any => ({
	path: "库/笔记.md",
	status: "modified",
	netWords: 0,
	addedLines: 0,
	removedLines: 0,
	timestamp: "2026-10-01 10:00",
	words: 1000,
	...over,
});

describe("仓库级汇总 repoSummary", () => {
	it("按状态分别计数：新增 / 修改 / 删除 / 移动", () => {
		const s = repoSummary([
			ch({ status: "added", path: "a.md" }),
			ch({ status: "added", path: "b.md" }),
			ch({ status: "modified", path: "c.md" }),
			ch({ status: "deleted", path: "d.md" }),
			ch({ status: "renamed", path: "e.md" }),
		]);
		expect(s.added).toBe(2);
		expect(s.modified).toBe(1);
		expect(s.deleted).toBe(1);
		expect(s.moved).toBe(1);
	});

	it("files 是去重文件数，不等于变动条数（口径不得混淆）", () => {
		const s = repoSummary([
			ch({ status: "modified", path: "a.md" }),
			ch({ status: "modified", path: "a.md" }),
			ch({ status: "modified", path: "b.md" }),
		]);
		expect(s.files).toBe(2); // 两篇文件
		expect(s.modified).toBe(3); // 三条记录
	});

	it("净字数 = 全部记录 netWords 之和（可为负）", () => {
		const s = repoSummary([ch({ netWords: 900 }), ch({ netWords: -400 })]);
		expect(s.netWords).toBe(500);
		expect(repoSummary([ch({ netWords: -100 })]).netWords).toBe(-100);
	});

	it("没有变动时全为 0", () => {
		const s = repoSummary([]);
		expect(s).toEqual({ added: 0, modified: 0, deleted: 0, moved: 0, files: 0, netWords: 0 });
	});
});
