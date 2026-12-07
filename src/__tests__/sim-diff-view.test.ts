/**
 * @jest-environment jsdom
 */

/**
 * 「仅差异」渲染器（ui/diff-view.ts）契约。
 *
 * 用户 2026-10-21 明确要求：
 *   ① 不再显示文档全文，只显示差异；
 *   ② 默认折叠（40 行），给「展开全部」；
 *   ③ 新增文件（无基线）也走差异样式，不再用原文样式。
 *
 * 这三条都是"看起来只是样式"、实则很容易被后人改回去的行为，所以锁成测试。
 */

import { polyfillDom } from "./_sim-dom";
import { renderDiffLite, renderPlainText } from "../ui/diff-view";

polyfillDom();

function host(): HTMLElement {
	return document.createElement("div");
}

describe("仅差异渲染器", () => {
	it("只渲染变化行，相同内容折成一行占位", () => {
		const box = host();
		const oldText = ["共同 1", "共同 2", "旧行", "共同 3"].join("\n");
		const newText = ["共同 1", "共同 2", "新行", "共同 3"].join("\n");
		renderDiffLite(box, oldText, newText);

		const lines = [...box.querySelectorAll(".vc-diff-line")];
		expect(lines.length).toBe(2);
		expect(lines[0].textContent).toContain("旧行");
		expect(lines[0].classList.contains("is-del")).toBe(true);
		expect(lines[1].textContent).toContain("新行");
		expect(lines[1].classList.contains("is-add")).toBe(true);
		// 相同内容不铺开：出现占位说明（开头 2 行）
		expect(box.querySelector(".vc-diff-gap")?.textContent).toContain("相同内容 2 行");
	});

	it("默认只露 40 行，超出给「展开全部」按钮，点击后全量渲染", () => {
		const box = host();
		const newText = Array.from({ length: 100 }, (_, i) => `第 ${i + 1} 行`).join("\n");
		renderDiffLite(box, "", newText);

		expect(box.querySelectorAll(".vc-diff-line").length).toBe(40);
		const more = box.querySelector(".vc-diff-more") as HTMLElement;
		expect(more.textContent).toContain("展开全部 100 行");
		expect(more.textContent).toContain("还有 60 行");

		more.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(box.querySelectorAll(".vc-diff-line").length).toBe(100);
		expect(box.querySelector(".vc-diff-more")).toBeNull();
	});

	it("无基线（新增文件）不返回「显示全文」式的空分支，而是全部 + 行", () => {
		const box = host();
		renderDiffLite(box, "", "第一行\n第二行", { note: "新增文件" });
		const adds = box.querySelectorAll(".vc-diff-line.is-add");
		expect(adds.length).toBe(2);
		expect(box.querySelectorAll(".vc-diff-line.is-del").length).toBe(0);
		expect(box.querySelector(".vc-diff-note")?.textContent).toContain("新增文件");
	});

	it("内容完全一致时给明确空态（不渲染空表格）", () => {
		const box = host();
		renderDiffLite(box, "一样的内容\n第二行", "一样的内容\n第二行");
		expect(box.querySelectorAll(".vc-diff-line").length).toBe(0);
		expect(box.querySelector(".vc-diff-empty")).toBeTruthy();
	});

	it("删除文件：传入空的新内容 → 全部 - 行", () => {
		const box = host();
		renderDiffLite(box, "将被删除的一行\n将被删除的两行", "", { note: "已删除" });
		expect(box.querySelectorAll(".vc-diff-line.is-del").length).toBe(2);
		expect(box.querySelectorAll(".vc-diff-line.is-add").length).toBe(0);
	});

	it("全文视图：用户主动切换时才渲染原文，且超长截断", () => {
		const box = host();
		renderPlainText(box, "第一行\n第二行", "以下为当前版本全文（非差异）。");
		expect(box.querySelector(".vc-diff-note")?.textContent).toContain("全文");
		expect(box.querySelector(".vc-diff-full")?.textContent).toContain("第一行");
		// 全文视图不会有差异行
		expect(box.querySelectorAll(".vc-diff-line").length).toBe(0);

		const big = host();
		renderPlainText(big, "字".repeat(20050));
		expect(big.textContent).toContain("内容过长，已截断");
	});

	it("超大文件：截断到 1200 行比对并给出提示（避免 O(n²) 卡死）", () => {
		const box = host();
		const big = Array.from({ length: 1500 }, (_, i) => `行 ${i}`).join("\n");
		renderDiffLite(box, "", big);
		expect(box.textContent).toContain("仅比对前 1200 行");
	});

	// 2026-12-07 V1 P2：折叠行原来是死文字，读者想知道"改的是哪一段"只能切全文。
	it("折叠的相同内容可展开成上下文，再点收起", () => {
		const box = host();
		const oldText = ["共同 1", "共同 2", "旧行", "共尾"].join("\n");
		const newText = ["共同 1", "共同 2", "新行", "共尾"].join("\n");
		renderDiffLite(box, oldText, newText);

		const ctxBox = box.querySelector(".vc-diff-ctx-box") as HTMLElement;
		expect(ctxBox).toBeTruthy();
		expect(ctxBox.style.display).toBe("none");
		expect(ctxBox.querySelectorAll(".vc-diff-ctx-row").length).toBe(2);

		const toggle = box.querySelector(".vc-diff-gap-toggle") as HTMLElement;
		expect(toggle.textContent).toBe("展开");
		toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(ctxBox.style.display).toBe("");
		expect(toggle.textContent).toBe("收起");
		expect(ctxBox.textContent).toContain("共同 1");

		toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(ctxBox.style.display).toBe("none");
		expect(toggle.textContent).toBe("展开");
	});

	it("成对改动行做词级高亮：增行只出新增字、删行只出被删字", () => {
		const box = host();
		const oldText = "今天天气很好，适合出门";
		const newText = "今天天气很糟，适合出门";
		renderDiffLite(box, oldText, newText);

		const del = box.querySelector(".vc-diff-line.is-del") as HTMLElement;
		const add = box.querySelector(".vc-diff-line.is-add") as HTMLElement;
		// 删行：整行仍是原文，只有"好"打了删除线
		expect(del.textContent).toContain("今天天气很好，适合出门");
		expect(del.querySelector(".vc-diff-del-inline")?.textContent).toBe("好");
		expect(del.querySelector(".vc-diff-ins")).toBeNull();
		// 增行：整行是新文，只有"糟"是新增片段
		expect(add.textContent).toContain("今天天气很糟，适合出门");
		expect(add.querySelector(".vc-diff-ins")?.textContent).toBe("糟");
		expect(add.querySelector(".vc-diff-del-inline")).toBeNull();
	});

	it("增删行数不等（整段重写）不做词级高亮，避免错配成\"只改了一个词\"", () => {
		const box = host();
		renderDiffLite(box, "甲\n乙\n丙", "完全不同的三段话合成一行");
		expect(box.querySelectorAll(".vc-diff-line").length).toBeGreaterThan(0);
		expect(box.querySelector(".vc-diff-ins")).toBeNull();
		expect(box.querySelector(".vc-diff-del-inline")).toBeNull();
	});
});
