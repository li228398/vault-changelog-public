/**
 * @jest-environment jsdom
 */

/**
 * S6 · 重复片段 UI 护栏（2026-10-29）
 *
 *  BH-34 头部优化：改成**显式两行**——第一行 标题 + 一级范围 + 高亮开关 + ⋯，
 *        第二行 二级页签；一键去重 / 全部加入收进 ⋯（危险动作不该常显在头部）。
 *  BH-36 「仅超长时才显示展开」：短片段不再挂一颗点了没反应的「展开全文 ▾」。
 */

import * as fs from "fs";
import * as path from "path";
import { polyfillDom } from "./_sim-dom";
import { DocDupView } from "../views/doc-dup-view";
import { findDocDuplicates } from "../core/doc-dup";

polyfillDom();

const FILE = { path: "库/笔记.md", basename: "笔记", extension: "md", stat: { mtime: 0, size: 1000 } };

/** 造一段「重复两次」的正文（findDocDuplicates 认得文档内自相似）。 */
const dupDoc = (seg: string): string => `${seg}\n\n${seg}`;

function mkView(doc: string): any {
	const view: any = Object.create(DocDupView.prototype);
	view.app = {
		workspace: { getActiveFile: () => FILE, getActiveViewOfType: () => null, on: () => ({}) },
		vault: { cachedRead: async () => doc, on: () => ({}) },
	};
	view.contentEl = document.createElement("div");
	view.plugin = {
		settings: { docDupMinLength: 20, savedPhrases: [], docDupIgnored: [], docDupHighlight: true },
		docDup: { compute: (_p: string, c: string) => findDocDuplicates(c, { minLength: 20 }) },
		hasSavedPhrase: () => false,
	};
	return view;
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** 30 字左右：会被判为重复（>20），但不到 3 行、不会裁切 */
const SHORT_SEG = "这是一段用来测试展开按钮的短文本，长度不到八十个字。";
/** ≈90 字的手写长句（非周期重复，避免自嵌套判重干扰）：超过预览高度，需要「展开全文」 */
const LONG_SEG =
	"这是一段长度超过八十个字的长文本，用来验证展开全文按钮是否会显示：预览区域只有大约三点五行的" +
	"可见高度，超过之后就会被裁切，所以需要一颗展开按钮。继续补充一些内容，确保一定超过阈值。";

describe("S6 · 重复片段", () => {
	it("头部是一张卡：卡头 标题/摘要/⋯/收起，卡体 范围 + 页签 + 高亮（2026-11-02 卡片化）", async () => {
		const view = mkView(dupDoc(SHORT_SEG));
		view.render();
		await flush();

		// 卡头：只有一行，不再把筛选控件裸露在外面
		const head = view.contentEl.querySelector<HTMLElement>(".vc-hcard .vc-hcard-head");
		expect(head).toBeTruthy();
		expect(head!.querySelector(".vc-hcard-title")?.textContent).toBe("重复片段");
		expect(head!.querySelector(".vc-hcard-sum")).toBeTruthy();
		expect(head!.querySelector(".vc-vh-more")).toBeTruthy();
		expect(head!.querySelector(".vc-hcard-toggle")).toBeTruthy();

		// 卡体：一级范围 + 二级页签 + 高亮开关（都不再挂在卡头上）
		const rows = Array.from(
			view.contentEl.querySelectorAll<HTMLElement>(".vc-hcard-body .vc-dpr-head-row"),
		);
		expect(rows.length).toBeGreaterThanOrEqual(2);
		expect(rows[0].querySelectorAll(".vc-dpr-scope-btn").length).toBe(2);
		expect(rows[1].querySelectorAll(".vc-dpr-submodes .vc-dpr-mode").length).toBe(2);
		expect(view.contentEl.querySelector(".vc-hcard-body .vc-dpr-toggle")).toBeTruthy();

		// 危险动作不再常显，收进卡头「⋯」
		expect(view.contentEl.querySelector(".vc-dpr-delall")).toBeNull();
		expect(view.contentEl.querySelector(".vc-dpr-addall")).toBeNull();
	});

	it("BH-36 短片段不显示「展开全文」", async () => {
		const view = mkView(dupDoc(SHORT_SEG));
		view.render();
		await flush();
		const btn = view.contentEl.querySelector<HTMLElement>(".vc-dpr-expbtn");
		expect(btn).toBeTruthy();
		expect(btn!.classList.contains("is-gone")).toBe(true);
	});

	it("BH-36 长片段保留「展开全文」", async () => {
		const view = mkView(dupDoc(LONG_SEG));
		view.render();
		await flush();
		const btn = view.contentEl.querySelector<HTMLElement>(".vc-dpr-expbtn");
		expect(btn).toBeTruthy();
		expect(btn!.classList.contains("is-gone")).toBe(false);
	});
});

/**
 * BH-37（2026-10-29）：用户原话「选择作为基准被引用后我希望可以更明显，除了尾部的徽标
 * 也可以渲染字体颜色，不是高亮颜色」。
 *
 * 对象是编辑器内的基准本体 `.vc-xdup-base`（行尾 ×N 徽标就是 `.vc-xdup-count`）。
 * 改完的约束有两条，都要防回流：
 *  ① 必须有字色（只靠 16% 洗底 + 虚线，用户仍觉得「看不出变化」）；
 *  ② 字色**不能**直接用 `--vc-xdup`：亮色令牌 #6f93ab 在白底约 2.9:1，低于正文 4.5:1。
 */
describe("BH-37 基准片段：字色也要着色", () => {
	const css = fs.readFileSync(path.join(__dirname, "../styles.css"), "utf8");
	const ruleOf = (sel: string): string => {
		const i = css.indexOf(`\n${sel} {`);
		expect(i).toBeGreaterThan(-1);
		return css.slice(i, css.indexOf("}", i));
	};

	it(".vc-xdup-base 有自己的 color", () => {
		// 只认「行首 + 制表符」的 color 属性，别被 text-decoration-color 骗到
		expect(ruleOf(".vc-xdup-base")).toMatch(/\n\tcolor:/);
	});

	it("字色是「xdup 混正文色」，比例在 50%–75% 之间（低了没语义、高了对比度不够）", () => {
		const rule = ruleOf(".vc-xdup-base");
		const m = /color: color-mix\(in srgb, var\(--vc-xdup\) (\d+)%, var\(--text-normal\)\)/.exec(rule);
		expect(m).toBeTruthy();
		const pct = Number(m![1]);
		expect(pct).toBeGreaterThanOrEqual(50);
		expect(pct).toBeLessThanOrEqual(75);
	});

	it("命中处（.vc-xdup）不加字色，基准与命中仍靠形状/底色区分", () => {
		expect(ruleOf(".vc-xdup")).not.toMatch(/\n\tcolor:/);
	});
});
