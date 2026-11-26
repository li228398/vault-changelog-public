/**
 * @jest-environment jsdom
 */

/**
 * 已完成任务「沉底」（2026-10-23 用户拍板）。
 * 断言的是**决定用户先看到什么**的规则：已完成永远最后、默认收起、不混进日期组。
 */

import { polyfillDom } from "./_sim-dom";
import { TaskCenterView } from "../views/task-center-view";
import type { TaskItem } from "../views/task-center-view";

polyfillDom();

const TODAY = "2026-10-23";

/**
 * 直接借原型调私有方法，不必真起一个 View（这些方法只读 this.plugin.settings）。
 * 用 `Object.create(prototype)` 而不是裸对象：computeGroups 内部还要调 computeActiveGroups。
 */
const proto = TaskCenterView.prototype as any;
const ctx = (mode: "date" | "file" = "date") =>
	Object.assign(Object.create(TaskCenterView.prototype), {
		plugin: { settings: { taskCenterGroupMode: mode } },
	});

const item = (key: string, due?: string, done = false): TaskItem => ({
	kind: "todo",
	key,
	title: key,
	...(due ? { due } : {}),
	...(done ? { done: true } : {}),
});

describe("已完成沉底（2026-10-23 用户拍板）", () => {
	it("永远追加在最后，组标题为「已完成」", () => {
		const groups = proto.computeGroups.call(ctx(), [item("甲", TODAY)], TODAY, [item("乙", undefined, true)]);
		const last = groups[groups.length - 1];
		expect(last.key).toBe("done");
		expect(last.title).toBe("已完成");
		expect(last.items).toHaveLength(1);
	});

	it("不与日期组合并：已完成的日期不会把未完成项带进 done 组", () => {
		const groups = proto.computeGroups.call(ctx(), [item("甲", TODAY)], TODAY, [item("乙", TODAY, true)]);
		const dateGroup = groups.find((g: any) => g.key === `date:${TODAY}`);
		expect(dateGroup.items.map((i: any) => i.key)).toEqual(["甲"]);
	});

	it("默认收起（否则「沉底」等于没沉）", () => {
		expect(proto.defaultGroupCollapsed.call({}, { key: "done" }, TODAY)).toBe(true);
		// 逾期 / 今天组仍默认展开
		expect(proto.defaultGroupCollapsed.call({}, { key: `date:${TODAY}` }, TODAY)).toBe(false);
		expect(proto.defaultGroupCollapsed.call({}, { key: "date:2026-10-01" }, TODAY)).toBe(false);
	});

	it("没有已完成时根本不渲染这个组", () => {
		const groups = proto.computeGroups.call(ctx(), [item("甲", TODAY)], TODAY, []);
		expect(groups.some((g: any) => g.key === "done")).toBe(false);
	});

	it("按文件分组时同样沉底到最后一个组", () => {
		const groups = proto.computeGroups.call(ctx("file"), [item("甲", TODAY)], TODAY, [item("乙", undefined, true)]);
		expect(groups[groups.length - 1].key).toBe("done");
	});
});
