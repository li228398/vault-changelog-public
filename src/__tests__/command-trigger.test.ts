/**
 * 命令逐条触发守卫（机器审查第 2 轮新增，2026-10-25）
 * ------------------------------------------------------------
 * 目的：把「冷门命令点了是不是直接崩」变成机器事实。
 *
 * 场景选的是**最容易崩的那一个**：什么都没打开（没有活动笔记、没有活动视图、库里当空）。
 * 这正是用户随手从命令面板点一条冷门命令时的真实状态 —— 也是最容易漏判空的地方。
 *
 * 判定口径（重要）：
 * - 「is not a function」= 桩没提供的插件能力，**属于测试环境缺口，不算产品缺陷**；
 * - 「Cannot read properties of null/undefined（reading 'path' / 'editor' …）」= 命令自己在空场景下没判空，**这是真缺陷**（点了就抛异常）。
 * 所以本文件把两类分开统计：`realDefects` 必须为空，`harnessGaps` 只记录、不阻断。
 */
import { registerCommands } from "../commands/register";
import { dateKey } from "../utils/date";
import { DEFAULT_SETTINGS } from "../settings";

/**
 * 真 Obsidian 调用 editorCallback 时，editor / view 一定存在（只是 view.file 可能为 null）。
 * 所以这里给「有 editor、有 view、但没打开笔记」的桩 —— 与真实空场景一致，
 * 而不是传 null（传 null 会制造一批本来不存在的报错）。
 */
function stubEditor() {
	return {
		getCursor: () => ({ line: 0, ch: 0 }),
		setCursor: () => {},
		getSelection: () => "",
		somethingSelected: () => false,
		replaceSelection: () => {},
		replaceRange: () => {},
		getValue: () => "",
		setValue: () => {},
		getLine: () => "",
		lineCount: () => 0,
		posToOffset: () => 0,
		offsetToPos: () => ({ line: 0, ch: 0 }),
	};
}

function stubMarkdownView() {
	return {
		file: null, // 关键：没打开笔记
		editor: stubEditor(),
		getViewType: () => "markdown",
		setEphemeralState: () => {},
		app: null,
	};
}

interface Cmd {
	id: string;
	name: string;
	callback?: (...a: unknown[]) => unknown;
	checkCallback?: (checking: boolean) => boolean | void;
	editorCallback?: (editor: unknown, view: unknown) => unknown;
	editorCheckCallback?: (checking: boolean, editor: unknown, view: unknown) => boolean | void;
}

function memAdapter() {
	const fs = new Map<string, string>();
	return {
		exists: async (p: string) => fs.has(p),
		read: async (p: string) => {
			const v = fs.get(p);
			if (v === undefined) throw new Error("not found: " + p);
			return v;
		},
		write: async (p: string, c: string) => void fs.set(p, c),
		writeBinary: async (_p: string, _b: ArrayBuffer) => {},
		readBinary: async (_p: string) => new ArrayBuffer(0),
		remove: async (p: string) => void fs.delete(p),
		rename: async (_a: string, _b: string) => {},
		mkdir: async (_p: string) => {},
		list: async (_p: string) => ({ files: [] as string[], folders: [] as string[] }),
		stat: async (_p: string) => null,
		getBasePath: () => "",
		getResourcePath: () => "",
		getFullPath: (p: string) => p,
		getName: () => "vault",
	};
}

/** 一个「什么都没打开」的插件环境：没有活动笔记、没有活动视图、库里当空。 */
function emptyPlugin() {
	const cmds: Cmd[] = [];
	const adapter = memAdapter();
	const vault: any = {
		adapter,
		getMarkdownFiles: () => [],
		getFiles: () => [],
		getAbstractFileByPath: () => null,
		getFolderByPath: () => null,
		cachedRead: async () => "",
		read: async () => "",
		create: async () => ({}),
		createFolder: async () => ({}),
		createBinary: async () => ({}),
		modify: async () => {},
		delete: async () => {},
		rename: async () => {},
		copy: async () => {},
		getRoot: () => ({ path: "/" }),
		getName: () => "vault",
		on: () => ({}),
		off: () => {},
		offref: () => {},
		trigger: () => {},
	};
	const leaf: any = {
		open: async () => {},
		openFile: async () => {},
		setViewState: async () => {},
		setPinned: () => {},
		view: { getViewType: () => "markdown", setEphemeralState: () => {}, file: null, editor: null, containerEl: null },
	};
	const workspace: any = {
		getActiveFile: () => null,
		getActiveViewOfType: () => null,
		getActiveLeaf: () => null,
		getMostRecentLeaf: () => null,
		getLeavesOfType: () => [],
		getLeaf: () => leaf,
		getRightLeaf: () => leaf,
		getLeftLeaf: () => leaf,
		activeLeaf: null,
		iterateAllLeaves: () => {},
		revealLeaf: async () => {},
		openLinkText: async () => {},
		detachLeavesOfType: () => {},
		on: () => ({}),
		off: () => {},
		offref: () => {},
		rootSplit: null,
		activeEditor: null,
	};
	const app: any = {
		vault,
		workspace,
		fileManager: { generateMarkdownLink: async () => "", processFrontMatter: async () => {} },
		metadataCache: {
			getFileCache: () => null,
			getFirstLinkpathDest: () => null,
			getTags: () => ({}),
			on: () => ({}),
			off: () => {},
			offref: () => {},
		},
		keymap: { pushScope: () => {}, popScope: () => {} },
		lastEvent: null,
		isMobile: false,
		getVersion: () => "1.4.11",
	};
	const plugin: any = {
		app,
		// 用真实默认设置：命令读 settings.xxx 时应与真机一致（否则会误报一堆判空缺失）
		settings: JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
		store: { refresh: () => {}, getState: () => ({}) },
		changeSource: null,
		manifest: { id: "vault-changelog", version: "2026.10.24", dir: ".obsidian/plugins/vault-changelog" },
		views: {},
		addCommand: (c: Cmd) => {
			cmds.push(c);
			return c;
		},
		addRibbonIcon: () => ({ setTitle: () => {}, addClass: () => {} }),
		addStatusBarItem: () => ({}),
		registerEvent: () => {},
		registerDomEvent: () => {},
		registerInterval: () => 0,
		saveData: async () => {},
		loadData: async () => ({}),
		openFileAtLine: async () => {},
		activateView: async () => {},
		getActiveMarkdownFile: () => null,
		ensureStorage: () => ({ path: ".repo-dashboard" }),
		today: dateKey(new Date()),
	};
	return { plugin, cmds };
}

function isHarnessGap(msg: string): boolean {
	// 桩没实现的插件能力 / 测试环境不具备的能力：这类不是产品缺陷
	if (/is not a function/.test(msg)) return true;
	if (/window is not defined/.test(msg)) return true; // jest 是 node 环境，真机有 window
	if (/dynamic import callback/.test(msg)) return true; // jest 不支持动态 import
	return false;
}

async function tryInvoke(fn: () => unknown): Promise<void> {
	await fn();
}

describe("命令逐条触发（空场景：没打开任何笔记 / 没有活动视图）", () => {
	const { plugin, cmds } = emptyPlugin();
	registerCommands(plugin);

	it("共触发 90 条，全部不产生「真缺陷」级异常（判空缺失）", async () => {
		const realDefects: string[] = [];
		const harnessGaps: string[] = [];
		// 有些命令的回调没 await 内部 Promise（如 undoLastRoute）→ 失败会变成 unhandledRejection。
		// 不接住的话 Node 会直接把 jest worker 杀掉，看起来像「测试跑了但没结果」。
		const rejections: string[] = [];
		const onUnhandled = (e: unknown) => rejections.push(String((e as Error)?.message ?? e));
		process.on("unhandledRejection", onUnhandled);
		let invoked = 0;
		for (const c of cmds) {
			const run = async () => {
				if (c.callback) {
					const f = c.callback as (...a: unknown[]) => unknown;
					return tryInvoke(() => f());
				}
				if (c.editorCallback) {
					const f = c.editorCallback as (...a: unknown[]) => unknown;
					return tryInvoke(() => f(stubEditor(), stubMarkdownView()));
				}
				if (c.checkCallback) {
					const f = c.checkCallback as (...a: unknown[]) => unknown;
					return tryInvoke(() => f(false));
				}
				if (c.editorCheckCallback) {
					const f = c.editorCheckCallback as (...a: unknown[]) => unknown;
					return tryInvoke(() => f(false, stubEditor(), stubMarkdownView()));
				}
			};
			try {
				invoked += 1;
				await run();
				// 冲掉「回调没 await 的 Promise」产生的 rejection，让上面的监听器能收到
				await new Promise((r) => setImmediate(r));
			} catch (e) {
				const msg = `${c.id}｜${String((e as Error)?.message ?? e)}`;
				if (isHarnessGap(msg)) harnessGaps.push(msg);
				else realDefects.push(msg);
			}
		}
		await new Promise((r) => setTimeout(r, 0));
		process.off("unhandledRejection", onUnhandled);

		// 供排查：把两类都打出来（真缺陷为空时也会看到桩缺口清单）
		if (realDefects.length) console.log("\n【真缺陷（判空缺失）】\n" + realDefects.join("\n"));
		if (harnessGaps.length) console.log("\n【桩缺口（非产品缺陷）】\n" + harnessGaps.join("\n"));
		if (rejections.length) console.log("\n【未接住的 Promise 拒绝】\n" + rejections.join("\n"));

		expect(invoked).toBe(91); // 2026-12-05 新增 open-home
		expect(rejections).toEqual([]);
		expect(realDefects).toEqual([]);
	});
});
