import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';
import { transportCode, type TransportDiagnostics } from './failures.ts';

/** 只沿 cause 取有限个系统错误码。既不解析异常文案，也不保留异常或 socket。 */
export function networkCode(error: unknown): string | undefined {
	try {
		for (let depth = 0; depth < 5 && error instanceof Error; depth++) {
			const code = (error as NodeJS.ErrnoException).code;
			if (transportCode(code)) return code;
			// Node 24 的 Undici 在 Connection: close 下调用 llhttp_finish；缺少 HTTP 结束块
			// 时可能只有解析器标记和空余量，没有 code。非空的解析错误不能当作 EOF。
			if (code === undefined && Reflect.get(error, Symbol.for('undici.error.UND_ERR_HTTP_PARSER')) === true
				&& Reflect.get(error, 'data') === '') return 'UNDICI_EOF';
			error = error.cause;
		}
	} catch { /* 第三方异常可能包含抛错的 getter。 */ }
	return undefined;
}

const active = new AsyncLocalStorage<TransportDiagnostics>();
const requests = new WeakMap<object, TransportDiagnostics>();
const sockets = new WeakMap<object, boolean>();
let installed = false;

// 进程只订阅一次。只有创建时关联当前 fetch，后续事件按请求对象查找；池连接的回调
// 可能还在另一尝试的异步上下文中。不同请求仅共享 socket 是否用过，不读地址和 HTTP 头。
function install(): void {
	if (installed) return;
	installed = true;
	for (const event of ['request:create', 'client:connected', 'client:sendHeaders', 'request:bodySent', 'request:error']) {
		subscribe(`undici:${event}`, message => {
			try {
				const { request, socket, error } = message as { request?: object; socket?: object; error?: unknown };
				if (event === 'client:connected') {
					if (socket) sockets.set(socket, false);
					return;
				}
				if (!request) return;
				if (event === 'request:create') {
					const trace = active.getStore();
					if (trace) {
						requests.set(request, trace);
						trace.connectionEstablished = false;
						trace.requestBodySent = false;
					}
					return;
				}
				const trace = requests.get(request);
				if (event === 'client:sendHeaders' && socket) {
					if (trace) {
						trace.connectionEstablished = true;
						trace.connectionReused = sockets.get(socket);
					}
					sockets.set(socket, true);
				} else if (trace && event === 'request:bodySent') trace.requestBodySent = true;
				else if (trace && event === 'request:error') trace.transportErrorCode ??= networkCode(error);
			} catch { /* 可选诊断不得打断当前或其他 HTTP 请求。 */ }
		});
	}
}

/** 以实际 fetch 到取得响应头的时间计时，HTTP 非 2xx 也算收到响应。 */
export async function observeFetch(trace: TransportDiagnostics, send: () => Promise<Response>): Promise<Response> {
	try { install(); } catch { /* 诊断通道不可用时仍正常发送。 */ }
	const start = performance.now();
	const response = await active.run(trace, send);
	trace.responseHeadersReceived = true;
	trace.firstResponseMs = Math.round(performance.now() - start);
	return response;
}
