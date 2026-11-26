/**
 * @jest-environment jsdom
 */

/**
 * 模态布局护栏（移动端显示问题回归防护）
 * --------------------------------------------------
 * 1) 全量仓库 Diff 列表行「撑破容器」：`white-space: nowrap` 长路径 + 基础
 *    .vc-file-row 的 column 排布，若用 `align-items: center` 子项不被拉伸，
 *    行宽会按 max-content 撑爆容器（且左右居中溢出，连路径开头都看不见）。
 *    护栏：列表行必须是 column + stretch。
 * 2) 重复文件检测条目「横排导致文件名窄列逐字换行」：护栏条目为竖排两级
 *    （.vc-dup-item-head 信息行 + .vc-dup-actions 操作行），按钮不再与文件名同行。
 */

import * as fs from "fs";
import * as path from "path";
import { polyfillDom } from "./_sim-dom";
import { DuplicateFilesModal } from "../ui/duplicate-files-modal";

polyfillDom();

/** 造带正文的假 md 文件：路径刻意很长，正文按 i%4 重复以形成多个重复组。 */
function mkFiles(n = 12) {
	const out: any[] = [];
	for (let i = 0; i < n; i++) {
		out.push({
			path: `库/一个相当长的目录名称用于测试换行/note-${i}.md`,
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

describe("重复文件检测：条目竖排结构", () => {
	it("每个条目含 head(信息) + actions(按钮) 两级，按钮不再与文件名同行", async () => {
		const app = mockApp(mkFiles());
		const { content } = await openModal(DuplicateFilesModal, app, {});
		const items = Array.from(content.querySelectorAll(".vc-dup-item"));
		expect(items.length).toBeGreaterThan(0);
		for (const it of items) {
			const kids = Array.from(it.children) as HTMLElement[];
			const head = kids.find((c) => c.classList.contains("vc-dup-item-head"));
			const actions = kids.find((c) => c.classList.contains("vc-dup-actions"));
			expect(head).toBeTruthy();
			expect(actions).toBeTruthy();
			// 路径与元信息在 head 内
			expect(head!.querySelector(".vc-dup-info")).toBeTruthy();
			expect(head!.querySelector(".vc-dup-path")).toBeTruthy();
			// 按钮在 actions 内（右对齐第二行），且不是 item 的直接子元素（否则又是横排）
			expect(actions!.querySelectorAll("button").length).toBeGreaterThan(0);
			expect(kids.some((c) => c.tagName === "BUTTON")).toBe(false);
		}
	});
});

const CSS_PATH = path.join(__dirname, "../styles.css");
const CSS = fs.readFileSync(CSS_PATH, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

describe("全量仓库 Diff：行布局护栏（防再次撑破容器）", () => {
	it("列表行用 column + stretch（而非 center），长路径才会省略号截断而非撑宽", () => {
		const m = CSS.match(/\.vc-repo-diff-list \.vc-file-row\s*\{([^}]*)\}/);
		expect(m).toBeTruthy();
		const body = m![1];
		expect(/flex-direction:\s*column/.test(body)).toBe(true);
		expect(/align-items:\s*stretch/.test(body)).toBe(true);
		expect(/align-items:\s*center/.test(body)).toBe(false);
	});

	it("列表容器裁切横向溢出，原生下拉不超宽", () => {
		const list = CSS.match(/\.vc-repo-diff-list\s*\{([^}]*)\}/);
		expect(list).toBeTruthy();
		expect(/overflow-x:\s*hidden/.test(list![1])).toBe(true);
		const sel = CSS.match(/\.vc-repo-diff-select,[\s\S]*?\{([^}]*)\}/);
		expect(sel).toBeTruthy();
		expect(/max-width:\s*100%/.test(sel![1])).toBe(true);
	});
});
