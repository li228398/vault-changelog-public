// Two-pass diff utility: compute added/removed lines between two text versions and a readable diff.
//
// Design (fixes the "re-wrapping lines => whole block mis-detected" problem):
//   Pass 1 (line/segment-level LCS): cheaply find stable equal regions and change blocks,
//     preserving line/segment boundaries; complexity only O(lines^2).
//   Pass 2 (intra-block word/char-level LCS over joined blobs): run char-level diff on the WHOLE
//     change block (all deleted lines joined vs all added lines joined, \n kept as a token), so it
//     aligns ACROSS line breaks; complexity is bounded to the changed region, no global O(chars^2).
// Result: re-wrapping a paragraph no longer looks unrelated; only truly-changed chars are highlighted.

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

/**
 * Word/char-level diff between two (possibly multi-line) strings; returns typed fragments for
 * <ins>/<del> inline highlight. The tokenizer keeps \n as a token, so alignment can cross line
 * breaks while line structure survives on render (with white-space: pre-wrap).
 */
export function diffWords(oldText: string, newText: string): DiffWord[] {
	const a = tokenize(oldText);
	const b = tokenize(newText);
	const n = a.length;
	const m = b.length;

	const dp: number[][] = Array.from({ length: n + 1 }, () =>
		new Array<number>(m + 1).fill(0),
	);
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			dp[i][j] =
				a[i] === b[j]
					? dp[i + 1][j + 1] + 1
					: Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}

	const out: DiffWord[] = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			out.push({ type: "eq", text: a[i] });
			i++;
			j++;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			out.push({ type: "del", text: a[i] });
			i++;
		} else {
			out.push({ type: "add", text: b[j] });
			j++;
		}
	}
	while (i < n) {
		out.push({ type: "del", text: a[i] });
		i++;
	}
	while (j < m) {
		out.push({ type: "add", text: b[j] });
		j++;
	}
	return out;
}/** Unified tokenizer: CJK per character, rest split on whitespace; \n is kept as a token so line breaks survive. */
function tokenize(text: string): string[] {
	if (!text) return [];
	const cjk = text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g);
	const tokens: string[] = [];
	if (cjk) tokens.push(...cjk);
	const rest = text.replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, " ");
	const words = rest.split(/(\s+)/); // keep whitespace fragments (incl. \n) for natural spacing
	for (const w of words) {
		if (w.length > 0) tokens.push(w);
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
	const n = a.length;
	const m = b.length;

	// ---- Pass 1: line-level LCS ----
	const dp: number[][] = Array.from({ length: n + 1 }, () =>
		new Array<number>(m + 1).fill(0),
	);
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			dp[i][j] =
				a[i] === b[j]
					? dp[i + 1][j + 1] + 1
					: Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}

	// backtrack op sequence (per line: eq / del / add)
	const ops: Array<"eq" | "del" | "add"> = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			ops.push("eq");
			i++;
			j++;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			ops.push("del");
			i++;
		} else {
			ops.push("add");
			j++;
		}
	}
	while (i < n) {
		ops.push("del");
		i++;
	}
	while (j < m) {
		ops.push("add");
		j++;
	}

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
	const n = a.length;
	const m = b.length;

	const dp: number[][] = Array.from({ length: n + 1 }, () =>
		new Array<number>(m + 1).fill(0),
	);
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			dp[i][j] =
				a[i] === b[j]
					? dp[i + 1][j + 1] + 1
					: Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}

	let addedLines = 0;
	let removedLines = 0;
	const out: string[] = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			out.push("  " + a[i]);
			i++;
			j++;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			out.push("- " + a[i]);
			removedLines++;
			i++;
		} else {
			out.push("+ " + b[j]);
			addedLines++;
			j++;
		}
	}
	while (i < n) {
		out.push("- " + a[i]);
		removedLines++;
		i++;
	}
	while (j < m) {
		out.push("+ " + b[j]);
		addedLines++;
		j++;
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