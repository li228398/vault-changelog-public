/**
 * 三插件中枢 · 数据聚合纯函数测试（2026-11-26）
 */
import {
	buildActionItems,
	buildCrossMatrix,
	rankPriorityItems,
	computePulse,
	countBlockers,
	collectPrioritySeeds,
	filterSnoozedItems,
	parseSnoozed,
	snoozeStorageKey,
	type HubFileRow,
	type HubTaskLane,
	type HubPriorityItem,
} from "../core/hub-stats";

const emptyLane = (): HubTaskLane => ({
	vault: { todo: 0, overdueReading: 0, inbox: 0, planDue: 0 },
	outline: { installed: false, pending: 0 },
	highlight: { installed: false, inbox: 0, dueReview: 0, openQuestions: 0 },
});

describe("buildCrossMatrix", () => {
	it("四格之和等于 total，且没有块的文件归 noBlock", () => {
		const rows: HubFileRow[] = [
			{ path: "a.md", read: true, blockCount: 3 },
			{ path: "b.md", read: true, blockCount: 0 },
			{ path: "c.md", read: false, blockCount: 1 },
			{ path: "d.md", read: false, blockCount: 0 },
			{ path: "e.md", read: false, blockCount: 0 },
		];
		const m = buildCrossMatrix(rows);
		expect(m).toEqual({
			readWithBlock: 1,
			readNoBlock: 1,
			unreadWithBlock: 1,
			unreadNoBlock: 2,
			total: 5,
		});
		expect(m.readWithBlock + m.readNoBlock + m.unreadWithBlock + m.unreadNoBlock).toBe(m.total);
	});

	it("空库返回全 0，不抛错", () => {
		expect(buildCrossMatrix([])).toEqual({
			readWithBlock: 0,
			readNoBlock: 0,
			unreadWithBlock: 0,
			unreadNoBlock: 0,
			total: 0,
		});
	});
});

describe("rankPriorityItems", () => {
	const mk = (id: string, kind: HubPriorityItem["kind"]): HubPriorityItem => ({
		id,
		kind,
		title: id,
		detail: "",
		target: {},
	});

	it("按逾期 > 阅读逾期 > 今天 > 复习 > 未解问题 > 收件箱 > 重复 > 无日期排序", () => {
		const items = [
			mk("undated", "todo-undated"),
			mk("dup", "dup-task"),
			mk("inbox", "inbox"),
			mk("question", "question-open"),
			mk("review", "review-due"),
			mk("today", "todo-today"),
			mk("reading", "overdue-reading"),
			mk("overdue", "todo-overdue"),
		];
		expect(rankPriorityItems(items).map((x) => x.kind)).toEqual([
			"overdue-reading",
			"todo-overdue",
			"todo-today",
			"review-due",
			"question-open",
			"inbox",
			"dup-task",
		]);
	});

	it("同 id 只保留第一条", () => {
		const items = [mk("x", "todo-today"), mk("x", "todo-today")];
		expect(rankPriorityItems(items)).toHaveLength(1);
	});

	it("limit 默认 7 且可覆盖", () => {
		const items = Array.from({ length: 12 }, (_, i) => mk(`i${i}`, "todo-today"));
		expect(rankPriorityItems(items)).toHaveLength(7);
		expect(rankPriorityItems(items, 3)).toHaveLength(3);
		expect(rankPriorityItems(items, 0)).toHaveLength(0);
	});
});

describe("computePulse / countBlockers", () => {
	it("待办总数把三插件所有待处理项加在一起", () => {
		const lane = emptyLane();
		lane.vault = { todo: 8, overdueReading: 2, inbox: 1, planDue: 1 };
		lane.outline = { installed: true, pending: 3 };
		lane.highlight = { installed: true, inbox: 21, dueReview: 85, openQuestions: 4 };
		const matrix = buildCrossMatrix([
			{ path: "a.md", read: false, blockCount: 1 },
			{ path: "b.md", read: false, blockCount: 0 },
		]);
		expect(computePulse(lane, matrix, 57)).toEqual({
			todoTotal: 8 + 2 + 1 + 1 + 3 + 21 + 85 + 4,
			unread: 2,
			unreadWithBlock: 1,
			weekChanged: 57,
		});
	});

	it("weekChanged 负数归 0", () => {
		expect(computePulse(emptyLane(), buildCrossMatrix([]), -5).weekChanged).toBe(0);
	});

	it("阻塞项算逾期阅读 / 逾期待办 / 待复习到期三类，普通待办不算", () => {
		const lane = emptyLane();
		lane.vault.overdueReading = 2;
		lane.vault.overdueTodo = 3;
		lane.highlight.dueReview = 5;
		lane.vault.todo = 99;
		expect(countBlockers(lane)).toBe(10);
	});
});

describe("collectPrioritySeeds", () => {
	it("按当前数量生成对应条目的种子", () => {
		const lane = emptyLane();
		lane.vault.overdueReading = 2;
		lane.vault.todo = 3;
		lane.highlight.dueReview = 1;
		lane.highlight.inbox = 4;
		lane.outline.pending = 2;
		const seeds = collectPrioritySeeds(lane);
		expect(seeds).toHaveLength(12);
		expect(seeds.filter((s) => s.kind === "overdue-reading")).toHaveLength(2);
		expect(seeds.filter((s) => s.kind === "inbox")).toHaveLength(4);
		// id 不重复
		expect(new Set(seeds.map((s) => s.id)).size).toBe(seeds.length);
	});
});

describe("buildActionItems", () => {
	it("八类候选按优先级排序，最多 7 条，复习与未解问题带跳转", () => {
		const lane = emptyLane();
		lane.vault = { todo: 9, overdueReading: 2, overdueTodo: 1, inbox: 3, planDue: 2 };
		lane.outline = { installed: true, pending: 4 };
		lane.highlight = { installed: true, inbox: 5, dueReview: 6, openQuestions: 2 };
		const items = buildActionItems(lane);
		expect(items).toHaveLength(7);
		// 2026-12-05 P1-3：新增「未解问题」，排在复习之后、收件箱之前；容量仍是 7 条
		expect(items.map((i) => i.kind)).toEqual([
			"overdue-reading", "todo-overdue", "todo-today",
			"review-due", "question-open", "inbox", "dup-task",
		]);
		expect(items[3].target.command).toBe("obsidian-highlight-blocks:memory-eco-open");
		expect(items[4].target.command).toBe("obsidian-highlight-blocks:field-manor-open");
		expect(items[5].detail).toBe("8 项待分流（另有「待清理」区需单独处理）");
	});

	it("空泳道不生成任何行动项", () => {
		expect(buildActionItems(emptyLane())).toEqual([]);
	});
});

describe("snooze helpers", () => {
	const mk = (id: string): HubPriorityItem => ({ id, kind: "inbox", title: id, detail: "", target: {} });

	it("键按天滚动，坏数据不炸", () => {
		expect(snoozeStorageKey("2026-11-26")).toBe("vc-hub-snoozed-2026-11-26");
		expect([...parseSnoozed(null)]).toEqual([]);
		expect([...parseSnoozed("{bad")]).toEqual([]);
		expect([...parseSnoozed('["a", 2, "b"]')]).toEqual(["a", "b"]);
	});

	it("稍后的条目当天从清单过滤掉", () => {
		const items = [mk("a"), mk("b")];
		expect(filterSnoozedItems(items, new Set(["a"])).map((i) => i.id)).toEqual(["b"]);
	});
});
