import { setIcon } from "obsidian";

/**
 * emoji → Obsidian Lucide 图标名（2026-12-01）
 * 用途：UI 图标位的 emoji 统一换成线性 SVG，双端（iOS/Android/Windows）像素级一致。
 * 文案里的 emoji 不走这里（那是排版符号，不属于图标位）。
 * 与高亮块 `components/Icons.tsx` 的 EMOJI_TO_ICON 同源，跨仓库各自维护（仓库边界约束）。
 */
export const EMOJI_TO_LUCIDE: Record<string, string> = {
  '🌱': 'sprout', '📖': 'book-open', '🧹': 'sparkles', '🎯': 'target',
  '🏆': 'trophy', '⭐': 'star', '★': 'star', '✅': 'check-circle-2',
  '❌': 'x-circle', '⚠️': 'alert-triangle', '⚠': 'alert-triangle', '✕': 'x',
  '✖': 'x', '✎': 'pencil', '🔖': 'bookmark', '📌': 'pin', '📚': 'book-open',
  '📋': 'clipboard-list', '📊': 'bar-chart-3', '📈': 'trending-up', '🔍': 'search',
  '🔄': 'refresh-cw', '🔧': 'wrench', '🗑️': 'trash-2', '🗑': 'trash-2',
  '💡': 'lightbulb', '📝': 'file-pen', '📄': 'file-text', '📁': 'folder',
  '📦': 'package', '🔗': 'link', '⏳': 'hourglass', '⏰': 'clock',
  '🕐': 'clock', '🧭': 'compass', '🔥': 'flame', '💬': 'message-circle',
  '🎉': 'party-popper', '✨': 'sparkles', '🚀': 'rocket', '🌊': 'waves',
  '🌤️': 'cloud-sun', '💖': 'heart', '🏡': 'house', '🛒': 'shopping-cart',
  '🧊': 'snowflake', '🍂': 'leaf', '🍎': 'apple', '🍋': 'lemon',
  '⚙️': 'settings', '⚙': 'settings', '⬇️': 'download', '🔦': 'search',
  '🧬': 'dna', '⛏️': 'pickaxe', '💎': 'gem', '✂️': 'scissors', '✏️': 'pencil',
  '🏷️': 'tag', '🏷': 'tag', '📅': 'calendar-days', '🗓': 'calendar-days',
  '🎨': 'palette', '🛡️': 'shield', '📤': 'upload', '📥': 'inbox',
  '🔒': 'lock', '🔓': 'unlock', '🧠': 'brain', '🩺': 'stethoscope',
};

/** emoji → Lucide 名；已是 Lucide 名（含 - / 字母）或非 emoji 原样返回 */
export function lucideFor(icon: string | undefined | null): string | undefined {
  if (!icon) return undefined;
  return EMOJI_TO_LUCIDE[icon] ?? icon;
}

/**
 * 把图标位渲染成 Obsidian 线性图标（双端一致）。
 * 有映射 → setIcon(Lucide 名)；无映射 → 退回原 emoji 文本（不丢内容）。
 * 用法替代 `createSpan({ cls, text: item.icon })`：
 *   const el = row.createSpan({ cls }); setEmojiIcon(el, item.icon);
 */
export function setEmojiIcon(el: HTMLElement, icon: string | undefined | null): void {
  if (!icon) return;
  const lucide = EMOJI_TO_LUCIDE[icon];
  if (lucide) {
    setIcon(el, lucide);
    return;
  }
  // 261202 V-05：save / snowflake / download 这类已经是 Lucide 名，之前被当文字写进
  // span，窄栏里逐字折行。先试 setIcon；Obsidian 不认的名字再退回文字。
  if (/^[a-z0-9-]+$/.test(icon)) {
    setIcon(el, icon);
    if (el.querySelector("svg")) return;
  }
  el.textContent = icon;
}
