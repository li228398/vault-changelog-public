/**
 * @jest-environment jsdom
 */

/**
 * 快速插入待办（2026-10-23）：构造的文本必须能被任务中心原样解析回来。
 * 断言的正是这条闭环 —— 插进去的东西看不见，等于没做。
 */

import { polyfillDom } from "./_sim-dom";
import { TFile } from "obsidian";
import {
	emptyTaskLine,
	formatTaskDate,
	selectionToTaskLines,
	shiftTaskDate,
	taskLine,
} from "../core/quick-task";
import { scanTodos, scanDoneTodos } from "../views/task-center-view";

polyfillDom();

const TODAY = "2026-10-23";

function file(path = "a.md"): TFile {
	return Object.assign(new TFile(), { path, basename: path.replace(/\.md$/, "") }) as TFile;
}

describe("任务行构造", () => {
	it("空任务行留出光标位，日期在行尾", () => {
		expect(emptyTaskLine(TODAY)).toBe("- [ ]  [created:: 2026-10-23]");
		expect(emptyTaskLine(TODAY, false)).toBe("- [ ] ");
	});

	it("带标题：日期用内联属性，不是自由文本", () => {
		expect(taskLine("写周报", { today: TODAY })).toBe("- [ ] 写周报 [created:: 2026-10-23]");
	});

	it("不带日期时不给空尾随空格", () => {
		expect(taskLine("写周报", { today: TODAY, withDate: false })).toBe("- [ ] 写周报");
	});

	it("空标题也合法（用户可能先插框再写）", () => {
		expect(taskLine("   ", { today: TODAY })).toBe("- [ ] [created:: 2026-10-23]");
	});
});

describe("到期日（2026-11-01 加：创建任务时要能指定哪天做）", () => {
	it("写了到期日 → 任务中心按它分组（[due::] + Tasks 的 📅 两个都写）", () => {
		const line = taskLine("交报告", { today: TODAY, due: "2026-10-25" });
		expect(line).toBe("- [ ] 交报告 [due:: 2026-10-25] 📅 2026-10-25");
		const items = scanTodos(`${line}\n`, file());
		expect(items[0].due).toBe("2026-10-25");
		// 不能只写 [created::]：那样"明天做"的任务会落进今天组
		expect(line).not.toContain("created");
	});

	it("不传 due 时不留下多余空格（旧格式一字不变）", () => {
		expect(taskLine("x", { today: TODAY, due: null })).toBe("- [ ] x [created:: 2026-10-23]");
	});

	it("空任务行也能带到期日（先插框、日期已经就位）", () => {
		expect(emptyTaskLine(TODAY, true, "2026-10-25")).toBe("- [ ]  [due:: 2026-10-25] 📅 2026-10-25");
	});

	it("日期工具按本地时区走（跨年 / 跨月不差一天）", () => {
		expect(formatTaskDate(new Date(2026, 10, 1))).toBe("2026-11-01");
		expect(formatTaskDate(shiftTaskDate(new Date(2026, 11, 31), 1))).toBe("2027-01-01");
	});
});

describe("插入的文本能被任务中心原样解析回来（闭环）", () => {
	it("插入的待办 → 主分组日期就是今天（created 兜底成主日期）", () => {
		const content = `前言\n${taskLine("写周报", { today: TODAY })}\n`;
		const items = scanTodos(content, file());
		expect(items).toHaveLength(1);
		expect(items[0].title).toBe("写周报 [created:: 2026-10-23]");
		// created 在默认 key 列表里 → 主日期命中，来源标「创建」
		expect(items[0].due).toBe(TODAY);
		expect(items[0].dueSource).toBe("created");
	});

	it("不带日期的待办 → 进「无日期」组（due 为空）", () => {
		const content = `${taskLine("随手记", { today: TODAY, withDate: false })}\n`;
		expect(scanTodos(content, file())[0].due).toBeUndefined();
	});

	it("空任务行（还没打字）不会被当成任务（避免插入即冒一条空条目）", () => {
		const content = `${emptyTaskLine(TODAY)}\n`;
		expect(scanTodos(content, file())).toHaveLength(0);
	});
});

describe("选中文本转任务", () => {
	it("单行：原样成一条任务", () => {
		expect(selectionToTaskLines("买牛奶", { today: TODAY })).toEqual([
			"- [ ] 买牛奶 [created:: 2026-10-23]",
		]);
	});

	it("多行：每行一条，空行跳过", () => {
		expect(selectionToTaskLines("买牛奶\n\n写周报", { today: TODAY })).toEqual([
			"- [ ] 买牛奶 [created:: 2026-10-23]",
			"- [ ] 写周报 [created:: 2026-10-23]",
		]);
	});

	it("保留原缩进：列表里选中的行转完仍是子级", () => {
		expect(selectionToTaskLines("  - 子项", { today: TODAY })).toEqual([
			"  - [ ] 子项 [created:: 2026-10-23]",
		]);
	});

	it("已经是任务行（未完成 / 已完成）不重复加前缀", () => {
		expect(selectionToTaskLines("- [ ] 旧任务", { today: TODAY })).toEqual([
			"- [ ] 旧任务 [created:: 2026-10-23]",
		]);
		expect(selectionToTaskLines("- [x] 已完成的", { today: TODAY })).toEqual([
			"- [ ] 已完成的 [created:: 2026-10-23]",
		]);
	});
});

describe("已完成扫描（2026-10-23：收进来但沉底）", () => {
	const content = [
		"# 清单",
		"- [ ] 未完成甲",
		"- [x] 已完成乙",
		"- [X] 已完成丙 ✅ 2026-10-20",
		"```",
		"- [x] 代码里的示例不该算",
		"```",
		"- [x] 已完成丁 [due:: 2026-10-25]",
	].join("\n");

	it("只认 [x] / [X]，跳过代码围栏；完成日取 ✅", () => {
		const items = scanDoneTodos(content, file());
		expect(items.map((i) => i.title)).toEqual([
			"已完成乙",
			"已完成丙 ✅ 2026-10-20",
			"已完成丁 [due:: 2026-10-25]",
		]);
		expect(items.every((i) => i.done)).toBe(true);
		expect(items[1].doneDate).toBe("2026-10-20");
		expect(items[0].doneDate).toBeUndefined();
		// 行内日期照常解析（用于展示，不参与分组）
		expect(items[2].due).toBe("2026-10-25");
	});

	it("每篇封顶取靠后的 N 条（老笔记底部的更可能是最近勾的）", () => {
		const items = scanDoneTodos(content, file(), undefined, 2);
		expect(items.map((i) => i.title)).toEqual([
			"已完成丙 ✅ 2026-10-20",
			"已完成丁 [due:: 2026-10-25]",
		]);
	});

	it("limit=0 表示不带已完成（设置里可关）", () => {
		expect(scanDoneTodos(content, file(), undefined, 0)).toEqual([]);
	});

	it("未完成的不会被混进已完成集合", () => {
		expect(scanDoneTodos(content, file()).some((i) => i.title === "未完成甲")).toBe(false);
	});
});
