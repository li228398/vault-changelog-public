/**
 * E-2a（2026-12-06）：diff.ts 从 O(n·m) 的 full-matrix DP 换成 Myers 之后的对拍测试。
 *
 * 目的不是「跑通」，而是证明**语义没变**：
 *  1. 与一份独立的朴素 LCS 参考实现比，增删行数必须逐例相等；
 *  2. 编辑脚本必须能真正还原两侧（把 eq/del 拼回去 = 旧文本，eq/add 拼回去 = 新文本）；
 *  3. 结构化 hunk 的 equal/change 拼接必须覆盖整篇，不能丢行；
 *  4. 超大改写（编辑距离超上限）走「整段替换」降级，结果依然合法。
 */
import { diffLines, diffLinesStructured, diffWords, type DiffHunk } from "../backends/diff";

/** 朴素 LCS 参考实现：只用来对拍，不追求速度。 */
function referenceLineChanges(
	oldText: string,
	newText: string,
): { addedLines: number; removedLines: number } {
	const split = (s: string) => (s === "" ? [] : s.replace(/\r\n/g, "\n").split("\n"));
	const a = split(oldText);
	const b = split(newText);
	const n = a.length;
	const m = b.length;
	const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}
	const lcs = dp[0][0];
	return { addedLines: m - lcs, removedLines: n - lcs };
}

/** 确定性伪随机，避免用 Math.random 导致偶发红灯。 */
function makeRng(seed: number): () => number {
	let s = seed;
	return () => {
		s = (s * 1103515245 + 12345) % 2147483648;
		return s / 2147483648;
	};
}

function makeLines(n: number, salt: string): string[] {
	const out: string[] = [];
	for (let i = 0; i < n; i++) out.push(`${salt}-第 ${i} 行`);
	return out;
}

describe("E-2a · Myers 行级 diff 与参考实现一致", () => {
	const cases: Array<{ name: string; oldText: string; newText: string }> = [
		{ name: "完全相同", oldText: "a\nb\nc", newText: "a\nb\nc" },
		{ name: "纯新增", oldText: "a\nb", newText: "a\nb\nc" },
		{ name: "纯删除", oldText: "a\nb\nc", newText: "a\nc" },
		{ name: "改一行", oldText: "a\nb\nc", newText: "a\nB\nc" },
		{ name: "开头插入", oldText: "b\nc", newText: "a\nb\nc" },
		{ name: "结尾插入", oldText: "a\nb", newText: "a\nb\nc" },
		{ name: "空 -> 有", oldText: "", newText: "a\nb" },
		{ name: "有 -> 空", oldText: "a\nb", newText: "" },
		{ name: "两边都空", oldText: "", newText: "" },
		{ name: "整篇重写", oldText: "a\nb\nc\nd", newText: "w\nx\ny\nz" },
		{ name: "重复行（歧义路径）", oldText: "x\nx\nx", newText: "x\nx" },
	];

	for (const c of cases) {
		it(`${c.name}：增删行数与参考实现一致`, () => {
			const got = diffLines(c.oldText, c.newText);
			const want = referenceLineChanges(c.oldText, c.newText);
			expect({ addedLines: got.addedLines, removedLines: got.removedLines }).toEqual(want);
		});
	}

	it("随机 200 例：增删行数与参考实现逐例一致", () => {
		const rnd = makeRng(20261206);
		for (let t = 0; t < 200; t++) {
			const baseLen = 1 + Math.floor(rnd() * 40);
			const base = makeLines(baseLen, "v1");
			const next = base.slice();
			// 随机做 1-6 次「改 / 删 / 插」
			const edits = 1 + Math.floor(rnd() * 6);
			for (let e = 0; e < edits; e++) {
				const op = Math.floor(rnd() * 3);
				const at = Math.floor(rnd() * Math.max(1, next.length));
				if (op === 0 && next.length > 0) next[at] = `${next[at]}（改）`;
				else if (op === 1 && next.length > 1) next.splice(at, 1);
				else next.splice(at, 0, `新增-${t}-${e}`);
			}
			const oldText = base.join("\n");
			const newText = next.join("\n");
			const got = diffLines(oldText, newText);
			const want = referenceLineChanges(oldText, newText);
			if (got.addedLines !== want.addedLines || got.removedLines !== want.removedLines) {
				throw new Error(
					`第 ${t} 例不一致：got +${got.addedLines}/-${got.removedLines} want +${want.addedLines}/-${want.removedLines}\nOLD:\n${oldText}\nNEW:\n${newText}`,
				);
			}
		}
	});
});

describe("E-2a · 编辑脚本能还原两侧文本", () => {
	it("统一 diff 文本里的 空格/减/加 行拼回去等于原文本", () => {
		const oldText = "line1\nline2\nline3";
		const newText = "line1\nline2 modified\nline3\nline4";
		const r = diffLines(oldText, newText);
		const oldBack: string[] = [];
		const newBack: string[] = [];
		for (const line of r.text.split("\n")) {
			const mark = line.slice(0, 1);
			const body = line.slice(2);
			if (mark === " ") {
				oldBack.push(body);
				newBack.push(body);
			} else if (mark === "-") oldBack.push(body);
			else if (mark === "+") newBack.push(body);
			else throw new Error(`意外的 diff 行：${line}`);
		}
		expect(oldBack.join("\n")).toBe(oldText);
		expect(newBack.join("\n")).toBe(newText);
	});
});

describe("E-2a · 结构化 hunk 不丢行", () => {
	function flatten(hunks: DiffHunk[], side: "old" | "new"): string[] {
		const out: string[] = [];
		for (const h of hunks) {
			const blob = side === "old" ? (h.old ?? "") : (h.new ?? "");
			if (blob === "") continue;
			out.push(...blob.split("\n"));
		}
		return out;
	}

	it("equal + change 拼回去覆盖整篇（12 组随机）", () => {
		const rnd = makeRng(777);
		for (let t = 0; t < 12; t++) {
			const base = makeLines(1 + Math.floor(rnd() * 30), "v1");
			const next = base.slice();
			const edits = 1 + Math.floor(rnd() * 4);
			for (let e = 0; e < edits; e++) {
				const at = Math.floor(rnd() * Math.max(1, next.length));
				if (rnd() < 0.4) next.splice(at, 0, `ins-${t}-${e}`);
				else if (next.length > 1 && rnd() < 0.6) next.splice(at, 1);
				else next[at] = `${next[at]}-mod`;
			}
			const oldText = base.join("\n");
			const newText = next.join("\n");
			const hunks = diffLinesStructured(oldText, newText);
			expect(flatten(hunks, "old")).toEqual(base);
			expect(flatten(hunks, "new")).toEqual(next);
		}
	});
});

describe("E-2a · 大文档与降级路径", () => {
	it("6000 行、改动 100 处：增删行数正确且不退化", () => {
		const base = makeLines(6000, "v1");
		const next = base.slice();
		for (let i = 0; i < 6000; i += 60) next[i] = `${next[i]}-changed`;
		const r = diffLines(base.join("\n"), next.join("\n"));
		expect(r.addedLines).toBe(100);
		expect(r.removedLines).toBe(100);
	});

	it("整篇重写（超出编辑距离上限）：降级为全删 + 全加，计数仍正确", () => {
		const base = makeLines(3000, "old");
		const next = makeLines(3000, "new");
		const r = diffLines(base.join("\n"), next.join("\n"));
		expect(r.addedLines).toBe(3000);
		expect(r.removedLines).toBe(3000);
		const hunks = diffLinesStructured(base.join("\n"), next.join("\n"));
		const changes = hunks.filter((h) => h.type === "change");
		expect(changes).toHaveLength(1);
		expect(changes[0].old!.split("\n")).toHaveLength(3000);
		expect(changes[0].new!.split("\n")).toHaveLength(3000);
	});

	it("diffWords 在重复 token 上仍能还原两侧", () => {
		const a = "alpha beta beta gamma";
		const b = "alpha beta gamma delta";
		const w = diffWords(a, b);
		const oldBack = w.filter((x) => x.type !== "add").map((x) => x.text).join("");
		const newBack = w.filter((x) => x.type !== "del").map((x) => x.text).join("");
		expect(oldBack).toBe(a);
		expect(newBack).toBe(b);
	});
});
