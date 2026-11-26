// 统一移动端判定（替换散落的 window.innerWidth <= 500）。
// 主断点对齐 styles.css 的 @media (max-width:640px)，保证 JS 行为与水样式一致。

/** 移动端主断点（px）：≤ 640 视为移动端（窄屏 / 平板竖屏 / 手机）。 */
export const MOBILE_BREAKPOINT = 640;

/** 是否移动端（窄屏）。统一入口，避免各处 innerWidth 硬编码不一致。 */
export function isMobile(): boolean {
	return typeof window !== "undefined" && window.innerWidth <= MOBILE_BREAKPOINT;
}
