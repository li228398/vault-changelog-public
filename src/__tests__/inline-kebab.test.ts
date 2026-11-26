/**
 * @jest-environment jsdom
 */
import { inline } from "../ui/dom";

/**
 * R14 防回归：CSSStyleDeclaration.setProperty 只接受 kebab-case，传驼峰会被静默忽略。
 * inline() 是全仓通用内联入口，必须在内部把驼峰转成 kebab，否则调用点写驼峰 = 样式整体失效
 * （曾导致 bulk-props-modal 的 borderRadius / fontSize / flexWrap 等全部不生效，
 *   表现为「批量添加属性」模态框没有卡片样式与选中态）。
 */
describe("inline() 属性名驼峰转 kebab", () => {
	it("驼峰属性名应真正生效，不被 setProperty 静默丢弃", () => {
		const el = document.createElement("div");
		inline(el, {
			borderRadius: "10px",
			flexWrap: "wrap",
			maxHeight: "300px",
			overflowY: "auto",
			textAlign: "center",
			fontWeight: "600",
		});
		expect(el.style.getPropertyValue("border-radius")).toBe("10px");
		expect(el.style.getPropertyValue("flex-wrap")).toBe("wrap");
		expect(el.style.getPropertyValue("max-height")).toBe("300px");
		expect(el.style.getPropertyValue("overflow-y")).toBe("auto");
		expect(el.style.getPropertyValue("text-align")).toBe("center");
		expect(el.style.getPropertyValue("font-weight")).toBe("600");
	});

	it("kebab 属性名不受影响，且都带 important", () => {
		const el = document.createElement("div");
		// 注：jsdom 的 cssstyle 不支持 var() 值（会被丢弃），故此处用普通值断言。
		inline(el, { "border-radius": "8px", color: "red" });
		expect(el.style.getPropertyValue("border-radius")).toBe("8px");
		expect(el.style.getPropertyPriority("border-radius")).toBe("important");
		expect(el.style.getPropertyValue("color")).toBe("red");
		expect(el.style.getPropertyPriority("color")).toBe("important");
	});

	it("驼峰与 kebab 写同一个属性时结果一致（不产生两套属性）", () => {
		const a = document.createElement("div");
		const b = document.createElement("div");
		inline(a, { marginTop: "6px" });
		inline(b, { "margin-top": "6px" });
		expect(a.style.cssText).toBe(b.style.cssText);
	});
});
