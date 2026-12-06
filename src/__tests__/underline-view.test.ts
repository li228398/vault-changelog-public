/**
 * @jest-environment jsdom
 */

/**
 * 文档划线视图 · 渲染契约
 * 断言的是「会导致用错 / 点不动的结构契约」，不是像素：
 *   - 顶部数据卡片：处数 / 划线合计字数 / 文档日期
 *   - 每行元信息：行号 / 字数 / 日期
 *   - 长划线可展开（按钮带字数）；搜索可按内容过滤
 *   - 正文行键盘可达（role=button + tabindex）
 *   - 非 Markdown 文件给明确空态
 *   - 批量：勾选框 → 已选 N 处 → 复制选中 / 移除标记（2026-11-01）
 */

import { Menu } from "obsidian";
import { polyfillDom } from "./_sim-dom";
import { UnderlineView } from "../views/underline-view";
import * as fs from "fs";

polyfillDom();

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const FILE = { path: "库/笔记.md", basename: "笔记", extension: "md", stat: { mtime: 0 } };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeView(content: string, ext = "md"): any {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const v = Object.create(UnderlineView.prototype) as any;
	v.filter = "";
	v.selected = new Set<string>(); // 批量勾选集合（真实实例在构造器外初始化，这里补上）
	v.app = {
		workspace: { getActiveFile: () => ({ ...FILE, extension: ext }) },
		vault: { cachedRead: async () => content, read: async () => content, modify: async () => {} },
	};
	v.contentEl = document.createElement("div");
	return v;
}

const texts = (root: HTMLElement, sel: string) =>
	Array.from(root.querySelectorAll(sel)).map((e) => e.textContent ?? "");

describe("文档划线视图 · 渲染契约", () => {
	it("头部是卡片；☰ 统一走公共导航卡，标题旁不再自渲染（2026-11-25）", () => {
		const v = makeView("正文 <u>重点</u>");
		v.plugin = { settings: {} };
		v.listMode = "doc";
		v.mode = "u";
		v.render();
		const headRow = v.contentEl.querySelector<HTMLElement>(".vc-ul-head-row");
		expect(headRow).toBeTruthy();
		expect(headRow?.firstElementChild?.textContent).toBe("文档标记");
		expect(v.contentEl.querySelector(".vc-ul-switcher-slot")).toBeNull();
		expect(v.contentEl.querySelector(".vc-side-switcher")).toBeNull();
		const css = fs.readFileSync("src/styles.css", "utf8");
		const headBlock = css.slice(css.indexOf(".vc-ul-head {"), css.indexOf(".vc-ul-head-row"));
		expect(headBlock).toContain("background: var(--background-secondary)");
		expect(headBlock).toContain("border: 1px solid var(--background-modifier-border)");
	});

	it("顶部数据卡片：处数 + 划线合计字数 + 文档日期", async () => {
		const v = makeView("正文 <u>重点内容</u>\n另一处 <u>次要</u>");
		await v.renderBody(v.contentEl, FILE);
		const nums = texts(v.contentEl, ".vc-ul-card-num");
		expect(nums[0]).toBe("2"); // 2 处划线
		expect(nums[1]).toBe(String("重点内容".length + "次要".length)); // 合计字数（去空白）
		expect(nums[2]).toMatch(/\d{4}-\d{2}-\d{2}/); // 文档日期
	});

	it("每行显示 行号 / 字数 / 文档日期", async () => {
		const v = makeView("正文 <u>重点</u>");
		await v.renderBody(v.contentEl, FILE);
		const chips = texts(v.contentEl, ".vc-ul-meta-row .vc-ul-chip");
		expect(chips[0]).toBe("L1");
		expect(chips[1]).toBe("2 字");
		expect(chips[2]).toMatch(/\d{4}-\d{2}-\d{2}/);
	});

	it("行尾直给「定位 / 移除」+「⋯」，复制等留在菜单（2026-12-05 按 R4 定稿档）", async () => {
		const v = makeView("正文 <u>重点</u>");
		await v.renderBody(v.contentEl, FILE);
		// 短划线没有「展开全文」：定位 / 移除 / ⋯ 共 3 颗
		const acts = Array.from(v.contentEl.querySelectorAll(".vc-ul-act")) as HTMLElement[];
		expect(acts.length).toBe(3);
		expect(acts[0].classList.contains("vc-ul-jump")).toBe(true);
		expect(acts[0].getAttribute("aria-label")).toContain("跳转到第 1 行");
		expect(acts[1].classList.contains("vc-ul-del")).toBe(true);
		expect(acts[1].getAttribute("aria-label")).toContain("移除这处划线");
		expect(acts[2].classList.contains("vc-ul-more")).toBe(true);

		acts[2].dispatchEvent(new MouseEvent("click", { bubbles: true }));
		const titles = (((Menu as any).__last?.items ?? []) as Array<{ title: string }>)
			.map((i) => i.title)
			.filter((t) => t !== "---");
		const joined = titles.join(" | ");
		expect(titles.length).toBe(3);
		expect(joined).toContain("跳转");
		expect(joined).toContain("复制");
		expect(joined).toContain("移除");
	});

	it("长划线给「展开（字数）」，点击切到展开态并变「收起」", async () => {
		const long = "长".repeat(80);
		const v = makeView(`正文 <u>${long}</u>`);
		await v.renderBody(v.contentEl, FILE);
		const exp = v.contentEl.querySelector(".vc-ul-expand") as HTMLElement;
		expect(exp).toBeTruthy();
		// 用户 2026-11-01：「展开全文」→「展开（字数）」，先看到多长才知道值不值得点
		expect(exp.textContent).toBe("展开（80 字）");
		exp.click();
		const txt = v.contentEl.querySelector(".vc-ul-text") as HTMLElement;
		expect(txt.classList.contains("vc-expanded")).toBe(true);
		expect(exp.textContent).toBe("收起");
		// 点正文展开时，按钮文案也要跟上（否则两处状态打架）
		txt.click();
		expect(exp.textContent).toBe("展开（80 字）");
	});

	it("2026-11-27：逐行展开态在重渲染后保留（不再点开又收起）", async () => {
		const long = "重渲染保留测试".repeat(12);
		const v = makeView(`正文 <u>${long}</u>`);
		await v.renderBody(v.contentEl, FILE);
		const exp = v.contentEl.querySelector(".vc-ul-expand") as HTMLElement;
		exp.click();
		expect((v.contentEl.querySelector(".vc-ul-text") as HTMLElement).classList.contains("vc-expanded")).toBe(true);
		// 模拟 300ms 内 editor-change 触发的 renderRows() 重建
		(v as any).renderRows();
		const txt2 = v.contentEl.querySelector(".vc-ul-text") as HTMLElement;
		expect(txt2.classList.contains("vc-expanded")).toBe(true);
		expect((v.contentEl.querySelector(".vc-ul-expand") as HTMLElement).textContent).toBe("收起");
		// 全部收起后，重渲染也不该从 Set 回显为展开
		(v as any).allExpanded = false;
		(v as any).expandedKeys.clear();
		(v as any).renderRows();
		expect((v.contentEl.querySelector(".vc-ul-text") as HTMLElement).classList.contains("vc-expanded")).toBe(false);
	});

	it("短划线不给「展开」（避免噪音）", async () => {
		const v = makeView("正文 <u>短</u>");
		await v.renderBody(v.contentEl, FILE);
		expect(v.contentEl.querySelector(".vc-ul-expand")).toBeNull();
	});

	it("搜索框按内容过滤，不匹配给提示（且只重画列表）", async () => {
		const v = makeView("A <u>苹果</u>\nB <u>香蕉</u>");
		await v.renderBody(v.contentEl, FILE);
		const search = v.contentEl.querySelector(".vc-ul-search") as HTMLInputElement;
		expect(search).toBeTruthy();
		search.value = "苹果";
		search.dispatchEvent(new Event("input"));
		let rows = v.contentEl.querySelectorAll(".vc-ul-row");
		expect(rows.length).toBe(1);
		expect((rows[0].querySelector(".vc-ul-text") as HTMLElement).textContent).toBe("苹果");
		// 输入框仍在（列表局部重画，没有整页重建）
		expect(v.contentEl.querySelector(".vc-ul-search")).toBe(search);

		search.value = "橘子";
		search.dispatchEvent(new Event("input"));
		rows = v.contentEl.querySelectorAll(".vc-ul-row");
		expect(rows.length).toBe(0);
		expect(v.contentEl.textContent ?? "").toContain("没有匹配");
	});

	it("正文行键盘可达：role=button + tabindex=0", async () => {
		const v = makeView("正文 <u>重点</u>");
		await v.renderBody(v.contentEl, FILE);
		const txt = v.contentEl.querySelector(".vc-ul-text") as HTMLElement;
		expect(txt.getAttribute("role")).toBe("button");
		expect(txt.getAttribute("tabindex")).toBe("0");
	});

	it("口径标注「仅当前文档」（与高亮块的全库级区分）", () => {
		const v = makeView("正文 <u>重点</u>");
		v.render();
		expect((v.contentEl.querySelector(".vc-ul-scope") as HTMLElement).textContent).toBe(
			"仅当前文档",
		);
	});

	it("非 Markdown 文件（Canvas 等）→ 明确空态，不尝试解析", () => {
		const v = makeView("随便什么内容", "canvas");
		v.render();
		expect(v.contentEl.querySelector(".vc-empty-state")).toBeTruthy();
		expect(v.contentEl.querySelectorAll(".vc-ul-row").length).toBe(0);
	});

	it("文档没有划线 → 空态给出操作指引", async () => {
		const v = makeView("纯文本，没有划线");
		await v.renderBody(v.contentEl, FILE);
		const empty = v.contentEl.querySelector(".vc-empty-state") as HTMLElement;
		expect(empty).toBeTruthy();
		expect(empty.textContent ?? "").toContain("右键");
	});

	// 用户反馈：列表缺「一次全展开」（长列表逐条点「展开全文」太累）
	it("全局展开 / 收起：两颗图标各管一件事（展开 → 全展开，收起 → 全收起）", async () => {
		const v = makeView("正文 <u>重点内容</u>\n又一处 <u>次要内容</u>");
		const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
		v.render();
		await flush();

		const rows = () => Array.from(v.contentEl.querySelectorAll<HTMLElement>(".vc-ul-text"));
		const expBtn = () => v.contentEl.querySelector<HTMLButtonElement>(".vc-ul-expandall");
		const colBtn = () => v.contentEl.querySelector<HTMLButtonElement>(".vc-ul-collapseall");
		expect(rows().length).toBe(2);
		expect(rows().every((t) => !t.classList.contains("vc-expanded"))).toBe(true);
		// 纯图标钮：没有文字，全靠 aria-label / title 说清对象（是"标记正文"，不是"头部卡片"）
		expect(expBtn()?.getAttribute("aria-label")).toContain("全部展开");
		expect(colBtn()?.getAttribute("aria-label")).toContain("全部收起");
		expect(expBtn()?.getAttribute("title")).toContain("标记正文");

		expBtn()!.click(); // 点击内部走 render()：头同步重建、列表异步重画
		await flush();
		expect(rows().every((t) => t.classList.contains("vc-expanded"))).toBe(true);

		colBtn()!.click();
		await flush();
		expect(rows().every((t) => !t.classList.contains("vc-expanded"))).toBe(true);
	});
});

/**
 * 2026-11-01 用户三条诉求的护栏：
 *   ① 复制本文全部划线内容 → 工具行「复制全部」
 *   ② 批量复选框删除 / 复制 → 每张卡一个方框 + 一条常显的批量条
 *   ③ ⋯ 在右下角（布局，见 CSS 护栏）、「展开全文」改「展开（字数）」
 *
 * 这里锁的是「点得动、删得对」：复制内容必须是每处一段；批量移除只去标记、保留文字。
 */
describe("文档划线视图 · 复制全部 / 批量操作（2026-11-01）", () => {
	/** 覆盖 clipboard：jsdom 默认没有，且 writeText 必须可断言。 */
	function mockClipboard(): jest.Mock {
		const writeText = jest.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		return writeText;
	}

	it("复制全部：把列表里每一处内容按「空行分隔」拼起来（跨行标记不被粘成一段）", async () => {
		const writeText = mockClipboard();
		const v = makeView("正文 <u>重点内容</u>\n又一处 <u>次要</u>");
		v.render(); // 工具行在 head 里，必须走整页渲染才拿得到「复制全部」
		await flush();
		const btn = v.contentEl.querySelector(".vc-ul-copyall") as HTMLButtonElement;
		expect(btn).toBeTruthy();
		btn.click();
		await flush();
		expect(writeText).toHaveBeenCalledWith("重点内容\n\n次要");
	});

	it("复制全部跟随搜索过滤：只复制列表里看得见的那几处", async () => {
		const writeText = mockClipboard();
		const v = makeView("A <u>苹果</u>\nB <u>香蕉</u>");
		v.render();
		await flush();
		const search = v.contentEl.querySelector(".vc-ul-search") as HTMLInputElement;
		search.value = "香蕉";
		search.dispatchEvent(new Event("input"));
		(v.contentEl.querySelector(".vc-ul-copyall") as HTMLButtonElement).click();
		await flush();
		expect(writeText).toHaveBeenCalledWith("香蕉");
	});

	it("每张卡有勾选框；勾上后批量条报「已选 1 处」且整卡进选中态", async () => {
		const v = makeView("正文 <u>重点</u>\n又一处 <u>次要</u>");
		await v.renderBody(v.contentEl, FILE);
		const boxes = Array.from(v.contentEl.querySelectorAll(".vc-ul-check")) as HTMLInputElement[];
		expect(boxes.length).toBe(2);
		const count = () => v.contentEl.querySelector(".vc-ul-selcount") as HTMLElement;

		boxes[0].checked = true;
		boxes[0].dispatchEvent(new Event("change"));
		expect(count().textContent).toBe("已选 1 处");
		const rows = Array.from(v.contentEl.querySelectorAll<HTMLElement>(".vc-ul-row"));
		expect(rows.filter((r) => r.classList.contains("is-checked")).length).toBe(1);
	});

	it("全选 / 取消全选 是二态：一次勾满，再点一次全清", async () => {
		const v = makeView("正文 <u>重点</u>\n又一处 <u>次要</u>");
		await v.renderBody(v.contentEl, FILE);
		const all = () => v.contentEl.querySelector(".vc-ul-selall") as HTMLButtonElement;
		const count = () => (v.contentEl.querySelector(".vc-ul-selcount") as HTMLElement).textContent;

		expect(all().textContent).toBe("全选");
		all().click();
		expect(count()).toBe("已选 2 处");
		expect(all().textContent).toBe("取消全选");
		all().click();
		expect(count()).toBe("未选");
		expect(all().textContent).toBe("全选");
	});

	it("未勾选时「复制选中 / 移除标记」置灰（点了没反应比灰着更让人困惑）", async () => {
		const v = makeView("正文 <u>重点</u>");
		await v.renderBody(v.contentEl, FILE);
		expect((v.contentEl.querySelector(".vc-ul-selcopy") as HTMLButtonElement).disabled).toBe(true);
		expect((v.contentEl.querySelector(".vc-ul-seldel") as HTMLButtonElement).disabled).toBe(true);
	});

	it("复制选中：只复制勾中的那几处", async () => {
		const writeText = mockClipboard();
		const v = makeView("A <u>苹果</u>\nB <u>香蕉</u>");
		await v.renderBody(v.contentEl, FILE);
		const boxes = Array.from(v.contentEl.querySelectorAll(".vc-ul-check")) as HTMLInputElement[];
		boxes[1].checked = true;
		boxes[1].dispatchEvent(new Event("change"));
		(v.contentEl.querySelector(".vc-ul-selcopy") as HTMLButtonElement).click();
		await flush();
		expect(writeText).toHaveBeenCalledWith("香蕉");
	});

	it("批量移除：只去标记、保留文字，一次写盘", async () => {
		const v = makeView("正文 <u>甲</u>\n另 ~~乙~~");
		v.mode = "all"; // 划线与删除线混着删，才验证得到类型区分
		v.askConfirm = async () => true; // Modal 在 jsdom 里不会真的开
		const wrote: string[] = [];
		v.app.vault.modify = async (_f: unknown, c: string) => {
			wrote.push(c);
		};
		await v.renderBody(v.contentEl, FILE);
		(v.contentEl.querySelector(".vc-ul-selall") as HTMLButtonElement).click();
		await v.removeSelected();
		expect(wrote).toEqual(["正文 甲\n另 乙"]);
		// 写完必须清空勾选（否则刷新后会"莫名其妙又勾着"）
		expect(v.selected.size).toBe(0);
	});

	it("批量移除前必须确认；点了取消就一个字节都不改", async () => {
		const v = makeView("正文 <u>甲</u>");
		v.askConfirm = async () => false;
		const modify = jest.fn();
		v.app.vault.modify = modify;
		await v.renderBody(v.contentEl, FILE);
		(v.contentEl.querySelector(".vc-ul-selall") as HTMLButtonElement).click();
		await v.removeSelected();
		expect(modify).not.toHaveBeenCalled();
	});

	it("「移除标记」按钮接的是 removeSelected（别只是灰着好看）", async () => {
		const v = makeView("正文 <u>甲</u>");
		await v.renderBody(v.contentEl, FILE);
		const spy = jest.spyOn(v, "removeSelected").mockResolvedValue(undefined);
		(v.contentEl.querySelector(".vc-ul-selall") as HTMLButtonElement).click();
		(v.contentEl.querySelector(".vc-ul-seldel") as HTMLButtonElement).click();
		expect(spy).toHaveBeenCalled();
	});
});
