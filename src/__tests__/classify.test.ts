import { classifyChange } from "../ui/classify";
import type { FileChange } from "../models";

function fc(p: Partial<FileChange>): FileChange {
	return {
		path: "a.md",
		timestamp: "2026-07-31T10:00:00",
		status: "modified",
		addedLines: 0,
		removedLines: 0,
		netWords: 0,
		...p,
	} as FileChange;
}

describe("classify 变更分类", () => {
	it("非 modified 返回 null（由状态本身表达）", () => {
		expect(classifyChange(fc({ status: "added" }))).toBeNull();
		expect(classifyChange(fc({ status: "deleted" }))).toBeNull();
	});

	it("无增删行返回 null", () => {
		expect(classifyChange(fc({ addedLines: 0, removedLines: 0 }))).toBeNull();
	});

	it("以新增为主 → 扩写", () => {
		expect(classifyChange(fc({ addedLines: 20, removedLines: 1, netWords: 300 }))?.label).toBe(
			"扩写"
		);
	});

	it("以删除为主 → 删减", () => {
		expect(classifyChange(fc({ addedLines: 1, removedLines: 18, netWords: -200 }))?.label).toBe(
			"删减"
		);
	});

	it("双向大量且均衡、净字数很小 → 重构", () => {
		const r = classifyChange(fc({ addedLines: 10, removedLines: 9, netWords: 5 }));
		expect(r?.label).toBe("重构");
		expect(r?.cls).toBe("is-refactor");
	});

	it("双向小改动、净字数很小 → 润色", () => {
		const r = classifyChange(fc({ addedLines: 3, removedLines: 3, netWords: 5 }));
		expect(r?.label).toBe("润色");
	});

	it("无净字数信息时退化为行数比例", () => {
		// netWords: undefined 表示 git 场景无字数信息，走行数比例退化
		expect(classifyChange(fc({ addedLines: 15, removedLines: 5, netWords: undefined }))?.label).toBe(
			"扩写"
		);
		expect(classifyChange(fc({ addedLines: 4, removedLines: 12, netWords: undefined }))?.label).toBe(
			"删减"
		);
	});
});
