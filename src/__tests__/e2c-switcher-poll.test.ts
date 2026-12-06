/**
 * @jest-environment jsdom
 *
 * E-2c（2026-12-06）：视图切换兜底轮询的节流。
 * 原来 `setInterval(run, 2000)` 无条件枚举 leaf + 全 DOM 扫，后台窗口照跑；
 * 现在 ① 后台整轮跳过 ② 连续 15 轮无新增后降频到每 4 轮一次，事件路径仍是热的。
 */
import { polyfillDom } from "./_sim-dom";
import { createSwitcherPoller } from "../ui/side-switcher";

polyfillDom();

function fakeLeaf(type: string): any {
	const containerEl = document.createElement("div");
	containerEl.className = "workspace-leaf-content";
	containerEl.setAttribute("data-vc-view-type", type);
	const header = document.createElement("div");
	header.className = "view-header";
	const actions = document.createElement("div");
	actions.className = "view-actions";
	header.appendChild(actions);
	const content = document.createElement("div");
	content.className = "view-content";
	containerEl.append(header, content);
	return { containerEl, view: { getViewType: () => type, containerEl: content } };
}

function makePlugin(): { plugin: any; addLeaf: (type: string) => any } {
	const leaves: any[] = [];
	const ws: any = {
		leftSplit: {},
		rightSplit: {},
		rootSplit: {},
		iterateAllLeaves: (cb: (l: any) => void) => leaves.forEach(cb),
	};
	const plugin: any = { app: { workspace: ws }, activateView: jest.fn() };
	return {
		plugin,
		addLeaf: (type: string) => {
			const leaf = fakeLeaf(type);
			leaves.push(leaf);
			document.body.appendChild(leaf.containerEl);
			return leaf;
		},
	};
}

function setHidden(v: boolean) {
	Object.defineProperty(document, "hidden", { configurable: true, get: () => v });
}

describe("E-2c 兜底轮询节流", () => {
	beforeEach(() => {
		document.body.innerHTML = "";
		setHidden(false);
	});

	it("窗口在后台：整轮跳过，不注入也不枚举", () => {
		const { plugin, addLeaf } = makePlugin();
		const leaf = addLeaf("vault-changelog-doc-dup");
		setHidden(true);
		const poller = createSwitcherPoller(plugin);
		expect(poller.tick()).toBe(0);
		expect(poller.tick()).toBe(0);
		expect(leaf.containerEl.querySelector("[data-vc-side-switcher]")).toBeNull();

		setHidden(false);
		expect(poller.tick()).toBe(1);
		expect(leaf.containerEl.querySelector("[data-vc-side-switcher]")).toBeTruthy();
	});

	it("热阶段（前 15 轮）每轮都跑：新出现的视图当轮就补上", () => {
		const { plugin, addLeaf } = makePlugin();
		addLeaf("vault-changelog-doc-dup");
		const poller = createSwitcherPoller(plugin);
		poller.tick(); // 注入第一颗
		for (let i = 0; i < 5; i++) expect(poller.tick()).toBe(0);

		const late = addLeaf("vault-changelog-tag-tree");
		expect(poller.tick()).toBe(1);
		expect(late.containerEl.querySelector("[data-vc-side-switcher]")).toBeTruthy();
	});

	it("空闲降频后仍然兜得住：新视图最迟 4 轮（8s）内补上", () => {
		const { plugin, addLeaf } = makePlugin();
		addLeaf("vault-changelog-doc-dup");
		const poller = createSwitcherPoller(plugin);
		for (let i = 0; i < 20; i++) poller.tick(); // 走完热阶段进入冷阶段
		expect(poller.idle()).toBeGreaterThanOrEqual(15);

		const late = addLeaf("vault-changelog-doc-dup");
		let injectedAfter = -1;
		for (let i = 1; i <= 4; i++) {
			poller.tick();
			if (late.containerEl.querySelector("[data-vc-side-switcher]")) {
				injectedAfter = i;
				break;
			}
		}
		expect(injectedAfter).toBeGreaterThan(0);
		expect(injectedAfter).toBeLessThanOrEqual(4);
	});

	it("有新增就回到热阶段（idle 归零），事件路径 run(true) 也不受后台影响", () => {
		const { plugin, addLeaf } = makePlugin();
		addLeaf("vault-changelog-doc-dup");
		const poller = createSwitcherPoller(plugin);
		for (let i = 0; i < 20; i++) poller.tick();
		const late = addLeaf("vault-changelog-doc-dup");
		for (let i = 0; i < 4 && !late.containerEl.querySelector("[data-vc-side-switcher]"); i++) poller.tick();
		expect(poller.idle()).toBe(0);

		// 后台里 force 仍执行（用户切走时布局变化兜底）
		setHidden(true);
		const forced = addLeaf("vault-changelog-doc-dup");
		expect(poller.run(true)).toBe(1);
		expect(forced.containerEl.querySelector("[data-vc-side-switcher]")).toBeTruthy();
	});
});
