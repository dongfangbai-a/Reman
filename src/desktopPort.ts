import { existsSync, readFileSync, writeFileSync } from 'node:fs';

/**
 * 桌面壳的监听端口。桌面壳传 --port 0 让系统挑空闲端口，但网页端的本地存储（主题、通知开关、草稿等）是按源
 * 分开存的，源里含端口：端口每次都不同，重开桌面端就全回到默认。所以把用过的端口记下来，下次先试它，
 * 被别的程序占了（EADDRINUSE）再退回让系统挑，挑到的再记下来。
 */
export async function listenForDesktop(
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
	if (!existsSync(path)) return undefined;
	const port = Number(readFileSync(path, 'utf8').trim());
	return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : undefined;
}

/** 记下这次用的端口；写不进去只记日志，不影响启动。 */
export function writeSavedPort(path: string, port: number): void {
	try {
		writeFileSync(path, `${port}\n`);
	} catch (error) {
		console.error(`无法保存桌面端口：${error instanceof Error ? error.message : String(error)}`);
	}
}
