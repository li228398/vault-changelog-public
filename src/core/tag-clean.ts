// 异常标签清理：**只做判定 + 打分，不做任何改写**（改写交给 commands/bulk-props.ts 的引擎，
// 复用它已有的"预览 / 执行 / 撤销"能力，避免再实现一套写文件逻辑）。
//
// 典型场景：历史上因格式错误，把一整段话写成了标签（Obsidian 里空格会被转成 `-`），
// 这类标签又长又只出现一次，留在库里毫无意义。

/** 一个标签及其出现次数 */
export interface TagEntry {
	/** 含 # 的标签名（Obsidian 原生形态，如 "#专题/待整理"） */
	tag: string;
	count: number;
}

/** 判定为异常的标签 + 命中原因 */
export interface TagFlag {
	tag: string;
	count: number;
	/** 命中的可疑原因（中文，直接给用户看） */
	reasons: string[];
}

export interface FlagOptions {
	/** 标签名（去 # 后）长度超过此值即可疑 */
	minLen?: number;
	/** 只出现一次的也算可疑 */
	onlyOnce?: boolean;
}

/**
 * 标签里的"异常标点"：中文 / 英文句子标点。
 * 注意**不含** `/ - _`：它们是嵌套标签与规范化（空格→-）的合法字符，算进去会误伤正常标签。
 */
const ODD_PUNCT = /[，。、；：！？“”‘’（）《》,.;:!?()"'<>=+*&^%$@~`|\\{}\[\]]/;

/** 去掉开头的 #（可能多个），返回裸标签名。 */
export function stripHash(tag: string): string {
	return String(tag ?? "").replace(/^#+/, "");
}

/**
 * 判定哪些标签"可疑"。
 * 口径（都可关）：① 名字过长（默认 >20）② 含句子类标点 ③ 全库只出现 1 次。
 * 注：不自动删任何东西——只把可疑项挑出来给用户勾选。
 */
export function flagAnomalousTags(entries: TagEntry[], opts: FlagOptions = {}): TagFlag[] {
	const minLen = opts.minLen ?? 20;
	const onlyOnce = opts.onlyOnce ?? true;
	const out: TagFlag[] = [];
	for (const e of entries) {
		const bare = stripHash(e.tag);
		if (!bare) continue;
		const reasons: string[] = [];
		if (bare.length > minLen) reasons.push(`过长（${bare.length} 字）`);
		if (ODD_PUNCT.test(bare)) reasons.push("含标点");
		if (onlyOnce && e.count <= 1) reasons.push("只出现 1 次");
		if (reasons.length) out.push({ tag: e.tag, count: e.count, reasons });
	}
	// 越长越可疑：先按长度降序，再按出现次数升序，让用户最先看到最该删的
	return out.sort((a, b) => {
		const la = stripHash(a.tag).length;
		const lb = stripHash(b.tag).length;
		if (lb !== la) return lb - la;
		return a.count - b.count;
	});
}
