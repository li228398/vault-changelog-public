/**
 * 捕获箱（收件箱）内核：目录策略 + 日期命名 + 唯一名枚举 + 新建/打开。
 *
 * 目录形状（详见 文档储存/2026-09-25/捕获箱与分类分流方案.md v2）：
 *   收件箱/<YYYY>/<YYMMDD>[-标题].md     例：收件箱/2026/260926.md
 *
 * 铁律：
 *  - 年份目录**按需创建**：只在真正落文件的瞬间创建，插件启动 / 视图渲染绝不批量建目录，
 *    这样用户手动删掉的旧年份目录不会被悄悄「复活」。
 *  - 新建绝不覆盖：同日重名按序号 -2 / -3 顺延。
 *  - 打开笔记一律 `getLeaf(false)`，保证捕获箱视图不被替换
 *    （用户反馈：模态一打开文件就被关闭，故分流必须是视图而非弹窗）。
 *
 * 本文件保持零 UI 依赖（除内部一个纯输入弹窗），便于单测。
 */

import { App, TFile, Notice, normalizePath, Modal, Setting } from "obsidian";
import type VaultChangelog from "./main";
import { FolderInputSuggest } from "./ui/folder-suggest";
import { ModalShell } from "./ui/modal-shell";

// ─────────────────────────── 设置 ───────────────────────────

/** 日期命名样式：260926（YYMMDD，默认） / 20260926（YYYYMMDD）。 */
export type CaptureDateStyle = "YYMMDD" | "YYYYMMDD";
/** 同日多文件策略：序号 -2/-3（默认） / 时分 -1430。 */
export type CaptureSameDayPolicy = "seq" | "time";

export interface CaptureSettings {
	/** 捕获箱根目录（相对 vault 根） */
	root: string;
	dateStyle: CaptureDateStyle;
	sameDayPolicy: CaptureSameDayPolicy;
	/** 已显式「忽略 / 留箱中」的文件路径，视图里不再展示 */
	dismissed: string[];
	/**
	 * 是否拦截「库根目录」新建的 Markdown 并搬进捕获箱（全局默认落箱）。
	 * 默认 **关闭**（显式模式）：新笔记不再被自动截获，需要时用「新建收件箱文档」命令/空标签页按钮显式创建。
	 * 打开后才会自动搬运；这是本功能唯一有侵入性的开关，随时可在设置里关掉回到显式模式。
	 */
	routeNewFiles: boolean;
	/** 除库根目录外，额外允许搬运的源目录（相对 vault 根） */
	captureSources: string[];
	/**
	 * 笔记重构（拆分）产生的新文件是否落进收件箱，走「先拆再分流」的流程。
	 * 默认关闭以保留拆分原有的「落在源笔记同级目录」行为。
	 */
	splitToCapture: boolean;
	/**
	 * 是否在原生「空白标签页」空态（.empty-state）额外注入一个「新建收件箱笔记」按钮。
	 * 默认开启；只新增入口、不改动原生「新建笔记」按钮，关掉即回到纯原生空态。
	 */
	showInboxButtonOnEmptyTab: boolean;
	/**
	 * 「中转站」子文件夹名（相对收件箱根目录）。
	 * 2026-10-12 用户拍板：处理过的笔记**不再直接扔进全库目标位置**，而是先挪进中转站；
	 * 视图据此分「未处理 / 已处理」两段，已处理段再由用户一键「送到目标」真正移出。
	 */
	waystation: string;
	/**
	 * 「待清理」分区里被用户手动忽略（从列表隐藏）的文件路径。
	 * 2026-11-02 收件箱接入「待清理」：空文件 / 待废弃 / 重复文件 的隐藏清单。
	 */
	cleanupIgnored: string[];
}

export const DEFAULT_CAPTURE_SETTINGS: CaptureSettings = {
	root: "收件箱",
	dateStyle: "YYMMDD",
	sameDayPolicy: "seq",
	dismissed: [],
	routeNewFiles: false,
	captureSources: [],
	splitToCapture: false,
	showInboxButtonOnEmptyTab: true,
	waystation: "中转站",
	cleanupIgnored: [],
};

/** 兼容性兜底：老 data.json 没有 capture 字段（或字段残缺）时补齐默认值。 */
export function ensureCaptureSettings(settings: {
	capture?: Partial<CaptureSettings>;
}): CaptureSettings {
	const src = settings.capture ?? {};
	const merged: CaptureSettings = {
		root: (src.root && String(src.root).trim()) || DEFAULT_CAPTURE_SETTINGS.root,
		dateStyle: src.dateStyle === "YYYYMMDD" ? "YYYYMMDD" : "YYMMDD",
		sameDayPolicy: src.sameDayPolicy === "time" ? "time" : "seq",
		dismissed: Array.isArray(src.dismissed) ? src.dismissed : [],
		routeNewFiles: src.routeNewFiles === true,
		captureSources: Array.isArray(src.captureSources) ? src.captureSources : [],
		splitToCapture: src.splitToCapture === true,
		showInboxButtonOnEmptyTab: src.showInboxButtonOnEmptyTab !== false,
		waystation:
			typeof src.waystation === "string" && src.waystation.trim()
				? src.waystation.trim()
				: DEFAULT_CAPTURE_SETTINGS.waystation,
		cleanupIgnored: Array.isArray(src.cleanupIgnored) ? src.cleanupIgnored : [],
	};
	settings.capture = merged;
	return merged;
}

// ─────────────────────── 纯函数（可单测） ───────────────────────

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

/** 去首尾斜杠，空值回落默认根。 */
export function normCaptureRoot(root: string): string {
	const r = normalizePath((root ?? "").trim()).replace(/^\/+/, "").replace(/\/+$/, "");
	return r || DEFAULT_CAPTURE_SETTINGS.root;
}

/** Date → `260926` / `20260926`。 */
export function captureNameStem(d: Date, style: CaptureDateStyle): string {
	const y = d.getFullYear();
	const tail = `${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
	return style === "YYYYMMDD" ? `${y}${tail}` : `${String(y).slice(-2)}${tail}`;
}

/** 收件箱/2026 —— 年份目录（在把《YYYY》这一层删掉后不会自动重建，见铁律）。 */
export function captureYearFolder(root: string, d: Date): string {
	return `${normCaptureRoot(root)}/${d.getFullYear()}`;
}

/** 标题后缀清洗：去掉 Windows / Obsidian 非法字符。 */
export function sanitizeSuffix(raw: string): string {
	return (raw ?? "")
		.replace(/[\\/:*?"<>|#^[\]]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * 取首个可用的捕获文件名（纯函数，便于单测）。
 * - seq（默认）：260926.md → 260926-2.md → 260926-3.md …
 * - time：先试 260926.md，冲突再试 260926-1430.md，仍冲突退回序号。
 * 铁律：**绝不覆盖已存在的文件**。
 */
export function pickCaptureName(args: {
	stem: string;
	suffix?: string;
	policy: CaptureSameDayPolicy;
	hhmm: string;
	existing: Set<string>;
}): string {
	const base = args.suffix ? `${args.stem}-${args.suffix}` : args.stem;
	const cands: string[] = [`${base}.md`];
	if (args.policy === "time" && args.hhmm) cands.push(`${base}-${args.hhmm}.md`);
	for (let i = 2; i <= 999; i++) cands.push(`${base}-${i}.md`);
	for (const c of cands) if (!args.existing.has(c)) return c;
	return `${base}-${Date.now()}.md`;
}

/** 路径是否落在捕获箱根之下（含任意深度）。 */
export function isUnderCaptureRoot(path: string, root: string): boolean {
	const p = normalizePath(path);
	const r = normCaptureRoot(root);
	return p.startsWith(r + "/");
}

/** 中转站名清洗：去首尾斜杠，空值回落默认「中转站」。 */
export function normWaystation(ws?: string): string {
	return normalizePath((ws ?? "").trim()).replace(/^\/+|\/+$/g, "") || DEFAULT_CAPTURE_SETTINGS.waystation;
}

/** 中转站绝对路径：`收件箱/中转站`。 */
export function waystationFolder(root: string, waystation?: string): string {
	return `${normCaptureRoot(root)}/${normWaystation(waystation)}`;
}

/** 路径是否落在中转站之下（含任意深度）。 */
export function isWaystationPath(path: string, root: string, waystation?: string): boolean {
	return normalizePath(path).startsWith(waystationFolder(root, waystation) + "/");
}

function errText(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/**
 * 移动到目标目录并保证**不覆盖同名文件**（冲突时 -2/-3 顺延）。
 * 先确保目录存在；rename 失败返回 ok:false 与原因，绝不静默。
 */
async function moveUnique(
	app: App,
	file: TFile,
	folder: string,
): Promise<{ ok: boolean; detail: string }> {
	try {
		if (!(await app.vault.adapter.exists(folder))) await app.vault.createFolder(folder);
	} catch (e) {
		return { ok: false, detail: `目录创建失败（${folder}）：${errText(e)}` };
	}
	const stem = file.name.replace(/\.md$/i, "");
	let target = `${folder}/${file.name}`;
	for (let i = 2; i < 999 && (await app.vault.adapter.exists(target)); i++) {
		target = `${folder}/${stem}-${i}.md`;
	}
	try {
		await app.fileManager.renameFile(file, target);
	} catch (e) {
		return { ok: false, detail: `移动失败：${errText(e)}` };
	}
	return { ok: true, detail: target };
}

/**
 * 「处理」：把笔记挪进中转站（`收件箱/<中转站>/`），视图中归入「已处理」段。
 * 不覆盖同名；随后可由用户在已处理段一键「送到目标」真正移出收件箱。
 *
 * `sub`：最终去向（相对 vault 根的文件夹路径）。给出时落进 `中转站/<sub>/`，
 * 这样「已处理」段按中转站下的一级目录分组就能看出「发往 A 的几篇 / 发往 B 的几篇」，
 * 不会像"一律挪进中转站根"那样丢掉去向信息。
 */
export async function moveIntoWaystation(
	app: App,
	file: TFile,
	root: string,
	waystation?: string,
	sub?: string,
): Promise<{ ok: boolean; detail: string }> {
	const clean = normalizePath((sub ?? "").trim()).replace(/^\/+|\/+$/g, "");
	const folder = clean ? `${waystationFolder(root, waystation)}/${clean}` : waystationFolder(root, waystation);
	return moveUnique(app, file, folder);
}

/** 「放回」：把已处理的笔记挪回收件箱的年份目录（按 mtime 归年）。 */
export async function moveBackToInbox(
	app: App,
	file: TFile,
	root: string,
): Promise<{ ok: boolean; detail: string }> {
	const d = new Date(file.stat?.mtime ?? Date.now());
	return moveUnique(app, file, captureYearFolder(root, d));
}

// ─────────────────────── 采集（视图用） ───────────────────────

export interface CaptureItem {
	file: TFile;
	/** 所属年份（优先取年份目录名，兜底用 mtime） */
	year: number;
	mtime: number;
	/**
	 * 是否在「中转站」里 —— 视图据此分「未处理 / 已处理」两段。
	 * 2026-10-12：处理动作改为把笔记挪进中转站，而不是直接移出收件箱。
	 */
	processed: boolean;
	/**
	 * 分组键：收件箱（或中转站）下的**一级**子目录名，如 `2026`、`联邦`；
	 * 直接落在该层则为 ""。视图按「收件箱文件夹」分组时用它。
	 */
	folder: string;
}

/** 递归收集捕获箱内全部 Markdown —— 扁平列表，**不依赖目录树**。
 * 因此用户删掉任何年份目录，视图只会少几条，不会报错也不会缺索引。
 *
 * `waystation`：中转站子文件夹名。落在 `收件箱/<中转站>/` 下的记为**已处理**。
 */
export function collectCaptureItems(
	app: App,
	root: string,
	waystation?: string,
): CaptureItem[] {
	const r = normCaptureRoot(root);
	const ws = normWaystation(waystation);
	const wsPrefix = `${r}/${ws}/`;
	const out: CaptureItem[] = [];
	for (const f of app.vault.getMarkdownFiles()) {
		const p = normalizePath(f.path);
		if (!p.startsWith(r + "/")) continue;
		const rest = p.slice(r.length + 1);
		const head = rest.split("/")[0];
		let year = Number(head);
		if (!Number.isInteger(year) || year < 1900 || year > 2999) {
			year = new Date(f.stat?.mtime ?? Date.now()).getFullYear();
		}
		const processed = p.startsWith(wsPrefix);
		// 已处理的按「中转站下的一级目录」分组（直接落在中转站则为 ""）
		const folder = processed ? p.slice(wsPrefix.length).split("/")[0] : head;
		out.push({ file: f, year, mtime: f.stat?.mtime ?? 0, processed, folder });
	}
	return out;
}

// ─────────────────────── 写入：新建 ───────────────────────

async function ensureDir(app: App, path: string): Promise<void> {
	const p = normalizePath(path);
	if (await app.vault.adapter.exists(p)) return;
	await app.vault.createFolder(p);
}

export interface CaptureCreateOptions {
	/** 可选标题后缀（会自动清洗非法字符）；留空则只生成日期名 */
	title?: string;
	/** 创建后是否打开（默认 true，且强制用新 leaf 打开，避免替换捕获箱视图） */
	open?: boolean;
	/** 测试用：指定创建日期 */
	date?: Date;
}

/**
 * 在捕获箱内新建一个当日命名的文档。目录按需创建，命名按首个可用名枚举。
 * 返回新建文件；失败返回 null（已弹 Notice）。
 */
export async function createInCaptureBox(
	plugin: VaultChangelog,
	opts: CaptureCreateOptions = {},
): Promise<TFile | null> {
	const app = plugin.app;
	const cfg = ensureCaptureSettings(plugin.settings);
	const d = opts.date ?? new Date();
	const root = normCaptureRoot(cfg.root);
	const folder = captureYearFolder(root, d);

	// 按需创建：根目录 + 年份目录（仅在落文件这一刻）
	try {
		await ensureDir(app, root);
		await ensureDir(app, folder);
	} catch (e) {
		new Notice(
			`收件箱目录创建失败：${e instanceof Error ? e.message : String(e)}`,
		);
		return null;
	}

	const stem = captureNameStem(d, cfg.dateStyle);
	const suffix = sanitizeSuffix(opts.title ?? "");
	const hhmm = `${pad2(d.getHours())}${pad2(d.getMinutes())}`;
	const existing = new Set(
		app.vault
			.getFiles()
			.filter((f) => normalizePath(f.parent?.path ?? "/") === folder)
			.map((f) => f.name),
	);
	const name = pickCaptureName({
		stem,
		suffix,
		policy: cfg.sameDayPolicy,
		hhmm,
		existing,
	});
	const path = `${folder}/${name}`;

	let file: TFile;
	try {
		file = await app.vault.create(path, "");
	} catch (e) {
		new Notice(
			`新建收件箱文档失败：${e instanceof Error ? e.message : String(e)}`,
		);
		return null;
	}

	if (opts.open !== false) {
		// getLeaf(false)：在新 leaf 打开，绝不替换当前（可能是捕获箱视图的）leaf
		await app.workspace.getLeaf(false).openFile(file);
	}
	return file;
}

/** 轻量标题输入弹窗。纯输入用途，提交后立即关闭由调用方打开文件。 */
export class CaptureTitleModal extends ModalShell {
	private title = "";

	constructor(
		app: App,
		private readonly hint: string,
		private readonly onPick: (title: string) => void,
	) {
		super(app);
	}

	onOpen(): void {
		// P2（2026-12-05）：裸 Modal 收进外壳，标题与按钮归位
		const contentEl = this.buildShell("新建收件箱文档", "inbox", { size: "sm" });
		contentEl.createEl("p", { cls: "vc-ci-hint", text: this.hint });

		new Setting(contentEl)
			.setName("标题后缀")
			.setDesc("留空则只按日期命名")
			.addText((t) => {
				t.setPlaceholder("会议纪要").onChange((v) => (this.title = v));
				t.inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
					if (e.key !== "Enter") return;
					e.preventDefault();
					this.submit();
				});
				window.setTimeout(() => t.inputEl.focus(), 30);
			});

		this.footEl.createEl("button", { text: "取消" }).addEventListener("click", () => this.close());
		const ok = this.footEl.createEl("button", { text: "创建", cls: "mod-cta" });
		ok.addEventListener("click", () => this.submit());
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private submit(): void {
		const v = sanitizeSuffix(this.title);
		this.close();
		this.onPick(v);
	}
}

/**
 * 选目标文件夹弹窗（用于「我自己分类」）。
 * 纯输入用途：选完立即关闭由调用方完成移动，不涉及打开任何笔记
 * （用户反馈：会打开文件的界面必须是视图而非弹窗，此处不开文件，故弹窗无妨）。
 */
export class MoveToFolderModal extends ModalShell {
	private folder = "";

	constructor(
		app: App,
		private readonly hint: string,
		private readonly onPick: (folder: string) => void,
	) {
		super(app);
	}

	onOpen(): void {
		// P2（2026-12-05）：裸 Modal 收进外壳
		const contentEl = this.buildShell("送到指定文件夹", "folder-input", { size: "sm" });
		contentEl.createEl("p", { cls: "vc-ci-hint", text: this.hint });

		new Setting(contentEl)
			.setName("目标文件夹")
			.setDesc("支持联想输入；可新建尚不存在的文件夹")
			.addText((t) => {
				t.setPlaceholder("例如：归档/周报");
				new FolderInputSuggest(
					this.app,
					t.inputEl,
					(f) => {
						this.folder = f.path;
						t.setValue(f.path);
					},
					false,
				);
				t.inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
					if (e.key !== "Enter") return;
					e.preventDefault();
					this.submit();
				});
				window.setTimeout(() => t.inputEl.focus(), 30);
			});

		this.footEl.createEl("button", { text: "取消" }).addEventListener("click", () => this.close());
		const ok = this.footEl.createEl("button", { text: "移动", cls: "mod-cta" });
		ok.addEventListener("click", () => this.submit());
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private submit(): void {
		const v = normalizePath((this.folder ?? "").trim()).replace(/^\/+|\/+$/g, "");
		this.close();
		if (v) this.onPick(v);
	}
}
