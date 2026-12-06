import * as fs from "fs";
import * as path from "path";
import { curationQuality } from "../core/hub-stats";

const hubSrc = fs.readFileSync(path.join(__dirname, "..", "ui", "hub-overview.ts"), "utf8");
const statsSrc = fs.readFileSync(path.join(__dirname, "..", "core", "hub-stats.ts"), "utf8");
const catalogSrc = fs.readFileSync(path.join(__dirname, "..", "views", "catalog.ts"), "utf8");
const viewSrc = fs.readFileSync(path.join(__dirname, "..", "views", "task-center-view.ts"), "utf8");
const cmdSrc = fs.readFileSync(path.join(__dirname, "..", "commands", "register.ts"), "utf8");

describe("VC-R9 整理质量（已读含高亮块占比）", () => {
	it("从 2×2 矩阵算百分比：已读里有块 / 已读总数", () => {
		const q = curationQuality({ readWithBlock: 45, readNoBlock: 75, unreadWithBlock: 10, unreadNoBlock: 30, total: 160 });
		expect(q).not.toBeNull();
		expect(q!.ratio).toBe(38); // 45/120
		expect(q!.readWithBlock).toBe(45);
		expect(q!.readTotal).toBe(120);
		expect(q!.label).toContain("已读 120 篇");
	});

	it("全有块=100%、全无块=0%、无已读=null（UI 显示 — 不伪造 0%）", () => {
		const m = (r: number, n: number) => ({ readWithBlock: r, readNoBlock: n, unreadWithBlock: 0, unreadNoBlock: 0, total: r + n });
		expect(curationQuality(m(10, 0))!.ratio).toBe(100);
		expect(curationQuality(m(0, 10))!.ratio).toBe(0);
		expect(curationQuality(m(0, 0))).toBeNull();
	});
});

describe("VC-R9 任务中心改名全局中枢（不改 view type / 命令 id）", () => {
	it("三处显示名统一改为全局中枢，标识保持 task-center 不变", () => {
		expect(viewSrc).toContain('return "全局中枢"');
		expect(catalogSrc).toContain('name: "全局中枢"');
		expect(cmdSrc).toContain('name: "更好的仓库：打开全局中枢（全局待办 + 三插件概览）"');
		expect(catalogSrc).toContain('type: "vault-changelog-task-center"');
		expect(cmdSrc).toContain('id: "open-task-center"');
	});

	it("中枢 UI 接线：整理质量卡 + 收起态摘要都接同一纯函数", () => {
		expect(statsSrc).toContain("export function curationQuality(");
		expect(hubSrc).toContain("curationQuality,");
		// 2026-12-01：摘要只留待办+阻塞，整理质量下沉到进度专区/数据中心；
		// 纯函数仍在 renderProgress 使用，字面量仍在专区标题出现。
		expect((hubSrc.match(/curationQuality\(/g) ?? []).length).toBeGreaterThanOrEqual(1);
		expect(hubSrc).toContain("整理进度");
	});
});
