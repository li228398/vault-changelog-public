/** @jest-environment jsdom */
/**
 * 「重复片段对照」渲染契约
 * ------------------------------------------------------------------
 * 这是回答用户「凭什么说这两处重复」的那一屏，断言三条：
 *   · 结论先行：归一化后一致 / 不一致要一眼可辨；
 *   · 「相同」与「被忽略的差异」必须分色（否则用户看不出差异被判重规则吃掉了）；
 *   · 两列文本必须**逐字完整**（对照视图缺字等于骗人）。
 */
import { renderCompareBody } from "../ui/doc-dup-compare-modal";
import { expectCleanRender, polyfillDom } from "./_sim-dom";

polyfillDom();

describe("重复片段对照 · 渲染契约", () => {
	it("标点差异：结论为一致，差异标成「被忽略」，两列文本逐字完整", () => {
		const box = document.createElement("div");
		renderCompareBody(
			box,
			{ label: "L1·1", text: "你好，世界！" },
			{ label: "L1·20", text: "你好世界" },
		);

		const mark = box.querySelector(".vc-dcmp-mark");
		expect(mark?.textContent).toContain("完全一致");
		expect(mark?.classList.contains("is-same")).toBe(true);

		// 相同部分分色
		expect(box.querySelectorAll(".vc-dcmp-same").length).toBeGreaterThan(0);
		// 被忽略的差异标出（此处是左侧多出的「，」）
		const ignored = Array.from(box.querySelectorAll(".vc-dcmp-ignored")).map(
			(el) => el.textContent ?? "",
		);
		expect(ignored.join("")).toContain("，");

		// 两列文本逐字完整
		const cols = Array.from(box.querySelectorAll(".vc-dcmp-text")).map(
			(el) => el.textContent ?? "",
		);
		expect(cols).toEqual(["你好，世界！", "你好世界"]);
		expectCleanRender(box, "compare");
	});

	it("全半角差异：仍然判定为一致，但两列显示各自的原形", () => {
		const box = document.createElement("div");
		renderCompareBody(box, { label: "A", text: "ＡＢＣ" }, { label: "B", text: "abc" });
		expect(box.querySelector(".vc-dcmp-mark")?.textContent).toContain("完全一致");
		const same = Array.from(box.querySelectorAll(".vc-dcmp-same")).map((el) => el.textContent);
		expect(same).toEqual(["ＡＢＣ", "abc"]);
	});

	it("有效字符不同 → 结论为不一致，并出现 diff 标色", () => {
		const box = document.createElement("div");
		renderCompareBody(box, { label: "A", text: "甲乙丙丁" }, { label: "B", text: "甲乙丙戊" });
		const mark = box.querySelector(".vc-dcmp-mark");
		expect(mark?.textContent).toContain("并不完全一致");
		expect(mark?.classList.contains("is-diff")).toBe(true);
		expect(box.querySelectorAll(".vc-dcmp-diff").length).toBeGreaterThan(0);
	});
});
