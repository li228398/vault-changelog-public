import {
	planCascadeNumberingPure,
	cleanTitleForNumbering,
} from "../commands/auto-organize";
import { DEFAULT_NUMBERING_CONFIG } from "../core/auto-number";

type Child = { name: string; isFile: boolean };
const CFG = { ...DEFAULT_NUMBERING_CONFIG, separator: "." };

/** 由 dir→children 映射构造 getChildren 访问器。 */
function fakeTree(map: Record<string, Child[]>): (dir: string) => Child[] | null {
	return (dir: string) => map[dir] ?? null;
}

describe("cleanTitleForNumbering", () => {
	it("去掉开头的数字段前缀，保留其余", () => {
		expect(cleanTitleForNumbering("我的标题")).toBe("我的标题");
		expect(cleanTitleForNumbering("3 我的标题")).toBe("我的标题");
		expect(cleanTitleForNumbering("3.2.1 章节")).toBe("章节");
		expect(cleanTitleForNumbering("  2.5  带空格")).toBe("带空格");
		expect(cleanTitleForNumbering("纯文本")).toBe("纯文本");
	});

	it("去掉多重数字前缀（避免出现 2.1 3 我的标题）", () => {
		expect(cleanTitleForNumbering("2.1 3 我的标题")).toBe("我的标题");
		expect(cleanTitleForNumbering("2.3 我的标题")).toBe("我的标题");
		expect(cleanTitleForNumbering("3.2.1 章节")).toBe("章节");
	});
});

describe("planCascadeNumberingPure", () => {
	const ROOT = "R";

	it("根下未编号文件：分配 1.前缀", () => {
		const plan = planCascadeNumberingPure({
			root: ROOT,
			targetPath: "R/C.md",
			isFile: true,
			getChildren: fakeTree({ R: [{ name: "C.md", isFile: true }] }),
			config: CFG,
		});
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		expect(plan.steps).toHaveLength(1);
		expect(plan.steps[0].to).toBe("R/1.C.md");
	});

	it("嵌套未编号目录：沿父链级联补齐 1→1.1→1.1.1", () => {
		const plan = planCascadeNumberingPure({
			root: ROOT,
			targetPath: "R/A/B/C.md",
			isFile: true,
			getChildren: fakeTree({
				R: [{ name: "A", isFile: false }],
				"R/A": [{ name: "B", isFile: false }],
				"R/A/B": [{ name: "C.md", isFile: true }],
			}),
			config: CFG,
		});
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		expect(plan.steps.map((s) => s.to)).toEqual([
			"R/1.A",
			"R/1.A/1.1.B",
			"R/1.A/1.1.B/1.1.1.C.md",
		]);
	});

	it("目标已是最新编号：不产生任何步骤", () => {
		const plan = planCascadeNumberingPure({
			root: ROOT,
			targetPath: "R/1.A/1.1.B/1.1.1.C.md",
			isFile: true,
			getChildren: fakeTree({
				R: [{ name: "1.A", isFile: false }],
				"R/1.A": [{ name: "1.1.B", isFile: false }],
				"R/1.A/1.1.B": [{ name: "1.1.1.C.md", isFile: true }],
			}),
			config: CFG,
		});
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		expect(plan.steps).toHaveLength(0);
	});

	it("父链错位编号（foreign，段数与深度不符）：重挂为正确前缀", () => {
		const plan = planCascadeNumberingPure({
			root: ROOT,
			targetPath: "R/2.3-笔记/X.md",
			isFile: true,
			getChildren: fakeTree({
				R: [{ name: "2.3-笔记", isFile: false }],
				"R/2.3-笔记": [{ name: "X.md", isFile: true }],
			}),
			config: CFG,
		});
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		expect(plan.steps.map((s) => s.to)).toEqual(["R/3-笔记", "R/3-笔记/3.1.X.md"]);
	});

	it("同级不连续（1,3）：新号取最大值 +1 = 4", () => {
		const plan = planCascadeNumberingPure({
			root: ROOT,
			targetPath: "R/Z",
			isFile: false,
			getChildren: fakeTree({
				R: [
					{ name: "1.A", isFile: false },
					{ name: "3.A", isFile: false },
					{ name: "Z", isFile: false },
				],
			}),
			config: CFG,
		});
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		expect(plan.steps[0].to).toBe("R/4.Z");
	});

	it("同级全无编号：新号 = 1", () => {
		const plan = planCascadeNumberingPure({
			root: ROOT,
			targetPath: "R/Z",
			isFile: false,
			getChildren: fakeTree({
				R: [
					{ name: "A", isFile: false },
					{ name: "B", isFile: false },
					{ name: "Z", isFile: false },
				],
			}),
			config: CFG,
		});
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		expect(plan.steps[0].to).toBe("R/1.Z");
	});

	it("编号超出单段上限：返回错误", () => {
		const plan = planCascadeNumberingPure({
			root: ROOT,
			targetPath: "R/B.md",
			isFile: true,
			getChildren: fakeTree({
				R: [
					{ name: "1.A", isFile: false },
					{ name: "B.md", isFile: true },
				],
			}),
			config: { ...CFG, maxSegment: 1 },
		});
		expect(plan.ok).toBe(false);
	});

	it("目标是编号根本身：返回错误", () => {
		const plan = planCascadeNumberingPure({
			root: ROOT,
			targetPath: "R",
			isFile: false,
			getChildren: () => [],
			config: CFG,
		});
		expect(plan.ok).toBe(false);
	});

	it("功能2/3（fillUnnumbered=false）：未编号中间目录原样保留", () => {
		// 模拟用户示例：A永久笔记(未编号)/1 未编号的子文件夹，A 不应被强行加号
		const plan = planCascadeNumberingPure({
			root: ROOT,
			targetPath: "R/A/1.B",
			isFile: false,
			getChildren: fakeTree({
				R: [{ name: "A", isFile: false }],
				"R/A": [{ name: "1.B", isFile: false }],
			}),
			config: CFG,
			fillUnnumbered: false,
		});
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		expect(plan.steps).toHaveLength(0);
	});

	it("功能2/3（fillUnnumbered=false）：只修复 foreign 错位、不动有效编号父目录", () => {
		const plan = planCascadeNumberingPure({
			root: ROOT,
			targetPath: "R/1.A/2B",
			isFile: false,
			getChildren: fakeTree({
				R: [{ name: "1.A", isFile: false }],
				"R/1.A": [{ name: "2B", isFile: false }],
			}),
			config: CFG,
			fillUnnumbered: false,
		});
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		expect(plan.steps).toHaveLength(1);
		expect(plan.steps[0].reason).toBe("refix");
		expect(plan.steps[0].to).toBe("R/1.A/1.2.B");
		// 1.A 是有效编号，不应出现在步骤里
		expect(plan.steps.some((s) => s.from === "R/1.A")).toBe(false);
	});
});
