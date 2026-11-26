/**
 * @jest-environment jsdom
 */

/**
 * 任务中心 · 逐日分组与组头契约（2026-10-05 用户拍板：「类似 2026年10月5日 这种」）
 * 断言的是**决定"用户先看到什么"的规则**，不是像素：
 *   - 顺序：逾期（最早的在前）→ 今天 → 未来（近的在前）→ 无日期 → 收件箱待分流
 *   - 组头说法：2026年10月5日 · 今天 / 逾期 3 天 / 周四（组头与行内共用同一套说法）
 *   - 无日期 / 收件箱项**绝不能丢**（丢了用户会以为任务没了）
 */

import { polyfillDom } from "./_sim-dom";
import {
	dayDiff,
	formatCnDate,
	groupTasksByDate,
	relativeDayLabel,
	TaskCenterView,
	type TaskItem,
} from "../views/task-center-view";

polyfillDom();

/** 固定"今天"，让相对说法可预期：2026-10-05 是周一。 */
const TODAY = "2026-10-05";

const mk = (
	due: string | undefined,
	kind: TaskItem["kind"] = "todo",
	title = "任务",
): TaskItem => ({
	kind,
	key: `${kind}#${title}#${due ?? "x"}`,
	title,
	due,
});

const FILE = { path: "库/笔记.md", basename: "笔记", extension: "md", stat: { mtime: 0 } };

/** 一条"像真的"待办（可展开 + 有文件可跳转）。 */
const todoItem = (over: Partial<TaskItem> = {}): TaskItem => ({
	kind: "todo",
	key: "todo#1",
	title: "写周报",
	file: FILE as unknown as TaskItem["file"],
	line: 3,
	raw: "- [ ] 写周报",
	block: "- [ ] 写周报\n跟上文同段",
	...over,
});

/** 视图桩：只喂渲染 / 交互所需的最小依赖（多个 describe 共用）。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mkView(items: TaskItem[]): any {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const v = Object.create(TaskCenterView.prototype) as any;
	v.contentEl = document.createElement("div");
	v.items = items;
	v.loading = false;
	v.collapsed = new Set<string>();
	v.expanded = new Set<string>();
	v.groupExpanded = new Set<string>();
	v.expandAll = false;
	v.query = "";
	v.quickFilter = "";
	v.lastGroups = [];
	// BH-30：折叠改为直接切分组 DOM（不再整视图重建），桩里要补这两个句柄容器
	v.groupEls = new Map();
	v.groupToggleBtn = null;
	v.searchInput = null;
	v.refocusSearch = false;
	v.plugin = { settings: { taskCenterGroupMode: "date" }, saveSettings: async () => {} };
	return v;
}

/** 找工具区里那颗「折叠日期/展开日期」按钮（文案会随状态变）。 */
const dateToggleBtn = (v: any): HTMLElement =>
	Array.from(v.contentEl.querySelectorAll<HTMLElement>(".vc-task-btn")).find((b) =>
		/折叠日期|展开日期/.test(b.textContent ?? ""),
	)!;

const click = (el: Element): void => {
	el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
};

/** 相对"今天"的日期键（测试不写死日期：默认折叠规则是按真实今天算的）。 */
const shiftDay = (n: number): string => {
	const d = new Date();
	d.setDate(d.getDate() + n);
	const p = (x: number): string => String(x).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

describe("日期说法（组头与行内共用同一套）", () => {
	it("中文日期：月 / 日不补零", () => {
		expect(formatCnDate("2026-10-05")).toBe("2026年10月5日");
		expect(formatCnDate("2026-01-09")).toBe("2026年1月9日");
	});

	it("非日期键原样返回（不吞坏数据、也不瞎格式化）", () => {
		expect(formatCnDate("")).toBe("");
		expect(formatCnDate("2026/10/05")).toBe("2026/10/05");
	});

	it("相对说法：今天 / 明天 / 昨天 / 逾期 N 天 / 周X / 太远则留空", () => {
		expect(relativeDayLabel(TODAY, TODAY)).toBe("今天");
		expect(relativeDayLabel("2026-10-06", TODAY)).toBe("明天");
		expect(relativeDayLabel("2026-10-04", TODAY)).toBe("昨天");
		expect(relativeDayLabel("2026-10-02", TODAY)).toBe("逾期 3 天");
		expect(relativeDayLabel("2026-10-08", TODAY)).toBe("周四");
		expect(relativeDayLabel("2026-11-20", TODAY)).toBe("");
	});

	it("天数差按 UTC 算：跨月 / 跨年 / 同日都不飘", () => {
		expect(dayDiff("2026-09-30", "2026-10-01")).toBe(1);
		expect(dayDiff("2026-12-31", "2027-01-01")).toBe(1);
		expect(dayDiff(TODAY, TODAY)).toBe(0);
		expect(dayDiff("2026-10-05", "2026-10-02")).toBe(-3);
	});
});

describe("逐日分组", () => {
	it("顺序＝今天 / 未来（近的在前）→ 逾期（最近的在前）→ 无日期 → 收件箱待分流", () => {
		const groups = groupTasksByDate(
			[
				mk("2026-10-09", "todo", "下周的事"),
				mk(undefined, "todo", "没写日期的事"),
				mk("2026-10-02", "todo", "逾期 3 天的事"),
				mk("2026-10-05", "todo", "今天的事"),
				mk(undefined, "capture", "待分流的笔记"),
				mk("2026-10-06", "todo", "明天的事"),
				mk("2026-09-28", "todo", "逾期 7 天的事"),
			],
			TODAY,
		);
		expect(groups.map((g) => g.title)).toEqual([
			"2026年10月5日",
			"2026年10月6日",
			"2026年10月9日",
			"2026年10月2日",
			"2026年9月28日",
			"无日期",
			"收件箱待分流",
		]);
		expect(groups.map((g) => g.key)).toEqual([
			"date:2026-10-05",
			"date:2026-10-06",
			"date:2026-10-09",
			"date:2026-10-02",
			"date:2026-09-28",
			"nodate",
			"capture",
		]);
	});

	it("组头副文案：今天 / 未来 / 逾期按新顺序；且只有「今天」那组带强调标记", () => {
		const groups = groupTasksByDate(
			[mk("2026-10-05"), mk("2026-10-02"), mk("2026-10-08")],
			TODAY,
		);
		expect(groups.map((g) => g.note)).toEqual(["今天", "周四", "逾期 3 天"]);
		expect(groups.map((g) => !!g.accent)).toEqual([true, false, false]);
	});

	it("同一天的不同来源合到一组（待办 / 在读 / 计划同一天就同一天）", () => {
		const groups = groupTasksByDate(
			[mk("2026-10-06", "todo", "写周报"), mk("2026-10-06", "reading", "某本书"), mk("2026-10-06", "plan", "某计划")],
			TODAY,
		);
		expect(groups).toHaveLength(1);
		expect(groups[0].items).toHaveLength(3);
	});

	it("无日期与收件箱项不会被丢掉（丢掉 = 用户以为任务没了）", () => {
		const groups = groupTasksByDate([mk(undefined, "todo", "A"), mk(undefined, "capture", "B")], TODAY);
		expect(groups.map((g) => g.key)).toEqual(["nodate", "capture"]);
		expect(groups.reduce((s, g) => s + g.items.length, 0)).toBe(2);
	});

	it("没有内容时不产出空组（视图不该出现空壳）", () => {
		expect(groupTasksByDate([], TODAY)).toEqual([]);
		expect(groupTasksByDate([mk(undefined)], TODAY).map((g) => g.key)).toEqual(["nodate"]);
	});
});

describe("渲染契约：组头显示中文日期 + 相对说法 + 数量", () => {
	it("组头 = 中文日期 + 相对说法 + 数量胶囊；今天那组带 is-today", () => {
		const today = new Date();
		const p2 = (n: number) => String(n).padStart(2, "0");
		const todayKey = `${today.getFullYear()}-${p2(today.getMonth() + 1)}-${p2(today.getDate())}`;
		const v = mkView([mk(todayKey, "todo", "今天要做的事"), mk(todayKey, "todo", "今天第二件事")]);
		v.render();

		const head = v.contentEl.querySelector<HTMLElement>(".vc-task-grouphead");
		expect(head?.querySelector(".vc-task-grouptitle")?.textContent).toBe(formatCnDate(todayKey));
		expect(head?.querySelector(".vc-task-groupnote")?.textContent).toBe("今天");
		expect(head?.querySelector(".vc-task-groupcount")?.textContent).toBe("2");
		expect(head?.classList.contains("is-today")).toBe(true);

		// 组头是可折叠的伪按钮（键盘可达），且统计胶囊行存在
		expect(head?.getAttribute("role")).toBe("button");
		expect(head?.getAttribute("tabindex")).toBe("0");
		expect(head?.getAttribute("aria-expanded")).toBe("true");
		expect(v.contentEl.querySelector(".vc-task-stats")).toBeTruthy();
		expect(v.contentEl.querySelector(".vc-task-chip")?.textContent).toContain("共 2 项");
	});
});

/**
 * 交互契约（2026-10-05 用户拍板）
 * ------------------------------------------------------------------
 * 用户原话：「任务中心不要点击直接跳转，我希望是展开，跳转可以用按钮」。
 * 之前点整行 = 跳走，结果是"想读一下内容却总被带走" —— 读内容才是高频动作。
 * 现在：点行 = 展开/收起段落；跳转 = 右侧明确的「跳转」按钮；不可展开的项行本身不可点。
 */
describe("点行 = 展开，跳转走按钮", () => {
	it("点行只展开段落，**不跳转**；箭头与 aria-expanded 同步", () => {
		const v = mkView([todoItem()]);
		v.renderBlock = () => {}; // 不渲染 markdown，只验交互契约
		v.openItem = jest.fn();
		v.render();

		const row = v.contentEl.querySelector<HTMLElement>(".vc-task-row")!;
		click(row);

		expect(v.openItem).not.toHaveBeenCalled();
		expect(v.expanded.has("todo#1")).toBe(true);
		expect(v.contentEl.querySelector(".vc-task-expand")?.textContent).toBe("▾");
		expect(row.getAttribute("aria-expanded")).toBe("true");
		expect(row.classList.contains("is-clickable")).toBe(true);
	});

	it("「跳转」按钮才跳转，且不会顺手展开段落", () => {
		const v = mkView([todoItem()]);
		v.renderBlock = () => {};
		v.openItem = jest.fn().mockResolvedValue(undefined);
		v.render();

		const jump = v.contentEl.querySelector<HTMLElement>(".vc-task-jump")!;
		expect(jump.textContent).toBe("跳转");
		click(jump);

		expect(v.openItem).toHaveBeenCalledTimes(1);
		expect(v.expanded.size).toBe(0);
	});

	it("不可展开的项（收件箱待分流）：行不可点，但仍有「跳转」", () => {
		const cap = todoItem({ kind: "capture", key: "capture#1", title: "待分流的笔记", block: undefined });
		const v = mkView([cap]);
		v.render();

		const row = v.contentEl.querySelector<HTMLElement>(".vc-task-row")!;
		expect(row.classList.contains("is-static")).toBe(true);
		expect(row.getAttribute("role")).toBeNull();
		expect(v.contentEl.querySelector(".vc-task-jump")).toBeTruthy();
	});
});

/**
 * 全局折叠/展开日期分组（用户原话：「缺乏全局折叠/展开日期，目前只能全局展开段落」）。
 * 逐日分组后组会变多，需要一键收起成"日期概览"，也需要一键放回来。
 */
describe("全局折叠 / 展开日期组", () => {
	it("一键折叠全部日期 → 只剩组头；再点一次 → 全部放回", () => {
		const v = mkView([
			todoItem({ key: "a", title: "逾期的事", due: shiftDay(-1) }),
			todoItem({ key: "b", title: "今天的事", due: shiftDay(0) }),
		]);
		v.renderBlock = () => {};
		v.render();
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(2);

		click(dateToggleBtn(v));
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(0);
		expect(v.contentEl.querySelectorAll(".vc-task-grouphead")).toHaveLength(2); // 组头都还在
		expect(dateToggleBtn(v).textContent).toBe("展开日期");

		click(dateToggleBtn(v));
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(2);
		expect(dateToggleBtn(v).textContent).toBe("折叠日期");
	});

	it("手点单个组头后，全局按钮不再自称「已全折叠」（状态一致）", () => {
		const v = mkView([
			todoItem({ key: "a", title: "A", due: shiftDay(0) }),
			todoItem({ key: "b", title: "B", due: shiftDay(2) }),
		]);
		v.renderBlock = () => {};
		v.render();

		click(dateToggleBtn(v)); // 全折叠
		click(v.contentEl.querySelectorAll<HTMLElement>(".vc-task-grouphead")[0]); // 手动展开一组
		expect(dateToggleBtn(v).textContent).toBe("折叠日期");
	});
});

/** 筛选：任务一多就得能"只看某几件"，否则逐日分组反而更长。 */
describe("筛选任务", () => {
	it("按关键词只留命中项，统计改口为「筛出 N 项」", () => {
		const v = mkView([
			todoItem({ key: "a", title: "写开普勒的推导", due: "2026-10-05" }),
			todoItem({ key: "b", title: "整理迭代记录", due: "2026-10-05" }),
		]);
		v.renderBlock = () => {};
		v.query = "开普勒";
		v.render();

		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(1);
		expect(v.contentEl.querySelector(".vc-task-text")?.textContent).toContain("开普勒");
		expect(v.contentEl.querySelector(".vc-task-chip")?.textContent).toContain("筛出 1 项");
	});

	it("按笔记路径也能命中（记不得任务名、记得文件时）", () => {
		const v = mkView([todoItem({ key: "a", title: "甲" }), todoItem({ key: "b", title: "乙", sub: "物理/开普勒.md" })]);
		v.renderBlock = () => {};
		v.query = "开普勒";
		v.render();

		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(1);
	});

	it("无命中 → 明确空态（不是空白页），并提示当前关键词", () => {
		const v = mkView([todoItem({ key: "a", title: "甲" })]);
		v.renderBlock = () => {};
		v.query = "绝不匹配";
		v.render();

		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(0);
		expect(v.contentEl.textContent).toContain("没有匹配的任务");
		expect(v.contentEl.textContent).toContain("绝不匹配");
	});

	it("重绘后筛选框保留输入值并还原焦点（否则打一个字就失焦）", () => {
		const v = mkView([todoItem({ key: "a", title: "甲" })]);
		v.renderBlock = () => {};
		document.body.appendChild(v.contentEl);
		try {
			v.query = "甲";
			v.refocusSearch = true;
			v.render();

			const input = v.contentEl.querySelector<HTMLInputElement>(".vc-task-filter")!;
			expect(input.value).toBe("甲");
			expect(document.activeElement).toBe(input);
		} finally {
			v.contentEl.remove();
		}
	});
});

/**
 * 第三轮（用户 2026-10-05：「统计胶囊变成快捷筛选」「记住折叠状态」「默认只展开逾期 + 今天」）
 */
describe("默认只展开逾期 / 今天，未来日期组默认收起", () => {
	it("逾期与今天默认展开；未来日期组默认收起（列表长时先给概览）", () => {
		const v = mkView([
			todoItem({ key: "od", title: "逾期的事", due: shiftDay(-2), overdue: true }),
			todoItem({ key: "td", title: "今天的事", due: shiftDay(0) }),
			todoItem({ key: "fu", title: "未来的事", due: shiftDay(3) }),
		]);
		v.renderBlock = () => {};
		v.render();

		const heads = Array.from(v.contentEl.querySelectorAll<HTMLElement>(".vc-task-grouphead"));
		expect(heads).toHaveLength(3);
		const caret = (i: number): string => heads[i].querySelector(".vc-task-caret")!.textContent!;
		expect(caret(0)).toBe("▾"); // 今天：VC-10 后第一屏先看最近日期
		expect(caret(1)).toBe("▸"); // 未来：仍默认收起，避免长列表把概览冲掉
		expect(caret(2)).toBe("▾"); // 逾期：最近逾期也默认展开
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(2); // 未来组不渲染行
	});

	it("手动展开未来组后，默认规则不再把它收回去（显式展开优先）", () => {
		const v = mkView([todoItem({ key: "fu", title: "未来的事", due: shiftDay(3) })]);
		v.renderBlock = () => {};
		v.render();
		click(v.contentEl.querySelector<HTMLElement>(".vc-task-grouphead")!);
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(1);
		expect(v.groupExpanded.has(`date:${shiftDay(3)}`)).toBe(true);
	});

	it("无日期 / 收件箱待分流默认展开（那是当下要处理的，不是「将来的事」）", () => {
		const v = mkView([todoItem({ key: "n", title: "没写日期的" }), todoItem({ key: "c", kind: "capture", title: "待分流" })]);
		v.renderBlock = () => {};
		v.render();
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(2);
	});
});

describe("统计胶囊 = 快捷筛选", () => {
	it("点「逾期 N」只留逾期项，再点一次取消", () => {
		const v = mkView([
			todoItem({ key: "od", title: "逾期的事", due: shiftDay(-2), overdue: true }),
			todoItem({ key: "td", title: "今天的事", due: shiftDay(0) }),
		]);
		v.renderBlock = () => {};
		v.render();
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(2);

		const odChip = Array.from(v.contentEl.querySelectorAll<HTMLElement>(".vc-task-chip")).find((c) =>
			/逾期/.test(c.textContent ?? ""),
		)!;
		click(odChip);
		expect(v.quickFilter).toBe("overdue");
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(1);
		expect(v.contentEl.querySelector(".vc-task-text")?.textContent).toContain("逾期");
		expect(v.contentEl.querySelector(".vc-task-chip")?.textContent).toContain("筛出 1 项");

		// 选中的胶囊要亮起（否则不知道现在筛着）
		const activeChip = v.contentEl.querySelector<HTMLElement>(".vc-task-chip.is-active")!;
		expect(activeChip.textContent).toContain("逾期");
		click(activeChip);
		expect(v.quickFilter).toBe("");
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(2);
	});

	it("点「今天 N」只留今天项", () => {
		const v = mkView([
			todoItem({ key: "od", title: "逾期的事", due: shiftDay(-2), overdue: true }),
			todoItem({ key: "td", title: "今天的事", due: shiftDay(0) }),
		]);
		v.renderBlock = () => {};
		v.render();
		click(v.contentEl.querySelector<HTMLElement>(".vc-task-chip.is-today")!);
		expect(v.quickFilter).toBe("today");
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(1);
		expect(v.contentEl.querySelector(".vc-task-text")?.textContent).toContain("今天");
	});

	it("筛出 0 条时胶囊仍在（否则没法再点一次取消，像卡死）", () => {
		const v = mkView([todoItem({ key: "od", title: "逾期的事", due: shiftDay(-2) })]);
		v.renderBlock = () => {};
		v.query = "绝不匹配";
		v.quickFilter = "overdue";
		v.render();

		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(0);
		expect(v.contentEl.textContent).toContain("没有匹配的任务");
		expect(v.contentEl.querySelector(".vc-task-chip.is-active")).toBeTruthy();
	});

	it("快捷筛选与关键词叠加生效（两个条件都满足才显示）", () => {
		const v = mkView([
			todoItem({ key: "a", title: "逾期的甲", due: shiftDay(-2), overdue: true }),
			todoItem({ key: "b", title: "逾期的乙", due: shiftDay(-2), overdue: true }),
		]);
		v.renderBlock = () => {};
		v.query = "甲";
		v.quickFilter = "overdue";
		v.render();
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(1);
	});
});

describe("折叠状态跨会话记忆", () => {
	it("折叠 / 展开都写回设置（重启后据此恢复）", () => {
		const v = mkView([
			todoItem({ key: "a", title: "A", due: shiftDay(0) }),
			todoItem({ key: "b", title: "B", due: shiftDay(1) }),
		]);
		v.renderBlock = () => {};
		v.plugin.settings = { taskCenterGroupMode: "date" };
		v.render();

		click(dateToggleBtn(v)); // 全部折叠
		expect(v.plugin.settings.taskCenterCollapsedKeys).toContain(`date:${shiftDay(0)}`);
		expect(v.plugin.settings.taskCenterCollapsedKeys).toContain(`date:${shiftDay(1)}`);
		expect(v.plugin.settings.taskCenterExpandedKeys).toEqual([]);

		click(dateToggleBtn(v)); // 全部展开 → 显式展开集合接管
		expect(v.plugin.settings.taskCenterCollapsedKeys).toEqual([]);
		expect(v.plugin.settings.taskCenterExpandedKeys).toContain(`date:${shiftDay(1)}`);
	});

	it("从设置恢复：显式展开能压过「未来组默认折叠」", () => {
		const v = mkView([todoItem({ key: "fu", title: "未来的事", due: shiftDay(3) })]);
		v.renderBlock = () => {};
		v.groupExpanded = new Set([`date:${shiftDay(3)}`]); // 相当于 onOpen 从设置恢复
		v.render();
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(1);
	});
});
