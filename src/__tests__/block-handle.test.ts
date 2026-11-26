// 手柄扩展的单测：**不建 EditorView**（本仓库 jest 是 node 环境，没有 DOM）。
// 只测 StateField 的判定与装饰数量 —— 这两块正是"卡不卡"的来源（报告 §4.3 / §4.5）。
import { EditorState } from "@codemirror/state";
import { buildBlockIndex, type BlockIndex } from "../core/block-ops";
import {
	HANDLE_DEGRADE_LINES,
	HANDLE_THROTTLE_MS,
	blockHandleExtension,
	blockHandleField,
	handleDecorations,
	planHandle,
	planInlineHandles,
	selectedLinesField,
	shouldOpenOnRelease,
	tapActionOnRelease,
	setHandleLine,
	setSelectedLines,
	visibleBandLines,
	type BlockHandleHost,
} from "../ui/block-handle";

// 0:# 标题 / 1-2: 段落 / 3: 空行 / 4-5: 列表项 / 6: 空行 / 7-8: 引用
const DOC = ["# 标题", "正文一", "正文二", "", "- 甲", "- 乙", "", "> 引用一", "> 引用二"].join("\n");

function mkHost(enabled = true, band = false, withUncheck = false) {
	return {
		isEnabled: () => enabled,
		useBand: () => band,
		onActivate: jest.fn(),
		// 勾选框只在宿主提供了取消回调时才画（没回调 = 画了也点不动，不如不画）
		...(withUncheck ? { onUncheck: jest.fn() } : {}),
	} satisfies BlockHandleHost & { onActivate: jest.Mock };
}

type Host = ReturnType<typeof mkHost>;

function mkState(host: Host, opts: { degradeLines?: number; buildIndex?: any } = {}) {
	return EditorState.create({ doc: DOC, extensions: [blockHandleField(host, opts)] });
}

const hover = (st: EditorState, line: number | null) =>
	st.update({ effects: setHandleLine.of(line) }).state;

describe("hover → 块（口径与 B1 完全一致）", () => {
	it("点在块中间 → 归一到块起点，并带出末行与形态", () => {
		const h = mkHost();
		const st = hover(mkState(h), 2);
		expect(st.field(blockHandleField(h))).toEqual({ line: 1, end: 2, kind: "paragraph" });
	});

	it("点在标题行 / 列表项 → 各自成块", () => {
		const h = mkHost();
		expect(hover(mkState(h), 0).field(blockHandleField(h))).toEqual({
			line: 0,
			end: 0,
			kind: "heading",
		});
		expect(hover(mkState(h), 5).field(blockHandleField(h))).toEqual({
			line: 5,
			end: 5,
			kind: "list",
		});
	});

	it("空行 / 越界 → 不显示（手柄不出现）", () => {
		const h = mkHost();
		expect(hover(mkState(h), 3).field(blockHandleField(h))).toBeNull();
		expect(hover(mkState(h), 99).field(blockHandleField(h))).toBeNull();
	});

	it("传 null 收起", () => {
		const h = mkHost();
		const on = hover(mkState(h), 1);
		expect(hover(on, null).field(blockHandleField(h))).toBeNull();
	});
});

describe("开关与生命周期", () => {
	it("总开关关闭 = 完全不出现（等于没有这个扩展）", () => {
		const h = mkHost(false);
		const st = hover(mkState(h), 1);
		expect(st.field(blockHandleField(h))).toBeNull();
		expect(handleDecorations(st, h).size).toBe(0);
	});

	it("正文一改就清场（行号会漂，B2 选中集同口径）", () => {
		const h = mkHost();
		const on = hover(mkState(h), 1);
		expect(on.field(blockHandleField(h))).not.toBeNull();
		const changed = on.update({ changes: { from: 0, insert: "x" } }).state;
		expect(changed.field(blockHandleField(h))).toBeNull();
	});

	it("同一宿主两次 blockHandleField 拿到同一个 field（缓存契约）", () => {
		const h = mkHost();
		expect(blockHandleField(h)).toBe(blockHandleField(h));
	});
});

describe("大文档降级（报告 §4.4）", () => {
	it("超过阈值：hover 判定直接返回 null（不做 coords 定位）", () => {
		const st = EditorState.create({ doc: DOC });
		const res = { throttleMs: 60, degradeLines: 3, buildIndex: buildBlockIndex };
		expect(planHandle(st, 1, res)).toBeNull();
		// 同一行在阈值内是可以定位的 —— 证明上面是"降级"而不是"永远不显示"
		expect(planHandle(st, 1, { ...res, degradeLines: 100 })).toEqual({
			line: 1,
			end: 2,
			kind: "paragraph",
		});
	});

	it("降级文档里，手柄跟着光标行走（O(1)，与文档大小无关）", () => {
		const h = mkHost();
		const st = mkState(h, { degradeLines: 3 });
		// hover 无效
		expect(hover(st, 1).field(blockHandleField(h))).toBeNull();
		// 光标移到第 5 行（0-based）→ 选中该行所属块
		const pos = st.doc.line(5).from;
		const moved = st.update({ selection: { anchor: pos } }).state;
		expect(moved.field(blockHandleField(h))).toEqual({ line: 4, end: 4, kind: "list" });
	});

	it("默认阈值是 20000 行", () => {
		expect(HANDLE_DEGRADE_LINES).toBe(20000);
		expect(HANDLE_THROTTLE_MS).toBe(60);
	});
});

describe("性能契约：索引只建一次（本节是 B3 的重点）", () => {
	it("同一文档上 hover 10 次，索引只建 1 次", () => {
		let calls = 0;
		const buildIndex = (lines: string[]): BlockIndex => {
			calls++;
			return buildBlockIndex(lines);
		};
		const h = mkHost();
		let st = mkState(h, { buildIndex });
		expect(calls).toBe(0); // 还没人问 → 一次都没建
		for (const line of [0, 1, 2, 4, 5, 7, 8, 1, 4, 7]) st = hover(st, line);
		expect(calls).toBe(1);
		expect(st.field(blockHandleField(h))).not.toBeNull();
	});

	it("文档变了才重建（键是 doc 实例，不是每次事务）", () => {
		let calls = 0;
		const buildIndex = (lines: string[]): BlockIndex => {
			calls++;
			return buildBlockIndex(lines);
		};
		const h = mkHost();
		let st = mkState(h, { buildIndex });
		st = hover(st, 1);
		expect(calls).toBe(1);
		st = hover(st, 4);
		expect(calls).toBe(1); // 没改文档 → 命中缓存
		st = st.update({ changes: { from: 0, insert: "y" } }).state;
		st = hover(st, 1);
		expect(calls).toBe(2); // 文档真变了 → 重建一次
	});

	it("只动光标（不改文档）不重建索引", () => {
		let calls = 0;
		const buildIndex = (lines: string[]): BlockIndex => {
			calls++;
			return buildBlockIndex(lines);
		};
		const h = mkHost();
		let st = hover(mkState(h, { buildIndex }), 1);
		expect(calls).toBe(1);
		st = st.update({ selection: { anchor: st.doc.line(5).from } }).state;
		expect(calls).toBe(1);
	});
});

describe("多选可见性（2026-10-16 加：已选块必须画出来）", () => {
	/** 只装两个 field 就够（不碰 DOM / gutter）：单测在 node 环境跑。 */
	const selState = (h: Host, lines: number[] | null) =>
		EditorState.create({ doc: DOC, extensions: [blockHandleField(h), selectedLinesField] }).update(
			{ effects: setSelectedLines.of(lines) },
		).state;

	const marksOf = (st: EditorState, h: Host) => {
		const out: Array<{ from: number; to: number; cls: string }> = [];
		handleDecorations(st, h).between(0, st.doc.length, (from, to, value) => {
			out.push({ from, to, cls: String((value as { spec?: { class?: string } }).spec?.class ?? "") });
		});
		return out;
	};

	it("选中的块（没 hover 也）会被画出来 —— 此前只有「已选 N 块」标题，正文里看不见", () => {
		const h = mkHost();
		const st = selState(h, [1, 4]);
		const marks = marksOf(st, h);
		expect(marks.length).toBe(2);
		expect(marks.every((m) => m.cls === "vc-bh-selected")).toBe(true);
		// 1–2 行是同一个段落块 → 一条 mark 覆盖两行（不是每行一条）
		expect(st.doc.sliceString(marks[0].from, marks[0].to)).toBe("正文一\n正文二");
	});

	it("当前块也在选中集里 → **只画当前块那一条**（两个类叠加会并排出现两根细线）", () => {
		const h = mkHost();
		const withHover = selState(h, [1, 4]);
		const st = hover(withHover, 1);
		const marks = marksOf(st, h);
		expect(marks.length).toBe(3); // 2 条 mark（一块两行合一条）+ 桌面的手柄 widget
		const cur = marks.filter((m) => m.cls.includes("vc-bh-active"));
		expect(cur.length).toBe(1);
		expect(cur[0].cls).toBe("vc-bh-active"); // 不叠加 vc-bh-selected
		expect(marks.some((m) => m.cls === "vc-bh-selected")).toBe(true); // 另一块照旧是"已选"
	});

	it("传空 / null → 清空（关掉多选后正文里不留标记）", () => {
		const h = mkHost();
		expect(marksOf(selState(h, null), h).length).toBe(0);
		expect(marksOf(selState(h, []), h).length).toBe(0);
	});

	it("去重 + 丢非法值（重复点同一块、越界行都不该变成多条 mark）", () => {
		const h = mkHost();
		const lines = marksOf(selState(h, [4, 4, -3, 1.5, 1]), h);
		expect(lines.length).toBe(2);
	});

	it("正文一改就清场：行号已漂移，画在错的行上比不画更危险", () => {
		const h = mkHost();
		const st = selState(h, [1, 4]).update({ changes: { from: 0, insert: "新" } }).state;
		expect(st.field(selectedLinesField)).toBeNull();
	});

	it("总开关关闭 → 选中块也不画（关掉块操作 = 等于没有这个扩展）", () => {
		const h = mkHost(false);
		expect(marksOf(selState(h, [1, 4]), h).length).toBe(0);
	});
});

describe("已选块行首的勾选框（2026-10-16 加：多选唯一的逐个取消入口）", () => {
	const selState = (h: Host, lines: number[] | null) =>
		EditorState.create({ doc: DOC, extensions: [blockHandleField(h), selectedLinesField] }).update(
			{ effects: setSelectedLines.of(lines) },
		).state;

	const countOf = (st: EditorState, h: Host): number => {
		let n = 0;
		handleDecorations(st, h).between(0, st.doc.length, () => {
			n++;
		});
		return n;
	};

	it("每个已选块各画一个勾选框（挂在块起点行，不是每行一个）", () => {
		const h = mkHost(true, false, true);
		const withBoxes = countOf(selState(h, [1, 4]), h);
		const withoutBoxes = countOf(selState(mkHost(), [1, 4]), mkHost());
		// 两块 = 2 条苔绿 mark + 2 个勾选框（没回调的宿主则只有 2 条 mark）
		expect(withBoxes).toBe(4);
		expect(withoutBoxes).toBe(2);
	});

	it("当前块不在选中集时不给它画框（框是「取消选中」控件，没选中就没得取消）", () => {
		const h = mkHost(true, false, true);
		const st = hover(selState(h, [4]), 1); // 选中 {4} + 当前块 1
		// 1 条琥珀 mark（当前块）+ 1 条苔绿 mark（已选块）+ 1 个勾选框（只在已选块 4 上）+ 1 个手柄 widget
		expect(countOf(st, h)).toBe(4);
	});
});

describe("装饰数量（报告 §4.3：单块路径每帧 ≤ 2）", () => {
	it("桌面：区间 mark + 手柄 widget = 2", () => {
		const h = mkHost();
		const st = hover(mkState(h), 1);
		expect(handleDecorations(st, h).size).toBe(2);
	});

	it("触摸带形态（移动端 / 桌面 gutter 备选）：只有区间高亮，不挂 widget", () => {
		const h = mkHost(true, true);
		const st = hover(mkState(h), 1);
		expect(handleDecorations(st, h).size).toBe(1);
	});

	it("桌面 gutter 形态同样不推文字（与移动端同一套渲染分支）", () => {
		const h = mkHost(true, true);
		const st = hover(mkState(h), 1);
		expect(st.field(blockHandleField(h))).not.toBeNull();
		expect(handleDecorations(st, h).size).toBe(1);
	});

	it("没 hover 时 0 个装饰", () => {
		const h = mkHost();
		expect(handleDecorations(mkState(h), h).size).toBe(0);
	});
});

describe("移动端触摸带（gutter）", () => {
	const idx = buildBlockIndex(DOC.split("\n"));

	it("只画视口内的块起点，不画每一行", () => {
		expect(visibleBandLines(idx, 0, 8)).toEqual([0, 1, 4, 5, 7]);
	});

	it("视口收窄时随之为子集（升序）", () => {
		expect(visibleBandLines(idx, 4, 5)).toEqual([4, 5]);
		expect(visibleBandLines(idx, 3, 3)).toEqual([]); // 空行没有带子
	});

	it("视口外不画", () => {
		expect(visibleBandLines(idx, 0, 0)).toEqual([0]);
		expect(visibleBandLines(idx, 100, 200)).toEqual([]);
	});
});

describe("移动端：行首内联手柄（2026-10-20）", () => {
	/** 触摸设备宿主：内联手柄 + 三档显示 */
	function mkTouchHost(mode: "all" | "current" | "off" = "all") {
		return {
			isEnabled: () => true,
			useBand: () => false,
			isTouch: () => true,
			mobileHandles: () => mode,
			onActivate: jest.fn(),
			onRange: jest.fn(),
		} satisfies BlockHandleHost;
	}

	const idx = buildBlockIndex(DOC.split("\n"));
	const lines = DOC.split("\n");
	const textOf = (n: number): string => lines[n] ?? "";

	it("触摸端不再走 field 路径挂手柄 widget（改由 inlineHandles 画，两处都画会重影）", () => {
		const h = mkTouchHost();
		const st = hover(mkState(h), 1);
		expect(handleDecorations(st, h).size).toBe(1); // 只留当前块 mark
	});

	it("all：视口内每个块起点一条，当前块单独标出", () => {
		const plans = planInlineHandles(idx, textOf, 0, 8, 1, "all");
		expect(plans.map((p) => p.line)).toEqual([0, 1, 4, 5, 7]);
		expect(plans.filter((p) => p.cur).map((p) => p.line)).toEqual([1]);
	});

	it("current：只规划当前块；没有当前块则一条都不画", () => {
		expect(planInlineHandles(idx, textOf, 0, 8, 4, "current").map((p) => p.line)).toEqual([4]);
		expect(planInlineHandles(idx, textOf, 0, 8, null, "current")).toEqual([]);
	});

	it("有全角空格缩进 → 借位（offset > 0）；没有 → 行首推右", () => {
		// 空行分隔才是四个独立块（连续几行会被并成同一段）
		const doc = [
			"\u3000\u3000缩进段落",
			"",
			"普通段落",
			"",
			"- 列表",
			"",
			"- \u3000\u3000缩进列表",
		].join("\n");
		const i2 = buildBlockIndex(doc.split("\n"));
		const l2 = doc.split("\n");
		const plans = planInlineHandles(i2, (n) => l2[n] ?? "", 0, 6, null, "all");
		expect(plans.map((p) => p.line)).toEqual([0, 2, 4, 6]);
		expect(plans.map((p) => p.offset)).toEqual([2, 0, 0, 4]);
	});

	it("视口外不规划（与 gutter 同一口径，成本 O(视口内块数)）", () => {
		expect(planInlineHandles(idx, textOf, 100, 200, null, "all")).toEqual([]);
	});
});

describe("抬手触发判定（2026-10-25：治「划过就误触」）", () => {
	it("没滑走、也没被长按吃掉 → 抬手才开条", () => {
		expect(shouldOpenOnRelease(false, false)).toBe(true);
	});

	it("手指滑动过（在滚动）→ 抬手也不开（这正是误触的主因）", () => {
		expect(shouldOpenOnRelease(true, false)).toBe(false);
	});

	it("长按已经触发连选区间 → 抬手不能再补开一次动作条", () => {
		expect(shouldOpenOnRelease(false, true)).toBe(false);
	});

	it("既滑走又长按 → 同样不开", () => {
		expect(shouldOpenOnRelease(true, true)).toBe(false);
	});
});

describe("轻点行为两档（2026-10-25：可选「淡档轻点只落光标」）", () => {
	it("默认档：不管淡档还是当前块，轻点都开动作条（行为不变）", () => {
		expect(tapActionOnRelease({ tapMode: "open", cur: false })).toBe("menu");
		expect(tapActionOnRelease({ tapMode: "open", cur: true })).toBe("menu");
	});

	it("落光标档：**淡档**轻点只落光标（把轻点还给正文）", () => {
		expect(tapActionOnRelease({ tapMode: "cursor", cur: false })).toBe("cursor");
	});

	it("落光标档下，当前块（实心）仍轻点即开条 —— 第二次点同一个手柄就是开条", () => {
		expect(tapActionOnRelease({ tapMode: "cursor", cur: true })).toBe("menu");
	});
});

describe("扩展组装", () => {
	it("blockHandleExtension 返回可注册的扩展数组（含 field）", () => {
		const h = mkHost();
		const ext = blockHandleExtension(h);
		expect(Array.isArray(ext)).toBe(true);
		expect(ext.length).toBeGreaterThanOrEqual(3); // field + decorations + 指针 + gutter
	});

	it("装到 EditorState 上不抛（node 环境无 DOM 也能建 state）", () => {
		const h = mkHost();
		const st = EditorState.create({ doc: DOC, extensions: blockHandleExtension(h) });
		expect(st.field(blockHandleField(h))).toBeNull();
	});
});
