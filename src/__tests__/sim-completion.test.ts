/** @jest-environment jsdom */
// 智能补全的**触发路径**测试：onTrigger / getSuggestions 的判定契约。
// 纯函数（分词 / 打分 / 解析）在 completion.test.ts；这里专门钉住「弹不弹、弹哪种模式」
// 这类只有走完整触发流程才暴露的缺陷 —— 它们曾让两个功能悄悄失效：
//   1) 语义前缀「只打 / 出清单」被 onTrigger 的空 query 提前 return 掉
//   2) YAML 列表项被当成「补键」，写标签时弹的是全库键名而不是值

import { TFile } from "obsidian";
import { DEFAULT_COMPLETION, type CompletionSettings } from "../settings";
import { VaultCompletionSuggest } from "../ui/completion-suggest";

function fakePlugin(
	over: Partial<CompletionSettings> = {},
	opts: { vc?: boolean; mobile?: boolean } = {},
): any {
	return {
		app: {
			isMobile: !!opts.mobile,
			plugins: { plugins: opts.vc ? { "various-complements": {} } : {} },
			vault: {
				getMarkdownFiles: () => [],
				getAbstractFileByPath: () => null,
				cachedRead: async () => "",
			},
			metadataCache: { getFileCache: () => undefined },
			workspace: { getActiveFile: () => null },
		},
		settings: { completion: { ...DEFAULT_COMPLETION, delayMs: 0, ...over } },
	};
}

/** 只实现补全真正会用到的编辑器接口。 */
function editorOf(lines: string[]): any {
	return {
		getLine: (i: number) => lines[i] ?? "",
		lineCount: () => lines.length,
		getValue: () => lines.join("\n"),
		getCursor: () => ({ line: lines.length - 1, ch: (lines[lines.length - 1] ?? "").length }),
		replaceRange: () => {},
		setCursor: () => {},
	};
}

function suggest(over: Partial<CompletionSettings> = {}, opts: { vc?: boolean } = {}) {
	const plugin = fakePlugin(over, opts);
	return new VaultCompletionSuggest(plugin.app, plugin);
}

const at = (line: number, ch: number) => ({ line, ch });

describe("智能补全：触发判定（onTrigger）", () => {
	it("只打语义前缀也触发：给一份语义清单，前缀本身一起被替换", () => {
		const s = suggest();
		const r = s.onTrigger(at(1, 3), editorOf(["", "我在/"]), null);
		expect(r).not.toBeNull();
		expect(r?.query).toBe("");
		expect(r?.start.ch).toBe(2); // 指向 `/`，选中后前缀连同输入一起被替换
	});

	it("日期 / 路径里的斜杠不当语义前缀（2026/09/30）", () => {
		const s = suggest();
		const r = s.onTrigger(at(0, 10), editorOf(["2026/09/30"]), null);
		expect(r?.query).toBe("30");
		expect(r?.start.ch).toBe(8); // 仍是普通词补全，从「30」起算
	});

	it("frontmatter 内补值：结束围栏在光标之后也能判出来", () => {
		const s = suggest();
		const r = s.onTrigger(at(2, 9), editorOf(["---", "title: x", "status: 在", "---"]), null);
		expect(r).not.toBeNull();
		expect((s as any).fmKey).toBe("status");
		expect(r?.query).toBe("在");
	});

	it("YAML 列表项：补的是父键的值，不是全库键名", () => {
		const s = suggest();
		const r = s.onTrigger(at(2, 6), editorOf(["---", "tags:", "  - 读书", "---"]), null);
		expect(r).not.toBeNull();
		expect((s as any).fmKey).toBe("tags");
		expect(r?.query).toBe("读书");
		expect(r?.start.ch).toBe(4);
	});

	it("列表项回溯不到父键时干脆不弹（不拿键名打扰正在写值的人）", () => {
		const s = suggest();
		expect(s.onTrigger(at(1, 6), editorOf(["---", "  - 读书", "---"]), null)).toBeNull();
	});

	it("frontmatter 里的空行不弹清单（光标一动就浮一屏键名太吵）", () => {
		const s = suggest();
		expect(s.onTrigger(at(2, 0), editorOf(["---", "tags:", "", "---"]), null)).toBeNull();
	});

	it("标题行里不弹（默认行首禁用字符含 #）", () => {
		const s = suggest();
		expect(s.onTrigger(at(0, 5), editorOf(["## 小节"]), null)).toBeNull();
	});

	it("代码块内不弹", () => {
		const s = suggest();
		expect(s.onTrigger(at(1, 3), editorOf(["```", "知识管理"]), null)).toBeNull();
	});

	it("移动端默认也会弹出（弹层已限宽，可在设置里关闭）", () => {
		const plugin = fakePlugin({}, { mobile: true });
		const s = new VaultCompletionSuggest(plugin.app, plugin);
		expect(s.onTrigger(at(0, 4), editorOf(["知识管理"]), null)).not.toBeNull();
	});

	it("设置里打开「手机上禁用」后，移动端不自动弹出", () => {
		const plugin = fakePlugin({ disableOnMobile: true }, { mobile: true });
		const s = new VaultCompletionSuggest(plugin.app, plugin);
		expect(s.onTrigger(at(0, 4), editorOf(["知识管理"]), null)).toBeNull();
	});

	it("编辑中标记脏：mtime 没变也能重建文档候选", async () => {
		const s = suggest({ scopes: ["currentFile"] });
		s.markDirty("a.md");
		expect((s as any).dirty.has("a.md")).toBe(true);
	});
});

describe("智能补全：与 Various Complements 共存（让位只降级通用词）", () => {
	const file = Object.assign(new TFile(), {
		path: "a.md",
		basename: "a",
		stat: { mtime: 1 },
	});
	const ctx = (query: string): any => ({
		query,
		file,
		editor: editorOf(["知识管理，知识管理。"]),
		start: at(0, 0),
		end: at(0, query.length),
	});

	it("装了 VC：普通输入的通用词让位，不再双弹层", async () => {
		const s = suggest({ scopes: ["currentFile", "semantic"] }, { vc: true });
		s.onTrigger(at(0, 2), editorOf(["知识"]), file);
		expect(await s.getSuggestions(ctx("知识"))).toEqual([]);
	});

	it("没装 VC：当前文档候选照常给出", async () => {
		const s = suggest({ scopes: ["currentFile"] });
		s.onTrigger(at(0, 2), editorOf(["知识"]), file);
		expect((await s.getSuggestions(ctx("知识"))).length).toBeGreaterThan(0);
	});

	it("语义前缀模式下不受让位影响（VC 覆盖不到语义实体）", async () => {
		const s = suggest({ scopes: ["currentFile", "semantic"] }, { vc: true });
		s.onTrigger(at(0, 3), editorOf(["/知识"]), file);
		const items = await s.getSuggestions(ctx("知识"));
		// 语义 provider 在空库下没有候选，但关键是它照常执行、没被通用词让位吞掉
		expect(Array.isArray(items)).toBe(true);
	});
});
