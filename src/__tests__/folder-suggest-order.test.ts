/**
 * 文件夹联想排序护栏（2026-09-27）。
 *
 * 用户诉求：设置「编号根」时输入「1」，先弹出的却是「10 / 11 / 12」开头的文件夹，
 * 真正想选的「1城市规划包括其它杂谈」被排到后面，很难点。
 * 这里守住：末段前缀优先 + 「序号后接非数字」优先于「数字继续」。
 */
import { FolderInputSuggest } from "../ui/folder-suggest";
import { TFolder } from "obsidian";

/** shim 里的 TFolder 是空类，构造后手动挂 path 即可满足 `instanceof TFolder` 与排序读取。 */
function mkFolder(path: string): TFolder {
	const f = new TFolder();
	(f as unknown as { path: string }).path = path;
	return f;
}

function suggest(paths: string[]): FolderInputSuggest {
	const app = { vault: { getAllLoadedFiles: () => paths.map(mkFolder) } } as never;
	// getSuggestions 是纯计算，不触碰 DOM，故 inputEl 传 null 即可（无需 jsdom 环境）
	const inst = new FolderInputSuggest(app as never, null as never, () => {});
	// shim 的 AbstractInputSuggest 不会像真实 Obsidian 那样在构造时赋值 this.app，测试里手动挂上
	(inst as unknown as { app: unknown }).app = app;
	return inst;
}

function pathsOf(paths: string[], query: string): string[] {
	return suggest(paths)
		.getSuggestions(query)
		.map((f) => (f as unknown as { path: string }).path);
}

describe("FolderInputSuggest 排序", () => {
	it("输入 1：「1城市…」排在「10xx / 11xx」之前", () => {
		const out = pathsOf(["10法律法规", "11常识", "12其它", "1城市规划包括其它杂谈", "2别处"], "1");
		expect(out[0]).toBe("1城市规划包括其它杂谈");
		// 数字继续的那些排在后面，但仍匹配
		expect(out).toContain("10法律法规");
		expect(out).not.toContain("2别处");
	});

	it("整路径精确命中排最前", () => {
		const out = pathsOf(["1城市规划包括其它杂谈", "1城市规划包括其它杂谈/1.1郑州市"], "1城市规划包括其它杂谈");
		expect(out[0]).toBe("1城市规划包括其它杂谈");
	});

	it("末段前缀命中优先于路径中段包含", () => {
		const out = pathsOf(["材料/收件箱", "收件箱归档"], "收件箱");
		// 两者末段都以「收件箱」开头；短的优先 → 路径更短的「收件箱归档」在前
		expect(out[0]).toBe("收件箱归档");
	});

	it("取最后一个逗号片段匹配（兼容逗号拼接的输入框）", () => {
		const out = pathsOf(["A永久笔记", "收件箱"], "A永久笔记, 收");
		expect(out).toEqual(["收件箱"]);
	});

	it("无匹配返回空数组", () => {
		expect(pathsOf(["A永久笔记"], "zzz")).toEqual([]);
	});
});
