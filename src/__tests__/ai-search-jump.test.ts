/** @jest-environment jsdom */
/**
 * 高级搜索 · 点击结果跳转定位（阅读模式 / 编辑模式 / 新标签 eState）
 * ------------------------------------------------------------------
 * 断言的「结构契约」（2026-09-22 血案回归：用户实测"跳过去停在文档顶部、正文还没渲染"）：
 *   · 阅读模式（preview）**没有 editor**（真机访问 editor getter 会抛异常）→
 *     必须走 `leaf.setEphemeralState({line, ch, scroll})`，且**全程不访问 editor**。
 *   · 编辑模式（source）→ `editor.setSelection(pos, to)`（to 覆盖命中词）+ `scrollIntoView`。
 *   · 新标签页打开时必须把 eState 交给内核（openFile 的 openState），由内核渲染完成后定位，
 *     否则会先闪到顶部。
 */

import { MarkdownView } from "obsidian";
import { AiSearchView } from "../views/ai-search-view";
import { polyfillDom } from "./_sim-dom";

polyfillDom();

const TEXT = "第一行\n第二行 联邦制 实践\n第三行";
const LINE = 1; // 「联邦制」所在行（0-based）
const CH = 4; // 「第二行 」= 4 字符

function mkFile(path: string) {
	return {
		path,
		basename: path.replace(/^.*\//, "").replace(/\.md$/, ""),
		extension: "md",
		name: path.replace(/^.*\//, ""),
		parent: { path: "跳转测试" },
		stat: { mtime: 1700000000001, ctime: 0, size: TEXT.length },
		__fm: {},
		__text: TEXT,
	};
}

/** 编辑模式视图：有 editor，可记录定位调用。 */
function sourceView() {
	const v: any = Object.create(MarkdownView.prototype);
	v.getMode = () => "source";
	v.editor = {
		getValue: () => TEXT,
		setSelection: jest.fn(),
		setCursor: jest.fn(),
		scrollIntoView: jest.fn(),
	};
	return v;
}

/** 阅读模式视图：没有 editor —— 访问即抛（真机行为）。 */
function previewView(access: { n: number }) {
	const v: any = Object.create(MarkdownView.prototype);
	v.getMode = () => "preview";
	Object.defineProperty(v, "editor", {
		get() {
			access.n++;
			throw new Error("Editor is not available in reading mode");
		},
	});
	return v;
}

const activeLeaves: any[] = [];
afterEach(() => {
	activeLeaves.length = 0;
});

interface Rig {
	view: any;
	file: any;
	sent: Array<{ file: any; state: any }>;
	eStates: any[];
}

function mkApp(files: any[], leaf: any, existingLeaf: any | null) {
	return {
		vault: {
			getMarkdownFiles: () => files,
			getAbstractFileByPath: (p: string) => files.find((f) => f.path === p) ?? null,
			cachedRead: async (f: any) => f?.__text ?? "",
			adapter: { exists: async () => false, read: async () => "", write: async () => {}, mkdir: async () => {} },
		},
		workspace: {
			getLeaf: () => leaf,
			iterateAllLeaves: (cb: (l: any) => void) => {
				if (existingLeaf) cb(existingLeaf);
			},
			setActiveLeaf: (l: any) => {
				activeLeaves.push(l);
			},
			detachLeavesOfType: () => {},
		},
		metadataCache: { getFileCache: (f: any) => ({ frontmatter: f?.__fm ?? {}, headings: [] }) },
		fileManager: { processFrontMatter: async () => {} },
	} as any;
}

async function open(viewObj: any, opts: { existing?: boolean } = {}): Promise<Rig> {
	const file = mkFile("跳转测试/note-jump.md");
	// 视图必须知道自己在展示哪个文件，否则 findLeafFor 认不出「已打开」
	viewObj.file = file;
	const sent: Array<{ file: any; state: any }> = [];
	const eStates: any[] = [];
	const leaf: any = {
		view: viewObj,
		openFile: async (f: any, state: any) => {
			sent.push({ file: f, state });
		},
		setEphemeralState: (s: any) => eStates.push(s),
		loadIfDeferred: async () => {},
	};
	const existingLeaf = opts.existing
		? { view: viewObj, setEphemeralState: (s: any) => eStates.push(s) }
		: null;
	const app = mkApp([file], leaf, existingLeaf);
	const plugin = {
		app,
		settings: { savedSearches: [], favoriteNotes: [], searchHistory: [], ignoreFolders: [".obsidian"] },
		saveSettings: async () => {},
	} as any;
	const view = new AiSearchView({} as any, plugin);
	(view as any).app = app;
	const container = document.createElement("div");
	const header = document.createElement("div");
	header.className = "view-header";
	const content = document.createElement("div");
	content.className = "view-content";
	container.appendChild(header);
	container.appendChild(content);
	(view as any).containerEl = container;
	(view as any).contentEl = content;
	(view as any).registerEvent = () => {};
	await view.onOpen();
	await new Promise((r) => setTimeout(r, 30));
	(view as any).query = "联邦制";
	return { view, file, sent, eStates };
}

/** 结果卡片点击的入参形态（offset=-1 表示来源未给出下标 → 取首次出现）。 */
const match = (file: any) => ({ file, offset: -1, length: 3, titleHit: false, term: "联邦制" });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("跳转定位：阅读模式（无 editor）", () => {
	it("新标签打开时把 eState 交给内核 + 用 ephemeral state 定位，且全程不碰 editor", async () => {
		const access = { n: 0 };
		const rig = await open(previewView(access));
		await rig.view.openMatch(match(rig.file));
		await sleep(30);

		// ① openFile 必须带 eState（内核渲染完成后自动滚到行，避免先闪顶部）
		const st = rig.sent[0]?.state;
		expect(st?.active).toBe(true);
		expect(st?.eState).toEqual({ line: LINE, ch: CH, scroll: true });

		// ② 阅读模式没有 editor → 必须靠 leaf.setEphemeralState
		expect(rig.eStates.some((s) => s?.line === LINE && s?.scroll === true)).toBe(true);

		// ③ 绝不允许访问 editor（真机会抛异常 → 定位整体失效）
		expect(access.n).toBe(0);
		await sleep(500);
	});

	it("复用已打开标签：同样走 ephemeral state", async () => {
		const access = { n: 0 };
		const rig = await open(previewView(access), { existing: true });
		await rig.view.openMatch(match(rig.file));
		await sleep(30);
		expect(activeLeaves.length).toBe(1);
		expect(rig.eStates.some((s) => s?.line === LINE)).toBe(true);
		expect(access.n).toBe(0);
		await sleep(500);
	});
});

describe("跳转定位：编辑模式", () => {
	it("选中命中词（ch → ch+词长）并滚动到该行；复用路线不再 openFile", async () => {
		const access = { n: 0 };
		const rig = await open(sourceView(), { existing: true });
		await rig.view.openMatch(match(rig.file));
		await sleep(30);

		const editor = activeLeaves[0]?.view?.editor;
		expect(editor).toBeTruthy();
		expect(editor.setSelection).toHaveBeenCalled();
		const [from, to] = editor.setSelection.mock.calls[0];
		expect(from).toEqual({ line: LINE, ch: CH });
		expect(to).toEqual({ line: LINE, ch: CH + "联邦制".length });
		expect(editor.scrollIntoView).toHaveBeenCalled();
		expect(rig.sent.length).toBe(0); // 复用已打开标签时不应再 openFile
		expect(access.n).toBe(0);
		await sleep(500);
	});
});
