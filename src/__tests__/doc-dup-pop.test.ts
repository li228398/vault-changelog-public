/** @jest-environment jsdom */
/**
 * 「重复片段」弹出面板：**面板内滚动不能把面板关掉**（2026-10-16 用户实机报障）
 * ------------------------------------------------------------------
 * 现象：引用 / 重复处一多（十来个位置）面板列表就要滚，用户一滑整条面板就消失，
 * 甚至"碰到就没了" —— 真因是「滚动关闭」用的 window **捕获**监听，把**面板内部**的
 * scroll 也当成"点外滚动"了（scroll 不冒泡，只有捕获能在 window 上听到）。
 * 本测试锁住三条口径：
 *   · 滚面板自己的列表 → 不关（否则十来个位置的面板等于不可交互）；
 *   · 滚面板外的正文（桌面）→ 关（面板钉在点击坐标上，底下一移就对不上）；
 *   · 移动端滚外面 → 也不关（§6.3 同口径：翻着正文还要能操作）。
 */
import { closeDupPop, showDupPop } from "../ui/doc-dup-pop";
import { polyfillDom } from "./_sim-dom";

polyfillDom();

const tick = () => new Promise((r) => setTimeout(r, 0));

function open(): void {
	showDupPop({
		x: 20,
		y: 20,
		title: "跨文档重复 · 共 13 处 / 14 个文件",
		items: Array.from({ length: 13 }, (_, i) => ({
			line: i + 1,
			raw: `阅读画像示例 · 测试笔记 ${i + 1}`,
			onPick: () => undefined,
		})),
		onCopy: () => undefined,
	});
}

const pop = (): Element | null => document.body.querySelector(".vc-dup-pop");
const list = (): Element | null => document.body.querySelector(".vc-dup-pop-list");

/** jsdom 里 innerWidth 默认 1024（= 桌面）；窄屏用例自己改一下。 */
function setWidth(w: number): void {
	Object.defineProperty(window, "innerWidth", { value: w, configurable: true, writable: true });
}

// scroll 事件在浏览器里**不冒泡**：这里也按 bubbles:false 派发，
// 才能验到"捕获监听"这条路径（否则测的是假行为）。
const scrollOn = (el: Element): void => el.dispatchEvent(new Event("scroll"));

describe("showDupPop 的关闭口径", () => {
	beforeEach(() => {
		setWidth(1024);
		closeDupPop();
		document.body.innerHTML = "";
	});
	afterEach(() => closeDupPop());

	it("滚面板自己的列表 → 面板留着", async () => {
		open();
		await tick();
		expect(pop()).not.toBeNull();
		scrollOn(list()!);
		expect(pop()).not.toBeNull();
	});

	it("滚面板外的正文（桌面）→ 关掉", async () => {
		open();
		await tick();
		scrollOn(document.body);
		expect(pop()).toBeNull();
	});

	it("移动端滚外面也不关（§6.3）", async () => {
		setWidth(390);
		open();
		await tick();
		scrollOn(document.body);
		expect(pop()).not.toBeNull();
	});

	it("Esc 与点外部仍然能关（键盘 / 鼠标两条路都不能坏）", async () => {
		open();
		await tick();
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		expect(pop()).toBeNull();

		open();
		await tick();
		document.body.dispatchEvent(new MouseEvent("mousedown"));
		expect(pop()).toBeNull();
	});

	it("面板内部点一行：正常触发 onPick 并关面板", async () => {
		let picked = -1;
		showDupPop({
			x: 20,
			y: 20,
			title: "t",
			items: [{ line: 3, raw: "x", onPick: () => (picked = 3) }],
			onCopy: () => undefined,
		});
		await tick();
		(document.body.querySelector(".vc-dup-pop-row") as HTMLElement).click();
		expect(picked).toBe(3);
		expect(pop()).toBeNull();
	});
});
