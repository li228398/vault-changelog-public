/**
 * 摘录自动分流的「可回滚记录」与撤销栈 —— **纯逻辑，零 Obsidian 依赖**。
 *
 * 为什么必须有这一层：一次分流会同时改写 1 个源文档 + N 个目标文件，
 * 而笔记重构此前**没有任何撤销**（`executeOutlineSplit/Move` 只写审计）。
 * 误点一次就是真丢内容，所以本次分流从第一版就带上：
 *
 *  ① **改动前快照**：每个被改文件都存 `before`（`null` = 本次新建）；
 *  ② **撤销前拦截**：回滚前逐文件比对，用户在这之后又改过就不许静默覆盖
 *     （复用 `merge-exporter.ts` 早已验证过的做法）；
 *  ③ 同一份快照**兼作事务日志**：执行中途失败时按它回滚，不必另建一套机制。
 *
 * 本文件只算「该不该拦、拦哪些」，真正的读写盘在执行层（`commands/note-refactor-route.ts`）。
 */

/** 一个文件在一次分流中的改动前后快照。`before = null` 表示该文件是本次新建的。 */
export interface FileSnapshot {
	path: string;
	before: string | null;
	after: string;
}

export interface RefactorRecord {
	id: string;
	at: number;
	/** 人读标签，如「摘录分流：260926 → 3 个文件」 */
	label: string;
	source: FileSnapshot;
	targets: FileSnapshot[];
}

/** 建一条记录。`id` / `at` 可注入，便于单测拿到确定值。 */
export function makeRefactorRecord(args: {
	label: string;
	source: FileSnapshot;
	targets: FileSnapshot[];
	id?: string;
	at?: number;
}): RefactorRecord {
	const at = args.at ?? Date.now();
	return {
		id: args.id ?? `rf-${at.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
		at,
		label: args.label,
		source: args.source,
		targets: args.targets,
	};
}

/**
 * 压入撤销栈并按深度裁剪（丢最旧的）。
 * 与 `bulkUndoStack` 同语义：**连按撤销**可逐批往回退，而不是只能救回最后一批。
 */
export function pushRefactorUndoRecord(
	stack: RefactorRecord[],
	record: RefactorRecord,
	depth: number,
): RefactorRecord[] {
	const d = Math.max(1, Math.round(depth) || 1);
	const next = [...stack, record];
	while (next.length > d) next.shift();
	return next;
}

/** 撤销前的一次冲突：`expected` 是我们写下的内容，`actual` 是文件现在的内容。 */
export interface UndoConflict {
	path: string;
	expected: string;
	actual: string | null;
}

/**
 * 找出「分流之后又被改过」的文件。
 *
 * 规则只有一条：**文件当前存在、且内容与我们写下的 `after` 不一致 → 冲突**。
 * 文件不存在不算冲突：
 *  - 我们新建的文件被用户删了 → 撤销时无须再删，什么都不做即可；
 *  - 我们追加过的文件被用户删了 → 撤销时按 `before` 重建，正是用户想要的。
 * 两种都不该拦。反之，若此时存在但与 `after` 不同（用户又写东西进去了），
 * 一旦覆盖就会**吞掉用户的新内容**，必须拦下交给人决定。
 */
export function findUndoConflicts(
	record: RefactorRecord,
	/** 路径 → 当前内容；`null` 表示文件当前不存在 */
	current: Map<string, string | null>,
): UndoConflict[] {
	const out: UndoConflict[] = [];
	for (const snap of [record.source, ...record.targets]) {
		const actual = current.get(snap.path);
		if (actual === undefined || actual === null) continue;
		if (actual === snap.after) continue;
		out.push({ path: snap.path, expected: snap.after, actual });
	}
	return out;
}

/** 把冲突列表拼成一句能给用户看的话（列出前 5 个，其余折叠成"等 N 个"）。 */
export function describeUndoConflicts(conflicts: UndoConflict[]): string {
	if (conflicts.length === 0) return "";
	const head = conflicts
		.slice(0, 5)
		.map((c) => `· ${c.path}`)
		.join("\n");
	const tail = conflicts.length > 5 ? `\n…等共 ${conflicts.length} 个文件` : "";
	return `以下文件在分流之后又被改动过，撤销会把新内容一起覆盖，已中止：\n${head}${tail}`;
}

/** 一次撤销里要执行的动作（由执行层照单执行，便于单测断言"该删哪些、该写回哪些"）。 */
export interface UndoStep {
	path: string;
	action: "restore" | "delete";
	content?: string;
}

/**
 * 把记录翻译成撤销步骤。**前提是已经用 `findUndoConflicts` 校验过**（无冲突）才可执行。
 * 顺序：先恢复源文档，再逐个处理目标文件（互不相干，顺序只为便于阅读日志）。
 */
export function buildUndoSteps(record: RefactorRecord): UndoStep[] {
	const steps: UndoStep[] = [];
	const push = (snap: FileSnapshot): void => {
		if (snap.before === null) steps.push({ path: snap.path, action: "delete" });
		else steps.push({ path: snap.path, action: "restore", content: snap.before });
	};
	push(record.source);
	for (const t of record.targets) push(t);
	return steps;
}
