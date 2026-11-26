import {
	snapPct,
	buildReadingMark,
	readingLineFromMarks,
	insertReadingMarkAt,
	planReadingMarkEdit,
	findReadingMark,
	styleOfMarkLine,
	type MarkChange,
} from "../commands/mark-progress";

describe("snapPct", () => {
	it("rounds to nearest 10, clamped 0..100", () => {
		expect(snapPct(23)).toBe(20);
		expect(snapPct(27)).toBe(30);
		expect(snapPct(95)).toBe(100);
		expect(snapPct(-5)).toBe(0);
		expect(snapPct(250)).toBe(100);
		expect(snapPct(50)).toBe(50);
	});
});

describe("buildReadingMark (cursor-based, 2026-09-05 修正)", () => {
	it("computes pct from cursor line, not physical marker position", () => {
		// 光标在第 29 行（0-based）→ 1-based 第 30 行，共 100 行 → 30%
		const r = buildReadingMark(29, 100);
		expect(r.readingLine1).toBe(30);
		expect(r.pct).toBe(30);
		expect(r.mark).toBe("> [!note] 📖 阅读到：30（30%）");
	});

	it("first run is NOT 100% when cursor is at top", () => {
		const r = buildReadingMark(0, 100); // 光标第 1 行
		expect(r.readingLine1).toBe(1);
		expect(r.pct).toBe(0);
		expect(r.mark).toBe("> [!note] 📖 阅读到：1（0%）");
	});

	it("handles small docs (cursor at last line → 100%)", () => {
		const r = buildReadingMark(4, 5);
		expect(r.pct).toBe(100);
		expect(r.mark).toBe("> [!note] 📖 阅读到：5（100%）");
	});
});

describe("insertReadingMarkAt (插入到光标行，不追加到文末)", () => {
	it("插入到光标行而非文末", () => {
		const lines = ["第1行", "第2行", "第3行", "第4行"];
		const mark = "> [!note] 📖 阅读到：3（60%）";
		const { lines: out, markerLine } = insertReadingMarkAt(lines, mark, 2);
		expect(markerLine).toBe(2);
		expect(out[2]).toBe(mark);
		expect(out[3]).toBe("第3行");
		expect(out[out.length - 1]).not.toBe(mark);
	});
	it("移除旧标记后仍在光标行插入（补偿上方偏移，兼容旧列表项格式）", () => {
		const lines = ["a", "- 📖 阅读到：1（10%）", "b", "c"];
		const mark = "> [!note] 📖 阅读到：4（100%）";
		const { lines: out, markerLine } = insertReadingMarkAt(lines, mark, 3);
		// 旧列表标记在第 1 行（光标上方 1 个）→ 过滤后插入位 = 3 - 1 = 2
		expect(markerLine).toBe(2);
		expect(out.filter((l) => l.includes("阅读到")).length).toBe(1); // 旧格式标记被识别并移除
		expect(out[2]).toBe(mark);
	});
	it("光标在末行也能正确插入", () => {
		const lines = ["a", "b"];
		const mark = "> [!note] 📖 阅读到：2（100%）";
		const { lines: out, markerLine } = insertReadingMarkAt(lines, mark, 1);
		expect(markerLine).toBe(1);
		expect(out[1]).toBe(mark);
		expect(out[2]).toBe("b");
	});
});

describe("readingLineFromMarks", () => {
	it("returns the recorded reading line (1-based→0-based), ignoring physical position", () => {
		// 旧列表项格式的标记仍能被识别（向后兼容）
		const text = "前文\n- 📖 阅读到：10（30%）\n后文";
		expect(readingLineFromMarks(text)).toBe(9);
	});

	it("returns -1 when no mark", () => {
		expect(readingLineFromMarks("no marks here")).toBe(-1);
	});

	it("takes the farthest recorded line", () => {
		const text = "- 📖 阅读到：5（10%）\n- 📖 阅读到：20（50%）";
		expect(readingLineFromMarks(text)).toBe(19);
	});

	it("recognizes callout-form marks", () => {
		const text = "前文\n> [!note] 📖 阅读到：12（40%）\n后文";
		expect(readingLineFromMarks(text)).toBe(11);
	});
});

/** 把 changes 应用到原文上（同时应用，坐标都基于原文）。 */
function applyChanges(doc: string, changes: MarkChange[]): string {
	let out = doc;
	for (const c of [...changes].sort((a, b) => b.from - a.from)) {
		out = out.slice(0, c.from) + c.insert + out.slice(c.to);
	}
	return out;
}

describe("planReadingMarkEdit（一次 CM6 事务，替代 setValue）2026-11-01", () => {
	const mark = "> [!note] 📖 阅读到：2（40%）";

	it("与 insertReadingMarkAt 等价：无旧标记", () => {
		const doc = ["第1行", "第2行", "第3行"].join("\n");
		const plan = planReadingMarkEdit(doc, mark, 1);
		expect(applyChanges(doc, plan.changes)).toBe(
			insertReadingMarkAt(doc.split("\n"), mark, 1).lines.join("\n"),
		);
		expect(plan.markerLine).toBe(1);
	});

	it("与 insertReadingMarkAt 等价：光标上方有旧标记（行号要补偿）", () => {
		const doc = ["a", "- 📖 阅读到：1（10%）", "b", "c"].join("\n");
		const plan = planReadingMarkEdit(doc, mark, 3);
		expect(applyChanges(doc, plan.changes)).toBe(
			insertReadingMarkAt(doc.split("\n"), mark, 3).lines.join("\n"),
		);
		expect(plan.markerLine).toBe(2);
	});

	it("与 insertReadingMarkAt 等价：光标在末行（无行尾换行）", () => {
		const doc = ["a", "b"].join("\n");
		const plan = planReadingMarkEdit(doc, mark, 1);
		expect(applyChanges(doc, plan.changes)).toBe(
			insertReadingMarkAt(doc.split("\n"), mark, 1).lines.join("\n"),
		);
	});

	it("与 insertReadingMarkAt 等价：光标行本身就是旧标记（就地替换，不留第二条）", () => {
		const doc = ["a", "- 📖 阅读到：1（10%）", "c"].join("\n");
		const plan = planReadingMarkEdit(doc, mark, 1);
		const text = applyChanges(doc, plan.changes);
		expect(text).toBe(insertReadingMarkAt(doc.split("\n"), mark, 1).lines.join("\n"));
		expect(text.split("\n").filter((l) => l.includes("阅读到")).length).toBe(1);
		expect(plan.markerLine).toBe(1);
	});

	it("旧标记在末行且无换行时，删整行不留空行", () => {
		const doc = ["a", "- 📖 阅读到：9（90%）"].join("\n");
		const plan = planReadingMarkEdit(doc, mark, 0);
		expect(applyChanges(doc, plan.changes)).toBe(
			insertReadingMarkAt(doc.split("\n"), mark, 0).lines.join("\n"),
		);
	});

	it("changes 升序且互不重叠（CM6 会拒绝重叠改动）", () => {
		const doc = ["- 📖 阅读到：3（30%）", "a", "- 📖 阅读到：5（50%）", "b", "c"].join("\n");
		const { changes } = planReadingMarkEdit(doc, mark, 4);
		for (let i = 1; i < changes.length; i++) {
			expect(changes[i].from).toBeGreaterThanOrEqual(changes[i - 1].to);
		}
	});
});

describe("findReadingMark：物理行 vs 记录行（2026-11-01）", () => {
	it("物理行 = 标记此刻在第几行；记录行 = 写它时读到第几行", () => {
		// 标记被编辑挪到了第 3 行（0-based 2），但它记的是「第 10 行」
		const text = ["a", "b", "- 📖 阅读到：10（30%）", "c"].join("\n");
		const info = findReadingMark(text);
		expect(info?.line).toBe(2);
		expect(info?.recordedLine1).toBe(10);
		expect(info?.pct).toBe(30);
	});

	it("多条标记取记录行最大的那条", () => {
		const text = ["- 📖 阅读到：5（10%）", "> [!note] 📖 阅读到：20（60%）"].join("\n");
		const info = findReadingMark(text);
		expect(info?.recordedLine1).toBe(20);
		expect(info?.line).toBe(1);
	});

	it("没有标记返回 null", () => {
		expect(findReadingMark("只有正文")).toBeNull();
	});

	it("老格式没写百分比 → pct = -1（校准时要能识别「没有可比的旧值」）", () => {
		const info = findReadingMark("- 📖 阅读到：7");
		expect(info?.pct).toBe(-1);
	});
});

describe("styleOfMarkLine（改写标记时要保形）", () => {
	it("识别三种形态与默认值", () => {
		expect(styleOfMarkLine("## 📖 阅读到：3（30%）")).toBe("heading");
		expect(styleOfMarkLine("> [!note] 📖 阅读到：3（30%）")).toBe("callout");
		expect(styleOfMarkLine("- 📖 阅读到：3（30%）")).toBe("list");
		expect(styleOfMarkLine("奇怪的行")).toBe("callout");
	});
});

describe("buildReadingMark 样式可选项（2026-09-11）", () => {
	it("list 形态", () => {
		expect(buildReadingMark(29, 100, "list").mark).toBe("- 📖 阅读到：30（30%）");
	});
	it("heading 形态（进大纲可点击跳转）", () => {
		expect(buildReadingMark(29, 100, "heading").mark).toBe("## 📖 阅读到：30（30%）");
	});
	it("默认 callout", () => {
		expect(buildReadingMark(29, 100).mark).toBe("> [!note] 📖 阅读到：30（30%）");
	});
});
