// styles.css 设计令牌与「统一观感」护栏（2026-10-04 L0 建令牌 / L1 收敛时建立）。
//
// 背景：L0 把 559 处 font-size / 288 处 border-radius / 269 处单值 gap 从写死值接成令牌引用
// （同值替换，零视觉回归）；L2 把 22 处写死的标记 rgba 接成「RGB 三元组令牌」；
// L1 把字号杂音（9 / 9.5 / 10.5 / 11.5 / 12.5 / 13.5 / 14 / 14.5 / 15.5）归档进 5 档令牌，
// 并统一了焦点环与空状态。
//
// 这种"批量收敛"最怕三件事，逐条钉住：
//   ① 令牌名拼错 → 整条声明静默失效；
//   ② 令牌值被手滑改掉 → 全站字号/圆角一起漂；
//   ③ 收敛过的杂音值 / 写死颜色回流 → 白收敛。
import * as fs from "fs";
import * as path from "path";

const CSS_PATH = path.join(__dirname, "../styles.css");
const css = fs.readFileSync(CSS_PATH, "utf8").replace(/\/\*[\s\S]*?\*\//g, " ");

/** 收集 `--vc-x: value` 定义（取首次定义的值）。 */
function definitions(): Map<string, string> {
	const out = new Map<string, string>();
	for (const m of css.matchAll(/(--vc-[a-z0-9-]+)\s*:\s*([^;}]+)/g)) {
		if (!out.has(m[1])) out.set(m[1], m[2].trim());
	}
	return out;
}

/** 收集 `var(--vc-x)` 引用；hasFallback = 该引用自带兜底（`var(--vc-x, …)`）。 */
function references(): { name: string; hasFallback: boolean }[] {
	const out: { name: string; hasFallback: boolean }[] = [];
	for (const m of css.matchAll(/var\((--vc-[a-z0-9-]+)\s*([^)]*)\)/g)) {
		out.push({ name: m[1], hasFallback: m[2].trimStart().startsWith(",") });
	}
	return out;
}

/** 简易规则切分（本项目无嵌套规则；@media 包裹层会被自然跳过，足以支撑下列断言）。 */
function rules(): { sel: string; body: string }[] {
	const out: { sel: string; body: string }[] = [];
	for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
		const sel = m[1].trim().replace(/\s+/g, " ");
		if (!sel || sel.startsWith("@")) continue;
		out.push({ sel, body: m[2] });
	}
	return out;
}

/** 统一空态组件（ui/empty-state.ts）的类：A 档空态**唯一路径**（视图/模态级整幅、仪表盘小卡片 compact 档）。 */
const EMPTY_COMPONENT = [
	".vc-empty-state",
	".vc-empty-state-compact",
	".vc-empty-state-icon",
	".vc-empty-state-text",
	".vc-empty-state-sub",
	".vc-empty-state-action",
];

/** L1-f-2 之前散用各视图的 A 档裸空态类：已全部迁到组件，**不允许回流**（L1-f-3 清掉规则后钉死）。 */
const EMPTY_LEGACY = [
	"vc-empty",
	"vc-ul-empty",
	"vc-dpr-empty",
	"vc-tc-empty",
	"vc-inbox-empty",
	"vc-log-empty",
	"vc-tree-empty",
	"vc-er-empty",
	"vc-today-empty",
];

/** 必须被统一焦点环覆盖的视图根类 / 模态外壳。 */
const FOCUS_ROOTS = [
	".vc-ul-root",
	".vc-dpr-root",
	".vc-inc-root",
	".vc-rc-root",
	".vc-staging-root",
	".vc-task-root",
	".vc-calendar-root",
	".vc-bookshelf-root",
	".vc-capture-view",
	".vc-reading-profile",
	".vc-search-view",
	".vc-shell",
	".vc-settings",
];

describe("styles.css：设计令牌护栏", () => {
	const defs = definitions();
	const refs = references();

	it("字号阶梯为 5 档且取值符合约定（改值会让全站字号一起漂）", () => {
		const expected: Record<string, string> = {
			"--vc-fs-2xs": "10px",
			"--vc-fs-xs": "11px",
			"--vc-fs-md": "12px",
			"--vc-fs-lg": "13px",
			"--vc-fs-xl": "15px",
		};
		for (const [name, value] of Object.entries(expected)) {
			expect(`${name}=${defs.get(name)}`).toBe(`${name}=${value}`);
		}
	});

	it("刻意不存在 --vc-fs-sm 档（11.5px 已并入 md，防回流）", () => {
		expect(defs.has("--vc-fs-sm")).toBe(false);
		expect(css.includes("var(--vc-fs-sm)")).toBe(false);
	});

	it("字号不得再出现收敛过的杂音值（L1 的完成定义）", () => {
		const NOISE = ["9px", "9.5px", "10.5px", "11.5px", "12.5px", "13.5px", "14px", "14.5px", "15.5px"];
		const found = new Set<string>();
		for (const r of rules()) {
			for (const m of r.body.matchAll(/font-size\s*:\s*([^;}]+)/g)) {
				const v = m[1].trim().replace(/\s*!important$/, "");
				if (NOISE.includes(v)) found.add(v);
			}
		}
		expect([...found]).toEqual([]);
	});

	it("圆角阶梯令牌存在且取值符合约定（L1-b 收敛后为 5 档）", () => {
		const expected: Record<string, string> = {
			"--vc-radius-xs": "4px",
			"--vc-radius-md": "6px",
			"--vc-radius": "8px",
			"--vc-radius-lg": "10px",
			"--vc-radius-pill": "999px",
		};
		for (const [name, value] of Object.entries(expected)) {
			expect(`${name}=${defs.get(name)}`).toBe(`${name}=${value}`);
		}
	});

	it("刻意不存在 --vc-radius-sm 档（5px 已并入 md，防回流）", () => {
		expect(defs.has("--vc-radius-sm")).toBe(false);
		expect(css.includes("var(--vc-radius-sm)")).toBe(false);
	});

	it("圆角不得再出现收敛过的散值（2px / 3px / 5px / 7px）", () => {
		// 先剥掉所有 var() 引用（含其内联兜底，如 `var(--radius-s, 3px)`）再按空白切词，
		// 这样只拦"我们自己写死的散值"，不误伤 Obsidian 原生令牌的兜底。
		const banned = ["2px", "3px", "5px", "7px"];
		const found: string[] = [];
		for (const r of rules()) {
			for (const m of r.body.matchAll(/border-radius\s*:\s*([^;}]+)/g)) {
				const stripped = m[1].replace(/var\([^)]*\)/g, " ");
				for (const tok of stripped.split(/\s+/)) {
					if (banned.includes(tok)) found.push(`${r.sel} → ${tok}`);
				}
			}
		}
		expect(found).toEqual([]);
	});

	it("间距阶梯为「数值名 + 语义别名」且取值钉死（L1-e 起阶梯覆盖真实取值）", () => {
		const expected: Record<string, string> = {
			"--vc-space-1": "1px",
			"--vc-space-2": "2px",
			"--vc-space-4": "4px",
			"--vc-space-6": "6px",
			"--vc-space-8": "8px",
			"--vc-space-10": "10px",
			"--vc-space-12": "12px",
			"--vc-space-14": "14px",
			"--vc-space-16": "16px",
			"--vc-space-20": "20px",
			"--vc-space-xs": "var(--vc-space-4)",
			"--vc-space-sm": "var(--vc-space-6)",
			"--vc-space-md": "var(--vc-space-10)",
			"--vc-space-lg": "var(--vc-space-14)",
		};
		for (const [name, value] of Object.entries(expected)) {
			expect(`${name}=${defs.get(name)}`).toBe(`${name}=${value}`);
		}
	});

	it("单值间距必须走令牌（多值简写按设计不动；奇数 gap 是噪声，已收敛）", () => {
		// 0 不需要令牌；40px / 30px 是各 1 处的显示级例外（明确登记，避免以后被当成漏网）
		const allow = new Set(["0", "40px", "30px"]);
		const bad: string[] = [];
		for (const r of rules()) {
			for (const prop of ["gap", "padding", "margin", "row-gap", "column-gap"]) {
				// 前置守卫：不能匹配 `--vc-gap:` 这类**自定义属性名**（它只是名字里带 gap），
				// 也不能匹配 `row-gap` / `column-gap` 的后半截。
				for (const m of r.body.matchAll(new RegExp(`(?:^|[\\s;{])${prop}\\s*:\\s*([^;}]+)`, "g"))) {
					const v = m[1].replace(/\s*!important$/, "").trim();
					if (v.split(/\s+/).length !== 1) continue; // 多值简写：按设计不做机械下沉
					if (v.startsWith("var(") || allow.has(v)) continue;
					bad.push(`${prop}: ${v}（${r.sel}）`);
				}
			}
		}
		expect(bad).toEqual([]);
	});

	it("标记三色 / 重复片段四色令牌在 :root 与 .theme-dark 都有定义（暗色适配不被误删）", () => {
		const names = [
			"--vc-mark-add-rgb",
			"--vc-mark-del-rgb",
			"--vc-mark-dup-rgb",
			"--vc-frag-1-rgb",
			"--vc-frag-2-rgb",
			"--vc-frag-3-rgb",
			"--vc-frag-4-rgb",
		];
		const darkBlock = /\.theme-dark\s*\{([\s\S]*?)\}/.exec(css)?.[1] ?? "";
		for (const n of names) {
			expect(defs.has(n)).toBe(true);
			expect(darkBlock.includes(`${n}:`)).toBe(true);
		}
	});

	it("所有 var(--vc-*) 引用都能解析：要么有定义，要么自带兜底", () => {
		const unresolved = refs.filter((r) => !defs.has(r.name) && !r.hasFallback).map((r) => r.name);
		expect([...new Set(unresolved)]).toEqual([]);
	});

	it("L2 之后不应再有写死的标记色（防回退成硬编码）", () => {
		for (const triplet of ["46,\\s*160,\\s*67", "248,\\s*81,\\s*73", "224,\\s*168,\\s*0"]) {
			expect(new RegExp(`rgba\\(\\s*${triplet}\\s*,`).test(css)).toBe(false);
		}
	});

	it(":root（html）里不得引用 Obsidian 主题变量 —— 它们是 body 级的，在 :root 上看不到", () => {
		// 2026-10-16 视觉核验实测拦下的真问题：app.css 把 --interactive-accent 这类主题变量
		// 定义在 `body { … }`（第 2000 行起），而 `:root` = <html> **比 body 高一层** ——
		// 在 :root 里 var(--interactive-accent) 是「未定义」→ 整条自定义属性
		// invalid at computed-value time → 值算成空 → 引用它的规则**全站静默失效**。
		// 实测代价：--vc-amber 空 → 166 处琥珀强调色 + 8 处焦点环一起失效，且不报任何错。
		const bad: string[] = [];
		for (const m of css.matchAll(/:root\s*\{([^{}]*)\}/g)) {
			for (const v of m[1].matchAll(/var\((--(?!vc-)[a-z0-9-]+)/g)) bad.push(v[1]);
		}
		expect([...new Set(bad)]).toEqual([]);
	});

	it.each(["--vc-amber", "--vc-focus"])(
		"主题相关令牌 %s 必须声明在含 body 的选择器里（只写 :root 会算成空值）",
		(name) => {
			const onBody = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
				.filter((m) => /\bbody\b/.test(m[1]))
				.some((m) => m[2].includes(`${name}:`));
			expect(onBody).toBe(true);
		},
	);
});

describe("styles.css：L1 统一观感护栏", () => {
	const all = rules();

	it.each(EMPTY_COMPONENT)("统一空态组件 %s 在 CSS 侧有降级样式（R10 内联兜底之外还有类兜底）", (cls) => {
		expect(all.some((r) => r.sel.includes(cls))).toBe(true);
	});

	it("统一空态根：弹性列 + 居中（观感基线，改了会让所有空态偏位）", () => {
		const root = all.find((r) => r.sel === ".vc-empty-state");
		expect(root).toBeTruthy();
		expect(/display:\s*flex/.test(root!.body)).toBe(true);
		expect(/justify-content:\s*center/.test(root!.body)).toBe(true);
	});

	it.each(EMPTY_LEGACY)("已迁完的 A 档裸空态类 %s 不得回流（含 CSS 规则与源码裸类）", (cls) => {
		// 类名边界：.vc-empty 后面不能紧跟 - 或字母数字，否则会误伤组件类 .vc-empty-state*
		expect(new RegExp(`\\.${cls}(?![\\w-])`).test(css)).toBe(false);
	});

	it.each(FOCUS_ROOTS)("焦点环 %s 已纳入统一规则（--vc-focus）", (cls) => {
		const hit = all.some(
			(r) => r.sel.includes(":is(") && r.sel.includes(cls) && /outline:\s*2px solid var\(--vc-focus\)/.test(r.body),
		);
		expect(hit).toBe(true);
	});
});

/* ============================================================
   块操作（Notion 式块手柄）· B7（2026-10-16）
   这里的类名全部由 TS 侧生成（block-handle / block-menu / block-guide），
   CSS 缺一条不会报错、只会「看不见」—— 所以逐条钉住。
   ============================================================ */

/** 必须存在规则的组件类（JS 只给类名，样式在 css）。 */
const BLOCK_OPS_CLASSES = [
	".vc-bh-active",
	".vc-bh-handle",
	".vc-bh-gutter .vc-bh-band",
	".vc-bmenu",
	".vc-bmenu-mask",
	".vc-bmenu-title",
	".vc-bmenu-preview",
	".vc-bmenu-btn",
	".vc-bmenu-btn.is-on",
	".vc-bmenu.is-mobile",
	".vc-bmenu-done",
	".vc-bguide",
	".vc-bguide-ok",
];

describe("styles.css：块操作（B7）护栏", () => {
	const all = rules();

	it.each(BLOCK_OPS_CLASSES)("组件 %s 有样式（缺了就是「看不见」）", (sel) => {
		expect(all.some((r) => r.sel === sel)).toBe(true);
	});

	it("行首触摸带 28px 宽（报告 §6.3 的热区；窄了手指点不中）", () => {
		const r = all.find((x) => x.sel === ".vc-bh-gutter .vc-bh-band");
		expect(r).toBeTruthy();
		expect(/width:\s*28px/.test(r!.body)).toBe(true);
	});

	it("当前块那条触摸带 = 看得见的拖柄（触摸设备没有 hover，它是手机上唯一的可见入口）", () => {
		// 用户 2026-10-16：「移动端看不到块操作按钮 … 我希望优化可以借鉴电脑端能看到一个操作柄」
		const r = all.find((x) => x.sel === ".vc-bh-gutter .vc-bh-band-cur");
		expect(r).toBeTruthy();
		expect(/background:/.test(r!.body)).toBe(true); // 可见：有底色，不是透明热区
		const dot = all.find((x) => x.sel === ".vc-bh-gutter .vc-bh-band-cur::before");
		expect(dot).toBeTruthy();
		// 点阵与桌面手柄同一套语言（radial-gradient 画点，不用依赖字体的字符）
		expect(/radial-gradient/.test(dot!.body)).toBe(true);
	});

	it("移动端按钮 44px 高（iOS HIG；30px 在手机上点不准，而这颗按钮只有一次机会）", () => {
		const r = all.find((x) => x.sel === ".vc-bmenu.is-mobile .vc-bmenu-btn");
		expect(r).toBeTruthy();
		expect(/min-height:\s*44px/.test(r!.body)).toBe(true);
	});

	it("桌面手柄把行首文字推右 ≈18px（16 + 2；报告 §5 已认可的代价，改了会晃脑）", () => {
		const r = all.find((x) => x.sel === ".vc-bh-handle");
		expect(r).toBeTruthy();
		expect(/width:\s*16px/.test(r!.body)).toBe(true);
		expect(/margin-inline-end:\s*var\(--vc-space-2\)/.test(r!.body)).toBe(true);
	});

	it.each([
		".vc-bh-handle:focus-visible",
		".vc-bmenu-btn:focus-visible",
		".vc-bmenu-done:focus-visible",
	])("键盘可达：%s 用 --vc-focus 焦点环（§10#2 鼠标不是唯一入口）", (sel) => {
		const r = all.find((x) => x.sel === sel);
		expect(r).toBeTruthy();
		expect(/outline:\s*2px solid var\(--vc-focus\)/.test(r!.body)).toBe(true);
	});

	it("贴底条打开时给正文底部留白（不然最后几行永远被挡住——看得见才谈得上能操作）", () => {
		const r = all.find((x) => x.sel.includes("body.vc-bmenu-open") && x.sel.includes(".cm-scroller"));
		expect(r).toBeTruthy();
		expect(/padding-bottom:\s*min\(/.test(r!.body)).toBe(true);
	});

	it("开关态不只用颜色表达：is-on 带一个 ✓（暗色 / 色弱下都看得出「这是开着的」）", () => {
		const r = all.find((x) => x.sel === ".vc-bmenu-btn.is-on .vc-bmenu-btn-label::before");
		expect(r).toBeTruthy();
		expect(/content:\s*"✓"/.test(r!.body)).toBe(true);
	});

	it("指示器开关①·竖条：默认可叠加的一条独立规则（`body.vc-bh-bar`），不是「去掉底色」", () => {
		const r = all.find((x) => x.sel === "body.vc-bh-bar .vc-bh-active");
		expect(r).toBeTruthy();
		expect(/background-image:\s*linear-gradient/.test(r!.body)).toBe(true);
		// 这条**只加竖条**：不应该把底色也抹掉（两个开关是独立的，可叠加）
		expect(/background-color:\s*transparent/.test(r!.body)).toBe(false);
	});

	it("指示器开关②·底色：关掉时只减底色，不动竖条", () => {
		const r = all.find((x) => x.sel === "body.vc-bh-tint-off .vc-bh-active");
		expect(r).toBeTruthy();
		expect(/background-color:\s*transparent/.test(r!.body)).toBe(true);
		expect(/background-image:\s*none/.test(r!.body)).toBe(false);
	});

	it("默认态 = 表面色打底的主题色填充 + 2px 细左线（暗色主题必须看得见）", () => {
		const r = all.find((x) => x.sel === ".vc-bh-active");
		expect(r).toBeTruthy();
		// 2026-11-24：12% 透明叠在暗背景上几乎不可见 → 必须与 --background-primary 混合
		expect(/background-color:\s*color-mix\(in srgb, var\(--vc-amber\) 16%, var\(--background-primary\)\)/.test(r!.body)).toBe(true);
		expect(/box-shadow:\s*inset 2px 0 var\(--vc-amber\)/.test(r!.body)).toBe(true);
		expect(/background-image/.test(r!.body)).toBe(false); // 竖条开关才画背景渐变
	});

	it("左竖条不细于 3px（2026-10-16 出图实测 2px 在整屏里基本看不见）", () => {
		const r = all.find((x) => x.sel === "body.vc-bh-bar .vc-bh-active");
		const w = /(\d+)px/.exec(r!.body);
		expect(Number(w?.[1] ?? 0)).toBeGreaterThanOrEqual(3);
	});

	it("多选选中块：与「当前块」用不同色系区分，强度锁定为用户选的 22% + 3px", () => {
		const r = all.find((x) => x.sel === ".vc-bh-selected");
		expect(r).toBeTruthy();
		expect(/background-color:\s*color-mix/.test(r!.body)).toBe(true);
		// 当前块走 --vc-amber，选中块走 --vc-moss（本插件里 moss = 选中态惯例）——
		// 两者撞色的话"哪块正在被操作"就分不出来了
		expect(/--vc-moss/.test(r!.body)).toBe(true);
		expect(/--vc-amber/.test(r!.body)).toBe(false);
		// 22% + 3px 是用户 2026-10-16 看三档对比图选的（10% 太淡，被明确否掉）；调低就红
		expect(Number(/(\d+)%/.exec(r!.body)?.[1] ?? 0)).toBe(22);
		expect(Number(/inset (\d+)px/.exec(r!.body)?.[1] ?? 0)).toBe(3);
	});

	it("勾选框：是可点控件（cursor/hover/焦点环齐），且不靠绝对定位（不改 .cm-line 定位）", () => {
		const r = all.find((x) => x.sel === ".vc-bh-check");
		expect(r).toBeTruthy();
		expect(/cursor:\s*pointer/.test(r!.body)).toBe(true);
		const focus = all.find((x) => x.sel === ".vc-bh-check:focus-visible");
		expect(/outline/.test(focus?.body ?? "")).toBe(true);
		// 负外边距定位：借左侧留白、正文不位移。用 absolute 就得给 .cm-line 加 position: relative
		// （全局改动，可能牵连主题/别的插件），所以这里反向锁死"别改成 absolute"。
		expect(/position:\s*absolute/.test(r!.body)).toBe(false);
		expect(/margin:[^;]*-\d+px/.test(r!.body)).toBe(true);
		// 可点控件不能太小：触摸端 12px 以下几乎点不准
		expect(Number(/width:\s*(\d+)px/.exec(r!.body)?.[1] ?? 0)).toBeGreaterThanOrEqual(16);
	});
});
