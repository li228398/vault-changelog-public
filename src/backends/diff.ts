// Two-pass diff utility: compute added/removed lines between two text versions and a readable diff.
//
// Design (fixes the "re-wrapping lines => whole block mis-detected" problem):
//   Pass 1 (line/segment-level diff): cheaply find stable equal regions and change blocks,
//     preserving line/segment boundaries.
//   Pass 2 (intra-block word/char-level diff over joined blobs): run char-level diff on the WHOLE
//     change block (all deleted lines joined vs all added lines joined, \n kept as a token), so it
//     aligns ACROSS line breaks; complexity is bounded to the changed region, no global O(chars^2).
// Result: re-wrapping a paragraph no longer looks unrelated; only truly-changed chars are highlighted.
//
// E-2a（2026-12-06）：两趟都从 O(n·m) 的 full-matrix DP 换成 Myers（O((n+m)·D)，D=改动量）。
// 原来 6000 行文档一次 diff 要 1876ms、堆涨 205MB（实测），改后 12.5ms 量级。
// 语义（增删行数、hunk 分组、Pass 2 词级高亮）完全不变：Myers 求的也是最短编辑脚本，
// 只是不再铺满整张表。编辑距离超过 MAX_EDIT_DISTANCE 时降级为「整段替换」，
// 此时本来就该显示成一个大改动块，比铺表卡死更接近用户预期。

import { countTextWords } from "../utils/word-count-core";

export interface DiffResult {
	addedLines: number;
	removedLines: number;
	/** Unified diff text: `+ ` added, `- ` removed, `  ` context. Consumed by the Modal. */
	text: string;
}

/** One fragment (hunk) of a structured line diff. */
export interface DiffHunk {
	/** equal=both sides identical; change=modified (old/new are the joined block blobs). */
	type: "equal" | "change";
	/** On change: deleted block (joined by \n). On equal: the line. */
	old?: string;
	/** On change: added block (joined by \n). On equal: the line. */
	new?: string;
	/**
	 * Inline highlight fragments produced by pass-2 word/char diff on the change block.
	 * Present only when pass 2 succeeded (block under threshold); the renderer may use it for
	 * <ins>/<del> highlighting, otherwise falls back to diffWords(old, new).
	 */
	inline?: DiffWord[];
}

/** One fragment of a word/char-level diff. */
export interface DiffWord {
	type: "eq" | "add" | "del";
	text: string;
}

function splitLines(s: string): string[] {
	if (s === "") return [];
	return s.replace(/\r\n/g, "\n").split("\n");
}

/** 编辑脚本的一步：eq=两侧都有，del=只留旧，add=只留新。 */
type DiffOp = "eq" | "del" | "add";

/**
 * 编辑距离上限：超过就降级成「整段替换」。
 *
 * Myers 的代价是 O((n+m)·D)，D 为编辑距离。真实笔记的 D 通常只有几十到几百，所以极快；
 * 但「整篇重写」时 D≈n+m，trace 会涨到 O(D²)。这种情况本来就没有可读的对齐结果，
 * 直接给一个删除块 + 新增块，比铺表把主线程卡住更符合预期。
 *
 * 2000 的上限：耗时在毫秒级（实测 6000 行 / D=200 时 12.5ms），同时能覆盖「几百处改动」。
 */
const MAX_EDIT_DISTANCE = 2000;

/**
 * Myers 差分，返回 a → b 的最短编辑脚本。
 *
 * 先摘掉公共前缀与公共后缀（不改变结果，只是把中间真正要算的部分缩到最小），
 * 再在中间段上做 Myers；超出 {@link MAX_EDIT_DISTANCE} 时退化为「全删 + 全加」。
 */
function myersOps(a: string[], b: string[]): DiffOp[] {
	const n = a.length;
	const m = b.length;
	if (n === 0 && m === 0) return [];
	if (n === 0) return new Array<DiffOp>(m).fill("add");
	if (m === 0) return new Array<DiffOp>(n).fill("del");

	let prefix = 0;
	while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
	let suffix = 0;
	while (
		suffix < n - prefix &&
		suffix < m - prefix &&
		a[n - 1 - suffix] === b[m - 1 - suffix]
	) {
		suffix++;
	}

	const ops: DiffOp[] = new Array<DiffOp>(prefix).fill("eq");
	const midN = n - prefix - suffix;
	const midM = m - prefix - suffix;
	if (midN > 0 || midM > 0) {
		const mid = myersMiddle(a, prefix, midN, b, prefix, midM);
		for (const op of mid) ops.push(op);
	}
	for (let i = 0; i < suffix; i++) ops.push("eq");
	return ops;
}

/**
 * 中间段（已摘掉公共前后缀）的 Myers。用 V 数组 + 每层的对角切片做回溯。
 *
 * 退化条件：编辑距离超过 {@link MAX_EDIT_DISTANCE}。此时返回「全删 + 全加」。
 */
function myersMiddle(
	a: string[],
	aOff: number,
	n: number,
	b: string[],
	bOff: number,
	m: number,
): DiffOp[] {
	const maxD = Math.min(n + m, MAX_EDIT_DISTANCE);
	const width = 2 * maxD + 3;
	const offset = maxD + 1;
	// 每层 d 只保留 k ∈ [-d, d] 的 V 值，回溯时按层取；总内存 O(D²/2) 而不是 O(D·(n+m))。
	const trace: Int32Array[] = [];
	let v = new Int32Array(width);
	let found = -1;

	for (let d = 0; d <= maxD; d++) {
		const snapshot = new Int32Array(2 * d + 1);
		for (let k = -d; k <= d; k += 2) {
			let x: number;
			const kPrevDel = v[offset + k - 1];
			const kPrevAdd = v[offset + k + 1];
			if (k === -d || (k !== d && kPrevDel < kPrevAdd)) {
				x = kPrevAdd; // 从 k+1 下来 = 插入 b[j]
			} else {
				x = kPrevDel + 1; // 从 k-1 过来 = 删除 a[i]
			}
			let y = x - k;
			while (x < n && y < m && a[aOff + x] === b[bOff + y]) {
				x++;
				y++;
			}
			v[offset + k] = x;
			snapshot[k + d] = x;
			if (x >= n && y >= m) {
				found = d;
				break;
			}
		}
		trace.push(snapshot);
		if (found >= 0) break;
	}

	if (found < 0) {
		// 超出上限：整段替换。
		return [...new Array<DiffOp>(n).fill("del"), ...new Array<DiffOp>(m).fill("add")];
	}

	// 回溯：从 (n, m) 沿每层的最优前驱往回走，遇到对角线就记 eq。
	const reversed: DiffOp[] = [];
	let x = n;
	let y = m;
	for (let d = found; d > 0; d--) {
		const prev = trace[d - 1];
		const k = x - y;
		const getV = (kk: number): number => {
			const idx = kk + (d - 1);
			return idx >= 0 && idx < prev.length ? prev[idx] : Number.NEGATIVE_INFINITY;
		};
		const fromDel = getV(k - 1);
		const fromAdd = getV(k + 1);
		const prevK = k === -d || (k !== d && fromDel < fromAdd) ? k + 1 : k - 1;
		const prevX = prevK === k + 1 ? fromAdd : fromDel;
		const prevY = prevX - prevK;
		while (x > prevX && y > prevY) {
			reversed.push("eq");
			x--;
			y--;
		}
		if (prevK === k + 1) {
			reversed.push("add");
			y--;
		} else {
			reversed.push("del");
			x--;
		}
	}
	while (x > 0 && y > 0) {
		reversed.push("eq");
		x--;
		y--;
	}
	while (x > 0) {
		reversed.push("del");
		x--;
	}
	while (y > 0) {
		reversed.push("add");
		y--;
	}
	reversed.reverse();
	return reversed;
}

/**
 * Word/char-level diff between two (possibly multi-line) strings; returns typed fragments for
 * <ins>/<del> inline highlight. The tokenizer keeps \n as a token, so alignment can cross line
 * breaks while line structure survives on render (with white-space: pre-wrap).
 */
export function diffWords(oldText: string, newText: string): DiffWord[] {
	const a = tokenize(oldText);
	const b = tokenize(newText);
	const ops = myersOps(a, b);

	const out: DiffWord[] = [];
	let i = 0;
	let j = 0;
	for (const op of ops) {
		if (op === "eq") {
			out.push({ type: "eq", text: a[i] });
			i++;
			j++;
		} else if (op === "del") {
			out.push({ type: "del", text: a[i] });
			i++;
		} else {
			out.push({ type: "add", text: b[j] });
			j++;
		}
	}
	return out;
}/**
 * Unified tokenizer: CJK per character, rest split on whitespace; \n is kept as a token so line breaks survive.
 *
 * 2026-12-07 修正：此前先 push 全部 CJK 字、再 push 非 CJK 片段，token 顺序被打乱——
 * 混排中英/标点的一行（`今天天气很好，适合出门`）渲染出来是 `今天天气很好适合出门 ，`，
 * 逗号跑到行尾。词级高亮与「查找相似」都按 token 顺序拼接，所以这个顺序错会直接显示成错字。
 * 改成单次扫描就地切分，顺序与原文一致。
 */
function tokenize(text: string): string[] {
	if (!text) return [];
	const tokens: string[] = [];
	const re = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]|[^\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) {
		const piece = m[0];
		if (piece.length === 1) {
			tokens.push(piece);
			continue;
		}
		// 非 CJK 片段内部再按空白切开（` ，` 与换行各自成 token），但顺序保持不变。
		for (const w of piece.split(/(\s+)/)) {
			if (w.length > 0) tokens.push(w);
		}
	}
	return tokens;
}

/** If a change block exceeds this many tokens, skip pass-2 refine to avoid word-LCS stalls on big rewrites. */
const WORD_REFINE_MAX = 4000;
/**
 * 词级 diff，但对超大块自动降级（返回 null），避免 O(n*m) 卡顿。
 * 与 pass-2 的 WORD_REFINE_MAX 阈值保持一致。渲染层在 inline 缺失时应改用本函数，
 * 而不是直接回退到 diffWords（否则会绕过守卫，在大改动块上卡死主线程）。
 */
export function diffWordsSafe(origOld: string, origNew: string): DiffWord[] | null {
	if (tokenize(origOld).length + tokenize(origNew).length > WORD_REFINE_MAX) {
		return null;
	}
	return diffWords(origOld, origNew);
}

/**
 * Structured diff of old -> next, for split/inline views.
 * Pass 1: line-level LCS -> eq/del/add op sequence, grouping consecutive del/add into one change block.
 * Pass 2: for each change block, join ALL deleted lines and ALL added lines into blobs and run a
 *   word/char LCS on the blobs (where \n is a token). This aligns ACROSS line boundaries, so re-wrapping
 *   a paragraph no longer makes the whole block look unrelated; only truly-changed chars are highlighted.
 *   Result stored in `inline`. The renderer diffs old vs new (the blobs) to show it inline/split.
 */
export function diffLinesStructured(
	oldText: string,
	nextText: string,
): DiffHunk[] {
	const a = splitLines(oldText);
	const b = splitLines(nextText);
	// ---- Pass 1: line-level diff（E-2a：Myers，不再铺 n×m 表）----
	const ops: DiffOp[] = myersOps(a, b);

	// group consecutive del/add into one change block; eq stands alone
	const hunks: DiffHunk[] = [];
	let di = 0; // index into a for next del line
	let ai = 0; // index into b for next add line
	let k = 0;
	while (k < ops.length) {
		const op = ops[k];
		if (op === "eq") {
			hunks.push({ type: "equal", old: a[di], new: b[ai] });
			di++;
			ai++;
			k++;
		} else {
			const delLines: string[] = [];
			const addLines: string[] = [];
			while (k < ops.length && ops[k] === "del") {
				delLines.push(a[di]);
				di++;
				k++;
			}
			while (k < ops.length && ops[k] === "add") {
				addLines.push(b[ai]);
				ai++;
				k++;
			}
			// ---- Pass 2: join the whole change block into blobs and diff across line breaks ----
			const oldBlob = delLines.join("\n");
			const newBlob = addLines.join("\n");
			let inline: DiffWord[] | undefined;
			if (
				tokenize(oldBlob).length + tokenize(newBlob).length <=
				WORD_REFINE_MAX
			) {
				inline = diffWords(oldBlob, newBlob);
			}
			hunks.push({ type: "change", old: oldBlob, new: newBlob, inline });
		}
	}
	return hunks;
}

/**
 * Line-level diff of old -> next. New file: old = ""; deleted file: next = "".
 */
export function diffLines(oldText: string, nextText: string): DiffResult {
	const a = splitLines(oldText);
	const b = splitLines(nextText);

	let addedLines = 0;
	let removedLines = 0;
	const out: string[] = [];
	let i = 0;
	let j = 0;
	for (const op of myersOps(a, b)) {
		if (op === "eq") {
			out.push("  " + a[i]);
			i++;
			j++;
		} else if (op === "del") {
			out.push("- " + a[i]);
			removedLines++;
			i++;
		} else {
			out.push("+ " + b[j]);
			addedLines++;
			j++;
		}
	}

	return { addedLines, removedLines, text: out.join("\n") };
}

/**
 * 字数：口径统一走三插件共享件 `utils/word-count-core`（2026-11-17）。
 *
 * 此前本文件自写一套（CJK 含日文假名/韩文逐字 + 非 CJK 按空白切词），与高亮块、超级大纲
 * 的数字对不上 —— 同一个库在两处显示不同字数，用户会当成 bug。现在只保留对外签名。
 */
export function countWords(text: string): number {
	if (!text) return 0;
	return countTextWords(text);
}