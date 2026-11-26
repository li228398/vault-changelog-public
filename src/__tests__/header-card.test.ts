/**
 * @jest-environment jsdom
 */

/**
 * `ui/header-card`（视图头部卡）组件契约 —— 2026-11-01 从「未完成笔记」抽出，
 * 目的就是**以后别的视图能一行接入**，所以这些契约必须锁死：
 *  - 卡头恒在一行：图标 / 标题 / 概要 / 操作；概要先省略（flex 由 CSS 管，这里只锁结构）
 *  - `buildBody` 不给 → 不渲染 body、也不渲染收起按钮（没什么可收的别摆按钮）
 *  - 收起 / 展开：类名、图标、aria-expanded、回调值四者必须同步
 *  - 「⋯」必须有 aria-label（纯图标按钮，读屏只念"按钮"就等于没名字）
 */

import { polyfillDom } from "./_sim-dom";
import { buildHeaderCard } from "../ui/header-card";

polyfillDom();

function mount(spec: Parameters<typeof buildHeaderCard>[1]) {
	const host = document.createElement("div");
	const handle = buildHeaderCard(host, spec);
	return { host, handle };
}

describe("视图头部卡", () => {
	it("结构：.vc-hcard > .vc-hcard-head（图标/标题/概要/操作）+ .vc-hcard-body", () => {
		const { host } = mount({
			icon: "clipboard-list",
			title: "未完成笔记",
			summary: { text: "未达标 477 · 总 607" },
			buildBody: (body) => {
				body.createDiv({ cls: "vc-inc-cards" });
			},
		});
		const card = host.querySelector(".vc-hcard") as HTMLElement;
		expect(card).toBeTruthy();
		const head = card.querySelector(".vc-hcard-head") as HTMLElement;
		expect(head.querySelector(".vc-hcard-icon")).toBeTruthy();
		expect(head.querySelector(".vc-hcard-title")?.textContent).toBe("未完成笔记");
		expect(head.querySelector(".vc-hcard-sum")?.textContent).toBe("未达标 477 · 总 607");
		expect(card.querySelector(".vc-hcard-body .vc-inc-cards")).toBeTruthy();
	});

	it("没有卡片体时不渲染收起按钮（没有可收的东西，别摆一颗没用的按钮）", () => {
		const { host } = mount({ title: "空视图" });
		expect(host.querySelector(".vc-hcard-body")).toBeNull();
		expect(host.querySelector(".vc-hcard-toggle")).toBeNull();
	});

	it("按钮：主 CTA 只有一颗实心，其余是幽灵；主 CTA 带 aria-label 兜底", () => {
		const { host } = mount({
			title: "T",
			buttons: [
				{ icon: "pen-line", label: "继续", title: "打开最缺的一篇", primary: true, onClick: () => {} },
				{ icon: "refresh-cw", title: "刷新", onClick: () => {} },
			],
			buildBody: () => {},
		});
		const acts = host.querySelector(".vc-hcard-acts") as HTMLElement;
		expect(acts.querySelectorAll(".is-primary").length).toBe(1);
		const plain = acts.querySelectorAll(".vc-vh-btn:not(.is-primary)")[0];
		expect(plain.getAttribute("aria-label")).toBe("刷新");
	});

	it("点收起：类名 + 图标 + aria-expanded + 回调值四者同步", () => {
		const calls: boolean[] = [];
		const { host } = mount({
			title: "T",
			buildBody: (body) => {
				body.createDiv({ cls: "content" });
			},
			onToggleCollapsed: (c) => calls.push(c),
		});
		const card = host.querySelector(".vc-hcard") as HTMLElement;
		const toggle = host.querySelector(".vc-hcard-toggle") as HTMLElement;

		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(card.classList.contains("is-collapsed")).toBe(true);
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(toggle.textContent).toContain("展开");
		expect(calls).toEqual([true]);

		toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(card.classList.contains("is-collapsed")).toBe(false);
		expect(toggle.textContent).toContain("收起");
		expect(calls).toEqual([true, false]);
	});

	it("反复切换不会叠加图标/文字（2026-11-02 真机血案：连点几次后出现 4 个折叠箭头）", () => {
		// 真因：Obsidian 的 setIcon 是 appendChild，不清旧节点。这里锁住"结构恒定"：
		// 无论点多少次，收起按钮里只能有 **1 个图标容器 + 1 个文字容器**。
		// （jsdom 桩的 setIcon 只写 data-icon、不会真插 svg，所以这条单测抓的是结构；
		//   真机是否叠图标由「图标容器每次 empty()」保证 —— 见 header-card.ts 注释。）
		const { host } = mount({ title: "T", buildBody: () => {} });
		const toggle = host.querySelector(".vc-hcard-toggle") as HTMLElement;
		for (let i = 0; i < 6; i++) toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(toggle.querySelectorAll(".vc-hcard-toggle-ico").length).toBe(1);
		expect(toggle.querySelectorAll(".vc-hcard-toggle-label").length).toBe(1);
		expect(toggle.textContent).toBe("收起");
		toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(toggle.querySelectorAll(".vc-hcard-toggle-ico").length).toBe(1);
		expect(toggle.textContent).toBe("展开");
	});

	it("collapsed 初值生效（调用方从落盘设置传进来）", () => {
		const { host, handle } = mount({ title: "T", collapsed: true, buildBody: () => {} });
		expect(host.querySelector(".vc-hcard")?.classList.contains("is-collapsed")).toBe(true);
		handle.setCollapsed(false);
		expect(host.querySelector(".vc-hcard")?.classList.contains("is-collapsed")).toBe(false);
	});

	it("「⋯」有 aria-label 与 aria-haspopup；没有条目时不渲染", () => {
		const withMore = mount({
			title: "T",
			more: [{ label: "设置…", onClick: () => {} }],
		});
		const more = withMore.host.querySelector(".vc-vh-more") as HTMLElement;
		expect(more).toBeTruthy();
		expect(more.getAttribute("aria-label")).toBeTruthy();
		expect(more.getAttribute("aria-haspopup")).toBe("menu");

		const noMore = mount({ title: "T", more: [] });
		expect(noMore.host.querySelector(".vc-vh-more")).toBeNull();
	});

	it("setSummary 只换文本，不动 title", () => {
		const { handle } = mount({ title: "T", summary: { text: "旧", title: "口径说明" } });
		handle.setSummary("新");
		const sum = handle.el.querySelector(".vc-hcard-sum") as HTMLElement;
		expect(sum.textContent).toBe("新");
		expect(sum.title).toBe("口径说明");
	});
});
