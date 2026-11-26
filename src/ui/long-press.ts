/**
 * 长按触发（默认 500ms）。
 *
 * 用途：移动端**没有右键**，用长按代替（与 Obsidian 移动端「长按文件夹 = 重命名」同一套路）。
 * 用 pointer 事件，因此鼠标 / 触屏 / 触控笔都覆盖；手指抬起、移出元素、被系统接管（滚动）
 * 都会取消，不会误触发。
 */
export function longPress(el: HTMLElement, onLong: (ev: PointerEvent) => void, ms = 500): void {
	let timer: number | null = null;
	let down: PointerEvent | null = null;
	const cancel = () => {
		if (timer !== null) {
			window.clearTimeout(timer);
			timer = null;
		}
		down = null;
	};
	el.addEventListener("pointerdown", (e) => {
		cancel();
		down = e as PointerEvent;
		timer = window.setTimeout(() => {
			timer = null;
			const ev = down;
			down = null;
			if (ev) onLong(ev);
		}, ms);
	});
	for (const name of ["pointerup", "pointerleave", "pointercancel"]) {
		el.addEventListener(name, cancel);
	}
}
