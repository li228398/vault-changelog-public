/**
 * 命令面板命名护栏（2026-11-13）。
 *
 * 背景：106 条 addCommand 里曾有 17 条裸名（`main.ts` 16 条 + `register.ts` 1 条），
 * 命令面板里和别的插件混在一起分不清归属。统一加「更好的仓库：」前缀后，
 * 用这条测试挡住回退 —— 以后新增命令忘了前缀会直接红。
 *
 * 另含 VC-22 的结构契约：新建主 CTA 已收进「⋯」第一项，头部直给只剩今天 / 日历。
 */

import { readFileSync, readdirSync, statSync } from "fs";
import path from "path";

const SRC = path.resolve(__dirname, "..");
const PREFIX = "更好的仓库：";

function walk(dir: string, out: string[] = []): string[] {
	for (const e of readdirSync(dir)) {
		const p = path.join(dir, e);
		if (statSync(p).isDirectory()) walk(p, out);
		else if (e.endsWith(".ts") && !e.endsWith(".test.ts") && !e.endsWith(".d.ts")) out.push(p);
	}
	return out;
}

const read = (rel: string) => readFileSync(path.join(SRC, rel), "utf8").replace(/\r\n/g, "\n");

const COMMANDS: Array<{ file: string; name: string }> = (() => {
	const rows: Array<{ file: string; name: string }> = [];
	for (const abs of walk(SRC)) {
		const s = readFileSync(abs, "utf8");
		const re = /addCommand\s*\(/g;
		let m: RegExpExecArray | null;
		while ((m = re.exec(s))) {
			const seg = s.slice(m.index, m.index + 900);
			const nm = seg.match(/name:\s*["'`]([^"'`]+)["'`]/);
			if (nm) rows.push({ file: path.relative(SRC, abs), name: nm[1] });
		}
	}
	return rows;
})();

describe("命令面板命名", () => {
	it("扫到的命令数与历史基线一致（防止正则失效后假绿）", () => {
		expect(COMMANDS.length).toBeGreaterThanOrEqual(106);
	});

	it("每一条命令名都带「更好的仓库：」前缀", () => {
		const bare = COMMANDS.filter((c) => !c.name.startsWith(PREFIX));
		expect(bare).toEqual([]);
	});

	it("命令名不重复（命令面板里不会出现两个同名项）", () => {
		const names = COMMANDS.map((c) => c.name);
		const dup = names.filter((n, i) => names.indexOf(n) !== i);
		expect(dup).toEqual([]);
	});

	it("前缀只加一次，不会出现「更好的仓库：更好的仓库：」", () => {
		expect(COMMANDS.filter((c) => c.name.startsWith(PREFIX + PREFIX))).toEqual([]);
	});
});

describe("VC-22 · 新建入口收进「⋯」", () => {
	const view = read("views/outline-by-date-view.ts");

	it("头部不再把「新建」当直给主 CTA", () => {
		expect(view).not.toContain('label: "新建"');
		expect(view).not.toContain('dataset: { vcAdd: "1" }');
	});

	it("「新建条目…」在 ⋯ 里，且排在收录之前（第一项）", () => {
		const moreStart = view.indexOf("private headerMoreItems");
		const newIdx = view.indexOf('label: "新建条目…"');
		const captureIdx = view.indexOf("收录这天的标题…");
		expect(moreStart).toBeGreaterThan(-1);
		expect(newIdx).toBeGreaterThan(moreStart);
		expect(newIdx).toBeLessThan(captureIdx);
	});

	it("头部注释与 moreTitle 同步到新契约", () => {
		expect(view).toContain("[日期 · N 条 · M 字] [今天] [日历] [⋯]");
		expect(view).toContain("更多：新建条目、收录");
	});

	it("分组头的「＋」一步新建仍在（收进 ⋯ 的代价由它兜住）", () => {
		expect(view).toContain('plus.title = `在 ${file} 下新建条目');
	});
});
