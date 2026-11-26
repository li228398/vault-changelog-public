/** @jest-environment jsdom */
/**
 * VC-21 机器审查第 1 轮转任务：时间跨文档大纲「状态矩阵」仿真护栏。
 *
 * 审查结论：该视图 1616 行 / 58 方法 / 23 私有字段，没查出运行时 bug，
 * 但「功能偏多」意味着状态组合多。这里把 docScope × 分组形态 × 有无数据
 * 的组合一次钉住，防止以后改其中一个维度时另一个维度静默白屏。
 *
 * 桩按 .codebuddy/memory/机器审查工作方法.md §4 对齐 Obsidian 行为（cachedRead / metadataCache.on）。
 */
import { polyfillDom } from "./_sim-dom";
import { OutlineByDateView } from "../views/outline-by-date-view";
import { dateKey } from "../utils/date";

polyfillDom();

const TODAY = dateKey(new Date());

interface Ev { id: string; date: string; paths: string[]; note?: string; level?: number; status?: string; source?: string; }

function memEvents(initial: Ev[] = []) {
	let store: Ev[] = [...initial];
	return {
		load: async () => [...store],
		add: async (e: Ev) => { store.push(e); },
		remove: async (id: string) => { store = store.filter((x) => x.id !== id); },
		update: async (id: string, patch: Partial<Ev>) => {
			const i = store.findIndex((x) => x.id === id);
			if (i >= 0) store[i] = { ...store[i], ...patch };
		},
	};
}

function mockPlugin(events: ReturnType<typeof memEvents>, groupMode: "file" | "timeline", calCollapsed: boolean) {
	const app: any = {
		vault: {
			adapter: { exists: async () => false, read: async () => "", write: async () => {} },
			getAbstractFileByPath: () => null,
			cachedRead: async () => "",
		},
		workspace: { getActiveFile: () => null },
		metadataCache: { on: () => ({}) },
	};
	return {
		app,
		changeSource: null, // 后端未就绪也要优雅降级（既有契约）
		events,
		settings: {
			outlineCalCollapsed: calCollapsed,
			outlineCollapsedFiles: [],
			outlineGroupMode: groupMode,
			headCollapsed: {},
		},
		saveSettings: async () => {},
		snapshot: null,
	} as any;
}

async function openView(plugin: any): Promise<OutlineByDateView> {
	const view: any = new OutlineByDateView({} as any, plugin);
	view.app = plugin.app;
	view.contentEl = document.createElement("div");
	view.contentEl.className = "view-content";
	view.containerEl = document.createElement("div");
	view.registerEvent = () => {};
	await view.onOpen();
	for (let i = 0; i < 5; i++) await Promise.resolve();
	await new Promise((r) => setTimeout(r, 0));
	return view as OutlineByDateView;
}

function text(v: OutlineByDateView): string {
	return ((v as any).contentEl as HTMLElement).textContent ?? "";
}

const WITH_DATA: Ev[] = [
	{ id: "e1", date: TODAY, paths: ["a.md"], note: "当天收录的一条大纲", level: 2, status: "confirmed", source: "auto" },
];

afterEach(async () => { await new Promise((r) => setTimeout(r, 0)); });

describe("VC-21 · docScope × 分组形态 × 有无数据 状态矩阵", () => {
	const scopes = ["all", "current"] as const;
	const modes = ["file", "timeline"] as const;
	const dataSets = [[], WITH_DATA] as const;

	for (const scope of scopes) {
		for (const mode of modes) {
			for (const [di, data] of dataSets.entries()) {
				it(`${scope} / ${mode} / ${di ? "有数据" : "空库"} → 不白屏、不报加载失败、筛选段控件常在`, async () => {
					const plugin = mockPlugin(memEvents(data), mode, false);
					const v = await openView(plugin);
					(v as any).docScope = scope;
					await (v as any).render();
					const t = text(v);
					expect(t.length).toBeGreaterThan(0);
					expect(t).not.toContain("加载失败");
					expect(t).toContain("全库");
					expect(t).toContain("本文档");
					if (scope === "current") expect(t).toContain("请先打开一篇 Markdown 笔记");
				});
			}
		}
	}

	it("calCollapsed=true 起始态也能渲染，不因日历收起而丢内容", async () => {
		const v = await openView(mockPlugin(memEvents(WITH_DATA), "file", true));
		const t = text(v);
		expect(t.length).toBeGreaterThan(0);
		expect(t).not.toContain("加载失败");
	});

	it("setDocScope 往返切换后，选中日期与分组形态保留（审查判定为设计，固化成契约）", async () => {
		const plugin = mockPlugin(memEvents(WITH_DATA), "timeline", false);
		const v: any = await openView(plugin);
		const before = { selected: v.selected, year: v.year, month: v.month };
		v.setDocScope("current");
		v.setDocScope("all");
		expect(v.docScope).toBe("all");
		expect(v.selected).toBe(before.selected);
		expect(v.year).toBe(before.year);
		expect(v.month).toBe(before.month);
		expect(v.groupMode).toBe("timeline");
		expect(plugin.settings.outlineGroupMode).toBe("timeline");
	});
});
