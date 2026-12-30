// 可选代理由操作者自行提供。构建命令会打印，不能把带密钥的 URL 传给 Docker。
export function proxyArgs() {
	if (process.argv.slice(2).some(arg => arg !== '--force')) throw new Error('构建命令只支持 --force');
	const address = process.env.CONTAINER_PROXY;
	if (!address) return [];
	let url;
	try { url = new URL(address); } catch { throw new Error('CONTAINER_PROXY 格式无效'); }
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
		throw new Error('CONTAINER_PROXY 需要不含凭据的 HTTP(S) 代理地址');
	}
	return ['-e', `HTTP_PROXY=${url.origin}`, '-e', `HTTPS_PROXY=${url.origin}`, '-e', 'NO_PROXY=localhost,127.0.0.1'];
}
