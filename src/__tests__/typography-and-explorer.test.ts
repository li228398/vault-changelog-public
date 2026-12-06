/**
 * @jest-environment jsdom
 */
/**
 * 2026-12-02 三项 UI 护栏：
 *  ① 字体/字号语义令牌 + 双字体分工（阅读衬线 / 界面无衬线）
 *  ② 分组头 = 图标 + 粗体 + 比条目大一档；条目常规字重
 *  ③ 变动浏览器文件夹 X/Y 徽标 + 按月虚拟滚动间距
 */
import * as fs from "fs";
import * as path from "path";
import { polyfillDom } from "./_sim-dom";
import { ChangelogExplorerView } from "../views/changelog-explorer-view";

polyfillDom();

const CSS_PATH = path.join(__dirname, "../styles.css");
const css = fs.readFileSync(CSS_PATH, "utf8").replace(/\/\*[\s\S]*?\*\//g, " ");

describe("字体与字号：语义角色 + 双字体分工", () => {
	it("字号语义令牌齐全且指向既有阶梯，不新增杂音值", () => {
		for (const name of ["--vc-fs-display", "--vc-fs-reading", "--vc-fs-entry", "--vc-fs-ui", "--vc-fs-meta", "--vc-fs-tick"]) {
			expect(css).toContain(name + ":");
		}
		expect(css).toContain("--vc-fs-reading: var(--vc-fs-xl");
		expect(css).toContain("--vc-fs-entry: var(--vc-fs-lg");
	});

	it("阅读段用衬线 + 行高 1.75；界面骨架用无衬线 + 常规字重", () => {
		expect(css).toMatch(/\.vc-prose\s*\{[^}]*font-family:\s*var\(--vc-font-reading\)/);
		expect(css).toContain("--vc-lh-reading: 1.75");
		expect(css).toMatch(/\.fl-row\s*\{[^}]*font-weight:\s*var\(--fl-entry-weight\)/);
		expect(css).toContain("--fl-entry-weight: 400");
		expect(css).toContain("--vc-font-reading: var(--vc-serif)");
	});

	it("成段正文（书架摘录）真的接上了阅读体，不是只定义了没用", () => {
		const pro = css.match(/\.vc-book-excerpt\s*\{[^}]*\}/g) ?? [];
		expect(pro.length).toBeGreaterThan(0);
		expect(pro.every((r) => r.includes("var(--vc-font-reading)"))).toBe(true);
		expect(pro.every((r) => r.includes("var(--vc-lh-reading)"))).toBe(true);
	});
});

describe("分组头层级：粗体 + 大一档 + 图标槽；条目常规", () => {
	it("fl-group 与文件夹名都用分组字重/字号令牌", () => {
		expect(css).toMatch(/\.fl-group\s*\{[^}]*font-weight:\s*var\(--fl-group-weight\)/);
		expect(css).toMatch(/\.vc-tree-folder-name\s*\{[^}]*font-weight:\s*var\(--fl-group-weight/);
		expect(css).toContain("--fl-group-weight: 700");
		expect(css).toContain(".fl-group-icon");
		expect(css).toContain(".fl-group-icon svg");
	});
});

describe("变动浏览器：X/Y 徽标 + 按月间距", () => {
	it("文件夹行标题右侧显示 X/Y，X 着色、Y 弱化；文件数不再在下方重复", () => {
		const v = Object.create(ChangelogExplorerView.prototype) as any;
		v.plugin = { app: {}, settings: {}, openModal: () => {} };
		v.collapsed = new Set<string>();
		v.src = {};
		const folder = {
			name: "10央地",
			path: "10央地",
			children: new Map(),
			agg: { files: 1, words: 9280, net: -892, added: 0, reduced: 892 },
			totalFiles: 12,
		};
		const row = v.buildTreeNodeRow(folder, undefined, new Map()) as HTMLElement;
		const count = row.querySelector(".vc-tree-folder-count") as HTMLElement;
		expect(count).toBeTruthy();
		expect(count.querySelector(".vc-tree-folder-count-x")?.textContent).toBe("1");
		expect(count.querySelector(".vc-tree-folder-count-y")?.textContent).toBe("12");
		expect(count.getAttribute("aria-label")).toContain("变动 1 个 / 共 12 个文件");
		const stats = row.querySelector(".vc-tree-stats") as HTMLElement;
		expect(stats.textContent).not.toContain("个文件"); // 数字已上移
		expect(stats.textContent).toContain("总");
	});

	it("无骨架（按日模式）只显示 X，不显示 /Y", () => {
		const v = Object.create(ChangelogExplorerView.prototype) as any;
		v.plugin = { app: {}, settings: {}, openModal: () => {} };
		v.collapsed = new Set<string>();
		v.src = {};
		const folder = {
			name: "10央地", path: "10央地", children: new Map(),
			agg: { files: 2, words: 100, net: 0, added: 0, reduced: 0 },
		};
		const row = v.buildTreeNodeRow(folder, undefined, new Map()) as HTMLElement;
		const count = row.querySelector(".vc-tree-folder-count") as HTMLElement;
		expect(count).toBeTruthy();
		expect(count.querySelector(".vc-tree-folder-count-y")).toBeNull();
		expect(count.querySelector(".vc-tree-folder-count-x")?.textContent).toBe("2");
	});

	it("按月虚拟滚动 offsets 含 ROW_GAP（否则 absolute 行贴行）", () => {
		const src = fs.readFileSync(path.join(__dirname, "../views/changelog-explorer-view.ts"), "utf8");
		expect(src).toContain("private readonly ROW_GAP = 8;");
		const acc = src.match(/total \+= \([^;]+this\.ROW_GAP;/g) ?? [];
		expect(acc.length).toBeGreaterThanOrEqual(1); // 首帧 offsets
		expect((src.match(/\+ this\.ROW_GAP;/g) ?? []).length).toBeGreaterThanOrEqual(2); // drift 重排也要带
	});
});
