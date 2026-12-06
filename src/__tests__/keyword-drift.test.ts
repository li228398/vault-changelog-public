import * as fs from "fs";
import * as path from "path";
import { buildKeywordDrift } from "../core/keyword-drift";

const componentsSrc = fs.readFileSync(path.join(__dirname, "..", "ui", "components.ts"), "utf8");
const dashSrc = fs.readFileSync(path.join(__dirname, "..", "views", "changelog-dashboard-view.ts"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "..", "..", "styles.css"), "utf8");

const TAGS: Record<string, string[]> = {
	"a.md": ["关键词/领域甲/概念一"],
	"b.md": ["关键词/领域甲/概念一", "关键词/领域乙/概念二"],
	"c.md": ["关键词/领域乙/概念二"],
	"d.md": [], // 无关键词文档：不进分母
	"gone.md": ["关键词/领域丙/概念三"],
};

const input = (paths: string[], prevPaths: string[]) => ({
	paths,
	prevPaths,
	tagOf: (p: string) => TAGS[p] ?? [],
});

describe("VC-R3 关键词漂移（领域 / 关键词维度）", () => {
	it("只认关键词标签第 2 段，无关键词文档不进分母", () => {
		const r = buildKeywordDrift(input(["a.md", "b.md", "d.md"], ["c.md", "d.md"]));
		expect(r).not.toBeNull();
		expect(r!.keywordCount).toBe(2); // 概念一 + 概念二（d.md 无标签不计）
	});

	it("上升/回落按百分点差计算，|pp|<=1 不报", () => {
		// 本月概念一 2/2=100%、概念二 1/2=50%；上月概念一 0/1=0%、概念二 1/1=100%
		const r = buildKeywordDrift(input(["a.md", "b.md"], ["c.md"]));
		expect(r!.up).toEqual({ key: "概念一", pp: 100 });
		expect(r!.down).toEqual({ key: "概念二", pp: -50 });
	});

	it("上月无数据 / 双方都无关键词 → null，UI 显示 — 不伪造", () => {
		expect(buildKeywordDrift(input(["a.md"], []))).toBeNull();
		expect(buildKeywordDrift(input(["d.md"], ["d.md"]))).toBeNull();
	});

	it("tagOf 抛错（文件已删/缓存未就绪）跳过，不让中枢崩", () => {
		const r = buildKeywordDrift({
			paths: ["a.md", "missing.md"],
			prevPaths: ["c.md"],
			tagOf: (p) => {
				if (p === "missing.md") throw new Error("gone");
				return TAGS[p] ?? [];
			},
		});
		expect(r).not.toBeNull();
		expect(r!.keywordCount).toBeGreaterThan(0);
	});

	it("支持自定义标签根与关键词提取注入（与知识地图同口径可对齐）", () => {
		const r = buildKeywordDrift({
			paths: ["x.md"],
			prevPaths: ["y.md"],
			tagOf: (p) => (p === "x.md" ? ["topic/AI/LLM"] : ["topic/AI/RAG"]),
			roots: ["topic"],
			keywordOf: (tag, roots) => {
				const segs = tag.split("/");
				return segs[0] === roots?.[0] && segs[2] ? segs[2] : null;
			},
		});
		expect(r!.up).toEqual({ key: "LLM", pp: 100 });
		expect(r!.down).toEqual({ key: "RAG", pp: -100 });
	});

	it("UI 接线护栏：画像卡传入维度、关键词一句话、样式存在、不画图", () => {
		expect(componentsSrc).toContain("keywordDrift: KeywordDrift | null = null");
		expect(componentsSrc).toContain("appendKeywordDrift(wrap, keywordDrift)");
		expect(componentsSrc).toContain("vc-drift-keywords");
		expect(dashSrc).toContain("buildKeywordDrift({");
		expect(dashSrc).toContain("getNoteTags(this.app, f)");
		expect(css).toMatch(/\.vc-drift-keywords\s*\{[^}]*\}/);
		expect(css).not.toMatch(/\.vc-drift-keyword-chart/);
	});
});
