/**
 * @jest-environment jsdom
 */

// 移动端「选段即弹」菜单 · 契约
// ------------------------------------------------------------------
// 锁的是"用不动 / 写坏正文"这两类，不是像素：
//   - **只在触摸设备弹**：桌面选了字弹贴底菜单会挡住内容（桌面本来就有右键菜单）
//   - **贴底走块动作条那一档**（`.vc-bmenu.is-mobile`），不自己算坐标
//   - 五个主按钮 +「⋯ 更多」；置灰必须写清原因（规范 §10#3：不静默失败）
//   - 写正文前**校验快照**：这段文本变了就整轮取消（§29.1 同口径：宁可不动也不写坏）
//   - 自己发出的选区 / 正文事务要打注解 —— 否则"点完下划线立刻又弹一次"

import * as fs from "node:fs";
import * as path from "node:path";
import { polyfillDom } from "./_sim-dom";
import type { BlockMenuAction } from "../ui/block-menu";
import { closeBlockMenu } from "../ui/block-menu";
import { SelectionMenuHost } from "../ui/selection-menu";
import { toggleUnderlineText } from "../core/underline";

polyfillDom();

/** 假插件：只提供 selection-menu 会用到的那些成员。 */
function mkPlugin(over: Record<string, unknown> = {}): unknown {
	const base = {
		settings: { selectionMenuOnSelect: true, blockOpsEnabled: true },
		app: {
			plugins: { plugins: { "obsidian-highlight-blocks": {} } },
			commands: { findCommand: () => ({ id: "obsidian-highlight-blocks:highlight-blocks-add" }) },
			workspace: { getLeavesOfType: () => [] },
		},
		hasSavedPhrase: () => false,
		addSavedPhrase: jest.fn(async () => ({ ok: true })),
		activateView: jest.fn(async () => {}),
	};
	return { ...base, ...over, settings: { ...base.settings, ...((over.settings as object) ?? {}) } };
}

/** 只够 `evaluate` 用的假 CM6 视图。 */
function mkEvalView(doc: string, from: number, to: number): unknown {
	return {
		composing: false,
		state: {
			doc: { length: doc.length },
			selection: { main: { from, to, empty: from === to } },
			sliceDoc: (a: number, b: number) => doc.slice(a, b),
		},
		dispatch: jest.fn(),
		focus: jest.fn(),
	};
}

function acts(host: unknown, snap: { from: number; to: number; text: string }): BlockMenuAction[] {
	return (host as { primaryActions: (v: unknown, s: unknown) => BlockMenuAction[] }).primaryActions(
		{},
		snap,
	);
}

afterEach(() => {
	closeBlockMenu();
	document.body.classList.remove("is-mobile");
});

describe("触发范围：只在触摸设备", () => {
	it("桌面（无 is-mobile）不弹；移动端弹，且是贴底档", () => {
		const host: any = new SelectionMenuHost(mkPlugin() as never);
		const view = mkEvalView("abcdefghij", 0, 5);

		host.evaluate(view);
		expect(document.querySelector(".vc-bmenu")).toBeNull();

		document.body.classList.add("is-mobile");
		host.evaluate(view);
		const el = document.querySelector(".vc-bmenu") as HTMLElement | null;
		expect(el).not.toBeNull();
		expect(el!.classList.contains("is-mobile")).toBe(true);
		expect(document.body.classList.contains("vc-bmenu-open")).toBe(true);
		expect(el!.querySelector(".vc-bmenu-title")!.textContent).toBe("已选 5 字");
		// 同一套 DOM 两个入口：读屏名字要能与"块操作"区分
		expect(el!.getAttribute("aria-label")).toBe("选段操作");
	});

	it("关掉设置开关后即便在移动端也不弹", () => {
		const host: any = new SelectionMenuHost(
			mkPlugin({ settings: { selectionMenuOnSelect: false } }) as never,
		);
		document.body.classList.add("is-mobile");
		host.evaluate(mkEvalView("abcdefghij", 0, 5));
		expect(document.querySelector(".vc-bmenu")).toBeNull();
	});

	it("空选区 / 超长选区都不弹", () => {
		const host: any = new SelectionMenuHost(mkPlugin() as never);
		document.body.classList.add("is-mobile");
		host.evaluate(mkEvalView("abcdefghij", 3, 3)); // 光标，没有选内容
		expect(document.querySelector(".vc-bmenu")).toBeNull();
		const long = "字".repeat(2001);
		host.evaluate(mkEvalView(long, 0, long.length));
		expect(document.querySelector(".vc-bmenu")).toBeNull();
	});
});

describe("按钮清单与置灰原因", () => {
	it("五个主按钮 +「⋯ 更多」，顺序与分组固定", () => {
		const host: any = new SelectionMenuHost(mkPlugin() as never);
		const list = acts(host, { from: 0, to: 20, text: "a".repeat(20) });
		expect(list.map((a) => a.id)).toEqual([
			"copy",
			"search",
			"underline",
			"highlight",
			"baseline",
			"more",
		]);
		expect(list.map((a) => a.group)).toEqual(["读", "读", "标", "标", "标", "改"]);
		expect(list.find((a) => a.id === "more")!.keepOpen).toBe(true);
	});

	it("「⋯ 更多」里是 返回 / 删除线 / 加入待查片段 / 块操作…", () => {
		const host: any = new SelectionMenuHost(mkPlugin() as never);
		const more = host.moreActions({}, { from: 0, to: 20, text: "a".repeat(20) });
		expect(more.map((a: BlockMenuAction) => a.id)).toEqual([
			"back",
			"strike",
			"saved-phrase",
			"block-ops",
		]);
	});

	it("基准片段：短于 12 字 / 长于 500 字都置灰，且写明原因", () => {
		const host: any = new SelectionMenuHost(mkPlugin() as never);
		const short = acts(host, { from: 0, to: 5, text: "abcde" }).find(
			(a) => a.id === "baseline",
		)!;
		expect(short.disabled).toBe(true);
		expect(short.title).toContain("12");

		const longText = "a".repeat(501);
		const long = acts(host, { from: 0, to: 501, text: longText }).find(
			(a) => a.id === "baseline",
		)!;
		expect(long.disabled).toBe(true);
		expect(long.title).toContain("500");

		const ok = acts(host, { from: 0, to: 20, text: "a".repeat(20) }).find(
			(a) => a.id === "baseline",
		)!;
		expect(ok.disabled).toBeFalsy();
	});

	it("创建高亮块：对方插件不在 / 命令被隐藏 → 置灰并说明（不静默失败）", () => {
		const noPlugin: any = new SelectionMenuHost(
			mkPlugin({ app: { plugins: { plugins: {} }, commands: { findCommand: () => undefined } } }) as never,
		);
		const a1 = acts(noPlugin, { from: 0, to: 20, text: "a".repeat(20) }).find(
			(x) => x.id === "highlight",
		)!;
		expect(a1.disabled).toBe(true);
		expect(a1.title).toContain("高亮块");

		const hidden: any = new SelectionMenuHost(
			mkPlugin({ app: { plugins: { plugins: { "obsidian-highlight-blocks": {} } }, commands: { findCommand: () => undefined } } }) as never,
		);
		const a2 = acts(hidden, { from: 0, to: 20, text: "a".repeat(20) }).find(
			(x) => x.id === "highlight",
		)!;
		expect(a2.disabled).toBe(true);
		expect(a2.title).toContain("隐藏");
	});

	it("块操作总开关关着时，「⋯ 更多」里的「块操作…」置灰并说明", () => {
		const host: any = new SelectionMenuHost(
			mkPlugin({ settings: { blockOpsEnabled: false } }) as never,
		);
		const more = host.moreActions({}, { from: 0, to: 20, text: "a".repeat(20) });
		const b = more.find((a: BlockMenuAction) => a.id === "block-ops") as BlockMenuAction;
		expect(b.disabled).toBe(true);
		expect(b.title).toContain("块操作");
	});

	it("已在待查片段里的文本：该按钮置灰", () => {
		const host: any = new SelectionMenuHost(
			mkPlugin({ hasSavedPhrase: () => true }) as never,
		);
		const more = host.moreActions({}, { from: 0, to: 20, text: "a".repeat(20) });
		const s = more.find((a: BlockMenuAction) => a.id === "saved-phrase") as BlockMenuAction;
		expect(s.disabled).toBe(true);
	});
});

describe("写正文前校验快照", () => {
	it("这段文本被改过 → 一次 dispatch 都不发（宁可不动，也不写坏）", () => {
		const host: any = new SelectionMenuHost(mkPlugin() as never);
		const view: any = mkEvalView("hello world", 0, 5);
		host.replaceSelection(view, { from: 0, to: 5, text: "HELLO" }); // 大小写不符
		expect(view.dispatch).not.toHaveBeenCalled();
	});

	it("对得上才写：下划线包住选区、一次事务、选区跟着新文本", () => {
		const host: any = new SelectionMenuHost(mkPlugin() as never);
		const view: any = mkEvalView("hello world", 0, 5);
		host.replaceSelection(view, { from: 0, to: 5, text: "hello" }, toggleUnderlineText("hello"));

		// 第一次是"把选区放回去"，第二次才是改写
		expect(view.dispatch).toHaveBeenCalledTimes(2);
		const change = view.dispatch.mock.calls[1][0];
		expect(change.changes).toEqual({
			from: 0,
			to: 5,
			insert: toggleUnderlineText("hello"),
		});
		expect(change.selection.anchor).toBe(0);
	});
});

describe("源码护栏（防回退）", () => {
	const src = fs.readFileSync(
		path.resolve(__dirname, "../ui/selection-menu.ts"),
		"utf8",
	);

	it("触发与定位都走既有实现：isTouchLike + 贴底档 mobile:true", () => {
		expect(src).toContain("isTouchLike()");
		expect(src).toContain("mobile: true");
	});

	it("自己发出的选区/正文事务必须打注解并跳过，避免动作后立刻又弹", () => {
		expect(src).toContain("selfDispatch.of(true)");
		expect(src).toContain("isSelfTransaction(u)");
	});

	it("设置默认值必须落在 DEFAULT_SETTINGS 里（默认开）", () => {
		const settings = fs.readFileSync(path.resolve(__dirname, "../settings.ts"), "utf8");
		expect(settings).toContain("selectionMenuOnSelect: true");
		expect(settings).toContain("selectionMenuOnSelect?: boolean;");
	});
});
