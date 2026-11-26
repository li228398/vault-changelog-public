/**
 * 自动分类 + 顺位编号的执行层。
 *
 * 职责边界：
 *  - 纯计算（buildOrganizePlan）与写操作（applyOrganize / undoOrganize）分离，前者可单测。
 *  - 只做「创建文件夹 / 移动 / 重命名」，绝不删除、绝不修改文件正文。
 *  - 任何一步失败都记录原因并继续，不中断整批（失败项不进撤销栈）。
 *  - 全部写操作进 audit-log 与编年史，可整批撤销。
 *
 * 执行顺序铁律：**深度升序**（父目录先落定，子项才能落到正确路径）；
 * 撤销则**深度降序**（先回滚子项，再回滚父目录），两级都无需额外路径修正。
 */

import { App, Notice, TAbstractFile, TFile, TFolder, normalizePath } from "obsidian";
import {
	buildClassifyPlan,
	type ClassifyCandidate,
	type ClassifyRule,
	type ClassifySkipReason,
} from "../core/auto-classify";
import {
	buildNumberPlan,
	nextSeqFor,
	applySeq,
	parseName,
	normPath,
	dirnameOf,
	joinPath,
	isUnderRoot,
	depthOf,
	allocTail,
	formatSeq,
	basenameOf,
	rootSeqOf,
	type NumberingConfig,
	type NumberPlanItem,
	type PlanInputItem,
} from "../core/auto-number";
import type VaultChangelog from "../main";
import { auditLog } from "../core/audit-log";
import { confirmAction } from "../ui/confirm";
import { promptNewNumbered } from "../ui/new-numbered-modal";
import { chronicle } from "../core/chronicle";
import { logError, logWarn } from "../core/log";

// ──────────────────────────────── 类型 ────────────────────────────────

/** 编号动作：none = 不动编号；refix = 重算已编号项；assign = 给未编号项分配新号 */
export type NumberingMode = "none" | "refix" | "assign";

export interface OrganizeOptions {
	/** 是否执行自动分类（移动） */
	classify: boolean;
	numbering: NumberingMode;
	rules: ClassifyRule[];
	numberingConfig: NumberingConfig;
	/** 单次最多改动多少个条目。默认 200 */
	maxMoves: number;
	excludedTags: string[];
}

export type OrganizeStepKind = "move" | "rename" | "move+rename";

export interface OrganizeStep {
	kind: OrganizeStepKind;
	/** 原路径（相对 vault 根） */
	from: string;
	/** 目标路径 */
	to: string;
	isFile: boolean;
	/** 命中的分类规则名（仅 move） */
	ruleName?: string;
	/** 新编号（仅 rename） */
	seq?: number[];
}

export interface OrganizePlan {
	steps: OrganizeStep[];
	/** 需要先创建的文件夹 */
	createFolders: string[];
	/** 分类阶段跳过的项 */
	classifySkipped: { path: string; reason: ClassifySkipReason }[];
	/** 编号阶段跳过的项数量（按原因汇总） */
	numberingSkipped: { reason: string; count: number }[];
	/** 非法正则的规则 id */
	badRules: string[];
	stats: {
		moved: number;
		renamed: number;
		toCreate: number;
	};
}

export interface OrganizeRecord {
	id: number;
	label: string;
	at: number;
	/** 实际执行成功的步骤，按执行顺序（深度升序） */
	applied: { from: string; to: string }[];
	/** 本次新建的文件夹（撤销时保留，不删空目录） */
	createdFolders: string[];
	/** 失败项摘要 */
	failed: { from: string; to: string; error: string }[];
}

let organizeSeq = 0;

// ─────────────────────────── 采集候选 ───────────────────────────

/** 判断路径是否落在忽略名单内（含子路径）。 */
export function isIgnored(path: string, ignoreFolders: string[]): boolean {
	const p = normPath(path);
	for (const raw of ignoreFolders) {
		const f = normPath(raw);
		if (!f) continue;
		if (p === f || p.startsWith(f + "/")) return true;
	}
	return false;
}

/**
 * 采集整库候选：所有文件夹 + 指定扩展名的文件。
 * 标签取 frontmatter tags 与正文 #tag 的并集（不含 #）。
 */
export function collectCandidates(
	app: App,
	opts: { trackExtensions: string[]; ignoreFolders: string[] },
): ClassifyCandidate[] {
	const exts = new Set(
		(opts.trackExtensions.length ? opts.trackExtensions : ["md"]).map((e) =>
			e.toLowerCase().replace(/^\./, ""),
		),
	);
	const out: ClassifyCandidate[] = [];
	for (const af of app.vault.getAllLoadedFiles()) {
		const path = normPath(af.path);
		if (!path) continue;
		if (isIgnored(path, opts.ignoreFolders)) continue;
		if (af instanceof TFolder) {
			out.push({ path, isFile: false, tags: [], props: {} });
			continue;
		}
		if (!(af instanceof TFile)) continue;
		if (!exts.has(af.extension.toLowerCase())) continue;
		out.push({ path, isFile: true, tags: collectTags(app, af), props: collectProps(app, af) });
	}
	return out;
}

/** 单文件标签（frontmatter tags + 正文 #tag 并集，不含 #）。捕获箱建议预览复用。 */
export function collectTags(app: App, file: TFile): string[] {
	const cache = app.metadataCache.getFileCache(file);
	const set = new Set<string>();
	const fm = cache?.frontmatter;
	if (fm) {
		const raw = fm.tags;
		const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
		for (const t of list) {
			const s = String(t).replace(/^#+/, "").trim();
			if (s) set.add(s);
		}
	}
	for (const t of cache?.tags ?? []) {
		const s = String(t.tag ?? "").replace(/^#+/, "").trim();
		if (s) set.add(s);
	}
	return Array.from(set);
}

/** 单文件 frontmatter 属性（跳过 Obsidian 内部 position 字段）。捕获箱建议预览复用。 */
export function collectProps(app: App, file: TFile): Record<string, unknown> {
	const fm = app.metadataCache.getFileCache(file)?.frontmatter;
	if (!fm) return {};
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(fm)) {
		if (k === "position") continue; // Obsidian 内部字段
		out[k] = v;
	}
	return out;
}

// ─────────────────────────── 计划生成（纯计算） ───────────────────────────

/** 去掉被其它编号根覆盖的嵌套根，避免同一批文件被重复编号。 */
export function dedupeRoots(roots: string[]): string[] {
	const list = roots.map(normPath).filter(Boolean).sort((a, b) => a.length - b.length);
	const out: string[] = [];
	for (const r of list) {
		if (out.some((o) => r === o || isUnderRoot(o, r))) continue;
		out.push(r);
	}
	return out;
}

/**
 * 自动发现编号根：从库根向目标逐层深入，取「最浅的编号文件夹」作为整棵编号树的根。
 * 例：`1城市规划/1.3城市规划/1.3.9.md` 的最浅编号祖先是 `1城市规划` → 它就是根；
 * `1.3城市规划` 虽也带编号，但它是 `1城市规划` 的子树，不是根。
 * 这样用户无需逐个手动配置编号根——任何以数字开头的文件夹都会自动成为编号根。
 */
function discoverNumberingRoot(app: App, path: string, config: NumberingConfig): string | null {
	const segs = normPath(path).split("/");
	let acc = "";
	let best: string | null = null;
	for (const seg of segs) {
		acc = acc ? `${acc}/${seg}` : seg;
		const f = app.vault.getAbstractFileByPath(normalizePath(acc));
		if (f instanceof TFolder) {
			const d = parseName(f.name, false, config).digits;
			// 只记「最浅」的那个编号文件夹为根（更深的只是子树，不是根）
			if (d && !best) best = acc;
		}
	}
	return best;
}

/**
 * 解析某路径所属编号根：
 *   1) 显式配置的 roots 优先（兼容旧设置、以及用户想用「不带号的根 + 单段子项」的写法）；
 *   2) 都不命中时回退到自动发现（任何以数字开头的祖先文件夹即根）。
 * 返回 null 表示既不是显式根、也没有可识别的编号树。
 */
export function resolveNumberingRoot(app: App, path: string, config: NumberingConfig): string | null {
	const roots: string[] = config.roots ?? [];
	for (const r of roots) {
		if (r === normPath(path) || isUnderRoot(r, path)) return r;
	}
	return discoverNumberingRoot(app, path, config);
}

/** 扫描库根，返回所有「以数字开头」的顶层文件夹（自动编号根），供整理台整库操作使用。 */
export function discoverTopLevelNumberingRoots(app: App, config: NumberingConfig): string[] {
	const root = app.vault.getRoot();
	const out: string[] = [];
	for (const c of root?.children ?? []) {
		if (c instanceof TFolder && parseName(c.name, false, config).digits) out.push(c.path);
	}
	return out;
}

export interface BuildOrganizeInput {
	candidates: ClassifyCandidate[];
	/** 库内已存在的全部路径（文件 + 文件夹） */
	existingPaths: string[];
	/** 库内已存在的文件夹路径 */
	existingFolders: string[];
	opts: OrganizeOptions;
}

/**
 * 生成「分类 + 编号」合并计划（纯计算，不改动文件）。
 *
 * 两阶段：
 *  1. 分类：算出每个文件的「移动后路径」
 *  2. 编号：以「移动后路径」为输入重算编号，得到最终路径
 * 最后把两者合并成一条条 step（from → to），按深度升序返回。
 */
export function buildOrganizePlan(input: BuildOrganizeInput): OrganizePlan {
	const { opts } = input;
	const pathSet = new Set(input.existingPaths.map(normPath));
	const folderSet = new Set(input.existingFolders.map(normPath));

	const candList = input.candidates
		.map((c) => ({ ...c, path: normPath(c.path) }))
		.filter((c) => c.path.length > 0);

	// ── 阶段 1：分类 ──
	const cls = opts.classify
		? buildClassifyPlan({
				rules: opts.rules,
				candidates: candList,
				existingPaths: pathSet,
				existingFolders: folderSet,
				opts: { excludedTags: opts.excludedTags, maxMoves: opts.maxMoves },
			})
		: { moves: [], skipped: [], missingTargets: [], badRules: [] };

	// afterMove：仅「显式分类移动」的项（用于 steps 的显式移动判定）。
	// 被移动文件夹的子孙不在此列 —— 它们随文件夹一起迁移，若无编号变动则无需单独步骤。
	const afterMove = new Map<string, string>();
	for (const c of candList) afterMove.set(c.path, c.path);
	for (const m of cls.moves) afterMove.set(normPath(m.path), normPath(m.to));

	// workPath：编号阶段用的「当前工作路径」。除显式移动外，还要把被移动文件夹的子孙
	// 一并重映射到移动后的位置——否则子孙仍以旧父目录进入编号阶段 → 找不到新父目录 →
	// 整棵跳过（残留旧前缀）或前缀错乱（# 子孙编号错乱）。取「最深被移动祖先」的目标为准
	// （嵌套文件夹移动时以最内层为准）。
	const workPath = new Map<string, string>();
	for (const c of candList) workPath.set(c.path, c.path);
	for (const m of cls.moves) workPath.set(normPath(m.path), normPath(m.to));
	{
		const movedSrcs = new Set(cls.moves.map((m) => normPath(m.path)));
		const byDepthDesc = [...cls.moves].sort(
			(a, b) => normPath(b.to).split("/").length - normPath(a.to).split("/").length,
		);
		for (const c of candList) {
			const cp = normPath(c.path);
			if (movedSrcs.has(cp)) continue; // 自身就是直接移动，保留其专属目标
			for (const m of byDepthDesc) {
				const src = normPath(m.path);
				if (cp.startsWith(src + "/")) {
					workPath.set(cp, normPath(m.to) + cp.slice(src.length));
					break;
				}
			}
		}
	}

	// ── 阶段 2：编号 ──
	// finalOf 以「候选原始路径」为键，便于合并阶段直接查表。
	const finalOf = new Map<string, NumberPlanItem>();
	const skipTally = new Map<string, number>();
	const skipSeen = new Set<string>();
	const roots = dedupeRoots(opts.numberingConfig.roots);
	const wantNumbering = opts.numbering !== "none" && roots.length > 0;
	// 只要用户显式要求编号就执行。旧实现在「分类开启 + renumberOnMove=false」时
	// 会把整轮编号一并关掉（门控过严）——连没被移动的错位编号也一并漏掉。
	// 正确做法：照常重算，仅把「被分类移动过的项」冻结（保持原名、不重新发号）。
	const doNumbering = wantNumbering;
	// 移动后不重编号 → 冻结本次被分类移动的项（用移动后的路径匹配编号阶段的输入）
	const frozenPaths = new Set<string>();
	if (doNumbering && opts.classify && !opts.numberingConfig.renumberOnMove) {
		for (const m of cls.moves) frozenPaths.add(normPath(m.to));
	}

	if (doNumbering) {
		// 编号可能重命名文件夹（T→T'），其子孙的 newPath 必须以改名后的父目录为准。
		// 故迭代：每轮按当前 workPath 生成编号、收集文件夹重命名，把子孙重映射到新父目录后重算，
		// 直至稳定（嵌套重命名也能收敛，封顶 16 轮防御无限循环）。
		for (let iter = 0; iter < 16; iter++) {
			const origByWork = new Map<string, string>();
			for (const c of candList) {
				origByWork.set(normPath(workPath.get(c.path) ?? c.path), c.path);
			}
			const items: PlanInputItem[] = candList.map((c) => ({
				path: normPath(workPath.get(c.path) ?? c.path),
				isFile: c.isFile,
			}));
			for (const root of roots) {
				const plan = buildNumberPlan({
					root,
					items,
					// doNumbering 已保证此处不是 "none"
					mode: opts.numbering === "none" ? "refix" : opts.numbering,
					frozen: frozenPaths,
					opts: opts.numberingConfig,
				});
				for (const it of plan.items) {
					const orig = origByWork.get(normPath(it.path));
					if (orig) finalOf.set(normPath(orig), it);
				}
				for (const s of plan.skipped) {
					// 「无需改动」与「冻结（按设置保持原名）」都是刻意不动，不算「跳过」
					if (s.reason === "unchanged" || s.reason === "frozen") continue;
					const key = `${s.path}:${s.reason}`;
					if (!skipSeen.has(key)) {
						skipSeen.add(key);
						skipTally.set(s.reason, (skipTally.get(s.reason) ?? 0) + 1);
					}
				}
			}
			// 收集文件夹重命名（仅文件夹会改变子孙的父目录），驱动下一轮重映射
			const folderRenames = new Map<string, string>();
			for (const c of candList) {
				if (c.isFile) continue;
				const wp = normPath(workPath.get(c.path) ?? c.path);
				const f = finalOf.get(normPath(c.path));
				if (f && normPath(f.newPath) !== wp) folderRenames.set(wp, normPath(f.newPath));
			}
			if (folderRenames.size === 0) break;
			let folderRenamed = false;
			for (const c of candList) {
				const cp = normPath(c.path);
				const wp = normPath(workPath.get(cp) ?? cp);
				for (const [oldP, newP] of folderRenames) {
					if (wp === oldP) {
						workPath.set(cp, newP);
						folderRenamed = true;
						break;
					}
					if (wp.startsWith(oldP + "/")) {
						const np = newP + wp.slice(oldP.length);
						if (np !== wp) {
							workPath.set(cp, np);
							folderRenamed = true;
						}
						break;
					}
				}
			}
			if (!folderRenamed) break;
		}
		// 收尾：每个编号项的 newPath 要以「自身最终工作路径的父目录」为准，
		// 否则会残留旧父目录名（如父目录 1.1设计 已被改名 2.1设计，子孙却记成 1.1设计/...）。
		for (const [orig, it] of finalOf) {
			const wp = normPath(workPath.get(orig) ?? orig);
			it.newPath = joinPath(dirnameOf(wp), it.to);
		}
	}

	// ── 合并成 steps ──
	const moveByOrig = new Map<string, { ruleName: string }>();
	for (const m of cls.moves) moveByOrig.set(normPath(m.path), { ruleName: m.ruleName });

	const steps: OrganizeStep[] = [];
	for (const c of candList) {
		const orig = c.path;
		const wp = normPath(workPath.get(orig) ?? orig);
		const ren = finalOf.get(normPath(orig));
		const explicit = afterMove.get(normPath(orig));
		let to: string;
		if (ren) to = normPath(ren.newPath);
		else if (explicit) to = normPath(explicit);
		else continue; // 子孙随文件夹一起移动，无需单独步骤（编号也未变动）
		if (to === orig) continue;
		const mv = moveByOrig.get(normPath(orig));
		steps.push({
			kind: mv && ren ? "move+rename" : mv ? "move" : "rename",
			from: orig,
			to,
			isFile: c.isFile,
			ruleName: mv?.ruleName,
			seq: ren?.seq,
		});
	}

	// 深度升序：父目录必须先落定
	steps.sort((a, b) => {
		const da = a.from.split("/").length;
		const db = b.from.split("/").length;
		if (da !== db) return da - db;
		return a.from.localeCompare(b.from);
	});

	return {
		steps,
		createFolders: cls.missingTargets,
		classifySkipped: cls.skipped,
		numberingSkipped: Array.from(skipTally.entries())
			.map(([reason, count]) => ({ reason, count }))
			.sort((a, b) => b.count - a.count),
		badRules: cls.badRules,
		stats: {
			moved: steps.filter((s) => s.kind === "move" || s.kind === "move+rename").length,
			renamed: steps.filter((s) => s.kind === "rename" || s.kind === "move+rename").length,
			toCreate: cls.missingTargets.length,
		},
	};
}

// ─────────────────────────── 执行 / 撤销 ───────────────────────────

/**
 * 确保文件夹及其**所有中间层级**都存在（自上而下逐级创建）。
 * 不依赖 createFolder 的递归行为（各平台实现不一致，移动端尤甚），中间目录一定落定。
 * 若某一层被同名文件占住则直接失败 —— 避免把笔记移进「某文件.md/笔记.md」这类非法路径。
 */
async function ensureFolder(app: App, path: string): Promise<boolean> {
	const p = normalizePath(path);
	if (!p) return false;
	let cur = "";
	for (const seg of p.split("/").filter(Boolean)) {
		cur = cur ? `${cur}/${seg}` : seg;
		const af = app.vault.getAbstractFileByPath(cur);
		if (af instanceof TFolder) continue; // 该层已存在且确实是文件夹
		if (af) {
			// 同名文件占住了这一层，无法当作目录
			logWarn("[auto-organize] 创建文件夹失败 " + cur, "该路径已被同名文件占用");
			return false;
		}
		try {
			await app.vault.createFolder(cur);
		} catch (e) {
			logWarn("[auto-organize] 创建文件夹失败 " + cur, e instanceof Error ? e.message : String(e));
			return false;
		}
	}
	return true;
}

/**
 * 用 remap 把路径逐级替换成最新路径。
 * 父目录移动后，子项的 from 会变 —— 逐级映射保证拿到真实路径。
 */
export function resolvePath(path: string, remap: Map<string, string>): string {
	const segs = normPath(path).split("/");
	const out: string[] = [];
	let cur = "";
	for (const seg of segs) {
		cur = cur ? `${cur}/${seg}` : seg;
		const mapped = remap.get(cur);
		if (mapped) {
			// 映射目标通常是「更深 / 不同的完整路径」（例如文件夹从 Foo 移到 Bar/Foo），
			// 必须用其整段替换已累积的输出，这样子孙路径才能跟随父目录一起平移。
			// 旧实现只取映射路径的最后一段，遇到父目录被搬到新前缀时子孙路径会残留旧前缀 → 假失败。
			out.length = 0;
			out.push(...normPath(mapped).split("/"));
		} else {
			out.push(seg);
		}
	}
	return out.join("/");
}

async function renameOne(app: App, from: string, to: string): Promise<void> {
	const file = app.vault.getAbstractFileByPath(normalizePath(from));
	if (!file) throw new Error("源路径不存在");
	const target = app.vault.getAbstractFileByPath(normalizePath(to));
	if (target) throw new Error("目标路径已存在（已跳过，未覆盖）");
	try {
		await app.fileManager.renameFile(file, normalizePath(to));
	} catch (primaryErr) {
		// 老版本 Obsidian 的 fileManager.renameFile 不一定支持文件夹，回退 vault.rename
		if (file instanceof TFolder) {
			await app.vault.rename(file, normalizePath(to));
		} else {
			throw primaryErr;
		}
	}
}

/** 执行计划。返回可撤销记录；失败项不进撤销栈。 */
export async function applyOrganize(
	app: App,
	plan: OrganizePlan,
	label: string,
): Promise<OrganizeRecord> {
	const createdFolders: string[] = [];
	for (const dir of plan.createFolders) {
		if (await ensureFolder(app, dir)) createdFolders.push(normPath(dir));
	}

	const applied: { from: string; to: string }[] = [];
	const failed: { from: string; to: string; error: string }[] = [];
	const remap = new Map<string, string>();

	for (const step of plan.steps) {
		const from = resolvePath(step.from, remap);
		const name = step.to.split("/").pop() ?? "";
		const parent = dirnameOf(step.to);
		const to = parent ? joinPath(resolvePath(parent, remap), name) : name;
		if (!name || from === to) continue;
		try {
			await renameOne(app, from, to);
			applied.push({ from, to });
			remap.set(step.from, to);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			failed.push({ from, to, error: msg });
			logWarn("[auto-organize] 改动失败", `${from} → ${to}：${msg}`);
		}
	}

	const record: OrganizeRecord = {
		id: ++organizeSeq,
		label,
		at: Date.now(),
		applied,
		createdFolders,
		failed,
	};

	auditLog.record({
		op: "auto-organize",
		files: applied.map((a) => a.to),
		ok: failed.length === 0,
		detail:
			`${label}：成功 ${applied.length} 项，失败 ${failed.length} 项，新建目录 ${createdFolders.length} 个`,
	});
	if (applied.length > 0) chronicle.opOrganize(applied.length);
	if (failed.length > 0) {
		logError(
			"[auto-organize] 部分失败",
			`${failed.length} 项未改动：` + failed.slice(0, 5).map((f) => f.from).join("、"),
		);
	}

	return record;
}

/**
 * 撤销一次整理：按**深度降序**回滚（先子项后父目录），逐条把 to 还原为 from。
 * 返回成功还原的条目数。新建的空目录保留不动（删空目录风险大于收益）。
 */
export async function undoOrganize(app: App, record: OrganizeRecord): Promise<number> {
	const ordered = [...record.applied].sort((a, b) => {
		const da = a.to.split("/").length;
		const db = b.to.split("/").length;
		if (da !== db) return db - da; // 深度降序
		return b.to.localeCompare(a.to);
	});

	let restored = 0;
	const failed: string[] = [];
	for (const step of ordered) {
		try {
			await renameOne(app, step.to, step.from);
			restored++;
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			failed.push(`${step.to}：${msg}`);
			logWarn("[auto-organize] 撤销失败", `${step.to} → ${step.from}：${msg}`);
		}
	}

	auditLog.record({
		op: "auto-organize",
		files: record.applied.map((a) => a.from),
		ok: failed.length === 0,
		detail: `撤销「${record.label}」：还原 ${restored} 项，失败 ${failed.length} 项`,
	});
	if (failed.length > 0) {
		logError("[auto-organize] 撤销未完整", failed.slice(0, 5).join("；"));
	}
	return restored;
}

// ─────────────────────────── 单文件便捷入口 ───────────────────────────

export type SingleNumberingResult =
	| { ok: true; from: string; to: string; seq: number[] }
	| { ok: false; reason: string };

/**
 * 为「当前笔记 / 指定文件」分配顺位编号（最大编号 + 1）。
 * 只作用于**未编号**文件：已编号的返回「无需改动」，绝不覆盖用户既有编号。
 * 父目录不在编号系统内（未编号 / 编号错位）时直接给出原因，不擅自改动。
 */
export function planSingleNumbering(
	app: App,
	file: TFile,
	config: NumberingConfig,
): SingleNumberingResult {
	const path = normPath(file.path);
	// 编号根：显式配置优先；否则自动发现（任何以数字开头的祖先文件夹即根，无需手动配置）。
	const root = resolveNumberingRoot(app, path, config);
	if (!root) {
		return {
			ok: false,
			reason: "该文件未落在任何编号根内，也未能自动识别为编号树（其祖先中没有以数字开头的文件夹）。",
		};
	}

	// 已编号 → 不动（重算请走整理台的「重算编号」）
	const already = parseName(file.name, true, config);
	if (already.digits) {
		return { ok: false, reason: `该文件已有编号 ${already.digits.join(".")}，无需再分配。` };
	}

	const parent = file.parent;
	const siblings = (parent?.children ?? [])
		.filter((c) => c !== file)
		.map((c) => ({ name: c.name, isFile: c instanceof TFile }));

	// 逐级解析父目录编号：根 → … → 直属父目录。
	// 根名可能带「隐含前导号」（rootSeq），其段数计入每一层期望段数，使 `1.3` 这类带根号名被正确处理。
	const rootSeq = rootSeqOf(root, config);
	const segs = path.slice(root.length + 1).split("/");
	const parentSeq: number[] = [...rootSeq];
	let cursor = root;
	for (let i = 0; i < segs.length - 1; i++) {
		cursor = `${cursor}/${segs[i]}`;
		const folder = app.vault.getAbstractFileByPath(cursor);
		if (!(folder instanceof TFolder)) {
			return { ok: false, reason: `无法定位上级目录：${cursor}` };
		}
		const parsed = parseName(folder.name, false, config).digits;
		if (!parsed) {
			return {
				ok: false,
				reason: `上级目录「${folder.name}」没有编号，无法为子文件分配编号。请先给它编号，或跑一次「重算编号」。`,
			};
		}
		// 期望段数 = 根号段数 + 自身深度（i+1）；不符说明编号树不整齐，先让用户重算
		const expectedLen = rootSeq.length + i + 1;
		if (parsed.length !== expectedLen) {
			return {
				ok: false,
				reason: `上级目录「${folder.name}」的编号段数（${parsed.length}）与层级（期望 ${expectedLen} 段）不符，请先跑一次「重算编号」。`,
			};
		}
		// 直接取该祖先的完整编号作为后续前缀（而非仅末段），保证带根号名正确继承
		parentSeq.length = 0;
		parentSeq.push(...parsed);
	}

	const seq = nextSeqFor(siblings, parentSeq, config);
	if (!seq) {
		return { ok: false, reason: "编号已超出单段上限，请先调高「单段编号上限」。" };
	}

	const newName = applySeq(file.name, true, seq, config);
	if (newName === file.name) {
		return { ok: false, reason: "编号已是最新，无需改动。" };
	}
	return { ok: true, from: path, to: joinPath(dirnameOf(path), newName), seq };
}

/**
 * 为「被移动到新位置的、且已经带编号」的文件重挂前缀（手动拖拽场景）。
 * 与 planSingleNumbering 相反：这里文件已有合法编号，只是父目录变了，需要把前缀换成新父目录的。
 * 只动**已有编号**的文件，绝不给未编号文件发号（发号请走整理台 / 单文件分配命令）。
 * 若新父目录本身没有编号、或层级不整齐，则不动（交由整理台「重算编号」处理）。
 */
export function planRenameRenumber(
	app: App,
	file: TFile,
	config: NumberingConfig,
): SingleNumberingResult {
	const path = normPath(file.path);
	const root = resolveNumberingRoot(app, path, config);
	if (!root) return { ok: false, reason: "no-root" }; // 移出了所有编号根，不动

	const parsed = parseName(file.name, true, config);
	if (!parsed.digits) return { ok: false, reason: "no-digits" }; // 未编号：不自动发号

	const depth = depthOf(root, path);
	if (depth <= 0) return { ok: false, reason: "root-level" };

	// 逐级解析新父目录编号：根 → … → 直属父目录（根号段数计入期望段数）
	const rootSeq = rootSeqOf(root, config);
	const segs = path.slice(root.length + 1).split("/");
	const parentSeq: number[] = [...rootSeq];
	let cursor = root;
	for (let i = 0; i < segs.length - 1; i++) {
		cursor = `${cursor}/${segs[i]}`;
		const folder = app.vault.getAbstractFileByPath(cursor);
		if (!(folder instanceof TFolder)) return { ok: false, reason: "missing-parent" };
		const pd = parseName(folder.name, false, config).digits;
		if (!pd) return { ok: false, reason: "parent-unnumbered" };
		const expectedLen = rootSeq.length + i + 1;
		if (pd.length !== expectedLen) return { ok: false, reason: "parent-bad-depth" };
		parentSeq.length = 0;
		parentSeq.push(...pd);
	}

	// 保留原末段，换成新父前缀
	const seq = [...parentSeq, parsed.digits[parsed.digits.length - 1]];
	const newName = applySeq(file.name, true, seq, config);
	if (newName === file.name) return { ok: false, reason: "in-place" };
	return { ok: true, from: path, to: joinPath(dirnameOf(path), newName), seq };
}

// ─────────────────────────── 级联补齐编号（单文件/单文件夹 + 新建编号子项） ───────────────────────────

/** 级联补齐的一步：把 from 重命名为 to（from/to 均为原路径，应用阶段再按 remap 修正）。 */
export interface CascadeStep {
	from: string;
	to: string;
	isFolder: boolean;
	seq: number[];
	reason: "assign" | "refix";
	depth: number;
}

export type CascadePlanResult =
	| { ok: true; root: string; steps: CascadeStep[]; targetPath: string; targetIsFile: boolean }
	| { ok: false; reason: string };

export interface CascadeApplyResult {
	applied: { from: string; to: string }[];
	/** 失败项（已成功的项不回滚，符合「补齐中途失败不回滚」语义）。 */
	failed: { from: string; to: string; error: string }[];
	/** 原路径 → 最终路径（含父目录改名后的平移）。 */
	remap: Map<string, string>;
}

function sameSeqLocal(a: number[], b: number[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}
function hasSeqLocal(used: number[][], seq: number[]): boolean {
	return used.some((s) => sameSeqLocal(s, seq));
}
/** 在 (parentSeq, tail) 下分配末段；超限返回 null。 */
function allocTailLocal(parentSeq: number[], used: number[][], config: NumberingConfig): number[] | null {
	const tail = allocTail(parentSeq, used, config);
	return tail === null ? null : [...parentSeq, tail];
}

/**
 * 纯函数：为「单个目标」规划级联补齐编号。
 * 编号前缀只由「带编号的祖先」决定——未编号的中间目录既不改写前缀、也不被强改编号，
 * 这样在混合树里，未编号目录下的子项仍能正确拿到「父编号.末段」（如 1 未编号子目录/1.2 标题）。
 * - fillUnnumbered=true（功能1）：未编号的中间目录也会被补一个号；
 * - fillUnnumbered=false（功能2/3）：只修复 foreign 错位，未编号目录原样保留（「若存在断链」才动）。
 * 返回深度升序的重命名步骤（仅描述 from→to，不含任何 IO，便于单测）。
 * getChildren 由调用方以真实 vault 或测试桩提供。
 */
export function planCascadeNumberingPure(params: {
	root: string;
	targetPath: string;
	isFile: boolean;
	getChildren: (dir: string) => { name: string; isFile: boolean }[] | null;
	config: NumberingConfig;
	/** 未编号的中间目录是否也补号。功能1=true，功能2/3=false。默认 true。 */
	fillUnnumbered?: boolean;
}): CascadePlanResult {
	const { root, targetPath, isFile, getChildren, config } = params;
	const fillUnnumbered = params.fillUnnumbered ?? true;
	if (targetPath === root) return { ok: false, reason: "编号根本身不编号。" };
	// 根名可能带「隐含前导号」（如 `1城市规划…` → [1]），它作为全树继承的前缀起点。
	const rootSeq = rootSeqOf(root, config);
	const segs = targetPath.slice(root.length + 1).split("/");
	const steps: CascadeStep[] = [];
	// currentPrefix = 最近一个「带编号」祖先的 digits；未编号祖先不改写它。
	// 起点是根的隐含前导号，使 `1.3` 这类「带根号的两段名」被识别为合法（前缀 [1]），不再误判 foreign。
	let currentPrefix: number[] = [...rootSeq];
	// 已重命名视角下的当前父目录路径：每一步的 to 直接落到「父目录改名后」的真实目标，
	// 计划即自洽（确认弹窗展示的也是最终落点），应用阶段 resolvePath 退化为恒等。
	let newParentPath = root;
	const selfPath = (parentPath: string, name: string) =>
		parentPath ? `${parentPath}/${name}` : name;
	const siblingsUsed = (parentPath: string, exclude: string): number[][] => {
		const sibs = getChildren(parentPath) ?? [];
		const used: number[][] = [];
		for (const c of sibs) {
			if (selfPath(parentPath, c.name) === exclude) continue;
			const pd = parseName(c.name, c.isFile, config).digits;
			if (pd) used.push(pd);
		}
		return used;
	};

	for (let i = 0; i < segs.length; i++) {
		const depth = i + 1;
		const folderPath = selfPath(i === 0 ? root : `${root}/${segs.slice(0, i).join("/")}`, segs[i]);
		const parsed = parseName(segs[i], false, config);
		const parentPath = i === 0 ? root : `${root}/${segs.slice(0, i).join("/")}`;

		if (!parsed.digits) {
			// 未编号目录
			if (fillUnnumbered) {
				// 功能1：补一个号（前缀 = 当前 currentPrefix）
				const used = siblingsUsed(parentPath, folderPath);
				const newSeq = allocTailLocal(currentPrefix, used, config);
				if (!newSeq) return { ok: false, reason: `层级 ${depth} 编号已超出单段上限，请先调高「单段编号上限」。` };
				const newName = applySeq(segs[i], false, newSeq, config);
				const to = joinPath(newParentPath, newName);
				steps.push({ from: folderPath, to, isFolder: true, seq: newSeq, reason: "assign", depth });
				currentPrefix = newSeq;
				newParentPath = to;
			} else {
				// 功能2/3：保留未编号目录，前缀沿用上一层
				newParentPath = folderPath;
			}
			continue;
		}

		// 已编号：校验前缀是否等于 currentPrefix 的延伸
		const d = parsed.digits;
		const valid = d.length === currentPrefix.length + 1 &&
			currentPrefix.every((v, k) => v === d[k]);
		if (valid) {
			currentPrefix = d;
			newParentPath = folderPath;
			continue;
		}
		// foreign：重挂为 currentPrefix 下的正确号（保末段，冲突则取下一个）
		const used = siblingsUsed(parentPath, folderPath);
		const want = [...currentPrefix, d[d.length - 1]];
		const newSeq = hasSeqLocal(used, want) ? allocTailLocal(currentPrefix, used, config) : want;
		if (!newSeq) return { ok: false, reason: `层级 ${depth} 编号已超出单段上限，请先调高「单段编号上限」。` };
		const newName = applySeq(segs[i], false, newSeq, config);
		const to = joinPath(newParentPath, newName);
		steps.push({ from: folderPath, to, isFolder: true, seq: newSeq, reason: "refix", depth });
		currentPrefix = newSeq;
		newParentPath = to;
	}

	return { ok: true, root, steps, targetPath, targetIsFile: isFile };
}

/** 真实 app 包装：用 vault 提供目录 children。fillUnnumbered 默认 true（功能1）。 */
export function planCascadeNumbering(
	app: App,
	targetPath: string,
	config: NumberingConfig,
	fillUnnumbered = true,
): CascadePlanResult {
	const path = normPath(targetPath);
	// 编号根：显式配置优先；否则自动发现（任何以数字开头的祖先文件夹即根，无需手动配置）。
	const root = resolveNumberingRoot(app, path, config);
	if (!root) {
		return {
			ok: false,
			reason: `「${path}」未落在任何编号根内，也未能自动识别为编号树（其祖先中没有以数字开头的文件夹）。如需手动指定，请在 设置 → 自动整理 → 编号根 里添加。`,
		};
	}
	// 目标本身就是编号根：它不带编号，给明确提示（而非误报无根）。
	if (root === path) {
		return {
			ok: false,
			reason: `「${path}」是编号根本身，它不带编号；请对根内的文件夹或笔记运行。`,
		};
	}
	const isFile = app.vault.getAbstractFileByPath(normalizePath(path)) instanceof TFile;
	return planCascadeNumberingPure({
		root,
		targetPath: path,
		isFile,
		getChildren: (dir) => {
			const f = app.vault.getAbstractFileByPath(normalizePath(dir));
			if (!(f instanceof TFolder)) return null;
			return f.children.map((c) => ({ name: c.name, isFile: c instanceof TFile }));
		},
		config,
		fillUnnumbered,
	});
}

/** 确认弹窗：列出即将执行的编号步骤。 */
export async function confirmCascadeSteps(
	plugin: VaultChangelog,
	steps: CascadeStep[],
): Promise<boolean> {
	if (steps.length === 0) return true;
	const lines = steps.map((s) => `· ${s.from}\n    → ${s.to}`).join("\n");
	return confirmAction(
		plugin.app,
		`将执行以下编号操作：\n${lines}\n\n确定继续？`,
		{ title: "级联补齐编号", confirmText: "继续", cancelText: "取消" },
	);
}

/**
 * 应用级联补齐计划：深度升序重命名，父目录先落定；用 remap 修正每一步实际路径。
 * 执行期间临时屏蔽「手动移动自动重算编号」钩子，避免我们自己的改名再次触发重算。
 */
export async function applyCascadePlan(
	plugin: VaultChangelog,
	plan: { root: string; steps: CascadeStep[] },
): Promise<CascadeApplyResult> {
	const app = plugin.app;
	const applied: { from: string; to: string }[] = [];
	const failed: { from: string; to: string; error: string }[] = [];
	const remap = new Map<string, string>();
	plugin.suppressRenameRenumber = true;
	try {
		const steps = [...plan.steps].sort((a, b) => a.depth - b.depth);
		for (const step of steps) {
			const from = resolvePath(step.from, remap);
			const parent = dirnameOf(step.to);
			const name = basenameOf(step.to);
			const to = parent ? joinPath(resolvePath(parent, remap), name) : name;
			if (!name || from === to) {
				remap.set(step.from, from);
				continue;
			}
			try {
				await renameOne(app, from, to);
				applied.push({ from, to });
				remap.set(step.from, to);
			} catch (e) {
				const msg = e instanceof Error ? e.message : String(e);
				failed.push({ from, to, error: msg });
			}
		}
	} finally {
		plugin.suppressRenameRenumber = false;
	}
	if (applied.length > 0) {
		auditLog.record({
			op: "numbering-cascade",
			files: applied.map((a) => a.to),
			ok: failed.length === 0,
			detail: `级联编号：成功 ${applied.length} 项，失败 ${failed.length} 项`,
		});
		chronicle.opOrganize(applied.length);
	}
	return { applied, failed, remap };
}

/** 功能 1：为单个文件/文件夹分配编号（级联补齐父目录）。 */
export async function assignNumberingCascade(
	plugin: VaultChangelog,
	targetPath: string,
	config: NumberingConfig,
	confirmCascade?: (steps: CascadeStep[]) => Promise<boolean>,
): Promise<{ ok: boolean; path?: string; reason?: string }> {
	const plan = planCascadeNumbering(plugin.app, targetPath, config);
	if (!plan.ok) return { ok: false, reason: plan.reason };
	if (plan.steps.length === 0) return { ok: false, reason: "已是最新编号，无需改动。" };
	if (confirmCascade) {
		const ok = await confirmCascade(plan.steps);
		if (!ok) return { ok: false, reason: "已取消。" };
	}
	const res = await applyCascadePlan(plugin, plan);
	plugin.store.refresh();
	if (res.failed.length > 0) {
		return {
			ok: false,
			reason: `补齐失败：${res.failed[0].error}（已完成的 ${res.applied.length} 项未回滚）`,
		};
	}
	return { ok: true, path: resolvePath(plan.targetPath, res.remap) };
}

/**
 * 去掉用户输入里可能带有的「数字段」前缀，避免生成「2.1 3 我的标题」这类名字。
 * 反复剥离开头「数字段(可含点) + 空格」组合，再剥一次无尾随空格的数字段。
 */
export function cleanTitleForNumbering(title: string): string {
	let t = title;
	const re = /^\s*\d+(?:\.\d+)*\s+/;
	while (re.test(t)) t = t.replace(re, "");
	t = t.replace(/^\s*\d+(?:\.\d+)*\s*/, "");
	return t.trim();
}

/**
 * 功能 2/3：在指定父文件夹下新建一个带编号的子项（文件或文件夹）。
 * 若父目录链存在断号，先级联补齐（需 confirmCascade 确认），再在新路径下创建。
 * 绝不覆盖：目标路径已存在则中止。新建笔记自动在新标签页打开；文件夹不打开。
 */
export async function createNumberedChild(
	plugin: VaultChangelog,
	parentPath: string,
	config: NumberingConfig,
	isFile: boolean,
	title: string,
	confirmCascade?: (steps: CascadeStep[]) => Promise<boolean>,
): Promise<{ ok: boolean; path?: string; reason?: string }> {
	const app = plugin.app;
	const normParent = normPath(parentPath);
	// 编号根：显式配置优先；否则自动发现（任何以数字开头的祖先文件夹即根，无需手动配置）。
	// 父目录允许就是编号根本身（在根的第一层新建编号笔记是最常见用法），resolveNumberingRoot 已涵盖。
	const root = resolveNumberingRoot(app, normParent, config);
	if (!root) {
		return {
			ok: false,
			reason: `「${normParent}」未落在任何编号根内，也未能自动识别为编号树（其祖先中没有以数字开头的文件夹）。如需手动指定，请在 设置 → 自动整理 → 编号根 里添加。`,
		};
	}

	// 父目录链级联补齐（root 本身无需补齐）。功能2/3：只修复 foreign 错位，
	// 未编号的中间目录原样保留（与「若存在断链才补齐」一致，避免惊扰用户既有目录）。
	let finalParent = normParent;
	if (normParent !== root) {
		const cascade = planCascadeNumbering(app, normParent, config, false);
		if (!cascade.ok) return { ok: false, reason: cascade.reason };
		if (cascade.steps.length > 0) {
			if (confirmCascade) {
				const ok = await confirmCascade(cascade.steps);
				if (!ok) return { ok: false, reason: "已取消。" };
			}
			const res = await applyCascadePlan(plugin, cascade);
			if (res.failed.length > 0) {
				return {
					ok: false,
					reason: `父目录补齐失败：${res.failed[0].error}（已完成的 ${res.applied.length} 项未回滚）`,
				};
			}
			finalParent = resolvePath(normParent, res.remap);
		}
	}

	const parentFolder = app.vault.getAbstractFileByPath(normalizePath(finalParent));
	if (!(parentFolder instanceof TFolder)) {
		return { ok: false, reason: `父目录「${finalParent}」不存在。` };
	}
	// 编号根可能带「隐含前导号」（如 `1城市规划…` → [1]），其直接子项应为 `1.1` / `1.2` / `1.3`，
	// 故父前缀取根号编号；其余层级取父文件夹自身的编号。
	const rootSeq = rootSeqOf(root, config);
	const parentSeq =
		finalParent === root ? rootSeq : (parseName(parentFolder.name, false, config).digits ?? []);
	const siblings = (parentFolder.children ?? []).map((c) => ({
		name: c.name,
		isFile: c instanceof TFile,
	}));
	const seq = nextSeqFor(siblings, parentSeq, config);
	if (!seq) return { ok: false, reason: "编号已超出单段上限，请先调高「单段编号上限」。" };

	const clean = cleanTitleForNumbering(title) || "未命名";
	const sep = config.separator ?? "";
	const baseName = `${formatSeq(seq)}${sep}${clean}${isFile ? ".md" : ""}`;
	const full = joinPath(finalParent, baseName);
	if (app.vault.getAbstractFileByPath(normalizePath(full))) {
		return { ok: false, reason: `「${full}」已存在，未覆盖。` };
	}

	plugin.suppressRenameRenumber = true;
	try {
		if (isFile) {
			const f = await app.vault.create(normalizePath(full), "");
			const leaf = app.workspace.getLeaf(true);
			await leaf.openFile(f);
		} else {
			await ensureFolder(app, full);
		}
	} catch (e) {
		return { ok: false, reason: e instanceof Error ? e.message : String(e) };
	} finally {
		plugin.suppressRenameRenumber = false;
	}
	plugin.store.refresh();
	auditLog.record({
		op: "numbering-create",
		files: [full],
		ok: true,
		detail: isFile ? "新建编号笔记" : "新建编号文件夹",
	});
	if (isFile) chronicle.opOrganize(1);
	return { ok: true, path: full };
}

/**
 * 向上追溯锚点：从 startPath（文件取其父目录、文件夹取其自身）沿父链向上，
 * 找到「最近的已编号文件夹」或「编号根本身」作为新笔记的父级。
 * 这样在当前所在位置（即便它本身没编号，如 `2.1封建/草稿/`）触发时，
 * 新笔记仍会落到最近的有号祖先下（继承 2.1.x 前缀），不会造出游离的「1.x」。
 * 全程找不到已编号祖先且不在编号根下 → 拒绝（避免凭空造号）。
 */
export function resolveNumberingAnchor(
	app: App,
	startPath: string,
	config: NumberingConfig,
): { ok: boolean; anchorPath?: string; reason?: string } {
	let cur = normPath(startPath);
	while (cur) {
		// 编号根：显式配置优先；否则自动发现（任何以数字开头的祖先文件夹即根）。
		const root = resolveNumberingRoot(app, cur, config);
		if (root) {
			if (cur === root) return { ok: true, anchorPath: root }; // 编号根：单段种子
			const folder = app.vault.getAbstractFileByPath(normalizePath(cur));
			if (folder instanceof TFolder) {
				const digits = parseName(folder.name, false, config).digits;
				if (digits) return { ok: true, anchorPath: cur }; // 最近已编号祖先
			}
			// 在根内但未编号：继续向上找
		}
		const parent = dirnameOf(cur);
		if (!parent || parent === cur) break;
		cur = parent;
	}
	return {
		ok: false,
		reason: "向上追溯未找到已编号文件夹，且当前不在编号根下。请先用「分配编号（级联补齐父目录）」在该位置建立起点。",
	};
}

/** 仅预览：给定锚点文件夹，算出将生成的完整路径（不写文件）。用于创建前让用户核对父级编号是否对。 */
export function previewNumberedChild(
	app: App,
	anchorPath: string,
	config: NumberingConfig,
	isFile: boolean,
	title: string,
): string | null {
	const root = resolveNumberingRoot(app, anchorPath, config);
	if (!root) return null;
	const parentFolder = app.vault.getAbstractFileByPath(normalizePath(anchorPath));
	if (!(parentFolder instanceof TFolder)) return null;
	// 锚点若正是编号根，父前缀取根的隐含前导号；否则取父文件夹自身编号
	const rootSeq = rootSeqOf(root, config);
	const parentSeq = anchorPath === root ? rootSeq : parseName(parentFolder.name, false, config).digits ?? [];
	const siblings = (parentFolder.children ?? []).map((c) => ({
		name: c.name,
		isFile: c instanceof TFile,
	}));
	const seq = nextSeqFor(siblings, parentSeq, config);
	if (!seq) return null;
	const clean = cleanTitleForNumbering(title) || "未命名";
	const sep = config.separator ?? "";
	const baseName = `${formatSeq(seq)}${sep}${clean}${isFile ? ".md" : ""}`;
	return joinPath(anchorPath, baseName);
}

/**
 * 功能：在当前打开笔记所在位置新建编号笔记（向上追溯锚点 + 创建前预览确认）。
 * 直接基于 activeFile 定位，无需先右键某个文件夹。右键「在此新建编号笔记」仍为原精确父级行为。
 */
export async function createNumberedNoteAtCurrent(plugin: VaultChangelog): Promise<void> {
	const cfg = plugin.settings.autoOrganize?.numbering;
	if (!cfg || cfg.roots.length === 0) {
		new Notice("尚未配置编号根，请先在「设置 → 整理与编号」里添加。");
		return;
	}
	const active = plugin.app.workspace.getActiveFile();
	if (!active) {
		new Notice("请先打开一篇笔记，再新建编号笔记。");
		return;
	}
	const startFolder = active.parent?.path ?? "";
	if (!startFolder) {
		new Notice("无法定位当前笔记所在文件夹。");
		return;
	}
	const anchor = resolveNumberingAnchor(plugin.app, startFolder, cfg);
	if (!anchor.ok || !anchor.anchorPath) {
		new Notice(anchor.reason ?? "无法定位编号锚点。");
		return;
	}
	const title = await promptNewNumbered(plugin.app, {
		title: "新建编号笔记（向上追溯）",
		placeholder: "输入标题（不要填编号）",
	});
	if (title === null) return;
	const previewPath = previewNumberedChild(plugin.app, anchor.anchorPath, cfg, true, title);
	if (!previewPath) {
		new Notice("编号已超出单段上限，请先调高「单段编号上限」。");
		return;
	}
	const confirmed = await confirmAction(
		plugin.app,
		`将新建编号笔记：\n${previewPath}\n\n落点（最近已编号祖先文件夹）：${anchor.anchorPath}`,
		{ title: "确认新建编号笔记", confirmText: "创建" },
	);
	if (!confirmed) return;
	const res = await createNumberedChild(plugin, anchor.anchorPath, cfg, true, title, undefined);
	if (!res.ok) {
		new Notice(res.reason ?? "已取消。");
		return;
	}
	new Notice(`已新建编号笔记：${res.path}`);
}
