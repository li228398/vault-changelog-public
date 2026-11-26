// 轻量排版整理（Linter）的执行层：批量扫描 / 写回 / 备份 / 撤销，
// 以及「保存文件后自动整理这一篇」的调度器（带防回环）。
//
// 规则计算全在 `core/linter.ts`（纯函数），本文件只负责「什么时候写、怎么写」。

import { App, MarkdownView, Notice, TFile, normalizePath } from "obsidian";
import type { Editor } from "obsidian";
import type VaultChangelog from "../main";
import type { LinterSettings } from "../settings";
import { firstDiffLine, lintText, isPathIgnored, type LintOptions, type LintScanItem } from "../core/linter";
import { auditLog } from "../core/audit-log";
import { logError } from "../core/log";
import { swallow } from '../core/swallow'

/** 保存后延迟整理：等编辑器缓冲与 metadataCache 落定，避免读到半截内容。 */
const AUTO_DELAY_MS = 600;
/**
 * 自家写入的冷却窗（ms）。
 * 我们写文件会再次触发 vault 的 modify 事件；这段时间内同路径一律不再整理。
 * 与「内容幂等」双保险 —— 缺一个都可能出现「写了又写」的回环。
 */
const SELF_WRITE_GUARD_MS = 1500;

export interface LintUndoItem {
	path: string;
	before: string;
	/**
	 * 整理**完成时**该文件的 mtime（v2026.11.03，P2）。
	 * 撤销前的校验基线：若文件在整理之后又被改动过，撤销会把用户那部分编辑
	 * 一起回滚掉 → 那才是真正的破坏。所以撤销前必须比对，对不上就跳过该文件。
	 */
	mtimeAfter?: number;
}

/** 一次排版整理的撤销快照（整篇原文，因为规则会改正文而非只改属性）。 */
export interface LintUndoRecord {
	at: number;
	label: string;
	items: LintUndoItem[];
}

/** 设置 → 纯函数的规则选项。 */
export function lintOptionsOf(cfg: LinterSettings): Partial<LintOptions> {
	return {
		writeModified: cfg.writeModified,
		writeCreated: cfg.writeCreated,
		blankAfterFrontmatter: cfg.blankAfterFrontmatter,
		blankBeforeHeading: cfg.blankBeforeHeading,
		blankAfterHeading: cfg.blankAfterHeading,
		collapseBlankLines: cfg.collapseBlankLines,
		trailingNewline: cfg.trailingNewline,
		trimTrailingSpaces: cfg.trimTrailingSpaces,
		collapseSpaces: cfg.collapseSpaces,
		propName: cfg.propName,
		createdPropName: cfg.createdPropName,
		dateFormat: cfg.dateFormat,
		extraProps: cfg.extraProps ?? [],
	};
}

/** 生效的忽略名单：排版整理自己的名单 +（可选）全局忽略文件夹。 */
export function lintIgnoreFolders(cfg: LinterSettings, globalFolders?: string[]): string[] {
	const out = (cfg.ignoreFolders ?? []).map((f) => String(f ?? "").trim()).filter(Boolean);
	if (!cfg.inheritGlobalIgnore) return out;
	for (const f of globalFolders ?? []) {
		const v = String(f ?? "").trim();
		if (v && !out.includes(v)) out.push(v);
	}
	return out;
}

/** 整理单篇：只读 + 计算，不写盘。无需整理时返回 null。 */
export async function planLintFile(
	app: App,
	file: TFile,
	cfg: LinterSettings,
	globalFolders?: string[],
): Promise<LintScanItem | null> {
	if (!file || file.extension.toLowerCase() !== "md") return null;
	if (isPathIgnored(file.path, lintIgnoreFolders(cfg, globalFolders))) return null;
	const raw = await app.vault.cachedRead(file).catch(() => "");
	const fix = lintText(raw, file.stat?.mtime ?? null, lintOptionsOf(cfg), file.stat?.ctime ?? null);
	if (!fix.changed) return null;
	const d = firstDiffLine(raw, fix.next);
	return {
		path: file.path,
		fixes: fix.fixes,
		before: raw,
		after: fix.next,
		sampleBefore: d.before,
		sampleAfter: d.after,
	};
}

/**
 * 与 `planLintFile` 类似，但若该文件正是当前活动编辑器在编辑的，就取编辑器里的
 * 实时内容（含未保存编辑）来算，避免「直接整理把没保存的字冲掉」。命令与自动整理用这个。
 */
export async function planLintFileLive(
	app: App,
	file: TFile,
	cfg: LinterSettings,
	globalFolders?: string[],
): Promise<LintScanItem | null> {
	if (!file || file.extension.toLowerCase() !== "md") return null;
	if (isPathIgnored(file.path, lintIgnoreFolders(cfg, globalFolders))) return null;
	const editor = activeEditorFor(app, file);
	let raw = editor ? editor.getValue() : "";
	if (!raw) {
		raw = await app.vault.cachedRead(file).catch(() => "");
	} else {
		// 编辑缓冲疑似半截（远短于落盘内容）→ 以落盘为准。
		// 场景：leaf 切换 / 文件半加载时 getValue 可能只拿到一部分，照它整理会把整篇写短（已发生一次数据事故）。
		const disk = await app.vault.cachedRead(file).catch(() => "");
		if (disk && looksLikeContentLoss(disk, raw)) raw = disk;
	}
	const fix = lintText(raw, file.stat?.mtime ?? null, lintOptionsOf(cfg), file.stat?.ctime ?? null);
	if (!fix.changed) return null;
	const d = firstDiffLine(raw, fix.next);
	return {
		path: file.path,
		fixes: fix.fixes,
		before: raw,
		after: fix.next,
		sampleBefore: d.before,
		sampleAfter: d.after,
	};
}

/**
 * 安全闸：判断一次写入是否属于「内容丢失」而非「排版整理」。
 * 排版整理只加空行 / 修行尾空格 / 写属性，**绝不可能减少非空行数**；
 * 篇幅也只可能持平或微增。因此满足任一条即视为异常：
 *   ① 非空行数变少（铁证：只动空行的规则做不到）；
 *   ② 篇幅缩减超 30%（兜底：极端多空行的病态文件）。
 * 用途：挡住「读到半截缓冲区 / 过期内容就整篇写回」的数据事故（2026-10-24 已发生过一次，
 * 一篇 546 行清单被写成 34 行）。宁可漏整理，绝不错删内容。
 */
export function looksLikeContentLoss(full: string, candidate: string): boolean {
	if (!full || !candidate) return false;
	const nonEmpty = (s: string): number =>
		s.split(/\r?\n/).filter((l) => l.trim() !== "").length;
	if (nonEmpty(candidate) < nonEmpty(full)) return true;
	return candidate.length < full.length * 0.7;
}

/**
 * 只替换真正变化的那一段（公共前后缀之外的部分）。
 * 好处：编辑器里的光标位置、折叠状态与撤销栈都保住，用户不会「跳一下」。
 */
function applyEditorDiff(editor: Editor, cur: string, next: string): void {
	let s = 0;
	const min = Math.min(cur.length, next.length);
	while (s < min && cur[s] === next[s]) s++;
	let e = 0;
	while (e < min - s && cur[cur.length - 1 - e] === next[next.length - 1 - e]) e++;
	const from = editor.offsetToPos(s);
	const to = editor.offsetToPos(cur.length - e);
	editor.transaction({
		changes: [{ from, to, text: next.slice(s, next.length - e) }],
	});
}

/** 当前活动编辑器是否正在编辑这个文件（是则走 editor 事务，避免覆盖未保存缓冲）。 */
function activeEditorFor(app: App, file: TFile): Editor | null {
	const view = app.workspace.getActiveViewOfType(MarkdownView);
	if (!view || view.file?.path !== file.path) return null;
	return (view as unknown as { editor?: Editor }).editor ?? null;
}

/**
 * 写回一篇：活动文件走 editor 事务（保光标、Ctrl+Z 可撤），其余走 vault.modify。
 * `onBeforeWrite` 用于在真正落笔前打上「自家写入」标记（防回环）。
 */
export async function writeLintResult(
	app: App,
	file: TFile,
	next: string,
	opts?: { onBeforeWrite?: () => void; baseContent?: string },
): Promise<boolean> {
	const editor = activeEditorFor(app, file);
	const cur = editor ? editor.getValue() : await app.vault.cachedRead(file).catch(() => "");
	if (!cur || cur === next) return false;
	// B2 修复（v2026.11.03）：`next` 是用**之前读到的那份内容**算出来的。
	// 从 planLintFileLive 读盘到这里的写盘之间，文件可能又被改了
	// （用户手改 / Obsidian Sync / 手机端同步 / 另一个插件），
	// 此时整篇覆写会**连用户那部分改动一起丢掉**。
	// 基线对不上就拒绝写入（宁可不整理，也别覆盖用户的编辑）。
	//
	// 注：`cur` 与 planLintFileLive 的取数口径一致（活动文件取编辑器缓冲、否则取磁盘），
	// 所以两者可比；缓冲半截时基线会是磁盘全文、这里会拒写 —— 方向是安全的。
	if (opts?.baseContent !== undefined && opts.baseContent !== cur) {
		logError(
			`排版整理已跳过：文件在整理期间被改动过（${file.path}）`,
			`基线 ${opts.baseContent.length} 字 → 当前 ${cur.length} 字。为避免覆盖你的改动，本次未写入。`,
		);
		return false;
	}
	// 安全闸：与「更完整的那个版本」比对，疑似内容丢失就拒绝写入。
	// 编辑缓冲可能半截（leaf 切换中），落盘内容才是权威全本；next 由半截算出时非空行数会少于全本。
	const disk = await app.vault.cachedRead(file).catch(() => "");
	const reference = disk && disk.length > cur.length ? disk : cur;
	if (looksLikeContentLoss(reference, next)) {
		logError(
			`排版整理已拦截：疑似内容丢失，拒绝写入（${file.path}）`,
			`全本 ${reference.length} 字 / ${reference.split(/\r?\n/).length} 行 → 待写 ${next.length} 字 / ${next.split(/\r?\n/).length} 行`,
		);
		return false;
	}
	if (editor) {
		opts?.onBeforeWrite?.();
		applyEditorDiff(editor, cur, next);
		return true;
	}
	opts?.onBeforeWrite?.();
	await app.vault.modify(file, next);
	return true;
}

const p2 = (n: number): string => String(n).padStart(2, "0");

async function ensureDir(app: App, dir: string): Promise<void> {
	try {
		if (!(await app.vault.adapter.exists(dir))) await app.vault.adapter.mkdir(dir);
	} catch (e) {
	  /* 建目录失败不阻塞备份写入，下面 write 会再报 */
	  swallow('commands/linter:silent', e)
	}
}

/** 把「原文 / 新文」写入导出目录下的 JSON 备份（与笔记体检同一处，便于一起找）。 */
async function writeLintBackup(app: App, dir: string, items: LintUndoItem[]): Promise<string> {
	if (!items.length) return "";
	await ensureDir(app, dir);
	const at = new Date();
	const ts =
		`${at.getFullYear()}${p2(at.getMonth() + 1)}${p2(at.getDate())}` +
		`-${p2(at.getHours())}${p2(at.getMinutes())}${p2(at.getSeconds())}`;
	const path = normalizePath(`${dir}/排版整理备份-${ts}.json`);
	await app.vault.adapter.write(
		path,
		JSON.stringify(
			{ at: at.toISOString(), count: items.length, files: items.map((i) => ({ path: i.path, before: i.before })) },
			null,
			2,
		),
	);
	return path;
}

/**
 * 批量执行排版整理：写回 + 备份 + 审计 + 记撤销快照。
 * 返回成功 / 失败篇数与备份路径。
 */
export async function applyLintBatch(
	plugin: VaultChangelog,
	items: LintScanItem[],
	opts?: { label?: string; silent?: boolean; onProgress?: (done: number, total: number) => void },
): Promise<{ ok: number; fail: number; backup: string }> {
	const app = plugin.app;
	const done: LintUndoItem[] = [];
	let fail = 0;
	for (let i = 0; i < items.length; i++) {
		const it = items[i];
		opts?.onProgress?.(i + 1, items.length);
		const file = app.vault.getAbstractFileByPath(it.path);
		if (!(file instanceof TFile)) {
			fail++;
			continue;
		}
		try {
			// 以「此刻」的最新内容为准重算一次，避免扫描后用户又改过导致覆盖。
			const fresh = await planLintFileLive(app, file, plugin.settings.linter!, plugin.settings.ignoreFolders);
			if (!fresh) continue;
			const wrote = await writeLintResult(app, file, fresh.after, {
				onBeforeWrite: () => plugin.linter?.markSelfWrite(file.path),
				baseContent: fresh.before,
			});
			if (wrote) {
				plugin.linter?.markSelfWrite(file.path);
				// 记下整理**之后**的 mtime → 撤销前用它判断"用户是否又改过这篇"
				done.push({ path: file.path, before: fresh.before, mtimeAfter: file.stat?.mtime ?? 0 });
			}
		} catch (e) {
			fail++;
			logError(`排版整理失败：${it.path}`, String((e as Error)?.message ?? e));
		}
	}
	const dir = String(plugin.settings.exportDir || "仓库变动导出").replace(/\/+$/, "");
	const backup = await writeLintBackup(app, dir, done).catch(() => "");
	const record: LintUndoRecord = {
		at: Date.now(),
		label: opts?.label ?? `排版整理 ${done.length} 篇`,
		items: done,
	};
	if (done.length) plugin.lastLintUndo = record;
	auditLog.record({
		op: "lint",
		files: done.map((d) => d.path),
		ok: fail === 0,
		backupDir: backup || undefined,
		detail: `${record.label}${fail ? `，失败 ${fail} 篇` : ""}`,
	});
	if (!opts?.silent && done.length) {
		new Notice(`排版整理完成：${done.length} 篇${fail ? `，失败 ${fail} 篇` : ""}${backup ? "，已备份" : ""}`);
	}
	return { ok: done.length, fail, backup };
}

/** 撤销上一次排版整理：整篇还原到整理前的原文。返回还原篇数。 */
export async function undoLint(plugin: VaultChangelog): Promise<number> {
	const rec = plugin.lastLintUndo;
	if (!rec || !rec.items.length) {
		new Notice("没有可撤销的排版整理记录");
		return 0;
	}
	let n = 0;
	// 撤销前的 mtime 校验（v2026.11.03，P2）：
	// 排版整理之后你又编辑过这篇的话，撤销会把你的新编辑一起抹掉 → 整篇还原 = 真破坏。
	// 所以逐篇比对"整理完成时的 mtime"，对不上的**跳过**（宁可不撤，也不吞掉你的编辑）。
	// 容差 1000ms：文件系统 mtime 精度参差（与超级大纲的撤销校验同口径）。
	const stale: string[] = [];
	for (const it of rec.items) {
		const file = plugin.app.vault.getAbstractFileByPath(it.path);
		if (!(file instanceof TFile)) continue;
		if (it.mtimeAfter && file.stat.mtime - it.mtimeAfter > 1000) {
			stale.push(it.path);
			continue;
		}
		try {
			await writeLintResult(plugin.app, file, it.before, {
				onBeforeWrite: () => plugin.linter?.markSelfWrite(file.path),
			});
			plugin.linter?.markSelfWrite(file.path);
			n++;
		} catch (e) {
			logError(`撤销排版整理失败：${it.path}`, String((e as Error)?.message ?? e));
		}
	}
	plugin.lastLintUndo = null;
	if (stale.length > 0) {
		new Notice(
			`已撤销排版整理：还原 ${n} 篇；` +
			`⚠️ 有 ${stale.length} 篇在整理之后被你改动过，已跳过（撤销会抹掉你的新编辑）：\n` +
			stale.slice(0, 5).join("\n"),
			8000,
		);
	} else {
		new Notice(`已撤销排版整理：还原 ${n} 篇`);
	}
	return n;
}

/**
 * 「保存后自动整理」调度器。
 * 挂在 vault 的 modify 事件上，做三件事：按路径防抖、跳过忽略名单、防自家写入回环。
 */
export class LinterManager {
	private timers = new Map<string, ReturnType<typeof setTimeout>>();
	private recent = new Map<string, number>();
	/** 本次会话是否已提示过「已启用」，避免每次保存都弹。 */
	private announced = false;
	/** 「退出笔记时整理」模式用：本会话里被真正编辑过（editor-change 触发过）的文件。 */
	private dirty = new Set<string>();
	/** 「退出笔记时整理」模式用：当前活动 Markdown 笔记的路径（离开它时据此判断）。 */
	private activePath: string | null = null;

	constructor(private plugin: VaultChangelog) {
		// 初始化为当前活动笔记，避免插件加载后第一次切走就误整理（此时还没编辑过，dirty 为空也不会触发）。
		this.activePath = this.currentActiveMdPath();
	}

	/** 当前活动 Markdown 编辑器的文件路径（无则返回 null）。 */
	private currentActiveMdPath(): string | null {
		const view = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
		return view?.file instanceof TFile ? view.file.path : null;
	}

	/**
	 * 这篇是否还有「打开着的」Markdown leaf 在显示它（= 用户还没真正关掉它）。
	 *
	 * 2026-10-29 · BH-11 补充修复：用户再次反馈「我正看着文档突然触发了，影响阅读和整理」。
	 * 根因是判据选错了 —— 原先用 `getActiveViewOfType(MarkdownView)` 比路径，
	 * 而这个方法只认「当前焦点所在的编辑器」：用户把焦点移到侧栏 / 大纲 / 设置面板时它返回 null，
	 * 守卫随之失效，正在看的那篇就被排版了。
	 *
	 * 改成「只要还有任何 leaf 在显示这篇，就当用户没关掉」，与用户诉求
	 * 「学 linter，关闭文档后才触发」严格对齐：切走 tab（leaf 被复用）、真正关闭、
	 * 分屏关掉最后一个 leaf —— 这几种情况才会整理。
	 */
	private isStillOpenSomewhere(path: string): boolean {
		const leaves = this.plugin.app.workspace.getLeavesOfType("markdown");
		for (const leaf of leaves) {
			// 不写 `instanceof MarkdownView`：markdown leaf 的 view 必然带 file，
			// 直接取路径既够用、也便于单测注入轻量 mock。
			const v = leaf.view as MarkdownView | undefined;
			if (v?.file?.path === path) return true;
		}
		return false;
	}

	/** 记下「这个文件刚被我们自己写过」，用于冷却判定。 */
	markSelfWrite(path: string): void {
		this.recent.set(path, Date.now());
		if (this.recent.size > 200) {
			// 简单裁剪，避免长期运行后 Map 无限增长
			const cut = Date.now() - SELF_WRITE_GUARD_MS * 4;
			for (const [k, v] of this.recent) if (v < cut) this.recent.delete(k);
		}
	}

	/** 是否处于自家写入的冷却窗内。 */
	isSelfWrite(path: string): boolean {
		const t = this.recent.get(path);
		return t !== undefined && Date.now() - t < SELF_WRITE_GUARD_MS;
	}

	/**
	 * 编辑器内容变动：仅「退出笔记时整理」模式需要标脏。
	 * 标脏 = 这篇被编辑过，离开它时才值得整理；没编辑过的笔记不会动（对标官方 Linter）。
	 */
	onEditorChange(file: TFile): void {
		const cfg = this.plugin.settings.linter;
		if (!cfg?.enabled || cfg.autoMode !== "exit") return;
		if (!file || file.extension.toLowerCase() !== "md") return;
		this.dirty.add(file.path);
	}

	/**
	 * 活动 leaf 切换（切走 / 关掉当前笔记）：仅「退出笔记时整理」模式。
	 * 离开的若是被编辑过的笔记 → 延迟整理这一篇；同时清脏并刷新当前活动路径。
	 */
	onActiveLeafChange(): void {
		const cfg = this.plugin.settings.linter;
		if (!cfg?.enabled || cfg.autoMode !== "exit") {
			this.activePath = this.currentActiveMdPath();
			return;
		}
		const prev = this.activePath;
		this.activePath = this.currentActiveMdPath();
		if (prev && this.dirty.has(prev)) {
			// 注意：这里**不**提前删脏标记。若这篇还有 leaf 开着（用户只是把焦点挪到侧栏），
			// schedule 会被守卫拒掉；此时脏标记必须留着，等它真正被关掉时再整理一次，
			// 否则这篇从此再也不会被整理。清脏由 run() 在成功写入（或确认无需整理）后做。
			const file = this.plugin.app.vault.getAbstractFileByPath(prev);
			if (file instanceof TFile) this.schedule(file);
		}
	}

	/** 保存后触发（"save" 模式）：延迟合并同一文件的连续保存，静默执行。 */
	onModify(file: TFile): void {
		const cfg = this.plugin.settings.linter;
		if (cfg?.autoMode !== "save") return;
		this.schedule(file);
	}

	/** 防抖执行整理（save / exit 两种模式共用）。 */
	schedule(file: TFile): void {
		const cfg = this.plugin.settings.linter;
		if (!cfg?.enabled) return;
		if (!file || file.extension.toLowerCase() !== "md") return;
		// 「退出笔记时整理」模式**绝不动还开着的那篇**（2026-10-28 / 10-29 · 验收 BH-11）：
		// 用户原话「我正看着文档突然触发了，影响我阅读和整理」。判据是
		// isStillOpenSomewhere（还有 leaf 打开着就算没关），不是「当前焦点在不在它上面」。
		// 手动命令走 run()，不受此限。
		if (cfg.autoMode !== "save" && this.isStillOpenSomewhere(file.path)) return;
		if (isPathIgnored(file.path, lintIgnoreFolders(cfg, this.plugin.settings.ignoreFolders))) return;
		const old = this.timers.get(file.path);
		if (old) clearTimeout(old);
		this.timers.set(
			file.path,
			setTimeout(() => {
				this.timers.delete(file.path);
				void this.run(file, { auto: true });
			}, AUTO_DELAY_MS),
		);
	}

	/**
	 * 立刻整理一篇（供命令调用）。返回是否真的写入。
	 * `opts.auto` = true 表示来自自动调度（schedule）——会自动者受「文件仍开着就不动」的守卫约束；
	 * 手动命令不传，永远照执行。
	 */
	async run(file: TFile, opts: { auto?: boolean } = {}): Promise<boolean> {
		const cfg = this.plugin.settings.linter;
		if (!cfg || !file) return false;
		if (this.isSelfWrite(file.path)) return false;
		// 自动路径的守卫要判两次：schedule 时一次（已判），真正落盘前再一次 ——
		// 因为 AUTO_DELAY_MS 的等待 + planLintFileLive 的 await 期间，
		// 用户完全可能把这篇重新打开并看着它。
		const blocked = (): boolean =>
			!!opts.auto && cfg.autoMode !== "save" && this.isStillOpenSomewhere(file.path);
		if (blocked()) return false;
		try {
			const item = await planLintFileLive(this.plugin.app, file, cfg, this.plugin.settings.ignoreFolders);
			if (!item) {
				// 已无需整理：清掉脏标记，避免退出时二次触发（内容已干净）。
				this.dirty.delete(file.path);
				return false;
			}
			if (blocked()) return false;
			const wrote = await writeLintResult(this.plugin.app, file, item.after, {
				onBeforeWrite: () => this.markSelfWrite(file.path),
				baseContent: item.before,
			});
			if (wrote) {
				this.markSelfWrite(file.path);
				this.dirty.delete(file.path);
				this.announce(item);
			}
			return wrote;
		} catch (e) {
			logError(`排版整理（自动）失败：${file.path}`, String((e as Error)?.message ?? e));
			return false;
		}
	}

	/**
	 * 自动整理后的轻提示：
	 *  - 本次会话首次成功运行时，明确告知「已启用、正在自动整理」——解决「不知道是否在运作」；
	 *  - 之后只在「有实质改动」时提示（补空行 / 首次写入创建时间 / 补自定义属性）；
	 *    纯时间戳更新（每次保存都会变）不再弹，避免刷屏。
	 */
	private announce(item: LintScanItem): void {
		const cfg = this.plugin.settings.linter;
		if (!this.announced) {
			this.announced = true;
			const names = [
				cfg?.writeModified ? cfg.propName : "",
				cfg?.writeCreated ? cfg.createdPropName : "",
			]
				.filter(Boolean)
				.join("、");
			new Notice(`排版整理已启用：正在自动整理（写入 ${names || "时间属性"}）`, 5000);
			return;
		}
		const onlyStamp =
			item.fixes.length > 0 && item.fixes.every((f) => f.startsWith("写入属性"));
		if (!onlyStamp) new Notice(`排版整理已生效：${item.fixes.join("；")}`, 4000);
	}

	dispose(): void {
		for (const t of this.timers.values()) clearTimeout(t);
		this.timers.clear();
		this.recent.clear();
		this.dirty.clear();
		this.activePath = null;
	}
}
