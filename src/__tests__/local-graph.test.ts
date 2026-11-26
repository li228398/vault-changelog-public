import { buildLocalGraph, buildInboundIndex } from "../core/local-graph";

describe("local-graph 局部关系树（出链/反链，2 跳，去重）", () => {
	const resolved: Record<string, Record<string, unknown>> = {
		"A.md": { "B.md": 1, "C.md": 1 }, // A → B, C
		"B.md": { "C.md": 1, "D.md": 1 }, // B → C, D
		"C.md": { "A.md": 1 }, // C → A（环）
		"E.md": { "A.md": 1 }, // E → A（A 的反链）
		"F.md": { "A.md": 1 }, // F → A（A 的反链）
	};

	it("出链 / 反链分成两组，depth=1；已被出链占用的不再进反链", () => {
		const g = buildLocalGraph(resolved, buildInboundIndex(resolved), "A.md");
		expect(g.outgoing.map((n) => n.path)).toEqual(["B.md", "C.md"]);
		expect(g.incoming.map((n) => n.path)).toEqual(["E.md", "F.md"]);
		expect(g.outgoing.every((n) => n.depth === 1 && n.via === "out")).toBe(true);
		expect(g.incoming.every((n) => n.depth === 1 && n.via === "in")).toBe(true);
	});

	it("2 跳展开 + 环不复现：重复到达只累加 altPaths，不重复成节点", () => {
		const g = buildLocalGraph(resolved, buildInboundIndex(resolved), "A.md");
		const B = g.outgoing.find((n) => n.path === "B.md")!;
		// B 的邻居 = 出链 C、D + 反链 A；C 已在顶层出现 → 不重复；A 是根 → 也不重复
		expect(B.children.map((c) => c.path)).toEqual(["D.md"]);
		expect(B.children[0].depth).toBe(2);
		expect(B.altPaths).toBe(1); // C→B 这条别的路径
		const C = g.outgoing.find((n) => n.path === "C.md")!;
		expect(C.children).toEqual([]); // C 的邻居 A、B 都已在树中
		expect(C.altPaths).toBe(1); // B→C
	});

	it("maxDepth=1 时不展开子层", () => {
		const g = buildLocalGraph(resolved, buildInboundIndex(resolved), "A.md", { maxDepth: 1 });
		expect(g.outgoing.find((n) => n.path === "B.md")!.children).toEqual([]);
	});

	it("perNodeLimit 截断顶层，并记录 truncated（供「还有 N 篇」）", () => {
		const many: Record<string, Record<string, unknown>> = {
			"R.md": { "1.md": 1, "2.md": 1, "3.md": 1, "4.md": 1 },
		};
		const g = buildLocalGraph(many, buildInboundIndex(many), "R.md", { perNodeLimit: 2 });
		expect(g.outgoing.map((n) => n.path)).toEqual(["1.md", "2.md"]);
		expect(g.outgoingTruncated).toBe(2);
		expect(g.incomingTruncated).toBe(0);
	});

	it("exists 过滤掉不存在的目标（视图里传「是存在的 md」）", () => {
		const g = buildLocalGraph(resolved, buildInboundIndex(resolved), "A.md", {
			exists: (p) => p !== "C.md",
		});
		expect(g.outgoing.map((n) => n.path)).toEqual(["B.md"]);
		expect(g.incoming.map((n) => n.path)).toEqual(["E.md", "F.md"]);
	});

	it("buildInboundIndex 反查入链正确", () => {
		const m = buildInboundIndex(resolved);
		expect(new Set(m.get("A.md"))).toEqual(new Set(["C.md", "E.md", "F.md"]));
		expect(m.get("B.md")).toEqual(["A.md"]);
	});
});
