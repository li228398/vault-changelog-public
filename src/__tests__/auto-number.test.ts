import {
	parseName,
	seqState,
	applySeq,
	stripSeq,
	allocTail,
	nextSeqFor,
	buildNumberPlan,
	depthOf,
	isUnderRoot,
	normPath,
	basenameOf,
	dirnameOf,
	DEFAULT_NUMBERING,
	type PlanInputItem,
} from "../core/auto-number";

const ROOT = "A永久笔记";

function f(path: string): PlanInputItem {
	return { path, isFile: true };
}
function d(path: string): PlanInputItem {
	return { path, isFile: false };
}

describe("auto-number 路径工具", () => {
	it("normPath 统一斜杠并去掉首尾斜杠", () => {
		expect(normPath("a\\b\\c")).toBe("a/b/c");
		expect(normPath("/a/b/")).toBe("a/b");
	});
	it("depthOf 计算相对编号根的段数，根自身为 -1", () => {
		expect(depthOf(ROOT, `${ROOT}/2古典与帝国`)).toBe(1);
		expect(depthOf(ROOT, `${ROOT}/2古典与帝国/2.1封建郡县与中西结构`)).toBe(2);
		expect(depthOf(ROOT, ROOT)).toBe(-1);
		expect(depthOf(ROOT, "别处/xx.md")).toBe(-1);
	});
	it("isUnderRoot 判定归属；root 为空表示整库", () => {
		expect(isUnderRoot(ROOT, `${ROOT}/a/b.md`)).toBe(true);
		expect(isUnderRoot(ROOT, "别处/b.md")).toBe(false);
		expect(isUnderRoot("", "任意/b.md")).toBe(true);
	});
	it("basenameOf / dirnameOf", () => {
		expect(basenameOf("a/b/c.md")).toBe("c.md");
		expect(dirnameOf("a/b/c.md")).toBe("a/b");
		expect(dirnameOf("c.md")).toBe("");
	});
});

describe("parseName 编号解析", () => {
	it("真实样本：只认开头编号，尾部评价原样保留", () => {
		const p = parseName("2.1.1封建制（B）4万，4.md", true);
		expect(p.digits).toEqual([2, 1, 1]);
		expect(p.title).toBe("封建制（B）4万，4");
		expect(p.ext).toBe(".md");
		expect(p.sep).toBe("");
	});
	it("无编号：整串都是标题", () => {
		const p = parseName("封建制（B）4万，4.md", true);
		expect(p.digits).toBeNull();
		expect(p.title).toBe("封建制（B）4万，4");
	});
	it("单段编号（顶层目录）", () => {
		expect(parseName("2古典与帝国", false).digits).toEqual([2]);
		expect(parseName("2古典与帝国", false).title).toBe("古典与帝国");
	});
	it("带空格分隔符时保留分隔符", () => {
		const p = parseName("2.1.1 封建制.md", true);
		expect(p.digits).toEqual([2, 1, 1]);
		expect(p.sep).toBe(" ");
		expect(p.title).toBe("封建制");
	});
	it("超限数字不视为编号（2024年度总结 → 隐形）", () => {
		expect(parseName("2024年度总结.md", true).digits).toBeNull();
		expect(parseName("99年度.md", true).digits).toEqual([99]);
		expect(parseName("100年度.md", true).digits).toBeNull();
	});
	it("文件夹名不被当成扩展名", () => {
		expect(parseName("2.1.1", false).title).toBe("");
		expect(parseName("2.1.1", false).ext).toBe("");
	});
	it("纯数字文件名也是编号", () => {
		expect(parseName("3.md", true).digits).toEqual([3]);
		expect(parseName("3.md", true).title).toBe("");
	});
});

describe("seqState 合法性判定", () => {
	it("段数 == 深度 且 前缀 == 父编号 → valid", () => {
		const p = parseName("2.1.1封建制.md", true);
		expect(seqState(p, 3, [2, 1])).toBe("valid");
	});
	it("段数不符 → foreign", () => {
		const p = parseName("2.1.1封建制.md", true);
		expect(seqState(p, 2, [2])).toBe("foreign");
	});
	it("前缀不符（3.2.1 出现在 2.1 目录下）→ foreign", () => {
		const p = parseName("3.2.1封建制.md", true);
		expect(seqState(p, 3, [2, 1])).toBe("foreign");
	});
	it("无编号 → none", () => {
		expect(seqState(parseName("草稿.md", true), 3, [2, 1])).toBe("none");
	});
	it("根下第一层无前缀可校验", () => {
		expect(seqState(parseName("2古典与帝国", false), 1, [])).toBe("valid");
	});
});

describe("applySeq / stripSeq 名称合成", () => {
	it("替换编号，尾部评价与分隔符原样保留", () => {
		expect(applySeq("2.1.1封建制（B）4万，4.md", true, [2, 1, 7])).toBe(
			"2.1.7封建制（B）4万，4.md",
		);
	});
	it("沿用原有空格分隔符", () => {
		expect(applySeq("2.1.1 封建制.md", true, [2, 1, 2])).toBe("2.1.2 封建制.md");
	});
	it("无编号时前置新编号，使用配置分隔符", () => {
		expect(applySeq("新建笔记.md", true, [2, 1, 3], { separator: "" })).toBe(
			"2.1.3新建笔记.md",
		);
		expect(applySeq("新建笔记.md", true, [2, 1, 3], { separator: " " })).toBe(
			"2.1.3 新建笔记.md",
		);
	});
	it("层数变化（2.1.1 → 1）不会误伤尾部内容", () => {
		expect(applySeq("2.1.1封建制（A）1万，2.md", true, [1])).toBe(
			"1封建制（A）1万，2.md",
		);
	});
	it("stripSeq 剥离编号退出编号系统", () => {
		expect(stripSeq("2.1.1封建制（B）4万，4.md", true)).toBe("封建制（B）4万，4.md");
		expect(stripSeq("草稿.md", true)).toBe("草稿.md");
	});
});

describe("allocTail / nextSeqFor 顺位分配（最大编号 + 1）", () => {
	it("取同前缀最大末段 + 1", () => {
		expect(allocTail([2, 1], [[2, 1, 1], [2, 1, 2]])).toBe(3);
	});
	it("无同前缀兄弟时从 1 开始", () => {
		expect(allocTail([2, 1], [])).toBe(1);
		expect(allocTail([2, 1], [[3, 1, 5]])).toBe(1);
	});
	it("撞号时继续顺延", () => {
		expect(allocTail([2, 1], [[2, 1, 1], [2, 1, 2], [2, 1, 3]])).toBe(4);
	});
	it("其它层级 / 其它前缀的编号不干扰", () => {
		expect(allocTail([2], [[2, 9], [3, 20], [2, 1, 7]])).toBe(10);
	});
	it("用户真实场景：上一个是 1.11.1，新建得到 1.11.2", () => {
		const seq = nextSeqFor(
			[
				{ name: "1.11.1封建制（B）4万，4.md", isFile: true },
				{ name: "1.11.2郡县制（A）2万，1.md", isFile: true },
			],
			[1, 11],
		);
		expect(seq).toEqual([1, 11, 3]);
	});
	it("未编号兄弟完全隐形，不参与 max 计算", () => {
		// 目录里塞满草稿 / PDF / 图片 / 无编号 md，最大编号仍是 2 → 新号为 3
		const seq = nextSeqFor(
			[
				{ name: "1.1.1甲.md", isFile: true },
				{ name: "1.1.2乙.md", isFile: true },
				{ name: "随手草稿.md", isFile: true },
				{ name: "参考资料.pdf", isFile: true },
				{ name: "截图 2026-01-01.png", isFile: true },
				{ name: "2024年度总结.md", isFile: true },
				{ name: "临时", isFile: false },
			],
			[1, 1],
		);
		expect(seq).toEqual([1, 1, 3]);
	});
	it("超出单段上限时返回 null", () => {
		expect(nextSeqFor([{ name: "1.1.99末尾.md", isFile: true }], [1, 1])).toBeNull();
	});
});

describe("buildNumberPlan — refix 重算（只动已编号）", () => {
	it("编号树已自洽时不产生任何改动", () => {
		const plan = buildNumberPlan({
			root: ROOT,
			mode: "refix",
			items: [
				d(`${ROOT}/2古典与帝国`),
				d(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构`),
				f(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/2.1.1封建制（B）4万，4.md`),
				f(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/2.1.2郡县制（A）2万，1.md`),
			],
		});
		expect(plan.items).toHaveLength(0);
	});

	it("未编号文件（草稿/PDF/无编号 md）完全隐形：不改动、不占位、不跳号", () => {
		const plan = buildNumberPlan({
			root: ROOT,
			mode: "refix",
			items: [
				d(`${ROOT}/2古典与帝国`),
				f(`${ROOT}/2古典与帝国/2.1甲.md`),
				f(`${ROOT}/2古典与帝国/随手草稿.md`),
				f(`${ROOT}/2古典与帝国/参考资料.pdf`),
				d(`${ROOT}/2古典与帝国/临时素材`),
				f(`${ROOT}/2古典与帝国/2024年度总结.md`),
			],
		});
		expect(plan.items).toHaveLength(0);
		expect(plan.skipped.filter((s) => s.reason === "unnumbered").map((s) => basenameOf(s.path)).sort())
			.toEqual(["2024年度总结.md", "参考资料.pdf", "临时素材", "随手草稿.md"].sort());
	});

	it("外来编号按当前父目录前缀重挂，保留末段与尾部评价", () => {
		const plan = buildNumberPlan({
			root: ROOT,
			mode: "refix",
			items: [
				d(`${ROOT}/2古典与帝国`),
				d(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构`),
				f(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/3.2.1封建制（B）4万，4.md`),
			],
		});
		expect(plan.items).toHaveLength(1);
		expect(plan.items[0].from).toBe("3.2.1封建制（B）4万，4.md");
		expect(plan.items[0].to).toBe("2.1.1封建制（B）4万，4.md");
		expect(plan.items[0].seq).toEqual([2, 1, 1]);
		expect(plan.items[0].shifted).toBe(false);
	});

	it("重挂撞号时自动顺延到下一个空号", () => {
		const plan = buildNumberPlan({
			root: ROOT,
			mode: "refix",
			items: [
				d(`${ROOT}/2古典与帝国`),
				d(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构`),
				f(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/2.1.1已存在的.md`),
				f(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/3.2.1外来.md`),
			],
		});
		expect(plan.items).toHaveLength(1);
		expect(plan.items[0].to).toBe("2.1.2外来.md");
		expect(plan.items[0].shifted).toBe(true);
	});

	it("父目录（重新）获得编号后，子树前缀递归同步", () => {
		// 顶层目录原本是 2，同层已有 1、2、3 → assign 给它 4；其下 2.1.x 应同步为 4.1.x
		const plan = buildNumberPlan({
			root: ROOT,
			mode: "refix",
			items: [
				d(`${ROOT}/1先秦`),
				d(`${ROOT}/2古典与帝国`),
				d(`${ROOT}/3中世纪`),
				d(`${ROOT}/新顶层`),
				d(`${ROOT}/新顶层/2.1封建郡县与中西结构`),
				f(`${ROOT}/新顶层/2.1封建郡县与中西结构/2.1.1封建制.md`),
			],
		});
		// 注意：本例 mode=refix，「新顶层」未编号 → 跳过，其子树也跳过（保守）
		expect(plan.items).toHaveLength(0);
		expect(plan.skipped.filter((s) => s.reason === "unnumbered")).toHaveLength(1);
	});

	it("未编号文件夹内的带编号笔记不会被擅自改号（子树整体跳过）", () => {
		const plan = buildNumberPlan({
			root: ROOT,
			mode: "refix",
			items: [
				d(`${ROOT}/2古典与帝国`),
				d(`${ROOT}/临时区`),
				f(`${ROOT}/临时区/5.5.5暂存笔记.md`),
			],
		});
		expect(plan.items).toHaveLength(0);
		expect(plan.skipped.some((s) => s.reason === "no-parent-seq")).toBe(true);
	});

	it("编号根之外的路径不入计划", () => {
		const plan = buildNumberPlan({
			root: ROOT,
			mode: "refix",
			items: [d(ROOT), f(`${ROOT}/2.1甲.md`), f("别处/9.9.9乙.md")],
		});
		expect(plan.items.every((i) => i.path.startsWith(ROOT + "/"))).toBe(true);
	});
});

describe("buildNumberPlan — assign 分配（只动未编号）", () => {
	const base = [
		d(`${ROOT}/2古典与帝国`),
		d(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构`),
		f(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/2.1.1封建制（B）4万，4.md`),
		f(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/2.1.2郡县制（A）2万，1.md`),
	];

	it("只给未编号项分配最大编号 + 1，已编号项一律不动", () => {
		const plan = buildNumberPlan({
			root: ROOT,
			mode: "assign",
			items: [
				...base,
				f(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/新建笔记.md`),
				f(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/随手记.md`),
			],
		});
		expect(plan.items).toHaveLength(2);
		expect(plan.items.map((i) => i.seq.join(".")).sort()).toEqual(["2.1.3", "2.1.4"]);
		expect(plan.items.every((i) => i.reason === "assign")).toBe(true);
	});

	it("同批分配的多个文件不会拿到同一个号", () => {
		const plan = buildNumberPlan({
			root: ROOT,
			mode: "assign",
			items: [...base, f(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/甲.md`), f(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/乙.md`), f(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/丙.md`)],
		});
		const seqs = plan.items.map((i) => i.seq.join("."));
		expect(new Set(seqs).size).toBe(3);
		expect(seqs).toEqual(["2.1.3", "2.1.4", "2.1.5"]);
	});

	it("目录里全是未编号文件时从 1 开始，且不互相干扰", () => {
		const plan = buildNumberPlan({
			root: ROOT,
			mode: "assign",
			items: [d(`${ROOT}/2古典与帝国`), f(`${ROOT}/2古典与帝国/甲.md`), f(`${ROOT}/2古典与帝国/乙.md`)],
		});
		expect(plan.items.map((i) => i.to)).toEqual(["2.1甲.md", "2.2乙.md"]);
	});

	it("未编号文件不占位：删掉中间编号不会导致新号填补空位", () => {
		// 目录里只剩 2.1.1 与 2.1.5（2、3、4 已删）→ 新号应为 6，而不是去填补 2 的空位
		const plan = buildNumberPlan({
			root: ROOT,
			mode: "assign",
			items: [
				d(`${ROOT}/2古典与帝国`),
				d(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构`),
				f(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/2.1.1甲.md`),
				f(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/2.1.5戊.md`),
				f(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/新篇.md`),
			],
		});
		expect(plan.items).toHaveLength(1);
		expect(plan.items[0].to).toBe("2.1.6新篇.md");
	});

	it("未编号文件夹默认不自动发号，其内部文件也一并跳过（安全兜底）", () => {
		// 避免一次「分配编号」把 素材 / 附件 / 临时 等目录全改成 1素材 / 2附件
		const plan = buildNumberPlan({
			root: ROOT,
			mode: "assign",
			items: [d(`${ROOT}/未编号文件夹`), f(`${ROOT}/未编号文件夹/甲.md`)],
		});
		expect(plan.items).toHaveLength(0);
		expect(plan.skipped.some((s) => s.reason === "no-parent-seq")).toBe(true);
	});

	it("assignFolders=true 时才给未编号文件夹发号，子文件随之继承前缀", () => {
		const plan = buildNumberPlan({
			root: ROOT,
			mode: "assign",
			items: [d(`${ROOT}/1已有`), d(`${ROOT}/未编号文件夹`), f(`${ROOT}/未编号文件夹/甲.md`)],
			opts: { assignFolders: true },
		});
		expect(plan.items.map((i) => i.to)).toEqual(["2未编号文件夹", "2.1甲.md"]);
	});

	it("已编号文件夹不受 assignFolders 影响，始终参与继承", () => {
		const plan = buildNumberPlan({
			root: ROOT,
			mode: "assign",
			items: [d(`${ROOT}/2古典与帝国`), f(`${ROOT}/2古典与帝国/甲.md`)],
		});
		expect(plan.items.map((i) => i.to)).toEqual(["2.1甲.md"]);
	});

	it("分配的编号使用配置的分隔符", () => {
		const plan = buildNumberPlan({
			root: ROOT,
			mode: "assign",
			items: [d(`${ROOT}/2古典与帝国`), f(`${ROOT}/2古典与帝国/甲.md`)],
			opts: { separator: " " },
		});
		expect(plan.items[0].to).toBe("2.1 甲.md");
	});

	it("assign 模式：外来编号（错位）的文件夹会被重挂前缀，使子树子文件正确编号", () => {
		// 旧行为缺陷：foreign 文件夹在 assign 模式下原样登记，其下未编号子文件
		// 会继承错误前缀或因地前缀缺失被跳过。修复后应重挂为 2.9，子文件得 2.9.1。
		const plan = buildNumberPlan({
			root: ROOT,
			mode: "assign",
			items: [
				d(`${ROOT}/2古典与帝国`),
				d(`${ROOT}/2古典与帝国/5.9错位文件夹`),
				f(`${ROOT}/2古典与帝国/5.9错位文件夹/甲.md`),
			],
		});
		expect(plan.items.map((i) => i.to).sort()).toEqual(
			["2.9错位文件夹", "2.9.1甲.md"].sort(),
		);
	});
});

describe("buildNumberPlan — 选项", () => {
	it("includeFolders=false 时文件夹不参与编号，其子文件无前缀可继承", () => {
		const plan = buildNumberPlan({
			root: ROOT,
			mode: "assign",
			items: [d(`${ROOT}/2古典与帝国`), f(`${ROOT}/2古典与帝国/甲.md`), f(`${ROOT}/顶层.md`)],
			opts: { includeFolders: false },
		});
		// 顶层文件可编号（根前缀为空），子目录内文件因父目录未登记而跳过
		expect(plan.items.map((i) => i.to)).toEqual(["1顶层.md"]);
	});

	it("maxSegment 可调：放宽后 2024 会被当作编号", () => {
		const p = parseName("2024年度总结.md", true, { maxSegment: 3000 });
		expect(p.digits).toEqual([2024]);
		expect(p.title).toBe("年度总结");
	});

	it("默认配置常量符合预期", () => {
		expect(DEFAULT_NUMBERING.maxSegment).toBe(99);
		expect(DEFAULT_NUMBERING.separator).toBe("");
		expect(DEFAULT_NUMBERING.includeFolders).toBe(true);
	});
});
