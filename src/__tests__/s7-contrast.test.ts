/**
 * S7 · BX-26 文字对比度护栏（2026-10-29）
 *
 * 为什么要它（用户原话：参与人数/被引用次数等统计数字看不清）：
 * 一个插件最容易被忽视的缺陷是「颜色好看但读不清」。本次实测发现
 * 把「图形色令牌」直接当文字色用时，亮色白底下的对比度全部低于正文门槛 4.5:1：
 *
 *   --vc-xdup 3.26 · --vc-moss 3.08 · --vc-sediment 2.55 · --vc-clay 4.15
 *
 * 修法是加 `-text` 版令牌（向 `--text-normal` 混合压暗），图形/边框继续用原色。
 * 这份测试就是盯住「混合比例」和「不许再直接拿图形色写字」这两件事。
 *
 * ⚠️ 局限（写在最前面）：`--text-*` / `--background-*` 来自 **Obsidian 标准主题**
 * （本文件里硬编码，取自本机 app.css 的 `--color-base-*`）。第三方主题换了这些值，
 * 对比度会变 —— 这里断言的是「标准主题下必须达标」，不是所有世界都达标。
 */
import * as fs from "fs";
import * as path from "path";

const CSS = fs.readFileSync(path.join(__dirname, "../styles.css"), "utf8");

/* ── WCAG 对比度 ── */
type RGB = [number, number, number];

function hex(h: string): RGB {
	const m = /^#([0-9a-f]{6})$/i.exec(h.trim())!;
	return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) as unknown as RGB;
}
function lin(c: number): number {
	const x = c / 255;
	return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}
function lum([r, g, b]: RGB): number {
	return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
function contrast(a: RGB, b: RGB): number {
	const [hi, lo] = lum(a) > lum(b) ? [lum(a), lum(b)] : [lum(b), lum(a)];
	return (hi + 0.05) / (lo + 0.05);
}
/** 模拟 `color-mix(in srgb, A pct%, B)`。 */
function mix(a: RGB, b: RGB, pct: number): RGB {
	const p = pct / 100;
	return [0, 1, 2].map((i) => a[i] * p + b[i] * (1 - p)) as unknown as RGB;
}

/* ── Obsidian 标准主题实际值（取自 app.css 的 --color-base-*） ── */
const THEME = {
	light: {
		textNormal: hex("#222222"),
		bgs: {
			primary: hex("#ffffff"),
			primaryAlt: hex("#fafafa"),
			secondary: hex("#f6f6f6"),
			secondaryAlt: hex("#e0e0e0"),
		},
	},
	dark: {
		textNormal: hex("#dadada"),
		bgs: {
			primary: hex("#1e1e1e"),
			primaryAlt: hex("#242424"),
			secondary: hex("#262626"),
			secondaryAlt: hex("#363636"),
		},
	},
} as const;

/** 本插件的图形色令牌原色（亮色默认 / 暗色覆盖）。 */
const GRAPHIC = {
	xdup: { light: hex("#6f93ab"), dark: hex("#9cc3dc") },
	moss: { light: hex("#6f9e74"), dark: hex("#6f9e74") },
	clay: { light: hex("#b06a5a"), dark: hex("#b06a5a") },
	sediment: { light: hex("#b8a060"), dark: hex("#b8a060") },
	// git 亮色版：图形里很好看，当文字色白底只有 3.39 / 4.08
	green: { light: hex("#2f9e63"), dark: hex("#2f9e63") },
	red: { light: hex("#d15656"), dark: hex("#d15656") },
} as const;

const TEXT_TOKENS = ["xdup", "moss", "clay", "sediment", "green", "red"] as const;

/**
 * 取某作用域里 `--vc-x-text` 的定义。
 * ⚠️ 必须遍历**所有**同名块，且选择器里允许换行：本仓库基色块写作
 *    `:root,\nbody {`（刻意加 body，见 styles.css 顶部注释），写死 `":root {"` 会匹配不到。
 */
function tokenVar(scopeRe: RegExp, name: string): string {
	const re = new RegExp(scopeRe.source, scopeRe.flags.includes("g") ? scopeRe.flags : scopeRe.flags + "g");
	const bodies: string[] = [];
	let m: RegExpExecArray | null;
	while ((m = re.exec(CSS))) bodies.push(CSS.slice(m.index, CSS.indexOf("}", m.index)));
	for (const body of bodies) {
		const hit = new RegExp(`--vc-${name}-text:\\s*([^;]+);`).exec(body);
		if (hit) return hit[1].trim();
	}
	return "";
}

/** 基色块（亮色默认） / 暗色覆盖块。 */
const SCOPE_LIGHT = /:root,\s*body\s*\{/;
const SCOPE_DARK = /\.theme-dark\s*\{/;

describe("BX-26 色令牌：图形色 / 文字色必须分开", () => {
	it("四个 -text 令牌都定义了（不再是原色直接上字）", () => {
		for (const n of TEXT_TOKENS) {
			expect(tokenVar(SCOPE_LIGHT, n)).toBeTruthy();
			expect(tokenVar(SCOPE_DARK, n)).toBeTruthy();
		}
	});

	it("CSS 里不再出现「拿图形色当文字色」的写法", () => {
		// 负向后视排除 border-color / background-color / text-decoration-color
		const bad = CSS.match(/(?<![\w-])color:\s*var\(--vc-(xdup|moss|clay|sediment)\)/g);
		expect(bad ?? []).toEqual([]);
	});
});

describe("BX-26 对比度实测：文字版令牌在标准主题下 ≥ 4.5:1", () => {
	const cases = [
		// ⚠️ 本仓库的基色块选择器是 `:root, body {`（刻意加 body，见 styles.css 顶部注释：
		// Obsidian 把主题变量定义在 body 上，只写 :root 会让整条自定义属性失效）
		["light", SCOPE_LIGHT] as const,
		["dark", SCOPE_DARK] as const,
	];

	for (const [themeName, scope] of cases) {
		const T = THEME[themeName];
		for (const name of TEXT_TOKENS) {
			it(`${themeName} / --vc-${name}-text`, () => {
				const raw = tokenVar(scope, name);
				const graphic = GRAPHIC[name][themeName];

				// 两种合法形态：`var(--vc-x)`（暗色下够用就直接指向原色）
				// 或 `color-mix(in srgb, var(--vc-x) N%, var(--text-normal))`
				const asVar = /^var\(--vc-(?:xdup|moss|clay|sediment|green|red)\)$/.exec(raw);
				const asMix = /^color-mix\(in srgb, var\(--vc-(?:xdup|moss|clay|sediment|green|red)\) (\d+)%, var\(--text-normal\)\)$/.exec(
					raw,
				);
				expect(asVar || asMix).toBeTruthy();

				const fg = asVar ? graphic : mix(graphic, T.textNormal, Number(asMix![1]));
				for (const [bgName, bg] of Object.entries(T.bgs)) {
					const c = contrast(fg, bg);
					expect({ name, themeName, bgName, ratio: Number(c.toFixed(2)) }).toMatchObject({
						ratio: expect.any(Number),
					});
					// 正文门槛 4.5:1
					expect(c).toBeGreaterThanOrEqual(4.5);
				}
			});
		}
	}

	it("反过来确认：图形色**原色**确实不够当文字色（不然这个令牌体系就是多余的）", () => {
		for (const [name, g] of Object.entries(GRAPHIC)) {
			const c = contrast(g.light, THEME.light.bgs.primary);
			expect(c).toBeLessThan(4.5);
		}
	});
});
