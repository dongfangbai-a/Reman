/** PDF 工具共用的标准输入和输出。 */
export interface IInput<A> {
	readonly arguments: A;
	readonly config: Record<string, unknown>;
	readonly workingDirectory: string;
	readonly toolDirectory: string;
	readonly temporaryDirectory: string | null;
	readonly persistentDirectory: string;
}

export async function readInput<A>(): Promise<IInput<A>> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
	return JSON.parse(Buffer.concat(chunks).toString('utf8')) as IInput<A>;
}

export function reply(text: string, structuredContent: unknown, images: readonly string[] = []): void {
	process.stdout.write(JSON.stringify({
		content: [{ type: 'text', text }, ...images.map(data => ({ type: 'image', data, mimeType: 'image/png' }))],
		structuredContent,
	}));
}

export function fail(message: string): void {
	process.stdout.write(JSON.stringify({ content: [{ type: 'text', text: message }], isError: true }));
}
