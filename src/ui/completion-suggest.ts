// 智能自动补全 · 编辑器补全（P0：范围框架 + 抑制全套 + 当前文档 provider）。
//
// 设计要点（详见 文档储存/2026-09-29/智能自动补全-方案报告.md）：
//   - 未勾选的范围 provider 不执行 → 零开销（不是"建了不用"）
//   - 「不弹」优先于「弹」：IME 组字 / 代码块 / 公式 / 行首字符 / 整行模式 / 字数不足，任一命中即不弹
//   - 中文无空格分词 → 匹配走 core/completion 的 bigram 双通道
//   - 装了 Various Complements 时，通用词范围自动让位（我们只在它覆盖不到处补）

import {
	App,
	Editor,
	EditorPosition,
	EditorSuggest,
	EditorSuggestContext,
	EditorSuggestTriggerInfo,
	SuggestModal,
	TFile,
	normalizePath,
	prepareFuzzySearch,
	Notice,
	setIcon,
} from "obsidian";
import type VaultChangelog from "../main";
import { getReadingStatus } from "../reading-status";
import {
	COMPLETION_SCOPE_ICONS,
	normalizeCompletion,
	type CompletionScopeId,
	type CompletionSettings,
} from "../settings";
import {
	BUILTIN_DICTIONARY,
	detectFrontMatter,
	matchPrefixTrigger,
	parseDictionary,
	parseFmValueLine,
	parseSuppressRules,
	rank,
	segmentWords,
	shouldSuppress,
	type CompletionCandidate,
	type DictEntry,
	type RankedCandidate,
} from "../core/completion";
import {
	addFileWords,
	collectFileWords,
	deserializeWords,
	needsFullRebuild,
	serializeWords,
	trimWords,
	type VaultWordAcc,
} from "../core/vault-words";
import { displayLine, pickLines, type FileLines, type LineHit } from "../core/block-lines";
import { ensureBlockId, getBlockRefRuntime, warmBlockRefIndex } from "./block-ref-inline";
import {
	blockRefText,
	blockSummary,
	fallbackLinkpath,
	hotBlockRefs,
	matchBlockRefs,
	type BlockRefInfo,
} from "../core/block-ref";
import { swallow } from '../core/swallow'

/** 光标前的「当前词」（英文数字 + 中日韩）。 */
const WORD_AT_END = /[A-Za-z0-9_㐀-䶿一-鿿豈-﫿]+$/;
/** YAML 列表项行（frontmatter 内 `tags:` 之下的 `- xxx`）。 */
const FM_LIST_LINE_RE = /^\s*-\s/;

/** 触发模式：普通词 / 语义前缀 / frontmatter 键 / frontmatter 值 / 块引用前缀。 */
type TriggerMode = "word" | "semantic" | "fmKey" | "fmValue" | "blockRef";

const SCOPE_LABEL: Record<CompletionScopeId, string> = {
	currentFile: "本文件",
	vault: "全库",
	dictionary: "词典",
	semantic: "语义",
	frontmatterKey: "键",
	frontmatterValue: "值",
	tag: "标签",
	searchTerm: "搜索词",
	blockRef: "块引用",
};

const DOC_CACHE_MAX = 30;
const DOC_CANDIDATE_CAP = 200;
/** 全库词候选缓存时长（索引本身按文件 mtime 增量，这个只是省一次遍历）。 */
const VAULT_CACHE_MS = 600_000;
/** 全库词索引落盘位置（沿用插件既有缓存目录）。 */
const VAULT_WORD_DIR = ".repo-dashboard";
const VAULT_WORD_PATH = ".repo-dashboard/vault-words.json";
/** 单文件超过这个体积就跳过（护栏：别让一个巨大文件拖垮整轮建索引）。 */
const VAULT_FILE_MAX = 300_000;
/** 落盘词条上限。 */
const VAULT_MAX_WORDS = 20_000;
/** 候选池上限（rank 前先截一刀，大库也不至于每次按键遍历几万条）。 */
const VAULT_CANDIDATE_CAP = 400;
/** 文档被改脏后，重建候选的最小间隔（避免每敲一个字都重切全文）。 */
const DOC_REBUILD_MS = 1000;
/** 词典候选上限：大词典不能让每次按键都遍历上万条。 */
const DICT_ITEM_CAP = 2000;
/** 建议条数的硬上限（Obsidian 的 EditorSuggest.limit）。 */
const HARD_LIMIT = 30;

/**
 * 从一篇文档的正文 + 标题里提取候选词。
 * 中文不做真分词（需要词典/模型，成本高），采用「按标点切段 + 段长封顶滑窗」的实用近似：
 * 短段（≤10 字）整段作为候选；超长段按 4 字滑窗取前几段，避免产出整句这种无意义候选。
 * 频次越高越可能是术语 → prior 越高。
 */
export function buildDocCandidates(
	text: string,
	headings: string[] = [],
): CompletionCandidate[] {
	// 切词口径与「全库」provider 共用（core/segmentWords）—— 两处各切一次会出鬼
	const freq = segmentWords(text);
	const max = Math.max(1, ...freq.values());
	const items: CompletionCandidate[] = [...freq.entries()]
		.map(([t, n]) => ({
			text: t,
			scope: "currentFile" as CompletionScopeId,
			prior: Math.min(1, n / max),
			desc: n > 1 ? `本文件出现 ${n} 次` : "本文件",
		}))
		.sort((a, b) => (b.prior ?? 0) - (a.prior ?? 0))
		.slice(0, DOC_CANDIDATE_CAP);

	// 小节标题单独作为候选（Various Complements 没有这一层），给最高先验
	for (const h of headings) {
		const t = (h ?? "").trim();
		if (t) items.unshift({ text: t, scope: "currentFile", prior: 1, desc: "本文件小节" });
	}
	return items;
}

const DAY_MS = 86_400_000;
const SEMANTIC_CACHE_MS = 60_000;
const RECENT_CAP = 30;

/**
 * 语义实体候选（P1）——本方案的差异点：这些是 **Various Complements 拿不到** 的数据。
 * 五类来源：最近改动 / 在读 / 收藏 / 待查片段 / 重要日期。
 *
 * 成本说明：只用 mtime、metadataCache 与已有设置，不读正文、不建索引；
 * 结果按 SEMANTIC_CACHE_MS 缓存，避免每次按键都遍历全库。
 */
export function buildSemanticCandidates(plugin: VaultChangelog): CompletionCandidate[] {
	const out: CompletionCandidate[] = [];
	const now = Date.now();
	const ignore = plugin.settings.ignoreFolders ?? [];
	const ignored = (p: string) =>
		ignore.some((f) => f && (p === f || p.startsWith(f + "/")));
	const files = plugin.app.vault.getMarkdownFiles().filter((f) => !ignored(f.path));

	// ① 最近改动：mtime 越新，新鲜度与语义权重越高（30 天线性衰减）
	for (const f of [...files].sort((a, b) => b.stat.mtime - a.stat.mtime).slice(0, RECENT_CAP)) {
		const days = Math.max(0, Math.floor((now - f.stat.mtime) / DAY_MS));
		const freshness = Math.max(0, 1 - days / 30);
		out.push({
			text: f.basename,
			scope: "semantic",
			desc: `最近改动 · ${days === 0 ? "今天" : `${days} 天前`}`,
			semantic: days <= 7 ? 0.9 : 0.55,
			freshness,
			prior: freshness,
		});
	}

	// ② 在读笔记：正在读的优先浮出（走 metadataCache，不读正文）
	for (const f of files) {
		let st: string | undefined;
		try {
			st = getReadingStatus(plugin.app, f);
		} catch {
			continue;
		}
		if (st !== "在读") continue;
		out.push({
			text: f.basename,
			scope: "semantic",
			desc: "在读",
			semantic: 0.95,
			freshness: 0.5,
		});
	}

	// ③ 收藏笔记
	for (const fav of plugin.settings.favoriteNotes ?? []) {
		const af = plugin.app.vault.getAbstractFileByPath(fav.path);
		if (!(af instanceof TFile)) continue;
		out.push({ text: af.basename, scope: "semantic", desc: "已收藏", semantic: 0.8 });
	}

	// ④ 待查片段：显示用备注名，插入用原文
	for (const p of plugin.settings.savedPhrases ?? []) {
		const t = (p.note || p.text || "").trim();
		if (!t) continue;
		out.push({
			text: p.text,
			display: t,
			scope: "semantic",
			desc: "待查片段",
			semantic: 0.75,
		});
	}

	// ⑤ 重要日期批次名
	for (const d of plugin.settings.staging?.importantDates ?? []) {
		const t = (d.label ?? "").trim();
		if (!t) continue;
		out.push({
			text: t,
			scope: "semantic",
			desc: `重要日期 · ${d.start}`,
			semantic: 0.6,
		});
	}
	return out;
}

const FM_CACHE_MS = 300_000;

/**
 * frontmatter 键候选（P2）——**全库维度**：列出库里出现过的所有键。
 * Various Complements 的 front matter complement 只能补当前文件出现过的键，
 * 我们知道全库哪些键在用、各用了多少篇，这是明确差异点。
 */
export function buildFrontMatterKeys(app: App): CompletionCandidate[] {
	const freq = new Map<string, number>();
	for (const f of app.vault.getMarkdownFiles()) {
		const fm = app.metadataCache.getFileCache(f)?.frontmatter;
		if (!fm) continue;
		for (const k of Object.keys(fm)) {
			if (k === "position") continue; // Obsidian 注入的位置信息，不是用户键
			freq.set(k, (freq.get(k) ?? 0) + 1);
		}
	}
	const max = Math.max(1, ...freq.values());
	return [...freq.entries()]
		.map(([k, n]) => ({
			text: k,
			scope: "frontmatterKey" as CompletionScopeId,
			prior: Math.min(1, n / max),
			desc: `全库 ${n} 篇在用`,
		}))
		.sort((a, b) => (b.prior ?? 0) - (a.prior ?? 0))
		.slice(0, 300);
}

/** frontmatter 值候选：某键在全库的高频取值（数组会摊平，嵌套对象跳过）。 */
export function buildFrontMatterValues(app: App, key: string): CompletionCandidate[] {
	const freq = new Map<string, number>();
	for (const f of app.vault.getMarkdownFiles()) {
		const fm = app.metadataCache.getFileCache(f)?.frontmatter;
		if (!fm) continue;
		pushFmValue((fm as Record<string, unknown>)[key], freq);
	}
	const max = Math.max(1, ...freq.values());
	return [...freq.entries()]
		.map(([v, n]) => ({
			text: v,
			scope: "frontmatterValue" as CompletionScopeId,
			prior: Math.min(1, n / max),
			desc: n > 1 ? `该键出现 ${n} 次` : "该键取值",
		}))
		.sort((a, b) => (b.prior ?? 0) - (a.prior ?? 0))
		.slice(0, 50);
}

/**
 * 全库标签候选：正文里的 `#tag` 与 frontmatter 的 `tags:` 都收。
 * 走 metadataCache，不读正文 —— 成本与 frontmatter 键同级，可忽略。
 */
export function buildTagCandidates(app: App): CompletionCandidate[] {
	const freq = new Map<string, number>();
	const bump = (raw: unknown): void => {
		if (typeof raw !== "string") return;
		const t = raw.replace(/^#/, "").trim();
		if (!t) return;
		freq.set(t, (freq.get(t) ?? 0) + 1);
	};
	for (const f of app.vault.getMarkdownFiles()) {
		const c = app.metadataCache.getFileCache(f);
		if (!c) continue;
		for (const t of c.tags ?? []) bump(t.tag);
		const fm = (c.frontmatter as Record<string, unknown> | undefined)?.tags;
		if (Array.isArray(fm)) for (const t of fm) bump(t);
		else bump(fm);
	}
	const max = Math.max(1, ...freq.values());
	return [...freq.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 300)
		.map(([t, n]) => ({
			text: t,
			scope: "tag" as CompletionScopeId,
			prior: Math.min(1, n / max),
			desc: `全库 ${n} 篇在用`,
		}));
}

function pushFmValue(v: unknown, freq: Map<string, number>): void {
	if (v == null) return;
	if (Array.isArray(v)) {
		for (const x of v) pushFmValue(x, freq);
		return;
	}
	if (typeof v === "object") return; // 嵌套对象不适合当补全候选
	const s = String(v).trim();
	if (!s) return;
	freq.set(s, (freq.get(s) ?? 0) + 1);
}

/** 编辑器补全：按设置勾选的范围收集候选并排序。 */
export class VaultCompletionSuggest extends EditorSuggest<RankedCandidate> {
	private imeOn = false;
	private reqId = 0;
	/** path → { mtime, at, 候选 }：同一次编辑内不重复切词（被改脏时按间隔重建）。 */
	private docCache = new Map<
		string,
		{ mtime: number; at: number; items: CompletionCandidate[] }
	>();
	/** 本次触发的模式（由 onTrigger 判定，getSuggestions 消费）。 */
	private triggerMode: TriggerMode = "word";
	/** 语义候选缓存（60s）：避免每次按键都遍历全库。 */
	private semanticCache: { at: number; items: CompletionCandidate[] } | null = null;
	/** 补值时所在的键名（由 onTrigger 从当前行解析出来）。 */
	private fmKey = "";
	private fmKeyCache: { at: number; items: CompletionCandidate[] } | null = null;
	private fmValueCache = new Map<string, { at: number; items: CompletionCandidate[] }>();
	/** 词典候选缓存：签名 = 词典文件路径 + 各自 mtime + 内置开关 + 分隔符。 */
	private dictCache: { at: number; sig: string; items: CompletionCandidate[] } | null = null;
	/** 编辑中被标脏的文档（mtime 未变但内容已改 → 需要重建候选）。 */
	private dirty = new Set<string>();
	/** 抑制规则缓存：按「前缀串 + 正则串」签名缓存，避免每敲一次键都重建正则。 */
	private rulesCache: { sig: string; value: ReturnType<typeof parseSuppressRules> } | null = null;
	/** 全库词累计表（懒建：首次用到才读盘 + 扫改动过的文件）。 */
	private vaultAcc: Map<string, VaultWordAcc> | null = null;
	private vaultMtimes: Record<string, number> = {};
	private vaultBuiltAt = 0;
	private vaultAdds = 0;
	/** 索引正在建（后台）：期间先给已有结果，绝不阻塞打字。 */
	private vaultBuilding = false;
	/** 在跑的那个构建（复用同一个 Promise 去重）。 */
	private vaultBuildPromise: Promise<void> | null = null;
	/** 上次落盘时刻（节流：增量更新可能连着触发多次）。 */
	private vaultPersistAt = 0;
	private vaultCache: { at: number; items: CompletionCandidate[] } | null = null;
	private tagCache: { at: number; items: CompletionCandidate[] } | null = null;
	/** 行级扫描的上次结果（query 前缀复用；只在 @ 模式用）。 */
	private lineCache: { q: string; hits: LineHit[] } | null = null;

	constructor(app: App, private plugin: VaultChangelog) {
		super(app);
		// 与设置项「建议条数上限 3~30」对齐，避免设置里选 30 却只出 20 条
		this.limit = HARD_LIMIT;
		// 输入法组字期间不弹 —— 中文场景不处理会疯狂闪烁
		document.addEventListener("compositionstart", this.onImeStart);
		document.addEventListener("compositionend", this.onImeEnd);
	}

	private onImeStart = () => {
		this.imeOn = true;
	};
	private onImeEnd = () => {
		this.imeOn = false;
	};

	private get cfg(): CompletionSettings {
		return normalizeCompletion(this.plugin.settings.completion);
	}

	/** 抑制规则缓存：设置串不变就不重解正则（onTrigger 每次按键都会用到）。 */
	private suppressRules(cfg: CompletionSettings): ReturnType<typeof parseSuppressRules> {
		const sig = `${cfg.suppressLinePrefixes} ${cfg.suppressLinePatterns}`;
		const hit = this.rulesCache;
		if (hit && hit.sig === sig) return hit.value;
		const value = parseSuppressRules(cfg.suppressLinePrefixes, cfg.suppressLinePatterns);
		this.rulesCache = { sig, value };
		return value;
	}

	/**
	 * 是否要让位给 Various Complements：**只降级通用词范围**，语义 / frontmatter
	 * 这些它覆盖不到的范围照常弹。让位是「通用词不抢」，不是「整体不弹」。
	 */
	private yieldGeneric(): boolean {
		const cfg = this.cfg;
		return (
			cfg.yieldToVariousComplements && !cfg.forceOverride && this.hasVariousComplements()
		);
	}

	/** Various Complements 是否已安装（用于让位判定）。 */
	private hasVariousComplements(): boolean {
		const plugins = (
			this.app as unknown as { plugins?: { plugins?: Record<string, unknown> } }
		).plugins?.plugins;
		return !!(plugins && plugins["various-complements"]);
	}

	onTrigger(
		cursor: EditorPosition,
		editor: Editor,
		_file: TFile | null,
	): EditorSuggestTriggerInfo | null {
		const cfg = this.cfg;
		if (!cfg.enabled || !cfg.autoTrigger) return null;
		if (cfg.disableOnMobile && (this.app as unknown as { isMobile?: boolean }).isMobile) {
			return null;
		}
		const scopes = cfg.scopes ?? [];
		if (!scopes.length) return null;

		// 让位：装了 VC 且我们只开了它本来就覆盖的通用词范围 → 不抢它的触发
		const genericOnly = scopes.every(
			(s) => s === "currentFile" || s === "vault" || s === "dictionary",
		);
		if (cfg.yieldToVariousComplements && !cfg.forceOverride && genericOnly && this.hasVariousComplements()) {
			return null;
		}

		// 与 Obsidian 原生 wiki 链接补全（`[[`）互斥（2026-10-31）。
		// 写 `[[` 时原生链接补全一定会弹，我们再弹就是两个浮层叠在一起，谁都点不准
		// （此前只处理了 Various Complements 的让位，原生 `[[` 这一侧一直没管）。
		// 但用户在链接里打我们的前缀（@ 搜块引用 / `/` 搜语义）是**我们独有**的能力 —— 那种情况照常弹。
		// 取名 lineBefore：onTrigger 后面还有一个 `before` 变量，重名会让 esbuild 直接编译失败
		const lineBefore = (() => {
			const gl = (editor as unknown as { getLine?: (n: number) => string }).getLine;
			// shim 没有 getLine 时返回空串 → 判定不生效、行为不变（安全退化）
			return typeof gl === "function" ? gl.call(editor, cursor.line) ?? "" : "";
		})();
		const openAt = lineBefore.lastIndexOf("[[");
		if (openAt >= 0 && !lineBefore.slice(openAt + 2).includes("]]")) {
			const inner = lineBefore.slice(openAt + 2);
			// 前缀留空表示该模式不用前缀触发，不参与判定
			const ours = [cfg.blockRefPrefix, cfg.semanticPrefix].filter((p) => !!p);
			if (!ours.some((p) => inner.endsWith(p))) return null;
		}

		// 围栏 / frontmatter 判定只需光标附近若干行。
		// **必须向后也读一段**：frontmatter 的结束 `---` 在光标之后，只看到光标行的话
		// 「光标是否在 frontmatter 内」永远判定为 false，整条 fm 补全链都不会生效。
		const from = Math.max(0, cursor.line - 200);
		const lineCount =
			typeof (editor as unknown as { lineCount?: () => number }).lineCount === "function"
				? (editor as unknown as { lineCount: () => number }).lineCount()
				: cursor.line + 1;
		const to = Math.min(Math.max(lineCount - 1, cursor.line), cursor.line + 200);
		const lines: string[] = [];
		for (let i = from; i <= to; i++) lines.push(editor.getLine(i) ?? "");
		const curIdx = cursor.line - from;
		const line = lines[curIdx] ?? "";
		const before = line.slice(0, cursor.ch);

		let mode: TriggerMode = "word";
		let query = "";
		let startCh = cursor.ch;

		const inFm = cursor.line < 200 && detectFrontMatter(lines, curIdx).inFrontMatter;
		if (inFm) {
			// ① frontmatter 内：已写冒号（或正处在 YAML 列表项里）→ 补值；否则 → 补键
			const v = parseFmValueLine(line, cursor.ch, lines.slice(0, curIdx));
			if (v) {
				mode = "fmValue";
				query = v.query;
				startCh = v.valueStart;
				this.fmKey = v.key;
			} else if (FM_LIST_LINE_RE.test(line)) {
				// 列表项却回溯不到父键：别拿「全库键名」去打扰正在写值的人
				return null;
			} else {
				const m = before.match(WORD_AT_END);
				query = m ? m[0] : "";
				startCh = cursor.ch - query.length;
				mode = "fmKey";
			}
			// 刚回车换出来的空行不弹清单：光标一动就浮一屏键名太吵
			if (!query && !line.trim()) return null;
		} else {
			// ② 前缀触发（默认 "/" 语义、@ 块引用）：以**前缀所在位置**定位，不是"当前词"。
			// 这样查询里出现空格/标点时会安静地不弹，绝不会掉回普通词补全串台
			// （旧实现靠"前缀紧邻词首"判定，一断就串台 —— 详见 core/matchPrefixTrigger）。
			const hit = matchPrefixTrigger(before, {
				semantic: cfg.semanticPrefix ?? "",
				blockRef: cfg.blockRefPrefix ?? "",
			});
			if (hit) {
				mode = hit.mode;
				query = hit.query;
				startCh = hit.start;
			} else {
				const m = before.match(WORD_AT_END);
				query = m ? m[0] : "";
				startCh = cursor.ch - query.length;
			}
			// 前缀模式允许空 query：只打前缀就给一份清单（像命令面板那样先给可选项）
			if (!query && mode !== "semantic" && mode !== "blockRef") return null;
		}

		const rules = this.suppressRules(cfg);
		if (
			shouldSuppress({
				lines,
				line: curIdx,
				ch: cursor.ch,
				query,
				imeOn: this.imeOn,
				opts: {
					// frontmatter 与语义前缀都是「用户主动进入的上下文」，不该再受最少字数限制
					minChars: mode === "word" ? cfg.minChars : 0,
					suppressDuringIme: cfg.suppressDuringIme,
					suppressInCodeBlock: cfg.suppressInCodeBlock,
					suppressInMath: cfg.suppressInMath,
					// YAML 列表项以 - 开头，frontmatter 内不能套用「引用 / 列表」的行首抑制
					suppressLinePrefixes: inFm ? [] : rules.prefixes,
					suppressLinePatterns: inFm ? [] : rules.patterns,
				},
			})
		) {
			return null;
		}

		this.triggerMode = mode;
		return {
			start: { line: cursor.line, ch: startCh },
			end: cursor,
			query,
		};
	}

	async getSuggestions(ctx: EditorSuggestContext): Promise<RankedCandidate[]> {
		const cfg = this.cfg;
		const myId = ++this.reqId;
		// 触发延迟：连打时不急着弹，停手后才出（过期请求直接丢弃，避免旧结果覆盖新结果）
		if (cfg.delayMs > 0) await new Promise((r) => setTimeout(r, cfg.delayMs));
		if (myId !== this.reqId) return [];

		const scopes = new Set(cfg.scopes ?? []);
		const mode = this.triggerMode;
		const semanticMode = mode === "semantic";

		// frontmatter：补键 / 补值（没输入内容时直接给一份清单）
		if (mode === "fmKey" || mode === "fmValue") {
			const want: CompletionScopeId =
				mode === "fmKey" ? "frontmatterKey" : "frontmatterValue";
			const cap = Math.min(cfg.maxSuggestions, this.limit);
			// 标了 fm 作用域的词典条目（如 frontmatter 模板）只在这里出现
			const dict = scopes.has("dictionary") ? await this.dictItems(mode) : [];
			const own = scopes.has(want)
				? mode === "fmKey"
					? this.fmKeys()
					: this.fmValues(this.fmKey)
				: [];
			const pool = [...own, ...dict];
			if (!pool.length) return [];
			if (!ctx.query.trim()) {
				return pool
					.map((c) => ({ ...c, score: c.prior ?? 0, scopes: [c.scope] }))
					.sort((a, b) => b.score - a.score)
					.slice(0, cap);
			}
			return rank(pool, ctx.query, {
				scopeWeights: cfg.scopeWeights,
				minScore: cfg.minScore,
				maxSuggestions: cap,
				fuzzy: cfg.fuzzy,
			});
		}

		// 块引用：只打 @ → 给"最常被引用"的块（抄 a-outline）；有输入则按正文/主题/标签匹配
		if (this.triggerMode === "blockRef") {
			if (!scopes.has("blockRef")) return [];
			const rt = getBlockRefRuntime(this.plugin);
			// 懒建索引：内部按 mtime 增量，第二次起几乎零成本。
			// 但**不能无限等** —— 启动后立刻打字时预热可能还在跑（大库二十秒量级），
			// 浮层等它会让用户以为补全坏了。最多等 800ms，拿多少算多少（索引只增不减）。
			await Promise.race([
				warmBlockRefIndex(this.plugin, this.app as never),
				new Promise((r) => setTimeout(r, 800)),
			]);
			if (myId !== this.reqId) return [];
			const cap = Math.min(cfg.maxSuggestions, this.limit);
			const q = ctx.query.trim();
			const none: RankedCandidate[] = [
				{ text: "", scope: "blockRef", score: 0, scopes: ["blockRef"], none: true },
			];

			// ① 有查询 → 走**行级索引**：全库每一行都能被搜到（补齐与 a-outline 最大的差距）。
			//    候选此刻只有"文件 + 行号"，块 id 等选中时再补（ensureBlockId）。
			if (q) {
				const fuzzy = prepareFuzzySearch(q);
				const hits = this.pickLinesCached(
					rt.lines,
					q,
					cap,
					(text) => fuzzy(text)?.score ?? null,
				);
				const fromLines = lineHitsToCandidates(hits);
				if (fromLines.length) return fromLines;
				// 兜底：行级索引还没就绪（超大库被护栏跳过 / 首次未完成）→ 退回"已有锚点的块"
				const fallback = this.anchorCandidates(
					matchBlockRefs(rt.index.all(), q, cap),
					ctx.file?.path ?? "",
				);
				return fallback.length ? fallback : none;
			}

			// ② 空查询（只打了 @）→ 给"最常被引用"的块（已有锚点，选中即可插入）
			const picked = hotBlockRefs(rt.index.all(), (a) => rt.index.refCount(a), cap);
			// 没匹配也给一条提示：否则弹层一片空白，用户以为 @ 没反应（a-outline 同处理）
			if (!picked.length) return none;
			return this.anchorCandidates(picked, ctx.file?.path ?? "");
		}

		// 只打了前缀、还没输入内容 → 直接列一份语义清单（像命令面板那样先给可选项）
		if (semanticMode && !ctx.query.trim()) {
			const items = this.semanticItems()
				.map((c) => ({
					...c,
					score: 0.7 * (c.semantic ?? 0) + 0.3 * (c.prior ?? 0),
					scopes: [c.scope],
				}))
				.sort((a, b) => b.score - a.score)
				.slice(0, Math.min(cfg.maxSuggestions, this.limit));
			// 空清单也要说一句：打了 `/` 却什么都不弹，用户会以为前缀坏了
			if (!items.length) {
				return [
					{
						text: "",
						display: "还没有语义候选：先给笔记标主题或标签",
						scope: "semantic",
						score: 0,
						scopes: ["semantic"],
						none: true,
					},
				];
			}
			return items;
		}

		const cands: CompletionCandidate[] = [];
		if (semanticMode) {
			if (scopes.has("semantic")) cands.push(...this.semanticItems());
		} else {
			// 装了 Various Complements 且开着让位：通用词范围（当前文档 / 词典）让给它，
			// 我们只在它覆盖不到处补 —— 否则同一个词两个浮层一起弹。
			const genericOff = this.yieldGeneric();
			if (scopes.has("currentFile") && ctx.file && !genericOff) {
				cands.push(...(await this.currentFileItems(ctx.file, ctx.editor)));
			}
			// 语义实体默认只走前缀触发；想让它也混进普通输入，需显式打开该开关
			if (scopes.has("semantic") && cfg.semanticAutoTrigger) {
				cands.push(...this.semanticItems());
			}
			if (scopes.has("vault") && !genericOff) {
				cands.push(...(await this.vaultItems()));
			}
			if (scopes.has("tag") && !genericOff) {
				cands.push(...this.tagItems());
			}
			if (scopes.has("dictionary") && !genericOff) {
				cands.push(...(await this.dictItems(mode)));
			}
		}
		if (!cands.length) return [];

		return rank(cands, ctx.query, {
			scopeWeights: cfg.scopeWeights,
			minScore: cfg.minScore,
			maxSuggestions: Math.min(cfg.maxSuggestions, this.limit),
			fuzzy: cfg.fuzzy,
		});
	}

	/**
	 * 自定义词典候选（含内置词典）：按「文件 mtime + 内置开关 + 分隔符 + 模式」做签名缓存，
	 * 文件一改签名就变 → 自动热重载，无需重启插件。
	 */
	async dictItems(mode: TriggerMode): Promise<CompletionCandidate[]> {
		const cfg = this.cfg;
		const paths = (cfg.dictionaryPaths ?? "")
			.split(/\r?\n/)
			.map((s) => s.trim())
			.filter(Boolean);
		// 分隔符与模式也要进签名：只改分隔符、或切到 frontmatter 模式，都要重新解析
		let sig = [
			mode,
			cfg.builtinDictionary ? "builtin" : "",
			paths.join(";"),
			cfg.dictionaryColDelim,
			cfg.dictionaryInsertDelim,
		].join(" ");
		const texts: string[] = [];
		for (const p of paths) {
			const af = this.plugin.app.vault.getAbstractFileByPath(normalizePath(p));
			if (!(af instanceof TFile)) continue;
			sig += `|${af.path}:${af.stat.mtime}`;
			try {
				texts.push(await this.plugin.app.vault.cachedRead(af));
			} catch (e) {
			  /* 读不到的词典跳过，不影响其他范围 */
			  swallow('ui/completion-suggest:silent', e)
			}
		}
		if (cfg.builtinDictionary) texts.push(BUILTIN_DICTIONARY);

		const hit = this.dictCache;
		if (hit && hit.sig === sig && Date.now() - hit.at < FM_CACHE_MS) return hit.items;

		const entries: DictEntry[] = [];
		for (const t of texts) {
			entries.push(
				...parseDictionary(t, {
					colDelim: cfg.dictionaryColDelim,
					insertDelim: cfg.dictionaryInsertDelim,
				}),
			);
		}
		const inFm = mode === "fmKey" || mode === "fmValue";
		const items: CompletionCandidate[] = [];
		for (const e of entries) {
			if (e.hidden) continue;
			// 作用域：整段 YAML 模板这类 fm 条目只在 frontmatter 内出现，
			// 否则会被插进正文破坏文档；body 条目反之。
			if (e.scope === "fm" && !inFm) continue;
			if (e.scope === "body" && inFm) continue;
			items.push({
				text: e.insert,
				display: e.display,
				scope: "dictionary",
				desc: e.desc ?? "词典",
			});
			// 别名也能被匹配到，但插入同一份内容
			for (const a of e.aliases) {
				items.push({
					text: e.insert,
					display: a,
					scope: "dictionary",
					desc: e.desc ?? `→ ${e.display}`,
				});
			}
			// 大词典不能让每次按键都遍历上万条
			if (items.length >= DICT_ITEM_CAP) break;
		}
		this.dictCache = { at: Date.now(), sig, items };
		return items;
	}

	/** 设置里改完词典后手动清缓存（立即生效，不等签名变化）。 */
	clearDictCache(): void {
		this.dictCache = null;
	}

	/**
	 * 文档被编辑时调用：mtime 要等保存才变，这里先标脏，
	 * 让「正在写的词」也能进候选（由 currentFileItems 按间隔重建）。
	 */
	markDirty(path: string): void {
		this.dirty.add(path);
	}

	/** 全库 frontmatter 键（5 分钟缓存：键集合变化很慢）。 */
	private fmKeys(): CompletionCandidate[] {
		const hit = this.fmKeyCache;
		if (hit && Date.now() - hit.at < FM_CACHE_MS) return hit.items;
		let items: CompletionCandidate[] = [];
		try {
			items = buildFrontMatterKeys(this.plugin.app);
		} catch {
			items = [];
		}
		this.fmKeyCache = { at: Date.now(), items };
		return items;
	}

	/** 某键在全库的高频取值（5 分钟缓存，按 key 分桶）。 */
	private fmValues(key: string): CompletionCandidate[] {
		const hit = this.fmValueCache.get(key);
		if (hit && Date.now() - hit.at < FM_CACHE_MS) return hit.items;
		let items: CompletionCandidate[] = [];
		try {
			items = buildFrontMatterValues(this.plugin.app, key);
		} catch {
			items = [];
		}
		this.fmValueCache.set(key, { at: Date.now(), items });
		if (this.fmValueCache.size > 50) {
			const oldest = this.fmValueCache.keys().next().value;
			if (oldest !== undefined) this.fmValueCache.delete(oldest);
		}
		return items;
	}

	/** 语义候选（带 60s 缓存：遍历全库虽只用 metadataCache，也不必每次按键都做）。 */
	private semanticItems(): CompletionCandidate[] {
		const hit = this.semanticCache;
		if (hit && Date.now() - hit.at < SEMANTIC_CACHE_MS) return hit.items;
		let items: CompletionCandidate[] = [];
		try {
			items = buildSemanticCandidates(this.plugin);
		} catch {
			items = [];
		}
		this.semanticCache = { at: Date.now(), items };
		return items;
	}

	/**
	 * 锚点候选（**已经有 `^id` 的块**）→ 可直接插入的引用候选。
	 * 与行级候选的区别：这类已经能写成 `[[链接#^id]]`，选中即可插入，不必再去改目标笔记。
	 */
	private anchorCandidates(items: BlockRefInfo[], sourcePath: string): RankedCandidate[] {
		return items.map((info) => {
			const f = this.app.vault.getAbstractFileByPath(info.file);
			// 用 fileToLinktext 而不是自己拼文件名：库里有同名笔记时它会带上区分用的路径
			const linkpath =
				f instanceof TFile
					? this.app.metadataCache.fileToLinktext(f, sourcePath)
					: fallbackLinkpath(info.file);
			return {
				text: blockRefText(linkpath, info.anchor),
				display: blockSummary(info, 48),
				desc: `${info.file.split("/").pop() ?? info.file} · 第 ${info.line} 行`,
				scope: "blockRef" as CompletionScopeId,
				score: 1,
				scopes: ["blockRef"] as CompletionScopeId[],
			};
		});
	}

	/**
	 * 行级扫描的**前缀复用**（G-1 可选①）：
	 * 连着打字时本次 query 往往是上次的前缀 —— 在上次命中集里再过滤，
	 * 就不必每次都把全库五万行重扫一遍（实测单次 32ms，fuzzy 更贵）。
	 * 命中集不够用时退回全量扫描，绝不因为缓存丢结果。
	 */
	private pickLinesCached(
		files: Iterable<[string, FileLines]>,
		q: string,
		cap: number,
		scoreOf: (text: string) => number | null,
	): LineHit[] {
		const POOL = 200;
		const prev = this.lineCache;
		if (prev && q.startsWith(prev.q) && prev.hits.length >= cap) {
			const narrowed: LineHit[] = [];
			for (const h of prev.hits) {
				const sc = scoreOf(h.text);
				if (sc === null) continue;
				narrowed.push({ ...h, score: sc });
			}
			if (narrowed.length >= cap) {
				narrowed.sort((a, b) => b.score - a.score);
				this.lineCache = { q, hits: narrowed.slice(0, POOL) };
				return narrowed.slice(0, cap);
			}
		}
		const hits = pickLines(files, POOL, scoreOf);
		this.lineCache = { q, hits };
		return hits.slice(0, cap);
	}

	/** 全库词候选：首次后台建索引（读盘 + 只扫改动过的文件），之后走缓存。 */
	async vaultItems(): Promise<CompletionCandidate[]> {
		const hit = this.vaultCache;
		if (hit && Date.now() - hit.at < VAULT_CACHE_MS) return hit.items;
		const running = this.buildVaultWords();
		// 索引正在建 → 先给已有结果走人，绝不阻塞打字（也不会并发起第二次构建）
		if (this.vaultBuilding) return hit?.items ?? [];
		// 最多等 1.5 秒：大库首次建索引是二十秒量级，浮层不能等它
		await Promise.race([running, new Promise((r) => setTimeout(r, 1500))]);
		const items = this.wordsToCandidates();
		// 还没建完（结果偏少）就别缓存，等下次触发再用完整的那份
		if (!this.vaultBuilding) this.vaultCache = { at: Date.now(), items };
		return items;
	}

	/**
	 * 建 / 更新全库词索引。**同一时刻只允许一个构建**：
	 * 重复调用拿的是同一个 Promise，避免两个循环各读一批文件白翻一倍 IO。
	 */
	private buildVaultWords(): Promise<void> {
		if (this.vaultBuildPromise) return this.vaultBuildPromise;
		this.vaultBuilding = true;
		this.vaultBuildPromise = this.doBuildVaultWords()
			.catch(() => undefined)
			.finally(() => {
				this.vaultBuilding = false;
				this.vaultBuildPromise = null;
			});
		return this.vaultBuildPromise;
	}

	/**
	 * 建 / 更新全库词索引。
	 * 三条护栏：单文件 >300KB 跳过；并发 8 + 每批让出主线程；增量只加不减 → 到阈值整表重建。
	 */
	private async doBuildVaultWords(): Promise<void> {
		const app = this.app;
		const adapter = app.vault.adapter;
		if (!this.vaultAcc) {
			let loaded: ReturnType<typeof deserializeWords> = null;
			try {
				if (await adapter.exists(VAULT_WORD_PATH)) {
					loaded = deserializeWords(JSON.parse(await adapter.read(VAULT_WORD_PATH)));
				}
			} catch {
				loaded = null;
			}
			this.vaultAcc = loaded?.acc ?? new Map();
			this.vaultMtimes = loaded?.mtimes ?? {};
			this.vaultBuiltAt = loaded?.builtAt ?? 0;
			this.vaultAdds = loaded?.adds ?? 0;
			// 漂移护栏：增量只加不减，久了计数会虚高 → 到阈值推倒重来
			if (needsFullRebuild(this.vaultBuiltAt, this.vaultAdds, Date.now())) {
				this.vaultAcc = new Map();
				this.vaultMtimes = {};
				this.vaultBuiltAt = Date.now();
				this.vaultAdds = 0;
			}
		}
		const acc = this.vaultAcc;
		const files = app.vault.getMarkdownFiles();
		const alive = new Set(files.map((f) => f.path));
		for (const p of Object.keys(this.vaultMtimes)) {
			if (!alive.has(p)) delete this.vaultMtimes[p];
		}
		let touched = 0;
		const BATCH = 8;
		for (let i = 0; i < files.length; i += BATCH) {
			const slice = files.slice(i, i + BATCH);
			await Promise.all(
				slice.map(async (f) => {
					if (this.vaultMtimes[f.path] === f.stat.mtime) return;
					// 超大文件跳过，但**必须记下 mtime** —— 否则每次触发都会把它重读一遍
					if (f.stat.size > VAULT_FILE_MAX) {
						this.vaultMtimes[f.path] = f.stat.mtime;
						return;
					}
					const text = await app.vault.cachedRead(f).catch(() => null);
					if (text == null) return;
					addFileWords(acc, collectFileWords(text));
					this.vaultMtimes[f.path] = f.stat.mtime;
					touched++;
				}),
			);
			// 每批让出一次主线程：大库首次建索引时不卡住打字
			await new Promise((r) => setTimeout(r, 0));
		}
		if (touched) {
			this.vaultAdds += touched;
			void this.persistVaultWords();
		}
	}

	/** 落盘（失败也无所谓：内存索引照常能用，下次再试）。 */
	private async persistVaultWords(): Promise<void> {
		// 节流：30 秒内最多写一次（改动文件会连着触发增量更新，每次都写几 MB 太浪费）
		const now = Date.now();
		if (now - this.vaultPersistAt < 30_000) return;
		this.vaultPersistAt = now;
		try {
			const acc = this.vaultAcc ?? new Map();
			const payload = serializeWords(
				acc,
				{ mtimes: this.vaultMtimes, builtAt: this.vaultBuiltAt, adds: this.vaultAdds },
				VAULT_MAX_WORDS,
			);
			const adapter = this.app.vault.adapter;
			await adapter.mkdir(VAULT_WORD_DIR).catch(() => undefined);
			await adapter.write(VAULT_WORD_PATH, JSON.stringify(payload));
		} catch (e) {
		  /* 忽略 */
		  swallow('ui/completion-suggest:silent', e)
		}
	}

	/**
	 * 累计表 → 候选。
	 * 文件名一并给：全库补全里"补笔记名"是最常发生的需求，而它零成本（metadataCache 现成）。
	 */
	private wordsToCandidates(): CompletionCandidate[] {
		const acc = this.vaultAcc;
		if (!acc) return [];
		const stats = trimWords(acc, VAULT_MAX_WORDS).slice(0, VAULT_CANDIDATE_CAP);
		const maxFiles = Math.max(1, ...stats.map((s) => s.files));
		const out: CompletionCandidate[] = stats.map((s) => ({
			text: s.text,
			scope: "vault" as CompletionScopeId,
			prior: Math.min(1, s.files / maxFiles),
			desc: s.files > 1 ? `全库 ${s.files} 篇在用` : "全库",
		}));
		const seen = new Set(out.map((o) => o.text));
		for (const f of this.app.vault.getMarkdownFiles()) {
			const name = f.basename.trim();
			if (!name || seen.has(name)) continue;
			seen.add(name);
			out.push({
				text: name,
				scope: "vault" as CompletionScopeId,
				prior: 0.9,
				desc: "全库文件名",
			});
		}
		return out;
	}

	/** 全库标签（5 分钟缓存：标签集合变化很慢）。 */
	tagItems(): CompletionCandidate[] {
		const hit = this.tagCache;
		if (hit && Date.now() - hit.at < FM_CACHE_MS) return hit.items;
		let items: CompletionCandidate[] = [];
		try {
			items = buildTagCandidates(this.app);
		} catch {
			items = [];
		}
		this.tagCache = { at: Date.now(), items };
		return items;
	}

	/**
	 * 当前文档候选（带 mtime 缓存，编辑过程中不重复切词）。
	 * mtime 只在保存时变，所以另用「编辑中标记脏 + 最小重建间隔」保证
	 * 刚写下的新词也能进入候选（否则整段编辑期间候选都是旧的）。
	 */
	private async currentFileItems(
		file: TFile,
		editor?: Editor,
	): Promise<CompletionCandidate[]> {
		const cached = this.docCache.get(file.path);
		const stale = this.dirty.has(file.path) && (!cached || Date.now() - cached.at > DOC_REBUILD_MS);
		if (cached && cached.mtime === file.stat.mtime && !stale) return cached.items;
		let text = "";
		try {
			text = editor ? editor.getValue() : await this.app.vault.cachedRead(file);
		} catch {
			return cached?.items ?? [];
		}
		const headings = (this.app.metadataCache.getFileCache(file)?.headings ?? []).map(
			(h) => h.heading,
		);
		const items = buildDocCandidates(text, headings);
		this.dirty.delete(file.path);
		this.docCache.set(file.path, { mtime: file.stat.mtime, at: Date.now(), items });
		if (this.docCache.size > DOC_CACHE_MAX) {
			const oldest = this.docCache.keys().next().value;
			if (oldest !== undefined) this.docCache.delete(oldest);
		}
		return items;
	}

	renderSuggestion(item: RankedCandidate, el: HTMLElement): void {
		renderCompletionItem(el, item);
	}

	selectSuggestion(item: RankedCandidate): void {
		const ctx = this.context;
		if (!ctx) return;
		if (item.none) {
			this.close();
			return;
		}
		// 行级候选：此刻还只有「文件 + 行号」，要先给目标补块 id 才能插入
		if (item.blockLine) {
			void this.insertBlockLine(item, ctx);
			return;
		}
		insertCompletion(ctx.editor, item, ctx.start, ctx.end, this.cfg);
		this.close();
	}

	/**
	 * 插入行级块引用：先 ensureBlockId（没有锚点就写回目标笔记补一个），再插入 `[[链接#^id]]`。
	 * 顺序不能反 —— 先插入再补 id 的话，引用会先显示成"失效"，补完还要等一次重绘。
	 */
	private async insertBlockLine(
		item: RankedCandidate,
		ctx: EditorSuggestContext,
	): Promise<void> {
		try {
			const bl = item.blockLine;
			const app = this.app;
			const f = bl ? app.vault.getAbstractFileByPath(bl.path) : null;
			if (!bl || !(f instanceof TFile)) {
				this.close();
				return;
			}
			// 触发区间原文（await 之后要核对：用户可能已经接着打字了）
			const expectRange = ctx.editor.getRange(ctx.start, ctx.end);
			const id = await ensureBlockId(this.plugin, f, bl.lineNo, bl.text);
			if (!id) {
				new Notice("目标段落已变化，没找到可引用的块 —— 请重新搜一次");
				this.close();
				return;
			}
			const sourcePath = ctx.file?.path ?? "";
			const linkpath = app.metadataCache.fileToLinktext(f, sourcePath);
			const text = blockRefText(linkpath, id);
			// 异步窗口（读盘 + 写目标 + 刷索引）里用户很可能继续打字：
			// 只有触发区间原封不动时才按原位替换，否则插到当前光标，绝不覆盖新输入。
			const caret = ctx.editor.getCursor();
			const untouched =
				caret.line === ctx.end.line &&
				caret.ch === ctx.end.ch &&
				ctx.editor.getRange(ctx.start, ctx.end) === expectRange;
			if (untouched) ctx.editor.replaceRange(text, ctx.start, ctx.end);
			else ctx.editor.replaceRange(text, caret, caret);
			this.close();
		} catch (e) {
			// 写目标笔记失败（只读 / 同步冲突）→ 明确告诉用户，别静默地"没反应"
			new Notice(`插入块引用失败：${e instanceof Error ? e.message : String(e)}`);
			this.close();
		}
	}

	/** 插件卸载 / 设置关闭时清理监听。 */
	detach(): void {
		document.removeEventListener("compositionstart", this.onImeStart);
		document.removeEventListener("compositionend", this.onImeEnd);
	}
}

/**
 * 把候选写进编辑器：词典条目的 $END$ 决定光标落点，其余插到替换区末尾。
 * 自动补全（selectSuggestion）与手动唤起弹层共用这一段，避免两处光标逻辑走偏。
 */
export function insertCompletion(
	editor: Editor,
	item: RankedCandidate,
	start: EditorPosition,
	end: EditorPosition,
	cfg: CompletionSettings,
): void {
	const caret = cfg.dictionaryCaretSymbol || "$END$";
	const raw = item.text ?? "";
	const at = raw.indexOf(caret);
	if (at < 0) {
		editor.replaceRange(raw, start, end);
		return;
	}
	// 词典条目：把光标落到 $END$ 指定的位置（与 Various Complements 同名机制一致）
	const clean = raw.split(caret).join("");
	editor.replaceRange(clean, start, end);
	const beforeCaret = clean.slice(0, at);
	const seg = beforeCaret.split("\n");
	const line = start.line + seg.length - 1;
	const ch = seg.length > 1 ? seg[seg.length - 1].length : start.ch + beforeCaret.length;
	editor.setCursor({ line, ch });
}

/**
 * 手动唤起补全（命令面板 / 热键）：
 * EditorSuggest 没有公开的「手动打开」API，而移动端默认又不自动弹 ——
 * 若没有这条路径，移动端等于完全没有补全。这里复用同一套 provider 与插入逻辑。
 */
export class CompletionManualModal extends SuggestModal<RankedCandidate> {
	private pool: CompletionCandidate[] = [];
	/** 设置里勾了块引用：输入时走行级索引（命令入口 / 移动端也能搜任意一段话） */
	private blockRefOn = false;

	constructor(
		app: App,
		private editor: Editor,
		private plugin: VaultChangelog,
	) {
		super(app);
		this.limit = HARD_LIMIT;
		this.setPlaceholder("补全：当前文档 / 全库 / 词典 / 语义 / 标签 / 块引用 —— 输入以过滤");
	}

	/** 打开前装好候选：按设置勾选的范围收集，与自动补全同源。 */
	async load(): Promise<void> {
		const cfg = normalizeCompletion(this.plugin.settings.completion);
		const scopes = new Set(cfg.scopes ?? []);
		const out: CompletionCandidate[] = [];
		if (scopes.has("semantic")) {
			try {
				out.push(...buildSemanticCandidates(this.plugin));
			} catch (e) {
			  /* 语义 provider 出错不拖垮整弹层 */
			  swallow('ui/completion-suggest:silent', e)
			}
		}
		if (scopes.has("currentFile")) {
			try {
				const file = this.plugin.app.workspace.getActiveFile();
				const headings = file
					? (this.plugin.app.metadataCache.getFileCache(file)?.headings ?? []).map(
							(h) => h.heading,
						)
					: [];
				out.push(...buildDocCandidates(this.editor.getValue(), headings));
			} catch (e) {
			  /* 同上 */
			  swallow('ui/completion-suggest:silent', e)
			}
		}
		if (scopes.has("dictionary")) {
			try {
				out.push(...((await this.plugin.completionSuggest?.dictItems("word")) ?? []));
			} catch (e) {
			  /* 同上 */
			  swallow('ui/completion-suggest:silent', e)
			}
		}
		if (scopes.has("vault")) {
			try {
				out.push(...((await this.plugin.completionSuggest?.vaultItems()) ?? []));
			} catch (e) {
			  /* 同上 */
			  swallow('ui/completion-suggest:silent', e)
			}
		}
		if (scopes.has("tag")) {
			try {
				out.push(...buildTagCandidates(this.plugin.app));
			} catch (e) {
			  /* 同上 */
			  swallow('ui/completion-suggest:silent', e)
			}
		}
		// 块引用：移动端 / 命令唤起的**唯一入口**（移动端默认不自动弹，没有这条等于没有）
		this.blockRefOn = scopes.has("blockRef");
		this.blockRefOn = scopes.has("blockRef");
		if (scopes.has("blockRef")) {
			try {
				const app = this.plugin.app;
				await Promise.race([
					warmBlockRefIndex(this.plugin, app),
					new Promise((r) => setTimeout(r, 1500)),
				]);
				const rt = getBlockRefRuntime(this.plugin);
				const picked = hotBlockRefs(rt.index.all(), (a) => rt.index.refCount(a), 30);
				const sourcePath = app.workspace.getActiveFile()?.path ?? "";
				for (const info of picked) {
					const f = app.vault.getAbstractFileByPath(info.file);
					const linkpath =
						f instanceof TFile
							? app.metadataCache.fileToLinktext(f, sourcePath)
							: fallbackLinkpath(info.file);
					out.push({
						text: blockRefText(linkpath, info.anchor),
						display: blockSummary(info, 48),
						scope: "blockRef",
						desc: `${info.file.split("/").pop() ?? info.file} · 第 ${info.line} 行`,
					});
				}
			} catch (e) {
			  /* 同上 */
			  swallow('ui/completion-suggest:silent', e)
			}
		}
		this.pool = out;
	}

	getSuggestions(query: string): RankedCandidate[] {
		const cfg = normalizeCompletion(this.plugin.settings.completion);
		const cap = Math.min(cfg.maxSuggestions, HARD_LIMIT);
		const q = (query ?? "").trim();
		if (q && this.blockRefOn) {
			// 与自动路径同一个行级索引：这里也能搜「任意一段话」，不是只有 30 个热门锚点
			const rt = getBlockRefRuntime(this.plugin);
			const fuzzy = prepareFuzzySearch(q);
			const hits = pickLines(rt.lines, cap, (text) => fuzzy(text)?.score ?? null);
			if (hits.length) return lineHitsToCandidates(hits);
		}
		if (!q) {
			return this.pool
				.map((c) => ({ ...c, score: c.prior ?? 0, scopes: [c.scope] }))
				.sort((a, b) => b.score - a.score)
				.slice(0, cap);
		}
		return rank(this.pool, q, {
			scopeWeights: cfg.scopeWeights,
			minScore: cfg.minScore,
			maxSuggestions: cap,
			fuzzy: cfg.fuzzy,
		});
	}

	renderSuggestion(item: RankedCandidate, el: HTMLElement): void {
		renderCompletionItem(el, item);
	}

	onChooseSuggestion(item: RankedCandidate): void {
		if (item.none) return;
		const cfg = normalizeCompletion(this.plugin.settings.completion);
		const at = this.editor.getCursor();
		// 行级候选：与自动补全同一条路（先给目标补锚点，再插引用）
		if (item.blockLine) {
			void this.insertBlockLine(item, at);
			return;
		}
		// 替换区 = 光标前的当前词：零宽插入会把「知识管」变成「知识管知识管理」
		const start = this.replaceStartAt(at);
		insertCompletion(this.editor, item, start, at, cfg);
	}

	/** 光标前连续词（英文数字 + 中日韩）的起点，与 onTrigger 的 WORD_AT_END 同口径。 */
	private replaceStartAt(at: EditorPosition): EditorPosition {
		const line = this.editor.getLine(at.line) ?? "";
		const m = /[A-Za-z0-9_㐀-䶿一-鿿豈-﫿]+$/.exec(line.slice(0, at.ch));
		return { line: at.line, ch: at.ch - (m ? m[0].length : 0) };
	}

	/** 行级块引用：补锚点后插到光标处（命令入口没有「触发区间」，只能是零宽）。 */
	private async insertBlockLine(item: RankedCandidate, at: EditorPosition): Promise<void> {
		const bl = item.blockLine;
		const app = this.app;
		const f = bl ? app.vault.getAbstractFileByPath(bl.path) : null;
		if (!bl || !(f instanceof TFile)) return;
		try {
			const id = await ensureBlockId(this.plugin, f, bl.lineNo, bl.text);
			if (!id) {
				new Notice("目标段落已变化，没找到可引用的块 —— 请重新搜一次");
				return;
			}
			const sourcePath = app.workspace.getActiveFile()?.path ?? "";
			const linkpath = app.metadataCache.fileToLinktext(f, sourcePath);
			this.editor.replaceRange(blockRefText(linkpath, id), at, at);
		} catch (e) {
			new Notice(`插入块引用失败：${e instanceof Error ? e.message : String(e)}`);
		}
	}
}

/**
 * 行级命中 → 候选（自动补全与手动弹层共用，避免两处构造走偏）。
 * 带 `text` 原文是为了选中时能核对「这一行还是不是当初那一行」（必修①）。
 */
function lineHitsToCandidates(hits: LineHit[]): RankedCandidate[] {
	return hits.map((h) => ({
		text: "",
		display: displayLine(h.text, 48),
		desc: `${h.path.split("/").pop() ?? h.path} · 第 ${h.lineNo + 1} 行`,
		scope: "blockRef" as CompletionScopeId,
		score: h.score,
		scopes: ["blockRef"] as CompletionScopeId[],
		blockLine: { path: h.path, lineNo: h.lineNo, text: h.text },
	}));
}

/**
 * 候选行：**左侧来源图标** + 主文本/说明 + 右侧范围徽标。
 * 用户要的就是"当前文档 / 全库 / 自定义词典"能一眼分开（Various Complements 的做法），
 * 图标比文字徽标扫得快；徽标保留是因为一条候选可能同时来自多个范围。
 */
function renderCompletionItem(el: HTMLElement, item: RankedCandidate): void {
	el.addClass("vc-completion-item");
	if (item.none) {
		el.createDiv({ cls: "vc-completion-none", text: item.display ?? "没有匹配的块" });
		return;
	}
	const label = SCOPE_LABEL[item.scope] ?? item.scope;
	const ico = el.createDiv({ cls: "vc-completion-icon" });
	setIcon(ico, COMPLETION_SCOPE_ICONS[item.scope] ?? "circle");
	ico.setAttribute("aria-label", label);
	ico.setAttribute("title", label);
	const main = el.createDiv({ cls: "vc-completion-main" });
	main.createDiv({ cls: "vc-completion-text", text: item.display ?? item.text });
	if (item.desc) main.createDiv({ cls: "vc-completion-desc", text: item.desc });
	const badge = el.createDiv({ cls: "vc-completion-badge" });
	badge.textContent = item.scopes.map((s) => SCOPE_LABEL[s] ?? s).join(" · ");
}
