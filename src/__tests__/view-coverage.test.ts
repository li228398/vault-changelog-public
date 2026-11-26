/**
 * 视图覆盖守卫（机器审查第 3 轮新增，2026-10-25）
 * ------------------------------------------------------------
 * 目的：**每个视图文件都必须被至少一个测试引用**，否则测试失败。
 *
 * 为什么要这个守卫：本插件 20 个视图，很多是「写完就没人再碰」的侧栏小工具。
 * 手工验收能覆盖主力视图，但冷门视图往往连一次渲染都没跑过 —— 而 esbuild 不做类型检查之外的
 * 任何校验，视图里一个未定义变量要等用户点开才炸。
 *
 * 判定很宽容：测试里只要**出现这个名字**（import、字符串、注释都算）就算被引用；
 * 真正想抓的是「完全没被任何测试碰过」的文件。
 */
import * as fs from "fs";
import * as path from "path";

const VIEWS_DIR = path.join(__dirname, "..", "views");
const TESTS_DIR = __dirname;

function readAll(dir: string, filter: (n: string) => boolean): { name: string; text: string }[] {
	return fs
		.readdirSync(dir)
		.filter(filter)
		.map((name) => ({ name, text: fs.readFileSync(path.join(dir, name), "utf8") }));
}

const viewFiles = readAll(VIEWS_DIR, (n) => n.endsWith("-view.ts"));
const testFiles = readAll(TESTS_DIR, (n) => n.endsWith(".test.ts"));

/** 测试是否提到这个视图（import 路径、模块名、断言文案都算） */
function mentionedBy(viewStem: string, testText: string): boolean {
	return testText.includes(viewStem);
}

describe("视图覆盖：21 个视图都必须被至少一个测试引用", () => {
	it("视图文件数量与清单口径一致（当前 21 个）", () => {
		expect(viewFiles.length).toBe(21);
	});

	it("没有任何视图是「零测试引用」", () => {
		const uncovered: string[] = [];
		for (const v of viewFiles) {
			const stem = v.name.replace(/\.ts$/, "");
			const hit = testFiles.filter((t) => mentionedBy(stem, t.text));
			if (hit.length === 0) uncovered.push(v.name);
		}
		if (uncovered.length) console.log("\n【零测试引用的视图】\n" + uncovered.join("\n"));
		expect(uncovered).toEqual([]);
	});
});
