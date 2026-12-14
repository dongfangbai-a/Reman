/**
 * 桌面壳里，带文件或链接的拖放要挡掉浏览器的默认动作。
 *
 * 建窗口时关掉了 Tauri 的拖放处理器（见 desktop/README.md「文件拖放」），WebView2 的外部拖放回到默认的允许：
 * 文件落在输入框以外的地方，浏览器会把文件打开；链接拖进来，窗口会跳到那个地址。
 * 真正加附件的是输入框区域自己的 useFileDrop，这里只在 window 上挡默认动作，不拦别的处理。
 *
 * 只看拖放数据的类型：拖拽途中 dataTransfer.files 是空的。页面内部的拖拽（成员分组、工作台标签）只带 text/plain，不受影响。
 */
export function blocksDefaultDrop(types: readonly string[]): boolean {
	return types.includes('Files') || types.includes('text/uri-list');
}

/**
 * 在 window 上挡住带文件或链接的 dragover 和 drop，返回拆掉监听的函数。
 * 用捕获阶段：即使以后有元素在冒泡阶段停掉传播，默认动作也挡得住。
 */
export function guardDesktopFileDrop(target: Window = window): () => void {
	const guard = (event: DragEvent) => {
		if (event.dataTransfer && blocksDefaultDrop(event.dataTransfer.types)) event.preventDefault();
	};
	target.addEventListener('dragover', guard, true);
	target.addEventListener('drop', guard, true);
	return () => {
		target.removeEventListener('dragover', guard, true);
		target.removeEventListener('drop', guard, true);
	};
}
