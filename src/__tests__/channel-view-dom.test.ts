/**
 * @jest-environment jsdom
 *
 * 频道视图 DOM 级回归（2026-11-22）。
 *
 * 只测"渲染出来之后真正发生了什么"：
 *   ① 卡片只做扫读、三个出口真的画在右侧预览里（不是只有 state 对）；
 *   ② 「稍后」只写 `计划日期` —— 绝不顺手改阅读状态（点开≠读完）；
 *   ③ 「不再推荐」只写频道本地排除表，不碰 frontmatter；
 *   ④ 已读的笔记点开时**不写任何字段**（否则阅读统计被"点开一下"污染）。
 *
 * 做法同 card-workspace-dom：绕开 ItemView 构造（要 Obsidian leaf），
 * 用 `Object.create(原型)` 造实例 + 手工灌最小状态。
 */
import { TFile } from "obsidian";
import { ChannelView } from "../views/channel-view";
import type { DocMeta } from "../core/search-filter";
import type { ChannelDef } from "../core/channel-model";

function polyfillObsidianDom(): void {
	const p: any = HTMLElement.prototype;
	if (p.__vcPolyfilled) return;
	p.__vcPolyfilled = true;
	const applyOpts = (el: HTMLElement, o: any): HTMLElement => {
		if (o?.cls) for (const c of String(o.cls).split(/\s+/).filter(Boolean)) el.classList.add(c);
		if (o?.text !== undefined) el.textContent = o.text;
		if (o?.attr) for (const [k, v] of Object.entries(o.attr)) el.setAttribute(k, String(v));
		if (o?.type) (el as HTMLInputElement).type = o.type;
		if (o?.value !== undefined) (el as HTMLInputElement).value = o.value;
		if (o?.placeholder) (el as HTMLInputElement).placeholder = o.placeholder;
		return el;
	};
	p.createEl = function (tag: string, o?: any): HTMLElement {
		const el = applyOpts(document.createElement(tag), o);
		this.appendChild(el);
		return el;
	};
	p.createDiv = function (o?: any): HTMLElement {
		return this.createEl("div", o);
	};
	p.createSpan = function (o?: any): HTMLElement {
		return this.createEl("span", o);
	};
	p.empty = function (): void {
		this.replaceChildren();
	};
	p.setText = function (t: string): void {
		this.textContent = t;
	};
	p.addClass = function (c: string): void {
		for (const x of c.split(/\s+/).filter(Boolean)) this.classList.add(x);
	};
	p.removeClass = function (c: string): void {
		for (const x of c.split(/\s+/).filter(Boolean)) this.classList.remove(x);
	};
	p.toggleClass = function (c: string, on?: boolean): boolean {
		const want = on === undefined ? !this.classList.contains(c) : on;
		if (want) this.classList.add(c);
		else this.classList.remove(c);
		return want;
	};
	// jsdom 不做布局，clientWidth 恒为 0 → 视图永远判成「窄屏、无第三栏」。
	// 这里给一个固定宽屏尺寸，让「宽屏右侧预览」这条真实分支能被测到。
	if (!p.__vcLayout) {
		p.__vcLayout = true;
		Object.defineProperty(p, "clientWidth", { configurable: true, get: () => 1200 });
		Object.defineProperty(p, "clientHeight", { configurable: true, get: () => 800 });
	}
}

function meta(path: string, patch: Partial<DocMeta> = {}): DocMeta {
	return {
		path,
		ctime: 1,
		mtime: Date.parse("2026-11-20T10:00:00"),
		tags: ["关键词/政治"],
		status: "未读",
		rating: 0,
		progress: 0,
		idle: false,
		overdue: false,
		...patch,
	};
}

function tfile(path: string): TFile {
	const f = Object.create(TFile.prototype) as any;
	f.path = path;
	f.extension = "md";
	f.stat = { ctime: 1, mtime: 2 };
	return f as TFile;
}

interface Harness {
	view: any;
	written: Record<string, unknown>[];
	opened: string[];
	settings: any;
}

function makeView(feed: DocMeta[], opts: { fm?: Record<string, unknown> } = {}): Harness {
	polyfillObsidianDom();
	if (!(global as any).CSS) (global as any).CSS = { escape: (s: string) => s };

	const files = new Map<string, TFile>();
	for (const m of feed) files.set(m.path, tfile(m.path));

	const def: ChannelDef = {
		id: "domain:政治",
		name: "政治",
		source: "domain",
		domain: { roots: ["关键词"], name: "政治" },
		chips: [{ id: "t", kind: "tag", value: "关键词/政治" }],
		sort: "recent",
		batchSize: 30,
	};

	const written: Record<string, unknown>[] = [];
	const opened: string[] = [];
	const settings: any = {
		channels: [],
		channelMuted: {},
		channelPrefs: {},
		channelViewCounts: {},
		channelPeekCounts: {},
		channelLastId: def.id,
		kmTagRoots: ["关键词"],
	};

	const app: any = {
		vault: {
			getMarkdownFiles: () => [...files.values()],
			getAbstractFileByPath: (p: string) => files.get(p) ?? null,
			cachedRead: async () => "第一行正文\n第二行正文\n第三行不该出现",
			on: () => ({}),
		},
		metadataCache: {
			getFileCache: () => ({
				frontmatter: opts.fm ?? { 阅读状态: "已读" },
				tags: [{ tag: "#关键词/政治" }],
			}),
		},
		fileManager: {
			processFrontMatter: async (_f: unknown, fn: (fm: any) => void) => {
				const fm: Record<string, unknown> = {};
				fn(fm);
				written.push(fm);
			},
		},
		workspace: {
			getLeaf: () => ({
				openFile: async (f: TFile) => {
					opened.push(f.path);
				},
			}),
			getLeavesOfType: () => [],
		},
	};

	const plugin: any = {
		app,
		settings,
		saveSettings: async () => {},
		activateView: async () => {},
	};

	const view: any = Object.create(ChannelView.prototype);
	view.plugin = plugin;
	view.app = app;
	view.contentEl = document.createElement("div");
	view.metas = feed;
	view.derived = [{ def, count: feed.length }];
	view.channels = [def];
	view.feeds = new Map([[def.id, feed]]);
	view.activeId = def.id;
	view.summaryCache = new Map();
	view.summarizing = new Set();
	view.sessionHidden = new Map();
	// 预览（右侧第三栏）：类字段初始化器在 Object.create 下不跑，手工补齐
	view.peekPath = null;
	view.peekSeq = 0;
	view.peekCache = new Map();
	view.peekComp = null;
	view.shown = 30;
	view.loading = false;
	view.error = null;
	view.moreDomains = false;
	view.navOpen = false;
	view.narrowApplied = null;
	view.renderSeq = 0;
	view.closed = false;
	view.sizeObserver = null;
	return { view, written, opened, settings };
}

function actButton(root: ParentNode, label: string): HTMLButtonElement {
	const btn = Array.from(root.querySelectorAll<HTMLButtonElement>(".vc-ch-act")).find(
		(b) => b.getAttribute("aria-label") === label,
	);
	if (!btn) throw new Error(`没找到动作按钮：${label}`);
	return btn;
}

/** 宽屏：点卡片 → 右侧第三栏出预览，三个出口在预览里。 */
function openPeek(view: any): HTMLElement {
	const card = view.contentEl.querySelector<HTMLElement>(".vc-ch-card")!;
	card.click();
	const acts = view.contentEl.querySelector<HTMLElement>(".vc-ch-peek-acts");
	if (!acts) throw new Error("没找到右侧预览的三个出口");
	return acts;
}

describe("频道视图：卡片与右侧预览的出口", () => {
	it("画出频道行 + 卡片；卡片本身不再放动作按钮", () => {
		// 3 篇才过「领域频道 ≥3」门槛，否则会收进「更多领域」折叠
		const { view } = makeView([meta("a.md"), meta("b.md"), meta("c.md")]);
		view.render();
		expect(view.contentEl.querySelectorAll(".vc-ch-nav-row")).toHaveLength(1);
		const cards = view.contentEl.querySelectorAll<HTMLElement>(".vc-ch-card");
		expect(cards).toHaveLength(3);
		// 动作是"读完预览之后"的决定 → 归右侧预览，卡片只负责扫读
		expect(cards[0].querySelectorAll(".vc-ch-act")).toHaveLength(0);
	});

	it("选中一条 → 右侧预览给出三个出口（+ 收起图标）", () => {
		const { view } = makeView([meta("a.md"), meta("b.md"), meta("c.md")]);
		view.render();
		const acts = openPeek(view);
		const labels = Array.from(acts.querySelectorAll(".vc-ch-act")).map((b) =>
			b.getAttribute("aria-label"),
		);
		expect(labels).toEqual(["打开细读", "稍后", "不再推荐", "收起预览"]);
		// 选中的卡片要有选中态（否则用户不知道预览的是哪一条）
		expect(view.contentEl.querySelectorAll(".vc-ch-card.is-selected")).toHaveLength(1);
	});

	it("打开预览记次数；单纯重绘不重复计数（2026-11-23）", () => {
		const { view, settings } = makeView([meta("a.md"), meta("b.md"), meta("c.md")]);
		view.render();
		openPeek(view);
		expect(settings.channelPeekCounts["a.md"]).toBe(1);
		expect(view.contentEl.querySelector(".vc-ch-peek-meta")?.textContent).toContain("预览 1 次");
		view.render();
		expect(settings.channelPeekCounts["a.md"]).toBe(1);
	});

	it("「稍后」只写计划日期（不碰阅读状态）", async () => {
		const { view, written } = makeView([meta("a.md"), meta("b.md")]);
		view.render();
		actButton(openPeek(view), "稍后").click();
		await new Promise((r) => setTimeout(r, 0));
		expect(written).toHaveLength(1);
		expect(Object.keys(written[0])).toEqual(["计划日期"]);
		expect(String(written[0]["计划日期"])).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		// 本次会话内立刻从流里移出
		expect(view.contentEl.querySelectorAll(".vc-ch-card")).toHaveLength(1);
	});

	it("「不再推荐」写本地排除表，不写 frontmatter", async () => {
		const { view, written, settings } = makeView([meta("a.md")]);
		view.render();
		actButton(openPeek(view), "不再推荐").click();
		await new Promise((r) => setTimeout(r, 0));
		expect(written).toHaveLength(0);
		expect(settings.channelMuted["domain:政治"]).toHaveLength(1);
		expect(settings.channelMuted["domain:政治"][0].path).toBe("a.md");
		expect(settings.channelMuted["domain:政治"][0].until).toBeGreaterThan(Date.now());
		expect(view.contentEl.querySelectorAll(".vc-ch-card")).toHaveLength(0);
	});

	it("已读笔记点开时不写任何字段（点开 ≠ 读完）", async () => {
		const { view, written, opened } = makeView([meta("a.md", { status: "已读" })], {
			fm: { 阅读状态: "已读" },
		});
		view.render();
		actButton(openPeek(view), "打开细读").click();
		await new Promise((r) => setTimeout(r, 0));
		expect(opened).toEqual(["a.md"]);
		expect(written).toHaveLength(0);
	});

	it("追加下一批：只往后加，不重绘、不重复", async () => {
		const feed = Array.from({ length: 5 }, (_, i) => meta(`n${i}.md`));
		const { view } = makeView(feed);
		view.channels[0].batchSize = 2;
		view.shown = 2;
		view.render();
		const before = view.contentEl.querySelectorAll(".vc-ch-card");
		expect(before).toHaveLength(2);
		const firstCard = before[0];

		view.appendMore();
		const after = view.contentEl.querySelectorAll<HTMLElement>(".vc-ch-card");
		expect(after).toHaveLength(4);
		// 原来的节点还在（说明是追加，不是整页重绘）
		expect(after[0]).toBe(firstCard);
		// 追加的卡片在「更多」提示之前
		const hint = view.contentEl.querySelector(".vc-ch-more");
		expect(hint?.previousElementSibling?.classList.contains("vc-ch-card")).toBe(true);
		expect(new Set(Array.from(after).map((c) => c.dataset.path)).size).toBe(4);
	});

	it("空频道给空态，不是白屏", () => {
		const { view } = makeView([]);
		view.render();
		expect(view.contentEl.querySelector(".vc-empty-state")).not.toBeNull();
	});
});
