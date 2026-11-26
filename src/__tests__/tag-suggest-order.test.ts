/**
 * 标签联想排序护栏（2026-10-31）。
 *
 * 背景：三件套（标签 / 文件夹 / 文件路径）里，标签是最后一个还没共用 `scoreOf` 的 ——
 * 原来只有 `includes` + `slice(0,60)`，候选是 metadataCache 的原始顺序（谁先扫到谁在前），
 * 既没有相关度分档，也拿不到「序号后接非数字优先」那条数字感知。
 * 共用后这里守住：相关度分档 + 数字感知 + 输入可带或不带 `#`。
 */
import { TagInputSuggest } from "../ui/tag-suggest";

/** shim：TagInputSuggest 只用到 metadataCache.getTags()。 */
function suggest(tags: string[]): TagInputSuggest {
	const app = {
		metadataCache: { getTags: () => Object.fromEntries(tags.map((t) => [t, 1])) },
	} as never;
	const inst = new TagInputSuggest(app as never, null as never, () => {});
	// shim 的 AbstractInputSuggest 不会像真实 Obsidian 那样在构造时赋值 this.app，测试里手动挂上
	(inst as unknown as { app: unknown }).app = app;
	return inst;
}

function tagsOf(tags: string[], query: string): string[] {
	return suggest(tags).getSuggestions(query);
}

describe("TagInputSuggest 排序", () => {
	it("输入 1：「#1城市…」排在「#10xx / #11xx」之前", () => {
		const out = tagsOf(["#10法律法规", "#11常识", "#1城市规划包括其它杂谈", "#2别处"], "1");
		expect(out[0]).toBe("#1城市规划包括其它杂谈");
		// 数字继续的那些排在后面，但仍匹配
		expect(out).toContain("#10法律法规");
		expect(out).not.toContain("#2别处");
	});

	it("输入不带 # 也能命中前缀档（打分前剥掉 #，否则只能命中「包含」档）", () => {
		const out = tagsOf(["#材料/城市", "#城市规划"], "城市");
		// 两者末段都以「城市」开头 → 同档 → 路径更短的在前
		expect(out[0]).toBe("#城市规划");
	});

	it("输入带 # 时整串精确命中排最前", () => {
		const out = tagsOf(["#城市", "#城市规划", "#其它"], "#城市");
		expect(out[0]).toBe("#城市");
	});

	it("空输入按原样返回前 60 条（不做排序抖动）", () => {
		const tags = Array.from({ length: 70 }, (_, i) => `#t${i}`);
		expect(tagsOf(tags, "").length).toBe(60);
	});

	it("无匹配返回空数组", () => {
		expect(tagsOf(["#A永久笔记"], "zzz")).toEqual([]);
	});
});
