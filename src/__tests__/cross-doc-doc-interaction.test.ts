/**
 * 跨文档重复在**文档内**的交互契约（2026-10-14）。
 *
 * 用户反馈：「跨文档标注只剩角标（×N），只能跳转，没法选中删除或引用化」。
 * 根因是自动扫描那条线**只有角标 widget、没有区间装饰**；
 * 手动基准那条线则连装饰都在切文件后丢失（扩展没有 updateListener）。
 * 本文件把这两条钉住，避免再退化。
 */
import * as fs from "fs";
import * as path from "path";
import { Text } from "@codemirror/state";
import { CrossDocManager } from "../ui/cross-doc";

const SRC = (rel: string): string =>
	fs.readFileSync(path.join(__dirname, "../", rel), "utf8");

/** CrossDocManager 的最小宿主桩（只用到 hitAt，不需要 workspace 真身）。 */
function mkManager(baselines: unknown[]): CrossDocManager {
	const plugin = {
		app: {
			workspace: {
				getActiveViewOfType: () => null,
				iterateAllLeaves: () => undefined,
				getLeavesOfType: () => [],
				getActiveFile: () => ({ path: "a.md" }),
			},
			vault: { getMarkdownFiles: () => [] },
		},
		settings: { crossDocBaselines: baselines, docDupIgnoreLinks: true },
		saveSettings: async () => undefined,
	};
	return new CrossDocManager(plugin as never);
}

describe("跨文档重复 · 文档内装饰（源码级契约）", () => {
	const badge = SRC("ui/fragment-badge.ts");

	it("自动扫描的片段同时画**区间**与角标（不再只有角标）", () => {
		expect(badge).toContain('Decoration.mark({ class: "vc-xdup vc-frag-dup" })');
		expect(badge).toContain("new BadgeWidget(");
	});

	it("区间构造需要 view 来夹紧偏移（索引里的偏移会越过当前文档长度）", () => {
		expect(badge).toMatch(/function buildBadges\([^)]*view: EditorView/);
		expect(badge).toContain("docLen");
	});

	it("点**区间**也弹面板（不只角标）", () => {
		expect(badge).toContain("fragClickExtension");
		expect(badge).toContain("EditorView.domEventHandlers");
		expect(badge).toContain("openFragPop(plugin, h.group, h.loc");
	});

	it("面板提供 复制 / 引用化（以点中的这一处为基准）/ 删除这一处", () => {
		expect(badge).toContain("onDelete: () => deleteFragLocHere(plugin, here)");
		// 基准由用户点选：必须把「点中那一处」的下标传进去，不能总用默认的第一处
		expect(badge).toContain("applyFragmentLink(group, baselineIndex)");
		expect(badge).toContain('linkLabel: "以这一处为基准"');
	});

	it("删完要定位 + 闪高亮（用户「删除后找不到删了哪」）", () => {
		expect(badge).toContain("flashAt(editor, from)");
		// 跨文档那套与侧栏 locateAfterEdit 共享同一个 class，别各写一份
		expect(badge).toContain("vc-dpr-flash");
	});

	it("删除后增量重算这一篇的索引，不重扫全库", () => {
		expect(badge).toContain("refreshPath(loc.path)");
	});
});

describe("手动基准 · 装饰随文件切换重建（源码级契约）", () => {
	const xd = SRC("ui/cross-doc.ts");

	it("crossDocExtension 是**函数**（要 plugin 才能在切文件时重画）", () => {
		expect(xd).toMatch(/export function crossDocExtension\(plugin: CrossDocHost\)/);
	});

	it("带 updateListener：当前文件一变就重建装饰（此前切文件后装饰全丢）", () => {
		expect(xd).toContain("EditorView.updateListener.of");
		expect(xd).toContain("CROSS_LAST_PATH");
	});

	it("命中区间可点击 → 弹面板（跳基准 / 复制 / 删除这一处）", () => {
		expect(xd).toContain("hitAt(file.path, pos, view.state.doc)");
		expect(xd).toContain("showHitPop(hit");
	});

	it("手动基准也给了引用化（引用到基准，形态为不带 ! 的行内块引用）", () => {
		expect(xd).toContain("onLink: () => void this.linkHitToBaseline(hit)");
		expect(xd).toContain("blockRefText(linkpath, anchor)");
		// 形态必须是不带 ! 的写法：带 ! 在渲染没接管时会被撑成块级 embed
		expect(xd).not.toContain("![[");
	});

	it("引用化前先给基准补锚点（没有就补，已有则复用）", () => {
		expect(xd).toContain("ensureBaselineAnchor");
		expect(xd).toContain("appendBlockId(data, endLine, id)");
	});

	it("main.ts 注册的是函数调用而非裸数组", () => {
		const main = SRC("main.ts");
		expect(main).toContain("crossDocExtension(this)");
		expect(main).not.toContain("registerEditorExtension(crossDocExtension);");
	});
});

describe("手动基准 · hitAt 点击判定（真实逻辑）", () => {
	const doc = Text.of(["甲乙丙丁戊己庚辛", "第二行内容"]);

	it("有 from/to 的命中：区间内算命中、区间外不算", () => {
		const mgr = mkManager([
			{
				id: "1",
				path: "base.md",
				rawText: "丙丁",
				normText: "丙丁",
				line: 1,
				hits: [{ path: "a.md", line: 1, from: 2, to: 4, excerpt: "丙丁" }],
			},
		]);
		expect(mgr.hitAt("a.md", 3, doc)?.from).toBe(2);
		expect(mgr.hitAt("a.md", 4, doc)?.to).toBe(4);
		expect(mgr.hitAt("a.md", 1, doc)).toBeNull();
		// 别的文件的基准不参与当前文件判定
		expect(mgr.hitAt("other.md", 3, doc)).toBeNull();
	});

	it("旧数据缺 from/to → 整行都算命中（宁可宽一点也不能点了没反应）", () => {
		const mgr = mkManager([
			{
				id: "1",
				path: "base.md",
				rawText: "丙丁",
				normText: "丙丁",
				line: 1,
				hits: [{ path: "a.md", line: 1, excerpt: "丙丁" }],
			},
		]);
		const hit = mgr.hitAt("a.md", 7, doc);
		expect(hit?.from).toBe(0);
		expect(hit?.to).toBe(8); // 第一行的整行范围
	});

	it("命中行号越界（正文改动过）→ 不抛错、返回 null", () => {
		const mgr = mkManager([
			{
				id: "1",
				path: "base.md",
				rawText: "丙丁",
				normText: "丙丁",
				line: 1,
				hits: [{ path: "a.md", line: 99, from: 0, to: 2, excerpt: "" }],
			},
		]);
		expect(mgr.hitAt("a.md", 1, doc)).toBeNull();
	});
});
