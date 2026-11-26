// 异常属性（frontmatter 键）清理的**判定**：纯函数，不改写任何东西。
// 改写统一交给 commands/bulk-props.ts 的 applyBulk 引擎（已含快照与「撤销上次批量操作」）。
//
// 典型场景：不知为何库里莫名出现一堆看不懂、也没被任何地方使用的属性键
// （往往是别的插件 / 导入 / 误操作写进去的）。

/** 一个属性名及其出现次数（出现次数 = 有多少篇笔记的 frontmatter 里有它） */
export interface PropEntry {
	name: string;
	count: number;
}

/** 判定为异常的属性 + 命中原因 */
export interface PropFlag {
	name: string;
	count: number;
	reasons: string[];
}

export interface PropFlagOptions {
	/** 属性名长度超过此值即可疑 */
	minLen?: number;
	/** 出现次数 ≤ 此值即"很少使用"的可疑项（传 0 表示不做次数判定） */
	maxCount?: number;
}

/** 属性名里不该出现的字符：空白与中英文标点（属性名一般不含这些） */
const ODD = /[\s，。、；：！？“”‘’（）《》,.;:!?()"'<>=+*&^%$@~`|\\{}\[\]/]/;

/** 疑似机器自动生成：长十六进制 / base64 样 / 长串纯数字 */
const MACHINE = /^(?:[a-f0-9]{16,}|[A-Za-z0-9+/=]{24,}|\d{6,})$/;

/**
 * 判定哪些属性"可疑"。
 * 口径（都可关）：① 名字过长 ② 含标点或空格 ③ 疑似机器生成 ④ 出现次数 ≤ maxCount（很少被用）。
 * 注：只挑出来给用户勾选，不自动删任何东西。
 */
export function flagAnomalousProps(entries: PropEntry[], opts: PropFlagOptions = {}): PropFlag[] {
	const minLen = opts.minLen ?? 20;
	const maxCount = opts.maxCount ?? 1;
	const out: PropFlag[] = [];
	for (const e of entries) {
		const n = String(e.name ?? "").trim();
		if (!n) continue;
		const reasons: string[] = [];
		if (n.length > minLen) reasons.push(`过长（${n.length} 字）`);
		if (ODD.test(n)) reasons.push("含标点或空格");
		if (MACHINE.test(n)) reasons.push("疑似自动生成");
		if (maxCount > 0 && e.count <= maxCount) reasons.push(`只出现 ${e.count} 次`);
		if (reasons.length) out.push({ name: n, count: e.count, reasons });
	}
	// 越长越可疑：按长度降序，再按出现次数升序，最先看到最该删的
	return out.sort((a, b) => {
		if (b.name.length !== a.name.length) return b.name.length - a.name.length;
		return a.count - b.count;
	});
}
