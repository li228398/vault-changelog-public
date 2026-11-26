/**
 * 命中定位的健壮性（§4.15）：编辑后行号漂移时怎么重新找回位置。
 *
 * ## 为什么不用搜索时存下的偏移
 *
 * 搜索读的是**磁盘**（`cachedRead`），跳转却作用在**编辑器内存缓冲**上。用户改了没保存时
 * mtime 没变、缓存"仍然有效"，于是旧偏移被套到新缓冲上 —— 直接跳到错行。
 * 所以定位必须**在点击那一刻**用最新文本重算，并且不假设"那个词还在"。
 *
 * ## 三段兜底（按可靠度从高到低）
 *
 * 1. `term`：代表词在最新文本里 → 取**离旧偏移最近**的一次（不是第一次：长文里同词多次很常见）；
 * 2. `context`：代表词被删了 → 用命中段落里的一小段做锚，找到就有落点，不必干等用户自己找；
 * 3. `null`：都没有 → 调用方**只打开不跳**并明确提示（沉默地停在顶部最像"坏了"）。
 *
 * 纯函数、不依赖 Obsidian，便于单测。
 */

export interface RelocateResult {
	/** 命中在最新文本里的字符偏移 */
	at: number
	line: number
	ch: number
	/** 靠什么找到的：词本身 / 上下文锚点 */
	strategy: "term" | "context"
}

export interface RelocateInput {
	/** 候选词，**按优先级**（代表词在前，同组其它词兜底） */
	terms: readonly string[]
	/** 搜索时记录的字符偏移；-1 / 非法值表示未知 */
	oldOffset: number
	/** 命中所在段落原文（可选，用于词被删后的锚点） */
	context?: string
}

const CTX_CHARS = 40

/** 字符偏移 → 行列（LF / CRLF 都按 \n 计数；ch 不含行尾 \r） */
export function offsetToPos(content: string, at: number): { line: number; ch: number } {
	const safeAt = Math.max(0, Math.min(at, content.length))
	const nl = content.lastIndexOf("\n", safeAt - 1)
	return { line: (content.slice(0, safeAt).match(/\n/g) ?? []).length, ch: safeAt - (nl + 1) }
}

/** 词里含 ASCII 才折叠大小写（与扫描侧的铁律一致，避免给中文无谓地整篇 toLowerCase） */
function foldPair(text: string, term: string): { text: string; term: string } {
	const fold = /[A-Za-z]/.test(term)
	return fold ? { text: text.toLowerCase(), term: term.toLowerCase() } : { text, term }
}

/** 某词在文本里的全部出现位置（不重叠） */
function allIndexOf(text: string, term: string): number[] {
	const out: number[] = []
	if (!term) return out
	let from = 0
	for (;;) {
		const at = text.indexOf(term, from)
		if (at === -1) break
		out.push(at)
		from = at + Math.max(1, term.length)
	}
	return out
}

/** 在候选词里找一个落点：优先长词（更具体），每个词取离旧偏移最近的一次 */
function locateByTerm(content: string, terms: readonly string[], oldOffset: number): RelocateResult | null {
	const uniq = Array.from(new Set(terms.filter((t) => !!t))).sort((a, b) => b.length - a.length)
	for (const term of uniq) {
		const { text, term: needle } = foldPair(content, term)
		const hits = allIndexOf(text, needle)
		if (!hits.length) continue
		let at = hits[0]
		if (Number.isFinite(oldOffset) && oldOffset >= 0) {
			// 取最近的：编辑常在命中前后插入内容，旧偏移仍是很好的参照
			let best = Number.POSITIVE_INFINITY
			for (const h of hits) {
				const d = Math.abs(h - oldOffset)
				if (d < best) {
					best = d
					at = h
				}
			}
		}
		return { at, ...offsetToPos(content, at), strategy: "term" }
	}
	return null
}

/**
 * 在「把连续空白折叠成单空格」的副本上查找，并把命中位置映射回原文偏移。
 * 为什么需要：命中段落是**多行原文**，锚点里的换行/缩进在编辑后往往变了；
 * 直接 `indexOf` 会把"段落还在、只是换行变了"误判成"找不到"。
 */
function findNormalized(content: string, needle: string): number {
	if (!needle) return -1
	let norm = ""
	/** norm 的每个字符对应的原文下标 */
	const map: number[] = []
	let lastWasSpace = false
	for (let i = 0; i < content.length; i++) {
		const c = content[i]
		const isSpace = c === "\r" || c === "\n" || c === "\t" || c === " "
		if (isSpace) {
			if (lastWasSpace) continue
			norm += " "
			map.push(i)
			lastWasSpace = true
			continue
		}
		norm += c
		map.push(i)
		lastWasSpace = false
	}
	const at = norm.toLowerCase().indexOf(needle.toLowerCase())
	if (at < 0) return -1
	// 映射回原文：命中起点对应 norm[at] 的原文下标
	return map[at] ?? -1
}

/**
 * 上下文锚点：段落被局部改过时，从段落里挑**几段可能还活着**的窗口去试。
 * 顺序 = 以原词为中心 → 段首 → 段尾 → 按 20 字步长滑动。
 * 说明：只要有一处窗口未被改动就能落点；整段被重写则返回 null（此时确实无从定位）。
 */
function locateByContext(content: string, context: string | undefined, terms: readonly string[]): RelocateResult | null {
	if (!context) return null
	const ctx = context.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim()
	if (ctx.length < 8) return null // 太短的锚点会到处命中，不敢用
	const anchors: string[] = []
	for (const term of terms) {
		const at = ctx.toLowerCase().indexOf(term.toLowerCase())
		if (at < 0) continue
		// 以原词为中心（未改动时的最优锚点）
		const start = Math.max(0, at - Math.floor((CTX_CHARS - term.length) / 2))
		anchors.push(ctx.slice(start, start + CTX_CHARS))
		// 原词**周边**的两段：用户往往只改动了命中那一小段，前后文还在
		anchors.push(ctx.slice(Math.max(0, at - CTX_CHARS), at))
		anchors.push(ctx.slice(at + term.length, at + term.length + CTX_CHARS))
		break
	}
	anchors.push(ctx.slice(0, CTX_CHARS), ctx.slice(-CTX_CHARS))
	for (let start = 20; start + 8 <= ctx.length; start += 20) anchors.push(ctx.slice(start, start + CTX_CHARS))
	for (const raw of anchors) {
		const needle = raw.trim()
		if (needle.length < 8) continue
		const at = findNormalized(content, needle)
		if (at >= 0) return { at, ...offsetToPos(content, at), strategy: "context" }
	}
	return null
}

/** 在最新文本里重定位（三段兜底，见文件头） */
export function relocateInContent(content: string, input: RelocateInput): RelocateResult | null {
	if (!content) return null
	const byTerm = locateByTerm(content, input.terms, input.oldOffset)
	if (byTerm) return byTerm
	return locateByContext(content, input.context, input.terms)
}

/**
 * 标题模式的行号重定位：`metadataCache` 的行号通常最新，但标题被**改名/删除**后
 * 旧行号可能指向别的内容。这里先在期望行核对，再全文按标题文本找同一行。
 * 返回 `null` = 这个标题已经不存在了（调用方只打开并提示）。
 */
export function findHeadingLine(content: string, headingText: string, expectedLine: number): number | null {
	const want = headingText.replace(/^#{1,6}\s*/, "").trim()
	if (!want) return null
	const lines = content.split(/\r?\n/)
	const matches = (line: string | undefined): boolean => {
		if (!line) return false
		const body = line.replace(/^#{1,6}\s*/, "").trim()
		return body === want || body.startsWith(want)
	}
	// 1) 期望行仍对 → 直接用（绝大多数情况零成本）
	if (Number.isFinite(expectedLine) && matches(lines[expectedLine])) return expectedLine
	// 2) 否则全文找同文本标题（优先靠近期望行的那一个）
	let best: number | null = null
	let bestDist = Number.POSITIVE_INFINITY
	for (let i = 0; i < lines.length; i++) {
		if (!/^\s{0,3}#{1,6}\s/.test(lines[i])) continue
		if (!matches(lines[i])) continue
		const d = Math.abs(i - (Number.isFinite(expectedLine) ? expectedLine : 0))
		if (d < bestDist) {
			bestDist = d
			best = i
		}
	}
	return best
}
