import * as fs from "fs";
import * as path from "path";
import { orderViewsByUsage } from "../core/menu-usage-order";
import type { UsageRank } from "../core/usage-log";

const menuSrc = fs.readFileSync(path.join(__dirname, "..", "ui", "function-menu-modal.ts"), "utf8");
const hubSrc = fs.readFileSync(path.join(__dirname, "..", "ui", "hub-overview.ts"), "utf8");

const views = [{ type: "a" }, { type: "b" }, { type: "c" }, { type: "d" }];
const rank = (key: string, count: number, lastAt: string): UsageRank => ({ key, kind: "view", count, lastAt });

describe("VC-R6 功能菜单按真实使用频次重排", () => {
	it("有记录的按次数降序在前，未用过的保持原相对顺序垫后", () => {
		const out = orderViewsByUsage(views, [
			rank("view:c", 5, "2026-11-20T10:00:00.000Z"),
			rank("view:a", 2, "2026-11-25T10:00:00.000Z"),
		]);
		expect(out.map((v) => v.type)).toEqual(["c", "a", "b", "d"]);
	});

	it("次数相同按最近使用降序；无排行返回原顺序副本", () => {
		const out = orderViewsByUsage(views, [
			rank("view:a", 3, "2026-11-20T10:00:00.000Z"),
			rank("view:b", 3, "2026-11-25T10:00:00.000Z"),
		]);
		expect(out.map((v) => v.type)).toEqual(["b", "a", "c", "d"]);
		const same = orderViewsByUsage(views, []);
		expect(same.map((v) => v.type)).toEqual(["a", "b", "c", "d"]);
		expect(same).not.toBe(views); // 返回副本，不改入参
	});

	it("可注入 keyOf 口径；不认识的记录不误排", () => {
		const out = orderViewsByUsage(views, [rank("cmd:b", 9, "2026-11-25T00:00:00.000Z")], (v) => `cmd:${v.type}`);
		expect(out.map((v) => v.type)).toEqual(["b", "a", "c", "d"]);
		expect(orderViewsByUsage(views, [rank("view:z", 9, "2026-11-25T00:00:00.000Z")]).map((v) => v.type)).toEqual(["a", "b", "c", "d"]);
	});

	it("UI 接线：异步 rankUsage → 组内排序，不改分组/置顶/模态分区", () => {
		expect(menuSrc).toContain("loadUsageLog(this.plugin)");
		expect(menuSrc).toContain("rankUsage(log)");
		expect(menuSrc).toContain("orderViewsByUsage(VIEW_CATALOG.filter((v) => v.group === group), this.usageRanks)");
		expect(menuSrc).toContain('if (this.bodyEl?.isConnected) this.render();');
		// 置顶与模态顺序未被触碰（仍按 pinnedSet / groupOrder）
		expect(menuSrc).toContain("!pinnedSet.has(viewKey(v.type))");
		expect(menuSrc).toContain('const groupOrder: ModalGroup[] =');
	});

	it("VC-R6 weekChanged 接真实趋势（2026-11-30 决策面板化后下沉数据中心，不再占第5张脉搏卡）", () => {
		expect(hubSrc).toContain("computePulse(lane, matrix ?? EMPTY_MATRIX, trendFiles?.[0] ?? 0)");
		// 本周变动从脉搏卡移到数据中心：缺数据仍传 null 显示 —，不伪造 0
		expect(hubSrc).toContain("weekChanged: trendFiles?.[0] ?? null");
		expect(hubSrc).not.toContain('pulseCard(trendFiles ? String(pulse.weekChanged)');
	});
});
