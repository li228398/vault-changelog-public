/**
 * @jest-environment jsdom
 */

/**
 * 阶段 4：其余 C 类模态冒烟（陈旧笔记 / 重复检测 / 合并去重 / 仓库对比）
 * ------------------------------------------------------------------
 * 这些 Modal 继承 ModalShell，依赖 Obsidian Modal 注入的 contentEl / modalEl / titleEl / close()。
 * shim 的 Modal 是空类，故在测试中补齐这些运行时字段后再调 onOpen。
 * 断言：不抛异常、确实渲染出内容（有子节点）、文本不漏 NaN / undefined / [object Object]。
 */

import { polyfillDom } from "./_sim-dom";
import { StaleNotesModal } from "../ui/stale-notes-modal";
import { DuplicateFilesModal } from "../ui/duplicate-files-modal";
import { MergeDuplicatesModal } from "../ui/merge-duplicates-modal";
import { RepoDiffModal, CacheAdviceModal } from "../ui/repo-diff";
import { FileHistoryModal } from "../ui/file-history-modal";
import type { ChangeSource, DayEntry, FileChange, StaleResult, FileVersion } from "../models";

polyfillDom();

/** 造带正文的假 md 文件（__text 供 cachedRead 返回）。 */
function mkFiles(n = 12) {
	const out: any[] = [];
	for (let i = 0; i < n; i++) {
		out.push({
			path: `库/目录${i % 3}/note-${i}.md`,
			basename: `note-${i}`,
			extension: "md",
			name: `note-${i}.md`,
			stat: { mtime: Date.now() - i * 86400000, ctime: 0, size: 50 },
			__text: `标题 ${i % 4}\n内容行 A\n内容行 B\n`,
		});
	}
	return out;
}

function mockApp(files: any[]) {
	const byPath = new Map(files.map((f) => [f.path, f]));
	return {
		vault: {
			getMarkdownFiles: () => files,
			getAbstractFileByPath: (p: string) => byPath.get(p) ?? null,
			cachedRead: async (f: any) => f?.__text ?? "",
			adapter: {
				exists: async () => false,
				read: async (p: string) => byPath.get(p)?.__text ?? "",
				write: async () => {},
				list: async () => ({ files: [], folders: [] }),
			},
			on: () => ({}),
			trigger: () => {},
			getFiles: () => files,
		},
		workspace: { on: () => ({}), trigger: () => {}, getLeaf: () => ({ openFile: async () => {} }) },
		metadataCache: { getFileCache: () => ({ frontmatter: {} }), on: () => ({}) },
		fileManager: { processFrontMatter: async () => {} },
	} as any;
}

function fakeSrc(): ChangeSource {
	const changes: FileChange[] = Array.from({ length: 10 }, (_, i) => ({
		path: `库/目录${i % 3}/note-${i}.md`,
		status: "modified" as const,
		addedLines: 5,
		removedLines: 1,
		netWords: 40,
		words: 500 + i * 10,
		timestamp: `2026-08-${String(1 + (i % 20)).padStart(2, "0")}T10:00:00`,
		ref: `r${i}`,
	}));
	return {
		type: "snapshot",
		getFileChanges: async () => changes,
		getMonthEntries: async (): Promise<DayEntry[]> => [],
		getStaleNotes: async (thresholdDays: number): Promise<StaleResult> => ({
			thresholdDays,
			notes: [
				{ path: "库/目录0/note-0.md", lastChange: "2026-05-01T10:00:00", daysSince: 137, words: 320 },
				{ path: "库/目录1/note-1.md", lastChange: "2026-06-11T10:00:00", daysSince: 96, words: 80 },
			],
		}),
		getAllEntries: async () => [],
	} as unknown as ChangeSource;
}

function mockPlugin(app: any) {
	return {
		app,
		settings: { maxSnapshots: 50, recentKeepDays: 7, monthlyFloorMonths: 3, storageDir: ".repo-dashboard" },
		// RepoDiffModal 读取快照后端；这里给最小桩（真实实例由插件运行时注入）
		snapshot: {
			getAllEntries: async () => [],
			getFileHistory: async (p: string) => ({ path: p, currentStatus: "modified" as const, versions: [] }),
			getFileContent: async () => "历史内容",
			getTrackedPaths: async () => [],
			getCacheStats: async () => ({
				totalBytes: 2 * 1024 * 1024,
				indexBytes: 256 * 1024,
				files: 12,
				versions: 40,
			}),
			pruneOrphanBlobs: async () => 0,
			pruneRedundantBaselines: async () => ({ files: 0, bytes: 0 }),
			enforceRetentionAll: async () => {},
		},
		store: { refresh: async () => {}, subscribe: () => () => {} },
		changeSource: fakeSrc(),
		clearCache: async () => {},
	} as any;
}

/** 构造 Modal 并补齐 Obsidian Modal 注入的运行时字段，然后调用 onOpen。 */
async function openModal(ModalClass: any, app: any, ...rest: any[]) {
	const m = new ModalClass(app, ...rest);
	const content = document.createElement("div");
	(m as any).contentEl = content;
	(m as any).modalEl = document.createElement("div");
	(m as any).titleEl = document.createElement("div");
	(m as any).app = app;
	(m as any).close = () => {};
	(m as any).open = () => {};
	await m.onOpen();
	return { modal: m, content };
}

function expectRendered(content: HTMLElement, label: string): void {
	// 确实渲染出内容（不是空壳）
	expect(content.children.length).toBeGreaterThan(0);
	const txt = content.textContent ?? "";
	for (const bad of ["NaN", "undefined", "[object Object]"]) {
		expect(txt.includes(bad)).toBe(false);
	}
}

describe("阶段4 模态冒烟：陈旧笔记", () => {
	it("有陈旧笔记 → 渲染列表不抛、文本干净", async () => {
		const app = mockApp(mkFiles());
		const { content } = await openModal(StaleNotesModal, app, fakeSrc(), 90);
		expectRendered(content, "stale");
	});

	it("无陈旧笔记（空结果）→ 走空态不抛", async () => {
		const app = mockApp(mkFiles());
		const emptySrc = {
			...fakeSrc(),
			getStaleNotes: async (t: number) => ({ thresholdDays: t, notes: [] }),
		} as unknown as ChangeSource;
		const { content } = await openModal(StaleNotesModal, app, emptySrc, 90);
		expectRendered(content, "stale-empty");
	});
});

describe("阶段4 模态冒烟：重复文件检测 / 合并去重", () => {
	it("重复检测：含重复内容的库 → 渲染结果不抛、文本干净", async () => {
		const app = mockApp(mkFiles());
		const { content } = await openModal(DuplicateFilesModal, app, {});
		expectRendered(content, "dup");
	});

	it("重复检测：空库 → 空态不抛", async () => {
		const app = mockApp([]);
		const { content } = await openModal(DuplicateFilesModal, app, {});
		expectRendered(content, "dup-empty");
	});

	it("合并去重：exact 组（内容完全一致）→ 渲染预览不抛、文本干净", async () => {
		const app = mockApp(mkFiles());
		const cluster = {
			hash: "h1",
			exact: true,
			similarity: 1,
			hasGhost: false,
			items: [
				{ path: "库/目录0/note-0.md", words: 20, mtime: Date.now() },
				{ path: "库/目录0/note-3.md", words: 20, mtime: Date.now() - 1000 },
			],
		} as any;
		const { content } = await openModal(MergeDuplicatesModal, app, cluster);
		expectRendered(content, "merge-exact");
	});

	it("合并去重：近似组（非 exact）→ 禁用合并并提示手动处理，不抛", async () => {
		const app = mockApp(mkFiles());
		const cluster = {
			hash: "h2",
			exact: false,
			similarity: 0.82,
			hasGhost: false,
			items: [
				{ path: "库/目录1/note-1.md", words: 30 },
				{ path: "库/目录1/note-4.md", words: 34 },
			],
		} as any;
		const { content } = await openModal(MergeDuplicatesModal, app, cluster);
		expectRendered(content, "merge-approx");
	});
});

describe("阶段4 模态冒烟：仓库对比 / 缓存建议", () => {
	it("RepoDiffModal：构造并渲染不抛、文本干净", async () => {
		const app = mockApp(mkFiles());
		const plugin = mockPlugin(app);
		const { content } = await openModal(RepoDiffModal, app, plugin);
		expectRendered(content, "repodiff");
	});

	it("CacheAdviceModal：构造并渲染不抛、文本干净", async () => {
		const app = mockApp(mkFiles());
		const plugin = mockPlugin(app);
		const { content } = await openModal(CacheAdviceModal, app, plugin);
		expectRendered(content, "cacheadvice");
	});
});

describe("文件历史版本行：增/删行数分色", () => {
	it("「增N 删M行」用 vc-wd-plus / vc-wd-minus 分色，不再是整体灰字", async () => {
		const app = mockApp(mkFiles());
		const versions: FileVersion[] = [
			{
				ref: "abcdef1234",
				versionNo: 3,
				timestamp: "2026-09-15T10:00:00",
				addedLines: 39,
				removedLines: 0,
				words: 19526,
			},
			{
				ref: "beef567890",
				versionNo: 2,
				timestamp: "2026-09-14T10:00:00",
				addedLines: 1,
				removedLines: 0,
				words: 19488,
			},
		] as FileVersion[];
		const src = {
			type: "snapshot",
			getFileHistory: async (p: string) => ({ path: p, currentStatus: "modified", versions }),
			getFileContent: async () => "内容",
		} as unknown as ChangeSource;
		const store = { subscribe: () => () => {}, refresh: async () => {} } as any;
		const plugin = mockPlugin(app);
		const { content } = await openModal(
			FileHistoryModal,
			app,
			src,
			"库/目录0/note-0.md",
			store,
			undefined,
			plugin,
		);
		const plus = content.querySelectorAll(".vc-version-meta .vc-wd-plus");
		const minus = content.querySelectorAll(".vc-version-meta .vc-wd-minus");
		// 每个版本行的「增/删」都各挂分色类（绿/红），而非统一 vc-version-meta 灰字
		expect(plus.length).toBe(versions.length);
		expect(minus.length).toBe(versions.length);
		expect((plus[0] as HTMLElement).textContent).toContain("增39");
		expect(content.textContent).toContain("共19526字");
	});
});
