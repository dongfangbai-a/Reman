import { readFileSync, writeFileSync } from 'node:fs';

/**
 * 自动选端口（--port 0）时，优先沿用上次实际监听的端口。网页端的本地存储（主题、通知开关、草稿等）是按源
 * 分开存的，源里含端口：端口每次都不同，重开桌面端就全回到默认。所以把用过的端口记下来，下次先试它，
 * 被别的程序占了（EADDRINUSE）再退回让系统挑，挑到的再记下来。
 */
export async function listenOnRuntimePort(
	server: { listen(port?: number): Promise<number> },
	requested: number,
	savedPortFile: string,
): Promise<number> {
	if (requested !== 0) return server.listen(requested);
	const saved = readSavedPort(savedPortFile);
	if (saved !== undefined) {
		try {
			return await server.listen(saved);
		} catch (error) {
			if ((error as { code?: string }).code !== 'EADDRINUSE') throw error;
		}
	}
	return server.listen(0);
}

/** 读上次记下的端口；文件不在或内容不是端口时当作没有。 */
export function readSavedPort(path: string): number | undefined {
	try {
		const text = readFileSync(path, 'utf8').trim();
		const port = Number(text);
		return /^\d+$/.test(text) && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`无法读取上次监听端口：${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	}
}

/** 记下这次用的端口；写不进去只记日志，不影响启动。 */
export function writeSavedPort(path: string, port: number): void {
	try {
		writeFileSync(path, `${port}\n`);
	} catch (error) {
		console.error(`无法保存上次监听端口：${error instanceof Error ? error.message : String(error)}`);
	}
}
