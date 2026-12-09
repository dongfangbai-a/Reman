import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';

/** 1×1 的 png。 */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

test('generate_image 返回结构化图片描述，脚本能拿到 imageIndex 和来源', { timeout: 30_000 }, async t => {
	const definition = JSON.parse(readFileSync(join(process.cwd(), 'custom-tools', 'generate_image', 'tool.json'), 'utf8')) as { tools: { name: string; returns?: string }[] };
	assert.match(definition.tools.find(tool => tool.name === 'generate_image')?.returns ?? '', /InputImage/);
	const server = createServer((request, response) => {
		assert.equal(request.method, 'POST');
		assert.equal(request.url, '/v1/images/generations');
		let body = '';
		request.setEncoding('utf8');
		request.on('data', chunk => { body += chunk; });
		request.on('end', () => {
			const input = JSON.parse(body) as { model?: string; prompt?: string };
			assert.equal(input.model, 'gpt-image-2.6-flare');
			assert.equal(input.prompt, '一只猫');
			response.writeHead(200, { 'content-type': 'application/json' });
			response.end(JSON.stringify({
				created: 123,
				data: [{ b64_json: PNG, revised_prompt: '一只橘猫' }],
				output_format: 'png',
			}));
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => resolve());
	});
	t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
	const address = server.address();
	assert.ok(address && typeof address === 'object');
	const result = await runGenerate({
		arguments: { prompt: '一只猫' },
		config: { service: { baseUrl: `http://127.0.0.1:${address.port}`, apiKey: 'test' }, model: 'gpt-image-2.6-flare' },
	});
	assert.equal(result.code, 0, result.stderr);
	const output = JSON.parse(result.stdout) as {
		content: { type: string; text?: string; data?: string; mimeType?: string }[];
		structuredContent: { created: number; output_format: string; data: { image?: { imageIndex: number; source: string }; revised_prompt?: string }[] };
	};
	assert.equal(output.content[0]?.type, 'text');
	assert.equal(output.content[1]?.type, 'image');
	assert.equal(output.content[1]?.mimeType, 'image/png');
	assert.deepEqual(output.structuredContent.data[0]?.image, {
		imageIndex: 1,
		source: `图片生成供应商（127.0.0.1:${address.port}） 返回的第 1 张图片`,
	});
	assert.equal(output.structuredContent.data[0]?.revised_prompt, '一只橘猫');
	assert.equal(output.structuredContent.created, 123);
	const textData = JSON.parse(output.content[0]!.text!) as { data: { image: number }[] };
	assert.equal(textData.data[0]?.image, 1);
	assert.equal('b64_json' in (output.structuredContent.data[0] ?? {}), false);
});

function runGenerate(input: object): Promise<{ stdout: string; stderr: string; code: number | null }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(process.cwd(), 'custom-tools', 'generate_image', 'generate.ts')], {
			cwd: process.cwd(), env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }, windowsHide: true,
		});
		let stdout = '';
		let stderr = '';
		child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
		child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
		child.on('error', reject);
		child.on('close', code => resolve({ stdout, stderr, code }));
		child.stdin.end(JSON.stringify(input));
	});
}
