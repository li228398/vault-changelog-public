// 文档内点击标记（编辑模式 · CM6 Live Preview / 源码）：弹出动作条（复制 / 移除标记 / 引用）。
// 划线 <u> 与删除线 ~~ 通用（2026-10-06 起）；按钮文案按类型变（移除划线 / 移除删除线）。
//
// 用户 2026-10-06 反馈：「点击文档编辑器内的划线类似微信划线的交互 复制 移除划线 引用」，
// 且「目前点击似乎是变成源代码」。
//
// 后者的成因是旧实现：点一下 → 选中整段内文（dispatch selection），光标随之落进行内 HTML 的
// <u> 区间，Live Preview 立刻把 `<u>…</u>` 摊开成源码。现在改为在 **mousedown** 阶段
// preventDefault：光标不动 → 该行保持渲染，不再露源码；动作由浮层给出。
//
// 为什么必须拦 mousedown 而不是 click：光标落点在按下那一刻就定了，到 click 已经晚了。
// 代价（有意接受）：在划线内部按下不再能拖选 / 落光标 —— 划线通常很短，
// 想编辑就点在划线前后再走方向键，比"每次想读内容就被摊开源码"划算。
//
// 阅读模式（preview）的 <u> 是稳定真实 DOM，不走 CM6，由 main.ts 的 document click 监听处理。
import { EditorView } from "@codemirror/view";
import { Notice } from "obsidian";
import { escapeCursorFromMarkup, markupAt, nearestHeading } from "../core/underline";
import type VaultChangelog from "../main";

export function underlineClickExtension(plugin: VaultChangelog) {
	return EditorView.domEventHandlers({
		mousedown(event, view) {
			if (event.button !== 0) return false; // 只接左键，右键留给系统菜单
			const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
			if (pos == null) return false;
			const content = view.state.doc.toString();
			// 划线与删除线共用这套动作条（用户 2026-10-06 追加要求）；动作条按 kind 改按钮文案
			const item = markupAt(content, pos);
			if (!item) return false;

			// 关键一行：不让光标落进 <u> 标签区（否则 Live Preview 摊开源码）
			event.preventDefault();

			// 光标可能**早就**停在这段标记里（之前点进来读过）→ 源码一直露着，
			// 上面的 preventDefault 拦不住"已经在里面"。这里把它退到标记之外。
			const head = view.state.selection.main.head;
			const escaped = escapeCursorFromMarkup(head, item.from, item.to);
			if (escaped !== null) {
				// 退成折叠光标（不留跨标签的选区，否则随手一打字就把标签替换掉了）
				view.dispatch({ selection: { anchor: escaped, head: escaped } });
			}

			// 菜单弹出到"点移除"之间文档可能被改过 → 动手前先核对这段还是不是原来那段
			const raw = content.slice(item.from, item.to);
			plugin.openUnderlineMenu({
				x: event.clientX,
				y: event.clientY,
				item,
				heading: nearestHeading(content, item.line),
				extra: [
					{
						label: "定位侧栏",
						title: "在侧栏「文档标记」里定位到这一处（面板没开会自动打开）",
						run: () =>
							plugin.scrollUnderlineInSidebar(item.line, item.text, true, item.kind),
					},
					{
						label: "编辑",
						title: "把光标放进这段标记里直接改（编辑时源码会展开，属正常）",
						// TAG_OPEN = "<u>".length：落在标签之后、正文之内
						run: () => {
							view.focus();
							view.dispatch({ selection: { anchor: item.from + 3 } });
						},
					},
				],
				remove: () => {
					const now = view.state.doc.sliceString(item.from, item.to);
					if (now !== raw) {
						new Notice("这处划线已经变了，请重新点一次");
						return;
					}
					// 走 CM6 事务（不是改文件）：可 Ctrl+Z 撤销，也不必整篇重写
					view.dispatch({
						changes: { from: item.from, to: item.to, insert: item.text },
					});
				},
			});
			return true;
		},
	});
}
