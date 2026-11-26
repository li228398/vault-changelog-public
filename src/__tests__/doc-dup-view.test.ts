/** @jest-environment jsdom */
/**
 * 「本文重复」视图：**单行大段落**的展示契约
 * ------------------------------------------------------------------
 * 真实样本（2026-10-04 用户给的开普勒长段）：整篇 1098 字只有 1 行，重复的两处都在 L1。
 * 断言的就是从这个样本逼出来的展示口径：
 *   · 出现位置必须给「行·列」且两处**列号不同**（只给 L1 等于没给定位）；
 *   · 每条出现位置带**上下文摘录**，重复片段正文与两侧淡色上下文可分；
 *   · 单行场景给一条「大段落」口径提示，避免用户以为"行号写错了"。
 */
import { TFile } from "obsidian";
import { findDocDuplicates } from "../core/doc-dup";
import {
	encodeVaultDupCache,
	VAULT_DUP_CACHE_PATH,
	VAULT_DUP_CACHE_VERSION,
	vaultDupSignature,
} from "../core/doc-dup-cache";
import { DocDupView } from "../views/doc-dup-view";
import { expectCleanRender, polyfillDom } from "./_sim-dom";

polyfillDom();

/** 用户样本的缩小版：单行、中间与结尾各藏一段同样的 80 字。 */
const CHUNK =
	"后来我们知道，椭圆，与双曲线、抛物线、圆、直线、点等几何图形一样，都是圆锥曲线的特例，本质上是一致的，都可以是平方反比力场作用下物体的运动轨迹。";
const LONG_PARA = `关于第一定律，开普勒一开始考虑的轨道是卵形线。${CHUNK}用现代物理语言来说，行星绕太阳运动，其角动量守恒。然后其中重复的是：${CHUNK}`;

const FILE = {
	path: "物理/开普勒.md",
	basename: "开普勒",
	extension: "md",
	stat: { size: 1200 },
};

function mkView(): any {
	const view: any = Object.create(DocDupView.prototype);
	view.app = {
		workspace: {
			getActiveFile: () => FILE,
			getActiveViewOfType: () => null,
			on: () => ({}),
		},
		vault: { cachedRead: async () => LONG_PARA, on: () => ({}) },
	};
	view.contentEl = document.createElement("div");
	view.plugin = {
		settings: { docDupMinLength: 20, savedPhrases: [] },
		docDup: { compute: (_p: string, c: string) => findDocDuplicates(c, { minLength: 20 }) },
		hasSavedPhrase: () => false,
	};
	return view;
}

/** 等 renderBody（async）走完。 */
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe("本文重复视图 · 单行大段落", () => {
	it("只报 1 组，且两处出现都在 L1（与样本一致）", async () => {
		const view = mkView();
		view.render();
		await flush();

		expect(view.contentEl.querySelectorAll(".vc-dpr-row")).toHaveLength(1);
		const occs = Array.from(
			view.contentEl.querySelectorAll<HTMLElement>(".vc-dpr-occ"),
		) as HTMLElement[];
		expect(occs).toHaveLength(2);
	});

	it("位置用「行·列」区分，两处列号不同（只给 L1 等于没给定位）", async () => {
		const view = mkView();
		view.render();
		await flush();

		const labels = Array.from(
			view.contentEl.querySelectorAll<HTMLElement>(".vc-dpr-occ-pos"),
		).map((el) => el.textContent ?? "");
		expect(labels).toHaveLength(2);
		// `L 行:列` —— 旧写法 `L1·257` 容易被读成"1 到 257"，故改用冒号
		for (const l of labels) expect(l).toMatch(/^L1:\d+$/);
		expect(labels[0]).not.toBe(labels[1]);
	});

	it("每处出现都给字数（原文长度 + 被规则忽略的字数），组头给组内字数", async () => {
		const view = mkView();
		view.render();
		await flush();

		const lens = Array.from(
			view.contentEl.querySelectorAll<HTMLElement>(".vc-dpr-occ-len"),
		).map((el) => el.textContent ?? "");
		expect(lens.length).toBeGreaterThanOrEqual(2); // 每处至少一个「N 字」
		expect(lens.every((t) => /(\d+ 字|忽略 \d+ 字)/.test(t))).toBe(true);

		// 组头字数：各处一致给单值，不一致给区间
		const chips = Array.from(view.contentEl.querySelectorAll<HTMLElement>(".vc-dpr-chip")).map(
			(el) => el.textContent ?? "",
		);
		expect(chips.some((t) => /^(\d+ 字|每处 \d+~\d+ 字)$/.test(t))).toBe(true);
	});

	it("出现位置是两行制：位置/字数独占一行、上下文另起一行（修掉长上下文顶出卡片）", async () => {
		const view = mkView();
		view.render();
		await flush();

		const occ = view.contentEl.querySelector<HTMLElement>(".vc-dpr-occ");
		expect(occ?.querySelector(".vc-dpr-occ-head .vc-dpr-occ-pos")).not.toBeNull();
		expect(occ?.querySelector(".vc-dpr-occ-head .vc-dpr-occ-len")).not.toBeNull();
		expect(occ?.querySelector(".vc-dpr-occ-ctx")).not.toBeNull();
		// 位置不能又回到上下文里，否则两行制白改
		expect(occ?.querySelector(".vc-dpr-occ-ctx .vc-dpr-occ-pos")).toBeNull();
	});

	it("每处带上下文摘录，重复片段正文与两侧上下文可分辨", async () => {
		const view = mkView();
		view.render();
		await flush();

		const occs = Array.from(
			view.contentEl.querySelectorAll<HTMLElement>(".vc-dpr-occ"),
		) as HTMLElement[];
		for (const occ of occs) {
			const body = occ.querySelector<HTMLElement>(".vc-dpr-occ-body");
			expect(body?.textContent?.startsWith("后来我们知道")).toBe(true);
		}
		// 第一处的左侧上下文是文档开头那句，第二处是「然后其中重复的是：」→ 可区分
		const sides = occs.map(
			(o) => o.querySelector<HTMLElement>(".vc-dpr-occ-side")?.textContent ?? "",
		);
		expect(sides[0]).not.toBe(sides[1]);
	});

	it("单行场景给出「大段落」口径提示，且渲染无脏值", async () => {
		const view = mkView();
		view.render();
		await flush();

		const notes = Array.from(
			view.contentEl.querySelectorAll<HTMLElement>(".vc-dpr-note"),
		).map((n) => n.textContent ?? "");
		expect(notes.some((t) => t.includes("大段落"))).toBe(true);
		expectCleanRender(view.contentEl, "doc-dup-view");
	});
});

/** 第 5 步打磨：清单可过滤、预览可展开（大库一次可出 200 组，得能找）。 */
describe("重复片段清单 · 过滤与展开", () => {
	it("过滤框按原文 / 文件名筛选行，清空后恢复；并给条数反馈", () => {
		const view = mkView();
		const holder = document.createElement("div");
		view.contentEl.appendChild(holder);
		const run = view.attachFragFilter(holder);

		const mkRow = (text: string, file: string): HTMLElement => {
			const row = holder.createDiv({ cls: "vc-dpr-frag-row" });
			row.createDiv({ cls: "vc-dpr-frag-text", text });
			row.createSpan({ cls: "vc-dpr-frag-loc-f", text: file });
			return row;
		};
		const a = mkRow("苹果香蕉", "甲.md");
		const b = mkRow("葡萄西瓜", "乙.md");
		const input = holder.querySelector<HTMLInputElement>(".vc-dpr-frag-filter-input")!;
		const note = holder.querySelector<HTMLElement>(".vc-dpr-frag-filter-note")!;
		const hidden = (el: HTMLElement): boolean => el.classList.contains("is-hidden");

		input.value = "苹果";
		run();
		expect(hidden(a)).toBe(false);
		expect(hidden(b)).toBe(true);
		expect(note.textContent).toBe("1 / 2");

		// 按文件名也能筛
		input.value = "乙";
		run();
		expect(hidden(a)).toBe(true);
		expect(hidden(b)).toBe(false);

		// 清空恢复，且不显示条数噪声
		input.value = "";
		run();
		expect(hidden(a)).toBe(false);
		expect(hidden(b)).toBe(false);
		expect(note.textContent).toBe("");
	});

	it("预览文本可点开 / 收起，且键盘可达", () => {
		const view = mkView();
		const el = document.createElement("div");
		el.className = "vc-dpr-frag-text";
		view.makeExpandable(el);
		expect(el.getAttribute("role")).toBe("button");
		expect(el.getAttribute("tabindex")).toBe("0");

		el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(el.classList.contains("is-expanded")).toBe(true);
		el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(el.classList.contains("is-expanded")).toBe(false);

		// 键盘：Enter 也能触发
		el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		expect(el.classList.contains("is-expanded")).toBe(true);
	});
});

/** 第 5 步打磨：位置胶囊折叠 + 清单排序（信息层级）。 */
describe("重复片段清单 · 位置折叠与排序", () => {
	const loc = (i: number, path = `f${i}.md`) => ({ path, from: i, to: i + 1, line: i + 1 });

	it("位置胶囊超过上限先折叠，展开后可全看，收起再复原", () => {
		const view = mkView();
		const locs = Array.from({ length: 12 }, (_, i) => loc(i));
		const wrap: HTMLElement = view.buildLocList(locs);
		const chips = (): number =>
			wrap.querySelectorAll(".vc-dpr-frag-loc:not(.vc-dpr-frag-more)").length;

		expect(chips()).toBe(8);
		const more = wrap.querySelector<HTMLElement>(".vc-dpr-frag-more")!;
		expect(more.textContent).toContain("还有 4 处");

		more.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(chips()).toBe(12);
		expect(more.textContent).toBe("收起");

		more.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(chips()).toBe(8);
		expect(more.textContent).toContain("还有 4 处");
	});

	it("排序：影响面保持原顺序；按文件按首个命中的文件名排", () => {
		const view = mkView();
		const b = { locs: [loc(0, "b.md")] };
		const a = { locs: [loc(0, "a.md")] };
		view.fragSort = "impact";
		expect(view.sortFragGroups([b, a])).toEqual([b, a]);
		view.fragSort = "file";
		expect(view.sortFragGroups([b, a]).map((g: any) => g.locs[0].path)).toEqual(["a.md", "b.md"]);
	});
});

/**
 * 「库内概况」落盘缓存（用户 2026-10-14 拍板）
 * ------------------------------------------------------------------
 * 契约两条，缺一条这个功能就是错的：
 *   ① **重启后第一次也秒开** —— 库没变时不得读任何正文（cachedRead 调用次数 = 0）；
 *   ② **库变了必须重扫** —— 编辑 / 增删 / 改判重口径都要让缓存失效，绝不显示过期结果。
 * 另外：用了上次结果时，状态行必须说清楚（不能让人以为刚扫过）。
 */
describe("库内概况 · 落盘缓存", () => {
	/** 同一段出现两次 → 这篇内部有重复。 */
	const DUP_DOC = `${CHUNK}\n\n${CHUNK}`;

	const mkFile = (path: string, mtime: number, size: number): any => {
		const f: any = new TFile();
		f.path = path;
		f.basename = path.replace(/^.*\//, "").replace(/\.md$/, "");
		f.extension = "md";
		f.stat = { size, mtime };
		return f;
	};

	const make = (files: any[]) => {
		const read: string[] = [];
		const writes: string[] = [];
		const store: Record<string, string> = {};
		const view: any = Object.create(DocDupView.prototype);
		view.mode = "vault";
		view.contentEl = document.createElement("div");
		view.app = {
			workspace: {
				getActiveFile: () => null,
				getActiveViewOfType: () => null,
				getLeaf: () => ({ openFile: async () => {} }),
				on: () => ({}),
			},
			vault: {
				getMarkdownFiles: () => files,
				getAbstractFileByPath: (p: string) => files.find((f) => f.path === p) ?? null,
				cachedRead: async (f: any) => {
					read.push(f.path);
					return DUP_DOC;
				},
				adapter: {
					exists: async (p: string) => Object.prototype.hasOwnProperty.call(store, p),
					read: async (p: string) => store[p],
					write: async (p: string, data: string) => {
						store[p] = data;
						writes.push(p);
					},
					mkdir: async () => undefined,
				},
				on: () => ({}),
			},
		};
		view.plugin = {
			settings: { docDupMinLength: 20, docDupIgnoreLinks: true, docDupIgnored: [], savedPhrases: [] },
			docDup: { compute: (_p: string, c: string) => findDocDuplicates(c, { minLength: 20 }) },
			hasSavedPhrase: () => false,
		};
		return { view, store, read, writes };
	};

	const seed = (files: any[], hits: Array<{ path: string; groups: number; occ: number }>): string =>
		encodeVaultDupCache({
			version: VAULT_DUP_CACHE_VERSION,
			sig: vaultDupSignature({
				files: files.map((f) => ({ mtime: f.stat.mtime, size: f.stat.size })),
				minLength: 20,
				ignoreLinks: true,
				ignored: [],
			}),
			total: files.length,
			hits,
		});

	const settle = async (): Promise<void> => {
		await flush();
		await flush();
	};

	it("落盘缓存命中：库没变 → 一次正文都不读，直接出结果，并说明「用的是上次结果」", async () => {
		const files = [mkFile("甲.md", 100, 1200), mkFile("乙.md", 200, 900)];
		const { view, store, read } = make(files);
		store[VAULT_DUP_CACHE_PATH] = seed(files, [{ path: "甲.md", groups: 1, occ: 2 }]);

		view.render();
		await settle();

		expect(read).toEqual([]); // ← 本功能的核心：不读盘、不扫库
		expect(view.contentEl.querySelectorAll(".vc-dpr-vault-row")).toHaveLength(1);
		const status = view.contentEl.querySelector<HTMLElement>(".vc-dpr-note")?.textContent ?? "";
		expect(status).toContain("上次扫描结果");
	});

	it("任何一篇被编辑（mtime 变）→ 缓存失效、全量重扫并重写缓存", async () => {
		const files = [mkFile("甲.md", 100, 1200), mkFile("乙.md", 200, 900)];
		const { view, store, read, writes } = make(files);
		const before = seed(files, [{ path: "甲.md", groups: 1, occ: 2 }]);
		store[VAULT_DUP_CACHE_PATH] = before;

		files[0].stat.mtime = 101; // 旧的那篇被改了
		view.render();
		await settle();

		expect(read).toHaveLength(2); // 真的重扫了
		expect(writes).toContain(VAULT_DUP_CACHE_PATH);
		expect(store[VAULT_DUP_CACHE_PATH]).not.toBe(before); // 缓存换了签名
		expect(view.contentEl.querySelector<HTMLElement>(".vc-dpr-note")?.textContent).toContain("已扫");
	});

	it("改判重口径（最小长度）→ 缓存失效", async () => {
		const files = [mkFile("甲.md", 100, 1200)];
		const { view, store, read } = make(files);
		store[VAULT_DUP_CACHE_PATH] = seed(files, [{ path: "甲.md", groups: 1, occ: 2 }]);

		view.plugin.settings.docDupMinLength = 40;
		view.render();
		await settle();

		expect(read).toHaveLength(1);
	});

	it("缓存里的文件已不在库中 → 整体作废重扫（宁可慢，不显示过期条目）", async () => {
		const files = [mkFile("甲.md", 100, 1200)];
		const { view, store, read } = make(files);
		store[VAULT_DUP_CACHE_PATH] = seed(files, [{ path: "已删除.md", groups: 3, occ: 9 }]);

		view.render();
		await settle();

		expect(read).toHaveLength(1); // 退回重扫
		// 结果来自这次重扫（甲.md 自己在 DUP_DOC 里就有重复），绝不能是缓存里那条「已删除.md」
		const rows = view.contentEl.querySelectorAll(".vc-dpr-vault-row");
		expect(rows).toHaveLength(1);
		expect(view.contentEl.textContent).toContain("甲");
		expect(view.contentEl.textContent).not.toContain("已删除");
	});

	it("坏缓存（JSON 坏了）不致命：静默退回全量扫描", async () => {
		const files = [mkFile("甲.md", 100, 1200)];
		const { view, store, read } = make(files);
		store[VAULT_DUP_CACHE_PATH] = "{ 不是 json";

		view.render();
		await settle();

		expect(read).toHaveLength(1);
	});

	it("点「重新扫描」→ 即便缓存有效也强制重扫", async () => {
		const files = [mkFile("甲.md", 100, 1200)];
		const { view, store, read } = make(files);
		store[VAULT_DUP_CACHE_PATH] = seed(files, [{ path: "甲.md", groups: 1, occ: 2 }]);

		view.render();
		await settle();
		expect(read).toEqual([]); // 先确认走的是缓存

		const rescan = view.contentEl.querySelector<HTMLElement>(".vc-dpr-vault-bar button")!;
		rescan.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		await settle();

		expect(read).toHaveLength(1);
	});
});
