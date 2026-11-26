import type { FileChange } from "../models";

/** 变更类型标签（启发式，无 AI）。 */
export interface ChangeTypeTag {
	/** 中文标签：扩写 / 润色 / 删减 / 重构 */
	label: string;
	/** 样式修饰类：is-expand / is-polish / is-trim / is-refactor */
	cls: string;
}

/** 判定「重构/整理」所需的最小双向行变动量（低于此视为润色而非重构）。 */
const MIN_RESTRUCTURE = 4;

/**
 * 基于 diff 特征给单次变更分类（仅 modified 有意义；added/deleted 由状态本身表达，返回 null）：
 *  - 扩写：以新增为主（删除行很少），或双向改动但净字数明显为正；
 *  - 删减：以删除为主（新增行很少），或双向改动但净字数明显为负；
 *  - 润色：增删行都很少、净字数变化很小（改写、调整措辞）；
 *  - 重构：增删行都较多且大致均衡、净字数变化很小（大段重排、移动、重组，内容量未明显增减）。
 * 纯启发式规则，输入只用 addedLines / removedLines / netWords，两套后端均可用。
 */
export function classifyChange(c: FileChange): ChangeTypeTag | null {
	if (c.status !== "modified") return null;
	const a = c.addedLines;
	const r = c.removedLines;
	if (a === 0 && r === 0) return null;

	// 单边改动：直接按方向判定
	if (r <= Math.max(2, a * 0.25) && a > 0) {
		return { label: "扩写", cls: "is-expand" };
	}
	if (a <= Math.max(2, r * 0.25) && r > 0) {
		return { label: "删减", cls: "is-trim" };
	}

	const nw = c.netWords;

	// 双向大量且均衡、净字数变化很小 → 重构/整理（重新组织而非实质增删）
	if (
		a >= MIN_RESTRUCTURE &&
		r >= MIN_RESTRUCTURE &&
		Math.min(a, r) / Math.max(a, r) >= 0.6 &&
		(nw === undefined || Math.abs(nw) < 100)
	) {
		return { label: "重构", cls: "is-refactor" };
	}

	// 双向改动：优先看净字数（更贴近"内容量"语义）
	if (nw !== undefined) {
		if (Math.abs(nw) < 30) return { label: "润色", cls: "is-polish" };
		return nw > 0
			? { label: "扩写", cls: "is-expand" }
			: { label: "删减", cls: "is-trim" };
	}
	// 无净字数信息（如部分 git 场景）：退化用行数比例
	if (a > r * 1.5) return { label: "扩写", cls: "is-expand" };
	if (r > a * 1.5) return { label: "删减", cls: "is-trim" };
	return { label: "润色", cls: "is-polish" };
}

/**
 * 判定单次变更是否为「大改动」：用于按日日志里区分小改动与大改动。
 * 口径：增删总行数或净字数任一超过阈值即视为大改动。
 *  - 新增/删除：全文级，直接算大改动；
 *  - 修改：增删总行数 ≥ MAJOR_LINES（30 行）或净字数绝对值 ≥ MAJOR_WORDS（500 字）。
 * 阈值偏宽松，避免日常小修被误判为大改。
 */
const MAJOR_LINES = 30;
const MAJOR_WORDS = 500;

/** 大改判定阈值（可选覆盖；不传则用模块默认，旧调用点行为不变） */
export interface MajorThresholds {
	lines?: number;
	words?: number;
}

export function isMajorChange(c: FileChange, th?: MajorThresholds): boolean {
	const lines = th?.lines ?? MAJOR_LINES;
	const words = th?.words ?? MAJOR_WORDS;
	if (c.status === "added" || c.status === "deleted") return true;
	// 重命名只是路径迁移，内容没动 → 永远不算「大改」
	if (c.status === "renamed") return false;
	const totalLines = (c.addedLines ?? 0) + (c.removedLines ?? 0);
	if (totalLines >= lines) return true;
	const nw = c.netWords ?? 0;
	if (Math.abs(nw) >= words) return true;
	return false;
}

/**
 * 从一批变更里挑出「大改」条目（供主动提醒用）。
 * 同一文件只保留净字数绝对值最大的一条，避免重复点名。
 */
export function detectBigEdits(changes: FileChange[], th?: MajorThresholds): FileChange[] {
	const byPath = new Map<string, FileChange>();
	for (const c of changes) {
		if (!isMajorChange(c, th)) continue;
		const prev = byPath.get(c.path);
		if (!prev || Math.abs(c.netWords ?? 0) > Math.abs(prev.netWords ?? 0)) byPath.set(c.path, c);
	}
	return [...byPath.values()].sort(
		(a, b) => Math.abs(b.netWords ?? 0) - Math.abs(a.netWords ?? 0),
	);
}

/** 状态胶囊：文档条上展示的一枚小标签，一眼看「这是什么变动」。 */
export interface ChangeCapsule {
	/** 中文标签：新增 / 删除 / 重命名 / 润色 / 大改 */
	label: string;
	/** 样式修饰类：is-new / is-del / is-rename / is-polish / is-major */
	cls: string;
}

/**
 * 统一状态胶囊：把「文件级」与「内容级」两类变动合并成一枚标签。
 *
 * 语义口径（用户口径，勿再退化回「扩写/删减」等字数方向词）：
 *  - 新增 / 删除 / 重命名：文件级事件 —— 文件出现、消失或改了名字，与字数增减无关；
 *  - 润色：内容级小改（净字数与增删行都低于「大改」阈值）；
 *  - 大改：内容级大改（净字数或增删行任一达到阈值，见 isMajorChange）。
 *
 * 注意「大改」阈值复用 isMajorChange（MAJOR_LINES / MAJOR_WORDS），
 * 与文档条上已有的 vc-major / vc-minor 视觉强调保持同一口径，避免两处阈值打架。
 */
export function changeCapsule(c: FileChange): ChangeCapsule {
	switch (c.status) {
		case "added":
			return { label: "新增", cls: "is-new" };
		case "deleted":
			return { label: "删除", cls: "is-del" };
		case "renamed":
			return { label: "重命名", cls: "is-rename" };
		default:
			return isMajorChange(c)
				? { label: "大改", cls: "is-major" }
				: { label: "润色", cls: "is-polish" };
	}
}
