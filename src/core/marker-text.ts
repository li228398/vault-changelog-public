// 时间旅行时间戳注释的纯文本工具：与 CodeMirror / Obsidian 无关，便于在单测中直接复用，
// 也便于「清除」入口只依赖文本操作、不拉起编辑器。

/** 内嵌时间戳注释：单独成行、不可见、不渲染（<!-- vc:YYYY-MM-DD -->）。
 *  允许行首行尾空白，便于识别/清除被手动缩进过的时间戳注释。 */
export const MARKER_RE = /^\s*<!--\s*vc:(\d{4}-\d{2}-\d{2})\s*-->\s*$/;

function splitLines(s: string): string[] {
	if (s === "") return [];
	return s.replace(/\r\n/g, "\n").split("\n");
}

/** 纯函数：剥离文本中的时间戳注释行（<!-- vc:日期 -->）。供「清除」入口复用，便于单测。 */
export function clearTimestampComments(content: string): string {
	return splitLines(content)
		.filter((l) => !MARKER_RE.test(l))
		.join("\n");
}
