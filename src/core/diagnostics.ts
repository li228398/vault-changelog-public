// 报障用「诊断包」（纯逻辑：不碰 Obsidian、不碰 DOM、不写盘）。
//
// 为什么要有：用户报问题时最常见的一句是"它就不动了"，而排查需要的是版本 / 平台 / 库规模 /
// 关键设置 / 最近错误 —— 这些以前要么靠追问，要么靠用户手动截图，一轮来回就是半天。
// 这里把它们拼成一段可复制的纯文本：**用户点一下、粘给我**。
//
// 两条硬约束（改动前请读）：
// 1. **不含正文**：只统计数量与体积，绝不把笔记内容写进去；
// 2. **设置必须脱敏**：key/token/secret/password 一类字段一律打码，超长值截断；
//    错误栈里的本地绝对路径也折成库内相对路径（含用户名的路径不该出现在公开贴里）。

import type { ErrorLogEntry } from "./log";

export interface DiagnosticsEnv {
	pluginId: string;
	pluginVersion: string;
	/** Obsidian 版本；取不到就写"未知"，不要编 */
	obsidianVersion: string;
	/** 形如 "windows / 桌面" */
	platform: string;
	isMobile: boolean;
	/** 库名（只有名字，不含绝对路径） */
	vaultName: string;
}

export interface DiagnosticsScale {
	markdownFiles: number;
	folders: number;
	/** 全部文件总字节（含附件） */
	totalBytes: number;
}

export interface DiagnosticsInput {
	env: DiagnosticsEnv;
	scale: DiagnosticsScale;
	settings: Record<string, unknown>;
	errors: ErrorLogEntry[];
	/** 生成时间（本地化文本） */
	now: string;
}

/** 打码字段：命中即整个值替换，不保留长度特征 */
const SECRET_KEY = /(key|token|secret|password|passwd|auth|cookie|credential)/i;
/** 单个设置值的展示上限：长路径/长 JSON 只会把诊断包糊满 */
const VALUE_MAX = 160;
/** 最多带多少条错误：再多也没人看，且会盖过环境信息 */
const ERROR_MAX = 30;
/** 单条错误详情保留多少行（栈一般前几行就够定位） */
const ERROR_DETAIL_LINES = 12;

/** 设置脱敏：值一律转字符串，命中敏感词的打码，超长截断。 */
export function redactSettings(settings: Record<string, unknown>): Array<[string, string]> {
	return Object.keys(settings ?? {})
		.sort()
		.map((k) => {
			const v = (settings as Record<string, unknown>)[k];
			if (SECRET_KEY.test(k)) return [k, "***"] as [string, string];
			let text: string;
			if (v === null || v === undefined) text = String(v);
			else if (typeof v === "object") {
				try {
					text = JSON.stringify(v);
				} catch {
					text = "[无法序列化]";
				}
			} else text = String(v);
			if (text.length > VALUE_MAX) text = text.slice(0, VALUE_MAX) + "…";
			return [k, text] as [string, string];
		});
}

/**
 * 绝对路径 → 库内相对路径。
 * 错误文案里可能带 `C:\Users\xxx\...\库名\笔记.md`（含用户名），这种不该出现在公开贴里。
 * 做法保守：只保留最后一个路径分隔符之后的部分，前面用 `…/` 代替。
 */
export function trimPathInText(text: string, vaultName: string): string {
	let out = text;
	if (vaultName) {
		// 库名及其之前的整段路径折掉
		const idx = out.indexOf(vaultName);
		if (idx > 0) out = "…/" + out.slice(idx);
	}
	// Windows 盘符路径（可能不含库名，如缓存目录）
	out = out.replace(/[A-Za-z]:\\[^\s"'<>|]+/g, (m) => "…/" + m.split(/[\\/]/).pop());
	return out;
}

function truncateDetail(detail: string | undefined, vaultName: string): string {
	if (!detail) return "";
	// 截图是 base64，绝不进诊断包
	const cleaned = detail.replace(/data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]+/g, "[截图已省略]");
	const lines = trimPathInText(cleaned, vaultName).split(/\r?\n/);
	const kept = lines.slice(0, ERROR_DETAIL_LINES);
	if (lines.length > ERROR_DETAIL_LINES) kept.push(`…（还有 ${lines.length - ERROR_DETAIL_LINES} 行）`);
	return kept.join("\n");
}

/** 字节 → 人能读的量级 */
export function humanBytes(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0 B";
	const units = ["B", "KB", "MB", "GB"];
	let v = n;
	let i = 0;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i++;
	}
	return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/**
 * 生成诊断包文本。
 * 结构固定（环境 / 规模 / 设置 / 最近错误 / 说明），方便一眼扫到想看的那段；
 * 顺序不用随调用方变，否则每次贴过来的东西长得都不一样。
 */
export function buildDiagnosticsReport(input: DiagnosticsInput): string {
	const { env, scale, settings, errors, now } = input;
	const lines: string[] = [];

	lines.push("# 更好的仓库 · 诊断包");
	lines.push("");
	lines.push(`生成时间：${now}`);
	lines.push("");

	lines.push("## 环境");
	lines.push(`- 插件：${env.pluginId} @ ${env.pluginVersion}`);
	lines.push(`- Obsidian：${env.obsidianVersion || "未知"}`);
	lines.push(`- 平台：${env.platform}${env.isMobile ? "（移动端）" : "（桌面端）"}`);
	lines.push(`- 库：${env.vaultName || "(未命名)"}`);
	lines.push("");

	lines.push("## 规模");
	lines.push(`- Markdown 文件：${scale.markdownFiles}`);
	lines.push(`- 文件夹：${scale.folders}`);
	lines.push(`- 库体积（含附件）：${humanBytes(scale.totalBytes)}`);
	lines.push("");

	lines.push(`## 设置（脱敏，共 ${Object.keys(settings ?? {}).length} 项）`);
	const rows = redactSettings(settings);
	if (rows.length === 0) lines.push("- （无）");
	else for (const [k, v] of rows) lines.push(`- \`${k}\` = ${v}`);
	lines.push("");

	lines.push(`## 最近错误（${Math.min(errors.length, ERROR_MAX)} / ${errors.length} 条，新→旧）`);
	const recent = [...errors].slice(-ERROR_MAX).reverse();
	if (recent.length === 0) lines.push("- （没有记录到错误）");
	for (const e of recent) {
		lines.push(`### [${e.timestamp}] ${e.level.toUpperCase()} ${e.message}`);
		const detail = truncateDetail(e.detail, env.vaultName);
		if (detail) {
			lines.push("```");
			lines.push(detail);
			lines.push("```");
		}
	}
	lines.push("");

	lines.push("## 说明");
	lines.push("- 本文件**不含笔记正文**，只有数量、设置与错误记录。");
	lines.push("- 设置里形如 key/token/secret/password 的字段已打码；路径已折成库内相对路径。");
	lines.push("- 贴到公开处（论坛/issue）前，建议再扫一眼「设置」段里有没有你不想公开的偏好。");
	lines.push("");

	return lines.join("\n");
}
