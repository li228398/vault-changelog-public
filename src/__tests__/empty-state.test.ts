/**
 * @jest-environment jsdom
 */
// 统一空态组件（P2 新增）结构契约测试。
// buildEmptyState 仅依赖全局 document 与 obsidian.setIcon（shim 为 no-op），
// 故在 jsdom 环境验证产出 DOM 结构即可，不依赖真实 Obsidian。
import { buildEmptyState } from "../ui/empty-state";

describe("buildEmptyState 统一空态组件", () => {
	it("基础：容器带 .vc-empty-state 且含主文案", () => {
		const el = buildEmptyState({ text: "暂无数据" });
		expect(el.className).toContain("vc-empty-state");
		const text = el.querySelector(".vc-empty-state-text");
		expect(text).not.toBeNull();
		expect(text!.textContent).toBe("暂无数据");
		// 无 sub、无 action 时不应出现对应节点
		expect(el.querySelector(".vc-empty-state-sub")).toBeNull();
		expect(el.querySelector(".vc-empty-state-action")).toBeNull();
	});

	it("带副文案：生成 .vc-empty-state-sub", () => {
		const el = buildEmptyState({ text: "标题", sub: "补充说明" });
		const sub = el.querySelector(".vc-empty-state-sub");
		expect(sub).not.toBeNull();
		expect(sub!.textContent).toBe("补充说明");
	});

	it("带引导按钮：生成 button 且点击触发 onClick", () => {
		let clicked = false;
		const el = buildEmptyState({
			text: "空空如也",
			action: { label: "去添加", onClick: () => (clicked = true) },
		});
		const btn = el.querySelector(".vc-empty-state-action") as HTMLButtonElement | null;
		expect(btn).not.toBeNull();
		expect(btn!.textContent).toBe("去添加");
		btn!.click();
		expect(clicked).toBe(true);
	});

	it("R10 内联兜底：容器为 flex column 居中（不依赖纯 class CSS）", () => {
		const el = buildEmptyState({ text: "x" });
		expect(el.style.display).toBe("flex");
		expect(el.style.flexDirection).toBe("column");
		expect(el.style.alignItems).toBe("center");
	});
});
