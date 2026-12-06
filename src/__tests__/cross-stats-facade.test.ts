// 跨插件只读门面接线（P0，2026-12-05）
// 规则：02 装了门面就走门面；门面抛错/不存在时退回旧路径（读 blocks + analytics 文件）。
// 重点守「读不到 ≠ 0」：门面给 null，01 必须原样保留 null，而不是 ?? 0 掉。
import { readBlockFileSet, readHighlight } from "../ui/hub-overview";

const HL_ID = "obsidian-highlight-blocks";

function makeApp(plugin: any): any {
	return {
		plugins: { plugins: { [HL_ID]: plugin } },
		vault: {
			configDir: ".obsidian",
			adapter: { exists: async () => false, read: async () => "" },
			getMarkdownFiles: () => [],
		},
	};
}

describe("readHighlight：优先 02 门面", () => {
	it("门面数字原样采用，dueReview=null 保持 null 不落成 0", async () => {
		const plugin = {
			blocks: [],
			getCrossStats: () => ({ installed: true, blocksTotal: 0, inbox: 12, dueReview: null, openQuestions: 3 }),
		};
		const hl = await readHighlight(makeApp(plugin));
		expect(hl.installed).toBe(true);
		expect(hl.inbox).toBe(12);
		expect(hl.dueReview).toBeNull();
		expect(hl.openQuestions).toBe(3);
	});

	it("门面 dueReview=0 与 null 区分得开", async () => {
		const plugin = { blocks: [], getCrossStats: () => ({ inbox: 0, dueReview: 0, openQuestions: 0 }) };
		const hl = await readHighlight(makeApp(plugin));
		expect(hl.dueReview).toBe(0);
	});

	it("门面抛错 → 退回旧路径，不把首页拖垮", async () => {
		const plugin = {
			blocks: [
				{ id: "a", theme: "收件箱", isQuestion: true },
				{ id: "b", theme: "随手记", isQuestion: true, solveState: "answered" },
			],
			getCrossStats: () => {
				throw new Error("boom");
			},
		};
		const hl = await readHighlight(makeApp(plugin));
		expect(hl.inbox).toBe(1);
		expect(hl.openQuestions).toBe(1);
		expect(hl.dueReview).toBeNull();
	});

	it("没有门面 → 旧路径照旧（cardStatus 优先，主题名兜底）", async () => {
		const plugin = {
			blocks: [
				{ id: "a", cardStatus: "inbox" },
				{ id: "b", theme: "未分类" },
				{ id: "c", cardStatus: "digested", theme: "收件箱" },
			],
		};
		const hl = await readHighlight(makeApp(plugin));
		expect(hl.inbox).toBe(2);
		expect(hl.dueReview).toBeNull();
	});

	it("未安装 → installed=false 且不伪造数字", async () => {
		const hl = await readHighlight({ plugins: { plugins: {} }, vault: {} } as any);
		expect(hl.installed).toBe(false);
		expect(hl.inbox).toBe(0);
		expect(hl.dueReview).toBeNull();
	});
});

describe("readBlockFileSet：书架「有块/无块」筛选的数据源", () => {
	it("按 filePath 去重成集合；同文件多个块只算一个文件", () => {
		const set = readBlockFileSet(
			makeApp({ blocks: [{ filePath: "a.md" }, { filePath: "a.md" }, { filePath: "b.md" }, { filePath: undefined }] }),
		);
		expect(set).not.toBeNull();
		expect([...set!].sort()).toEqual(["a.md", "b.md"]);
	});

	it("高亮块插件未装 → null（隐藏筛选，而不是把全库判成无块）", () => {
		expect(readBlockFileSet({ plugins: { plugins: {} } } as any)).toBeNull();
	});
});
