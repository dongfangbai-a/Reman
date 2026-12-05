// 出网检查：在任务容器里跑，确认「只放行模型网关」有没有真的生效。
// 由 reman_agent.py 上传到 /opt/reman/netcheck.mjs，setup 阶段用容器里的 node 执行一次，结果写进 agent.log。
const targets = [
	['外部网站', 'https://example.com'],
	['模型网关', process.env.REMAN_EVAL_BASE_URL || 'http://host.docker.internal:3425/v1/models'],
];
for (const [name, url] of targets) {
	try {
		const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
		console.log(`${name} 通了（HTTP ${response.status}）`);
	} catch (error) {
		const reason = error && error.name === 'TimeoutError' ? '超时' : String(error && error.message ? error.message : error);
		console.log(`${name} 不通：${reason.slice(0, 120)}`);
	}
}
