/** @jest-environment jsdom */
/**
 * 「本文重复」的两项**管理动作**：手动忽略 + 去重（删除重复出现）
 * ------------------------------------------------------------------
 * 为什么单开一份测试：
 *   · 忽略是"只读"动作，但它的过滤点必须在**判重结果层**（否则列表里没了、正文里还亮着）；
 *     且必须按**内容指纹**而不是位置记住，否则片段前后加几个字就失效。
 *   · 去重是本插件**唯一会改动正文**的功能，它的区间规划必须：
 *     保留第一处、返回**降序**（从后往前删才不会 offset 错位）、整行独占时连行尾换行一起吞
 *     （否则删完留下孤零零的「。」和空行）。
 */
import * as fs from "fs";
import * as path from "path";
import { Menu } from "obsidian";
import { dedupeChars, findDocDuplicates, hashNormText, normalizeForDup, planDedupeRanges } from "../core/doc-dup";
import { DocDupManager } from "../ui/doc-dup-decor";
import { DocDupView } from "../views/doc-dup-view";
import { polyfillDom } from "./_sim-dom";

polyfillDom();

const CHUNK =
	"后来我们知道，椭圆，与双曲线、抛物线、圆、直线、点等几何图形一样，都是圆锥曲线的特例，本质上是一致的，都可以是平方反比力场作用下物体的运动轨迹。";
const DOC = `开头一句毫不相干的话。\n\n${CHUNK}\n\n中间夹一段完全无关的内容避免两组连成一片。\n\n${CHUNK}`;
const FILE = { path: "物理/a.md", basename: "a", extension: "md", stat: { size: 900 } };

/** 按规划好的区间把正文改掉（模拟视图里从后往前的 replaceRange）。 */
function applyRanges(content: string, ranges: ReturnType<typeof planDedupeRanges>): string {
	let out = content;
	for (const r of [...ranges].sort((a, b) => b.from - a.from)) {
		out = out.slice(0, r.from) + out.slice(r.to);
	}
	return out;
}

describe("去重区间规划 planDedupeRanges", () => {
	it("保留第一处、删其余；且**按 from 降序**（调用方必须从后往前删）", () => {
		const result = findDocDuplicates(`${CHUNK}\n\n${CHUNK}\n\n${CHUNK}`);
		const g = result.groups[0];
		const ranges = planDedupeRanges(DOC, g.occurrences, 0);
		expect(ranges).toHaveLength(g.occurrences.length - 1);
		for (let i = 1; i < ranges.length; i++) {
			expect(ranges[i - 1].from).toBeGreaterThan(ranges[i].from);
		}
	});

	it("删完不留残渣：正文里只剩一处片段，且没有孤立标点行、没有连续空行", () => {
		const result = findDocDuplicates(DOC);
		const g = result.groups[0];
		const out = applyRanges(DOC, planDedupeRanges(DOC, g.occurrences, 0));

		// 归一化后只应剩一次该片段
		expect(findDocDuplicates(out).groups).toHaveLength(0);
		// 不能留下只有标点的行（判重忽略尾部标点，raw 常不含句末的「。」）
		expect(out.split("\n").some((l) => l.trim() === "。")).toBe(false);
		// 不能出现连续三个空行
		expect(/\n{3,}/.test(out)).toBe(false);
		// 不该动到中间那段无关内容
		expect(out).toContain("中间夹一段完全无关的内容");
	});

	it("整行独占的片段被标记 wholeLine，字数统计含被吞掉的换行", () => {
		const result = findDocDuplicates(DOC);
		const ranges = planDedupeRanges(DOC, result.groups[0].occurrences, 0);
		expect(ranges[0].wholeLine).toBe(true);
		expect(dedupeChars(ranges)).toBe(ranges.reduce((s, r) => s + (r.to - r.from), 0));
	});

	it("同一行内的多处重复：不做整行吞并，只删片段本身", () => {
		const one = `一句话里${CHUNK}接着又来${CHUNK}结尾。`;
		const result = findDocDuplicates(one);
		const ranges = planDedupeRanges(one, result.groups[0].occurrences, 0);
		expect(ranges.every((r) => !r.wholeLine)).toBe(true);
		expect(applyRanges(one, ranges)).toContain("一句话里");
	});
});

describe("手动忽略名单", () => {
	function mkManager(ignored: { hash: string; preview: string }[] = []): { mgr: DocDupManager; settings: any } {
		const settings: any = {
			docDupHighlight: true,
			docDupMinLength: 20,
			trackExtensions: ["md"],
			docDupIgnored: ignored,
		};
		const plugin: any = {
			settings,
			saveSettings: async () => {},
			app: { workspace: { getLeavesOfType: () => [], getActiveViewOfType: () => ({ file: { path: FILE.path } }) } },
			addStatusBarItem: () => document.createElement("div"),
		};
		return { mgr: new DocDupManager(plugin as never), settings };
	}

	it("忽略后整组从结果里消失（列表与正文共用同一份过滤结果）", async () => {
		const { mgr, settings } = mkManager();
		const before = mgr.compute(FILE.path, DOC);
		expect(before.groups).toHaveLength(1);

		await mgr.ignoreGroup(before.groups[0]);
		expect(settings.docDupIgnored).toHaveLength(1);
		// 记住的是**内容指纹**，不是位置
		expect(settings.docDupIgnored[0].hash).toBe(hashNormText(before.groups[0].normText));

		expect(mgr.compute(FILE.path, DOC).groups).toHaveLength(0);
	});

	it("片段前后加了字（位置漂移）仍然被忽略 —— 内容没变就不该复活", () => {
		const first = findDocDuplicates(DOC).groups[0];
		const { mgr } = mkManager([{ hash: hashNormText(first.normText), preview: "x" }]);
		const moved = mgr.compute(FILE.path, `新加的一段前置说明。\n\n${DOC}`);
		expect(moved.groups).toHaveLength(0);
	});

	it("只有标点 / 大小写差异时指纹相同（与判重口径同源）", () => {
		const p = "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥。";
		const q = "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥！";
		const a = findDocDuplicates(`${p}\n\n${p}`).groups[0];
		const b = findDocDuplicates(`${q}\n\n${q}`).groups[0];
		expect(a?.normText).toBeTruthy();
		expect(hashNormText(a.normText)).toBe(hashNormText(b.normText));

		// 英文改用真实句子：2026-10-28 起英文片段另有「纯英文 ≥40 字符」门槛（验收 BH-35），
		// 单纯一串无空格大写字母属于不达标的情形，用它测指纹会误伤判重策略。
		const up = "The federated metropolitan government announced a new policy today";
		const c = findDocDuplicates(`${up}\n\n${up.toLowerCase()}`).groups[0];
		// hashNormText 不归一化，而 c.normText 已去空格 → 比对前先把期望侧也归一化
		expect(hashNormText(c.normText)).toBe(hashNormText(normalizeForDup(up.toLowerCase())));
	});
});

/** 视图桩：只喂渲染所需的最小依赖（放在模块作用域，多个 describe 共用）。 */
function mkView(ignored: { hash: string; preview: string }[] = []): any {
	const view: any = Object.create(DocDupView.prototype);
	view.app = {
		workspace: { getActiveFile: () => FILE, getActiveViewOfType: () => null, on: () => ({}) },
		vault: { cachedRead: async () => DOC, on: () => ({}) },
	};
	view.contentEl = document.createElement("div");
	view.plugin = {
		settings: { docDupMinLength: 20, savedPhrases: [], docDupIgnored: ignored, docDupHighlight: true },
		docDup: { compute: (_p: string, c: string) => findDocDuplicates(c, { minLength: 20 }) },
		hasSavedPhrase: () => false,
	};
	return view;
}

/** 等 renderBody（async）走完。 */
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe("视图上的忽略 / 去重入口", () => {

	it("每组行内常显「去重」+「⋯」；一键去重收进头部「⋯」（2026-10-13 / 2026-10-29 BH-34 收敛）", async () => {
		const view = mkView();
		view.render();
		await flush();

		const acts = Array.from(
			view.contentEl.querySelectorAll<HTMLElement>(".vc-dpr-row .vc-dpr-act"),
		).map((el) => el.textContent ?? "");
		// 低频操作（忽略 / 对照 / 待查 / 追查 / 复制）收进 ⋯ 菜单，行内只留主操作 + 菜单钮
		expect(acts).toContain("去重");
		expect(acts).toContain("⋯");
		expect(acts).not.toContain("忽略");

		// BH-34：一键去重是危险动作，从头部常显按钮收进「⋯」；头部只留高亮开关。
		// 2026-11-02 头部卡片化后，「⋯」由 ui/header-card 统一渲染（.vc-vh-more），
		// 不再手写 .vc-dpr-more —— 同一个"更多"不该有两套实现。
		expect(view.contentEl.querySelector(".vc-dpr-delall")).toBeNull();
		const more = view.contentEl.querySelector<HTMLElement>(".vc-hcard .vc-vh-more");
		expect(more).toBeTruthy();
		more!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		const titles = (((Menu as any).__last?.items ?? []) as Array<{ title: string }>)
			.map((i) => i.title)
			.filter((t) => t !== "---");
		expect(titles.join(" | ")).toContain("一键去重");
		expect(titles.join(" | ")).toContain("全部加入");
	});

	it("「忽略」仍在 ⋯ 更多操作菜单里（源码级断言，菜单是运行时 Menu）", () => {
		const src = fs.readFileSync(path.join(__dirname, "../views/doc-dup-view.ts"), "utf8");
		expect(src).toContain("忽略这一组（不再提醒）");
		// 菜单项必须真的接到 ignoreGroup，不能只是文案
		expect(src).toMatch(/忽略这一组（不再提醒）[\s\S]{0,200}ignoreGroup/);
	});

	it("有忽略名单时给出提示与「恢复显示」按钮（不能让人找不到怎么找回）", async () => {
		const view = mkView([{ hash: "deadbeef", preview: "被忽略的片段" }]);
		view.render();
		await flush();

		const note = view.contentEl.querySelector<HTMLElement>(".vc-dpr-ignored-note");
		expect(note?.textContent).toContain("已手动忽略 1 组");
		expect(note?.querySelector("button")?.textContent).toBe("恢复显示");
	});
});

/**
 * 血案护栏（2026-10-04，无头浏览器实测坐实）
 * ------------------------------------------------------------------
 * Obsidian 基线 CSS 给**所有** `<button>` 写死 `height: var(--input-height)`（默认 30px）：
 * 多行内容塞进 button 会被锁死高度压扁 —— 「出现位置条目」放进 button 时实测 occ 恒为 30px，
 * padding(8)+border(2)+gap(2)+位置行(15)=27px，只剩 **3px** 给两行上下文，被 overflow:hidden 裁成一条线。
 * 修法是两条，缺一不可，故都钉住：
 *   ① 条目用 div[role=button] + tabindex（自己补键盘行为）；
 *   ② styles.css 里给视图内本插件的按钮统一 `height: auto`（顺带修掉"胶囊按钮被撑成 30px"的全站胖一圈）。
 * 附带教训：只改 `-webkit-box` → `max-height` 这类"盒子内部的裁切机制"是白改 —— 盒子本身只有 3px 高。
 */
describe("血案护栏：多行可点区域不能用 <button>", () => {
	it("出现位置条目是 div[role=button] 且可键盘操作，不是 <button>", async () => {
		const view = mkView();
		view.render();
		await flush();

		const occ = view.contentEl.querySelector<HTMLElement>(".vc-dpr-occ");
		expect(occ?.tagName).toBe("DIV");
		expect(occ?.getAttribute("role")).toBe("button");
		expect(occ?.getAttribute("tabindex")).toBe("0");
	});

	it("styles.css 有全局护栏：视图内本插件按钮放开固定高度", () => {
		const css = fs.readFileSync(path.join(__dirname, "../styles.css"), "utf8");
		expect(css).toContain('.view-content button[class*="vc-"]');
		expect(/\.view-content button\[class\*="vc-"\]\s*\{\s*height:\s*auto/.test(css)).toBe(true);
	});
});
