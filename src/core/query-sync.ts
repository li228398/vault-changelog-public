/**
 * 「搜索框文本 → 条件行树」的同步规则（纯逻辑，不依赖 Obsidian，便于单测）。
 *
 * ## 为什么单独抽出来
 *
 * 2026-11-16 修的两个真 bug 都在这段逻辑里，而它原来埋在 5000 行的视图类中，无法单测：
 *  1. `明朝` 改成 `否明朝`：词表里有「明朝」，于是既有的正向行被保留、新否定行被跳过 →
 *     **否定静默失效**，结果与改之前一模一样。
 *  2. `战国 否明朝` 退格删成 `战国`：`prune` 里 `|| r.not` 让「否」行**永不过期** →
 *     输入框已经没这个词了，搜索还在排除它；把输入框删光也仍在按否定词检索。
 *
 * ## 规则（一句话）
 *
 * **文本生成的行跟着文本走；用户手动动过的行永远保留。**
 *  - `fromQuery === true` 的叶子：文本里没这个词就删掉；否定性以文本为准（`否xx` ↔ `xx`）。
 *  - `fromQuery` 缺省/false 的叶子：用户手打的或手动改过的，一律保留（不受文本删除影响）。
 *  - 组：递归处理后为空则整组丢弃。
 */

export type SyncConnector = "and" | "or";

/** 可被文本同步的行（视图里的 `ExprRow` 满足这个形状）。 */
export interface SyncRow {
	connector: SyncConnector;
	not: boolean;
	kind: "leaf" | "group";
	text: string;
	phrase?: boolean;
	children: SyncRow[];
	/** 这一行由搜索框文本生成（而非用户手动添加）：文本变了就该跟着变。 */
	fromQuery?: boolean;
}

export interface ParsedToken {
	text: string;
	not: boolean;
}

/**
 * 解析输入框词表里的内联「否」语法（2026-10-25 用户需求）：
 *  · 「否」单独成词 → 否定**下一个**词（`否 明朝`）
 *  · 「否」紧贴后文（`否明朝`）→ 否定其余部分；为免「否定 / 否决 / 否认 / 否则 / 否决权」
 *    这类真词被误伤，其余部分以「定 / 决 / 认 / 则 / 项 / 案 / 票」开头时按普通关键词处理。
 */
export function parseQueryTokens(tokens: readonly string[]): ParsedToken[] {
	const parsed: ParsedToken[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if (t === "否" && i + 1 < tokens.length) {
			parsed.push({ text: tokens[++i], not: true });
			continue;
		}
		const m = /^否(.+)$/.exec(t);
		if (m && m[1].length >= 2 && !/^[定决认则项案票]/.test(m[1])) parsed.push({ text: m[1], not: true });
		else parsed.push({ text: t, not: false });
	}
	return parsed;
}

/**
 * 按当前词表同步行树（就地修改并返回同一批行对象，便于视图保持引用）。
 *
 * @param rows  已有行（会被就地修剪/改 `not`）
 * @param parsed `parseQueryTokens` 的结果
 * @param makeRow 新建叶子的工厂（视图传 `newRow`，保留 id 生成等细节）
 */
export function syncRowsWithQuery<T extends SyncRow>(
	rows: T[],
	parsed: readonly ParsedToken[],
	makeRow: (text: string) => T,
): T[] {
	// 词表（大小写不敏感）→ 是否否定。同一词出现两次时以第一次为准，避免"两个相反意图"互相覆盖
	const want = new Map<string, boolean>();
	const original = new Map<string, string>();
	for (const p of parsed) {
		const key = p.text.toLowerCase();
		if (want.has(key)) continue;
		want.set(key, p.not);
		original.set(key, p.text);
	}

	const prune = (rs: T[]): T[] => {
		const out: T[] = [];
		for (const r of rs) {
			if (r.kind === "group") {
				// children 在接口里是 SyncRow[]（非泛型），这里安全地断言回 T[]：调用方传入的树整棵都是 T
				r.children = prune(r.children as T[]);
				if (r.children.length) out.push(r);
				continue;
			}
			const key = r.text.toLowerCase();
			if (r.fromQuery) {
				// 文本生成的行：词没了就删；否定性以文本为准（这正是 bug 1 的修复点）
				if (!want.has(key)) continue;
				r.not = want.get(key) === true;
				out.push(r);
				continue;
			}
			// 用户手动行：无条件保留（他可能就是想在词表之外加一条）
			out.push(r);
		}
		if (out.length) out[0].connector = "and"; // 首行连接符无意义
		return out;
	};

	const next = prune(rows);

	const have = new Set<string>();
	const walk = (rs: T[]): void => {
		for (const r of rs) {
			if (r.kind === "leaf") have.add(r.text.toLowerCase());
			else walk(r.children as T[]);
		}
	};
	walk(next);

	for (const [key, not] of want) {
		if (have.has(key)) continue;
		const row = makeRow(original.get(key) ?? key);
		row.not = not;
		row.fromQuery = true;
		next.push(row);
		have.add(key);
	}
	if (next.length) next[0].connector = "and";
	return next;
}
