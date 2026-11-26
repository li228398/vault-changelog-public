/**
 * @jest-environment jsdom
 */

/**
 * 局部关系 P1 接线契约（2026-11-17）。
 * 纯函数测试证明算法对，这里证明「视图真的接了」：默认关同标签、开则渲染关键词节、
 * 每行带证据、来源开关生效、按钮动作式文案。
 */
import { TFile } from "obsidian";
import { polyfillDom } from "./_sim-dom";
import { TagTreeView } from "../views/tag-tree-view";

polyfillDom();

function mkFile(p: string): any {
	const f: any = {
		path: p,
		name: p.split("/").pop(),
		basename: (p.split("/").pop() ?? "").replace(/\.md$/, ""),
		extension: "md",
		stat: { mtime: 0, ctime: 0, size: 0 },
	};
	Object.setPrototypeOf(f, TFile.prototype);
	return f;
}
const hit = (p: string) => ({ path: p, basename: p.split("/").pop() ?? p, words: 100, net: 0 });

function mkView(settings: Record<string, unknown>, tags: Record<string, string[]>, changeSource?: any): any {
	const v = Object.create(TagTreeView.prototype) as any;
	const files: Record<string, any> = {};
	for (const p of Object.keys(tags)) files[p] = mkFile(p);
	v.app = {
		vault: { getAbstractFileByPath: (p: string) => files[p] ?? null },
		workspace: {
			getActiveFile: () => files["notes/current.md"] ?? null,
			openLinkText: jest.fn(),
		},
		metadataCache: { getFileCache: () => ({ frontmatter: {} }), resolvedLinks: {} },
	};
	v.plugin = { settings, changeSource };
	v.focusMode = true;
	v.pinnedPath = null;
	v.expandedFocus = new Set();
	v.collapsedFocus = new Set();
	v.expandedRel = new Set();
	v.fileTagsCache = new Map(Object.entries(tags));
	v.fullToNode = new Map();
	v.rootEl = document.createElement("div");
	return v;
}

const BASE_SETTINGS = {
	tagTreeRowSeparator: false,
	tagTreeOtherTags: "3",
	kmTagRoots: ["关键词"],
	showTagSiblings: false,
	relShowKeyword: true,
	relShowDomain: true,
	relShowLinks: false, // 关掉链接节，隔离关键词/同领域测试
	relShowCochange: false,
};

const TAGS = {
	"notes/current.md": ["关键词/联邦/州际贸易", "关键词/联邦/制宪会议"],
	"notes/two.md": ["关键词/联邦/州际贸易", "关键词/联邦/制宪会议"],
	"notes/one.md": ["关键词/联邦/制宪会议"],
	"notes/other-domain.md": ["关键词/经济/关税"],
};

describe("局部关系 P1 接线", () => {
	it("默认关同标签：渲染共享关键词节，不渲染旧的同标签节", () => {
		const v = mkView({ ...BASE_SETTINGS }, TAGS);
		const root = document.createElement("div");
		v.renderFocusBody(root, "");
		const sections = [...root.querySelectorAll(".vc-rel-neighbor .vc-tag-name")].map((e) => e.textContent);
		expect(sections).toContain("共享关键词");
		expect(root.querySelector(".vc-tag-focus-row")).toBeNull(); // 旧同标签节没渲染
	});

	it("共享关键词节按共享数排序，行内显示证据 chip（自己不入榜）", () => {
		const v = mkView({ ...BASE_SETTINGS }, TAGS);
		const root = document.createElement("div");
		v.renderFocusBody(root, "");
		const kw = [...root.querySelectorAll(".vc-rel-neighbor")].find(
			(s) => s.querySelector(".vc-tag-name")?.textContent === "共享关键词",
		) as HTMLElement;
		expect(kw).toBeTruthy();
		const names = [...kw.querySelectorAll(".vc-rel-name")].map((e) => e.textContent);
		expect(names).toEqual(["two", "one"]); // two 共享 2 个排第一
		expect(names).not.toContain("current");
		const chips = [...kw.querySelectorAll(".vc-rel-ev-chip")].map((e) => e.textContent);
		expect(chips).toContain("州际贸易");
		expect(chips).toContain("制宪会议");
	});

	it("同领域节只收领域相同但无共享关键词的笔记，带证据文案", () => {
		// 加一篇「联邦/制宪会议」：与 current 同领域(联邦)、无共享关键词(制宪会议 vs current 的两词)→ 落同领域
		const tagsWithDomain = { ...TAGS, "notes/same-domain.md": ["关键词/联邦/制宪会议X"] };
		const v = mkView({ ...BASE_SETTINGS }, tagsWithDomain);
		const root = document.createElement("div");
		v.renderFocusBody(root, "");
		const dom = [...root.querySelectorAll(".vc-rel-neighbor")].find(
			(s) => s.querySelector(".vc-tag-name")?.textContent === "同领域",
		) as HTMLElement;
		expect(dom).toBeTruthy();
		expect([...dom.querySelectorAll(".vc-rel-name")].map((e) => e.textContent)).toContain("same-domain");
		const evidenceTexts = [...dom.querySelectorAll(".vc-rel-evidence")].map((e) => e.textContent).join(" ");
		expect(evidenceTexts).toContain("同领域：联邦");
		// 经济领域的笔记不同领域 → 不入
		expect([...dom.querySelectorAll(".vc-rel-name")].map((e) => e.textContent)).not.toContain("other-domain");
	});
	it("relShowKeyword=false 时不渲染共享关键词节（来源开关生效）", () => {
		const v = mkView({ ...BASE_SETTINGS, relShowKeyword: false }, TAGS);
		const root = document.createElement("div");
		v.renderFocusBody(root, "");
		const sections = [...root.querySelectorAll(".vc-rel-neighbor .vc-tag-name")].map((e) => e.textContent);
		expect(sections).not.toContain("共享关键词");
	});

	it("打开 showTagSiblings=true 时恢复旧的同标签节（旧行为没坏）", () => {
		const v = mkView({ ...BASE_SETTINGS, showTagSiblings: true }, TAGS);
		// 补 fullToNode 供旧逻辑用
		v.fullToNode = new Map([["关键词/联邦", { full: "关键词/联邦", files: [hit("notes/current.md"), hit("notes/one.md")] }]]);
		const root = document.createElement("div");
		v.renderFocusBody(root, "");
		expect(root.querySelector(".vc-tag-focus-row")).toBeTruthy();
	});

	it("所有来源都空 → 显示引导说明条，不是一片空白", () => {
		// 关共变（否则会显示"快照后端"降级文案而非全空引导）
		const v = mkView({ ...BASE_SETTINGS, relShowCochange: false }, { "notes/current.md": ["待整理"] });
		const root = document.createElement("div");
		v.renderFocusBody(root, "");
		expect(root.querySelector(".vc-empty-state, .vc-tag-empty")?.textContent).toMatch(/还没有可用的关系数据/);
	});
});

describe("局部关系 P2 接线 — 共变四态降级", () => {
	const P2_SETTINGS = { ...BASE_SETTINGS, relShowCochange: true };

	it("快照后端（无 getCochangeIndex）→ 明确文案，不抛错不空白", async () => {
		const v = mkView({ ...P2_SETTINGS }, TAGS, { type: "snapshot" });
		const root = document.createElement("div");
		v.renderFocusBody(root, "");
		await Promise.resolve();
		await Promise.resolve();
		expect(root.querySelector(".vc-rel-co-slot")?.textContent).toContain("快照后端");
	});

	it("git 后端 + 共变数据 → 渲染同批变更节，只改自己的 slot", async () => {
		const idx = {
			commits: new Map([["h1", ["notes/current.md", "notes/a.md"]], ["h2", ["notes/current.md", "notes/a.md"]]]),
			pathToCommits: new Map([
				["notes/current.md", ["h1", "h2"]],
				["notes/a.md", ["h1", "h2"]],
			]),
			head: "H",
			since: "2025-11-17",
		};
		const getCochangeIndex = jest.fn().mockResolvedValue(idx);
		const v = mkView({ ...P2_SETTINGS }, TAGS, { getCochangeIndex });
		const root = document.createElement("div");
		v.renderFocusBody(root, "");
		await new Promise((r) => setTimeout(r, 0));
		const slot = root.querySelector(".vc-rel-co-slot") as HTMLElement;
		expect(getCochangeIndex).toHaveBeenCalled();
		expect(slot.querySelector(".vc-tag-name")?.textContent).toBe("同批变更");
		expect([...slot.querySelectorAll(".vc-rel-name")].map((e) => e.textContent)).toContain("a");
		expect(slot.textContent).toContain("一起改过 2 次");
	});

	it("git 后端 + 只改过 1 次 → 明确文案", async () => {
		const idx = {
			commits: new Map([["h1", ["notes/current.md", "notes/a.md"]]]),
			pathToCommits: new Map([["notes/current.md", ["h1"]], ["notes/a.md", ["h1"]]]),
			head: "H",
			since: "2025-11-17",
		};
		const v = mkView({ ...P2_SETTINGS }, TAGS, { getCochangeIndex: jest.fn().mockResolvedValue(idx) });
		const root = document.createElement("div");
		v.renderFocusBody(root, "");
		await new Promise((r) => setTimeout(r, 0));
		expect(root.querySelector(".vc-rel-co-slot")?.textContent).toContain("只改过 1 次");
	});

	it("取数抛错 → 显示失败 + 重试，不炸整卡", async () => {
		const v = mkView({ ...P2_SETTINGS }, TAGS, {
			getCochangeIndex: jest.fn().mockRejectedValue(new Error("git fail")),
		});
		const root = document.createElement("div");
		v.renderFocusBody(root, "");
		await new Promise((r) => setTimeout(r, 0));
		expect(root.querySelector(".vc-rel-co-slot")?.textContent).toContain("共变数据读取失败");
		expect(root.querySelector(".vc-rel-co-slot .vc-tag-lazy")?.textContent).toBe("重试");
		// 关键词节仍在（整卡没被冲掉）
		expect([...root.querySelectorAll(".vc-rel-neighbor .vc-tag-name")].map((e) => e.textContent)).toContain("共享关键词");
	});
});
