/** @jest-environment jsdom */
/**
 * 「重复片段」编辑器内高亮：**管线接通**与**计数与上色解耦**的回归护栏
 * ------------------------------------------------------------------
 * 起因（2026-10-04 用户实测）：复制一段内容到笔记里做测试「没有任何变化」。
 * 排查结论是开关默认关 + 开关藏设置页第三层，而不是算法或装饰坏了 —— 但"默认关闭"这件事
 * 恰好会掩盖「管线到底通不通」，所以这里把整条链路与两种开关状态都钉住：
 *   开关开 → 判重 → 下发非空 DecorationSet → 区间带同组调色板类名与悬停提示
 *   开关关 → **仍然计算**（状态栏要报数）但不下发装饰
 * 另覆盖状态栏：有重复才显示、文案随结果更新、点击跳视图。
 */
import { DocDupManager, planDocDupMarks } from "../ui/doc-dup-decor";
import { polyfillDom } from "./_sim-dom";

// 状态栏用例要用到 Obsidian 注入到 HTMLElement 原型上的 addClass / setText / toggleClass
polyfillDom();

/** 归一化后 > 20 字的句子，保证超过默认阈值。 */
const SENTENCE = "这一段文字是用来测试文档内重复片段高亮的它足够长以便超过默认阈值";
/** 被测文件的路径（状态栏只反映"当前打开的这一篇"，故假 app 的 activeFile 要与之一致）。 */
const ACTIVE = "笔记.md";

function mkPlugin(enabled: boolean): any {
	return {
		settings: { docDupHighlight: enabled, docDupMinLength: 20, trackExtensions: ["md"] },
		app: {
			workspace: {
				getLeavesOfType: () => [],
				getActiveViewOfType: () => ({ file: { path: ACTIVE } }),
			},
		},
		addStatusBarItem: () => document.createElement("div"),
	};
}

function mkView(content: string): { view: any; dispatched: any[] } {
	const dispatched: any[] = [];
	const view = {
		state: { doc: { toString: () => content } },
		dispatch: (tr: any) => dispatched.push(tr),
	};
	return { view, dispatched };
}

/** 走一次「计算 + 下发」内部通道（去抖入口在单测里不好等，直接驱动同一函数）。 */
function applyOnce(content: string, enabled = true): { mgr: DocDupManager; dispatched: any[] } {
	const mgr = new DocDupManager(mkPlugin(enabled) as never);
	const { view, dispatched } = mkView(content);
	(mgr as unknown as { apply: (p: string, v: unknown) => void }).apply(ACTIVE, view);
	return { mgr, dispatched };
}

function decorationsOf(dispatched: any[]): any {
	expect(dispatched).toHaveLength(1);
	// CM6 的 TransactionSpec.effects 允许「单个 effect」或「数组」两种写法，我们只传单个
	const effects = dispatched[0].effects;
	return Array.isArray(effects) ? effects[0].value : effects.value;
}

describe("重复片段高亮 · 管线接通", () => {
	it("文档内确有重复 → 下发与出现次数一致的区间装饰", () => {
		const { dispatched } = applyOnce(`${SENTENCE}\n\n${SENTENCE}`);
		expect(decorationsOf(dispatched).size).toBe(2);
	});

	it("区间带同组调色板类名与「与第 N 行重复」悬停提示，且按 from 升序不交叠", () => {
		const { mgr } = applyOnce(`${SENTENCE}\n\n${SENTENCE}`);
		const marks = planDocDupMarks(mgr.get(ACTIVE)!);
		expect(marks).toHaveLength(2);
		expect(marks[0].cls).toBe("vc-dupfrag vc-dupfrag-1");
		expect(marks[1].cls).toBe("vc-dupfrag vc-dupfrag-1"); // 同组同色
		expect(marks[0].title).toBe("与第 3 行重复");
		expect(marks[1].title).toBe("与第 1 行重复");
		// 升序且不交叠（CM6 的 mark 装饰硬要求）
		expect(marks[0].from).toBeLessThan(marks[1].from);
		expect(marks[0].to).toBeLessThanOrEqual(marks[1].from);
	});

	it("不同组用不同调色板档位（列表色条与正文颜色一一对应）", () => {
		const a = "第一组重复内容是一段足够长的中文用来测试调色板分组";
		const b = "第二组重复内容是另一段足够长的中文用来测试调色板分组";
		const x = "中间夹一段无关的独特内容避免两组连成一片";
		const { mgr } = applyOnce(`${a}\n\n${a}\n\n${x}\n\n${b}\n\n${b}`);
		const clss = [...new Set(planDocDupMarks(mgr.get(ACTIVE)!).map((m) => m.cls))];
		expect(clss).toHaveLength(2);
		expect(clss).toContain("vc-dupfrag vc-dupfrag-1");
		expect(clss).toContain("vc-dupfrag vc-dupfrag-2");
	});

	it("没有重复 → 装饰为空（不是报错、也不是残留）", () => {
		const { dispatched } = applyOnce(`${SENTENCE}\n\n另一段完全不同的内容所以不该被判成重复片段哦。`);
		expect(decorationsOf(dispatched).size).toBe(0);
	});

	it("大文档（>300KB）不下发装饰，但结果仍进缓存供侧栏用", () => {
		const big = `${"甲".repeat(300 * 1024)}\n\n${"甲".repeat(1000)}`;
		const { mgr, dispatched } = applyOnce(big);
		expect(decorationsOf(dispatched).size).toBe(0);
		expect(mgr.get(ACTIVE)).not.toBeNull();
	});
});

describe("重复片段高亮 · 开关状态与去抖入口", () => {
	afterEach(() => jest.useRealTimers());

	it("开关关闭 → 仍然计算（状态栏要报数）但不下发装饰", () => {
		jest.useFakeTimers();
		const mgr = new DocDupManager(mkPlugin(false) as never);
		const { view, dispatched } = mkView(`${SENTENCE}\n\n${SENTENCE}`);
		mgr.schedule(ACTIVE, view);
		expect(mgr.get(ACTIVE)).toBeNull(); // 去抖期间尚未计算
		jest.advanceTimersByTime(500);
		expect(mgr.get(ACTIVE)?.groups).toHaveLength(1); // 算了
		expect(decorationsOf(dispatched).size).toBe(0); // 但没上色
	});

	it("开关打开 → 同一路径下会下发非空装饰", () => {
		jest.useFakeTimers();
		const mgr = new DocDupManager(mkPlugin(true) as never);
		const { view, dispatched } = mkView(`${SENTENCE}\n\n${SENTENCE}`);
		mgr.schedule(ACTIVE, view);
		jest.advanceTimersByTime(500);
		expect(decorationsOf(dispatched).size).toBe(2);
	});

	it("非笔记扩展名不调度（md 之外不判重）", () => {
		jest.useFakeTimers();
		const mgr = new DocDupManager(mkPlugin(true) as never);
		const { view, dispatched } = mkView(`${SENTENCE}\n\n${SENTENCE}`);
		mgr.schedule("运行日志.txt", view);
		jest.advanceTimersByTime(1000);
		expect(dispatched).toHaveLength(0);
		expect(mgr.get("运行日志.txt")).toBeNull();
	});
});

describe("重复片段高亮 · 状态栏计数", () => {
	function mkStatusPlugin(): { plugin: any; el: HTMLElement } {
		const plugin = mkPlugin(true);
		const el = document.createElement("div");
		plugin.addStatusBarItem = () => el;
		return { plugin, el };
	}

	it("没有重复 → 状态栏隐藏；有重复 → 显示「重复 N 组」", () => {
		const { plugin, el } = mkStatusPlugin();
		const mgr = new DocDupManager(plugin as never);
		mgr.attachStatusBar(() => {});

		mgr.compute(ACTIVE, "完全不一样的短文本，没有任何重复。");
		expect(el.classList.contains("is-off")).toBe(true);

		mgr.compute(ACTIVE, `${SENTENCE}\n\n${SENTENCE}`);
		expect(el.textContent).toBe("重复 1 组");
		expect(el.classList.contains("is-off")).toBe(false);
	});

	it("点击状态栏会调起「本文重复」视图（由外部注入回调）", () => {
		const { plugin, el } = mkStatusPlugin();
		const mgr = new DocDupManager(plugin as never);
		let opened = 0;
		mgr.attachStatusBar(() => {
			opened++;
		});
		el.click();
		expect(opened).toBe(1);
	});

	it("其它文件的判重结果不污染状态栏（只反映当前打开的这一篇）", () => {
		const { plugin, el } = mkStatusPlugin();
		const mgr = new DocDupManager(plugin as never);
		mgr.attachStatusBar(() => {});
		mgr.compute("别的笔记.md", `${SENTENCE}\n\n${SENTENCE}`);
		expect(el.textContent).toBe("重复"); // 仍是初始文案，没被改写
	});
});
