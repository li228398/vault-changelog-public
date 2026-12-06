/**
 * S7 · 无编号系统项巡检（2026-10-30）：S4 统一截断 / S6 间距令牌 / S8 纯图标 tooltip
 *
 * 这三条不是「某处界面不好看」，而是**会反复回退的系统约定**，所以做成扫描式护栏：
 *
 *  ① S4 截断：`text-overflow: ellipsis` 必须同时有 `overflow:hidden` + `white-space:nowrap`；
 *     `-webkit-line-clamp` 必须同时有 `display:-webkit-box` + `overflow:hidden`。
 *     少了任何一条，截断就**静默失效**（本次体检真查出 `.vc-dup-pop-text` 少了
 *     `nowrap` → 文本先换行再被裁，看着像「断在半行」）。
 *     ⚠️ 展开态（`.is-expanded` / `.vc-expanded`）是**主动取消**截断，豁免。
 *
 *  ② S8 纯图标：只有图标、没有文字的按钮必须带 `aria-label` 或 `title`。
 *     手机上没有 hover，一个无任何文字的 ↻ / ⋯ 用户无从判断它干什么。
 *     本次体检 17 个高危图标里真缺口 2 个（两个刷新按钮），已补。
 *
 *  ③ S6 间距令牌：**不在这里重复** —— 已有 `styles-tokens.test.ts` 长期守住
 *     （单值间距必须走 `--vc-space-*`），再写一份就是漂移源。
 */
import * as fs from "fs";
import * as path from "path";

const SRC_ROOT = path.join(__dirname, "..");
const CSS = fs.readFileSync(path.join(SRC_ROOT, "styles.css"), "utf8");

/** 切出所有普通规则（跳过 @media / @keyframes 这类 at 规则）。 */
function cssRules(): Array<{ sel: string; body: string }> {
	const out: Array<{ sel: string; body: string }> = [];
	const re = /([^{}]+)\{([^}]+)\}/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(CSS))) {
		const sel = m[1].trim().replace(/\s+/g, " ");
		if (!sel || sel.startsWith("@") || sel.startsWith("from")) continue;
		out.push({ sel, body: m[2] });
	}
	return out;
}

/** 展开态是主动取消截断，不参与「写法完整性」检查。 */
const isExpanded = (sel: string): boolean => /is-expanded|vc-expanded/.test(sel);

describe("S4 统一截断：写法必须成套（否则静默失效）", () => {
	const rules = cssRules();

	it("ellipsis 一定配 overflow:hidden + white-space:nowrap", () => {
		const bad = rules
			.filter((r) => /text-overflow:\s*ellipsis/.test(r.body) && !isExpanded(r.sel))
			.filter((r) => !/overflow:\s*hidden/.test(r.body) || !/white-space:\s*nowrap/.test(r.body))
			.map((r) => r.sel);
		expect(bad).toEqual([]);
	});

	it("line-clamp 一定配 display:-webkit-box + overflow:hidden", () => {
		const bad = rules
			.filter((r) => /-webkit-line-clamp/.test(r.body) && !isExpanded(r.sel))
			.filter((r) => !/display:\s*-webkit-box/.test(r.body) || !/overflow:\s*hidden/.test(r.body))
			.map((r) => r.sel);
		expect(bad).toEqual([]);
	});

	it("体检结论留档：仓库里的截断规则数量级（防止「改着改着变少」）", () => {
		const clamp = rules.filter((r) => /-webkit-line-clamp/.test(r.body)).length;
		const ell = rules.filter((r) => /text-overflow:\s*ellipsis/.test(r.body)).length;
		expect(clamp).toBeGreaterThanOrEqual(10);
		expect(ell).toBeGreaterThanOrEqual(100);
	});
});

/* ── S8 纯图标 tooltip ── */
const PURE_ICONS = [
	"arrow-up-right", "arrow-up-left", "more-horizontal", "more-vertical",
	"plus", "trash", "trash-2", "eye-off", "eye", "clipboard", "pencil",
	"x", "refresh-cw", "settings", "info", "help-circle", "copy", "link",
	"pin", "pin-off", "filter", "undo-2", "redo-2",
];

/** 装饰性图标（旁边有输入框/标题，本身不承担动作）或有文字标签的按钮。 */
const ALLOW = [
	{ why: "搜索框内的放大镜是装饰，焦点在旁边的输入框上", varName: "searchIcon" },
	{ why: "「复制日志」按钮有文字标签，不是纯图标", varName: "copyBtn" },
	{ why: "大纲空态「收这天创建的」是带文字标签的按钮，plus 只是装饰", varName: "capIco" },
];

function tsFiles(dir: string, acc: string[] = []): string[] {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) tsFiles(p, acc);
		else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) acc.push(p);
	}
	return acc;
}

describe("S8 纯图标按钮必须带 aria-label / title", () => {
	const missing: string[] = [];
	for (const f of tsFiles(SRC_ROOT)) {
		const s = fs.readFileSync(f, "utf8");
		const re = /setIcon\(\s*([A-Za-z_$][\w$]*)\s*,\s*"([^"]+)"\s*\)/g;
		let m: RegExpExecArray | null;
		while ((m = re.exec(s))) {
			const el = m[1];
			if (!PURE_ICONS.includes(m[2])) continue;
			if (ALLOW.some((a) => a.varName === el)) continue;
			// 看 setIcon **前后**各 300 字符：很多地方把 aria-label 写在 setIcon 之前
			const around = s.slice(Math.max(0, m.index - 300), m.index + 300);
			const ok = new RegExp(`${el}\\.(setAttribute\\(\\s*"(aria-label|title)"|title\\s*=)`).test(around);
			if (!ok) {
				const line = s.slice(0, m.index).split("\n").length;
				missing.push(`${path.relative(SRC_ROOT, f)}:${line} ${el} ("${m[2]}")`);
			}
		}
	}

	it("高危图标里没有 tooltip 的：只有白名单里的那几个", () => {
		expect(missing).toEqual([]);
	});

	it("白名单条目要写清原因（防止随手豁免）", () => {
		for (const a of ALLOW) expect(a.why.length).toBeGreaterThan(8);
	});
});
