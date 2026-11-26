import { TFile, TFolder } from "obsidian";
import {
	resolveNumberingAnchor,
	previewNumberedChild,
} from "../commands/auto-organize";
import { DEFAULT_NUMBERING_CONFIG, type NumberingConfig } from "../core/auto-number";

const ROOT = "A永久笔记";

/** 构造一棵内存文件夹树：根下有一个已编号 2 / 2.1，2.1 下含未编号「草稿」，另有未编号「素材」。 */
function folder(path: string): TFolder {
	const f = new TFolder(path);
	f.path = path;
	f.name = path.split("/").pop() ?? path;
	return f;
}
function file(path: string): TFile {
	const f = new TFile();
	f.path = path;
	f.name = path.split("/").pop() ?? path;
	return f;
}
function makeTree(): Map<string, TFolder | TFile> {
	const map = new Map<string, TFolder | TFile>();
	const root = folder(ROOT);
	const c2 = folder(`${ROOT}/2古典与帝国`);
	const c21 = folder(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构`);
	const f211 = file(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/2.1.1封建制（B）4万，4.md`);
	const f212 = file(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/2.1.2某笔记.md`);
	const draft = folder(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/草稿`);
	const draftFile = file(`${draft.path}/某笔记.md`);
	const mat = folder(`${ROOT}/素材`);

	c21.children = [f211, f212, draft];
	draft.children = [draftFile];
	c2.children = [c21];
	root.children = [c2, mat];

	for (const n of [root, c2, c21, draft, mat, f211, f212, draftFile]) map.set(n.path, n);
	return map;
}

const app = {
	vault: { getAbstractFileByPath: (p: string) => makeTree().get(p) ?? null },
} as any;

const cfg: NumberingConfig = { ...DEFAULT_NUMBERING_CONFIG, roots: [ROOT] };

describe("resolveNumberingAnchor 向上追溯锚点", () => {
	it("在已编号祖先下的未编号子文件夹触发 → 锚定为最近已编号祖先", () => {
		const r = resolveNumberingAnchor(app, `${ROOT}/2古典与帝国/2.1封建郡县与中西结构/草稿`, cfg);
		expect(r.ok).toBe(true);
		expect(r.anchorPath).toBe(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构`);
	});

	it("起点本身已编号 → 锚定自身（不向上跳）", () => {
		const r = resolveNumberingAnchor(app, `${ROOT}/2古典与帝国/2.1封建郡县与中西结构`, cfg);
		expect(r.ok).toBe(true);
		expect(r.anchorPath).toBe(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构`);
	});

	it("在根下未编号分支触发 → 锚定到编号根（单段种子）", () => {
		const r = resolveNumberingAnchor(app, `${ROOT}/素材`, cfg);
		expect(r.ok).toBe(true);
		expect(r.anchorPath).toBe(ROOT);
	});

	it("起点不在任何编号根内 → 拒绝", () => {
		const r = resolveNumberingAnchor(app, "别处/未分类", cfg);
		expect(r.ok).toBe(false);
		expect(r.reason).toContain("向上追溯");
	});
});

describe("previewNumberedChild 预览路径", () => {
	it("已编号锚点下取同级最大号+1，继承正确前缀", () => {
		const p = previewNumberedChild(
			app,
			`${ROOT}/2古典与帝国/2.1封建郡县与中西结构`,
			cfg,
			true,
			"新标题",
		);
		expect(p).toBe(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/2.1.3新标题.md`);
	});

	it("标题里自带编号前缀会被剥离", () => {
		const p = previewNumberedChild(
			app,
			`${ROOT}/2古典与帝国/2.1封建郡县与中西结构`,
			cfg,
			true,
			"2.1.9 误填的编号",
		);
		expect(p).toBe(`${ROOT}/2古典与帝国/2.1封建郡县与中西结构/2.1.3误填的编号.md`);
	});

	it("编号根下预览单段种子（根内已有 2，故下一个是 3）", () => {
		const p = previewNumberedChild(app, ROOT, cfg, true, "x");
		expect(p).toBe(`${ROOT}/3x.md`);
	});
});
