// 设置页两级分区护栏（2026-11-17，2.0 批 2）。
//
// 为什么需要这条：17 个分区收成 7 组以后，**漏归组 = 用户再也进不去那个分区**
// （没有 tab、没有入口，搜索是唯一退路）。这类事故不会报错、不会崩，只会静默消失，
// 所以必须用「覆盖集合相等」而不是「数量大致对」来锁。
import * as fs from "fs";
import * as path from "path";

const ROOT = path.join(__dirname, "..");
const read = (rel: string): string =>
	fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

const settings = read("settings.ts");
const css = read("styles.css");

/** 17 个分区（tabs 数组里带 render 的那些）。 */
const tabKeys = [...settings.matchAll(/\{ key: "([a-z-]+)", label: "[^"]*", render:/g)].map(
	(m) => m[1],
);

/** GROUPS 里每组声明的子页。 */
const groupBlock = (() => {
	const start = settings.indexOf("const GROUPS");
	return settings.slice(start, settings.indexOf("\n\t];", start));
})();
const groupTabs = [...groupBlock.matchAll(/tabs: \[([^\]]*)\]/g)].flatMap((m) =>
	[...m[1].matchAll(/"([a-z-]+)"/g)].map((x) => x[1]),
);
const groupCount = (groupBlock.match(/tabs: \[/g) || []).length;

describe("设置页 7 组两级分区", () => {
	it("分区总数 = 17，组数 = 7", () => {
		expect(tabKeys.length).toBe(17);
		expect(groupCount).toBe(7);
	});

	it("每个分区都恰好归属一个组（无遗漏、无重复、无幽灵 key）", () => {
		expect([...groupTabs].sort()).toEqual([...tabKeys].sort());
		expect(new Set(groupTabs).size).toBe(groupTabs.length);
	});

	it("组内分区数 1–4：超过 4 个说明该拆组，只有 1 个说明不该单独成组", () => {
		const sizes = [...groupBlock.matchAll(/tabs: \[([^\]]*)\]/g)].map(
			(m) => [...m[1].matchAll(/"([a-z-]+)"/g)].length,
		);
		for (const n of sizes) {
			expect(n).toBeGreaterThanOrEqual(1);
			expect(n).toBeLessThanOrEqual(4);
		}
	});

	it("外部入口用的分区 key 仍在（openSettingsTab 兼容）", () => {
		for (const key of ["bookshelf", "linter", "blockops", "incomplete"]) {
			expect(tabKeys).toContain(key);
		}
	});

	it("二级条样式存在，且可整条隐藏", () => {
		expect(css).toContain(".vc-set-subtabs");
		expect(css).toContain(".vc-set-subtab.is-active");
		expect(css).toContain(".vc-set-subtabs.is-hidden");
	});
});
