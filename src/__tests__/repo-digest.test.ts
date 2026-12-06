import * as fs from "fs";
import * as path from "path";
import type { FileChange } from "../models";
import { buildRepoDigest } from "../core/repo-digest";

function change(day: string, status: FileChange["status"], path: string, netWords: number): FileChange {
	return {
		path,
		status,
		addedLines: 0,
		removedLines: 0,
		netWords,
		timestamp: `${day}T12:00:00Z`,
		ref: "WORKING",
	};
}

describe("buildRepoDigest 仓库变化摘要", () => {
	it("空库：明确说暂无变动，数字全 0", () => {
		const d = buildRepoDigest({ changes: [], month: "2026-11", todayISO: "2026-11-26" });
		expect(d.text).toContain("近7天仓库暂无变动");
		expect(d.added).toBe(0);
		expect(d.deleted).toBe(0);
		expect(d.netWords).toBe(0);
	});

	it("单日：新增/删除/净字与看板口径一致", () => {
		const changes = [
			change("2026-11-25", "added", "田野/新笔记.md", 100),
			change("2026-11-25", "modified", "森林/旧笔记.md", -20),
			change("2026-11-25", "deleted", "田野/废弃.md", -30),
		];
		const d = buildRepoDigest({ changes, month: "2026-11", todayISO: "2026-11-26" });
		expect(d.scope).toBe("近7天");
		expect(d.added).toBe(1);
		expect(d.deleted).toBe(1);
		expect(d.netWords).toBe(50);
		expect(d.domains[0]).toBe("田野");
		expect(d.text).toContain("净增 50 字");
	});

	it("跨月：当前月只统计近 7 天，旧日期与跨月文件不计入", () => {
		const changes = [
			change("2026-11-25", "added", "A/1.md", 10),
			change("2026-11-10", "added", "B/2.md", 20),
			change("2026-10-31", "added", "C/3.md", 30),
		];
		const d = buildRepoDigest({ changes, month: "2026-11", todayISO: "2026-11-26" });
		expect(d.added).toBe(1);
		expect(d.netWords).toBe(10);
		expect(d.domains).toEqual(["A"]);
	});

	it("删除为主：给出版本历史关注提示", () => {
		const changes = [
			change("2026-11-24", "deleted", "田野/a.md", -100),
			change("2026-11-23", "deleted", "田野/b.md", -200),
			change("2026-11-22", "added", "森林/c.md", 50),
		];
		const d = buildRepoDigest({ changes, month: "2026-11", todayISO: "2026-11-26" });
		expect(d.netWords).toBe(-250);
		expect(d.attention).toContain("删除");
		expect(d.attention).toContain("净减 250 字");
	});

	it("指定非当前月：整月口径，其他月份不计入", () => {
		const changes = [
			change("2026-10-02", "modified", "A/1.md", 8),
			change("2026-10-28", "modified", "B/2.md", 12),
			change("2026-11-02", "modified", "C/3.md", 99),
		];
		const d = buildRepoDigest({ changes, month: "2026-10", todayISO: "2026-11-26" });
		expect(d.scope).toBe("2026-10 整月");
		expect(d.netWords).toBe(20);
		expect(d.domains).toEqual(["A", "B"]);
	});
});

describe("仓库脉搏卡接入", () => {
	const viewSrc = fs.readFileSync(
		path.join(__dirname, "..", "views", "changelog-dashboard-view.ts"),
		"utf8",
	);

	it("摘要由 monthAll 算出，不受正向筛选影响，且放在概览区首位", () => {
		expect(viewSrc).toContain("buildRepoDigest({ changes: monthAll");
		expect(viewSrc).toContain("[digestCard, ins.overviewCard");
		expect(viewSrc).toContain('title: "仓库脉搏"');
	});
});
