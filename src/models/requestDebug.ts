import { join } from 'node:path';
import { invalid, RuntimeError } from '../common/errors.ts';
import type { EventHub } from '../common/events.ts';
import type { IRequestDebugState, RequestDebugMode } from '../common/modelRequestDebug.ts';
import type { RuntimeLog } from '../common/runtimeLog.ts';
import type { IModelUsage } from './client.ts';
import type { TransportDiagnostics } from './failures.ts';
import type { ICacheDiagnostic } from './promptCache.ts';
import { archiveAttempt, REQUEST_ARCHIVE_FORMAT, REQUEST_ARCHIVE_LIMIT } from './requestArchive.ts';
import { redactText, requestFiles } from './requestManifest.ts';

interface IAttempt {
	memberId: string;
	runId: number;
	requestId: number;
	kind: 'response' | 'optimization';
	attempt: number;
	provider: string;
	model: string;
	startedAt: number;
	comparisonRequestId?: number;
}
interface IResult {
	status: 'completed' | 'stopped' | 'failed';
	endedAt: number;
	usage?: IModelUsage;
	cacheDiagnostic?: ICacheDiagnostic;
	httpStatus?: number;
	transport?: TransportDiagnostics;
	comparisonRejected?: boolean;
}
export type FinishCapture = (result: IResult) => void;

/** 每个运行时独立。发送时锁定模式，完成后只排队一次，不在 fetch 热路径上序列化或写盘。 */
export class ModelRequestDebug {
	private readonly dataDirectory?: string;
	private readonly events: EventHub;
	private readonly log?: RuntimeLog;
	private readonly accessToken: string;
	private readonly limit: number;
	private mode: RequestDebugMode = 'off';
	private revision = 0;
	private lastSaved?: IRequestDebugState['lastSaved'];
	private lastError?: string;
	private pendingBytes = 0;
	private pending = 0;
	private queue = Promise.resolve();

	constructor(dataDirectory: string | undefined, events: EventHub, log?: RuntimeLog, accessToken = '', limit = REQUEST_ARCHIVE_LIMIT) {
		this.dataDirectory = dataDirectory;
		this.events = events;
		this.log = log;
		this.accessToken = accessToken;
		this.limit = limit;
	}

	get enabled(): boolean { return this.mode !== 'off'; }

	get state(): IRequestDebugState {
		return {
			mode: this.mode, version: `${this.events.epoch}:${this.revision}`, limitBytes: this.limit,
			directory: this.dataDirectory ? join(this.dataDirectory, 'debug', 'model-requests') : null,
			...(this.lastSaved && { lastSaved: this.lastSaved }), ...(this.lastError && { lastError: this.lastError }),
		};
	}

	change(mode: string, version: string): IRequestDebugState {
		if (mode !== 'off' && mode !== 'summary' && mode !== 'full') throw invalid('mode 必须是 off、summary 或 full');
		if (version !== this.state.version) throw new RuntimeError('stale_mode', '请求记录设置已变化，请重新确认', 409);
		if (!this.dataDirectory && mode !== 'off') throw invalid('此运行时没有数据目录');
		if (this.mode !== mode) {
			this.mode = mode;
			this.revision++;
			this.events.emit({ type: 'modelRequestDebug.changed' });
		}
		return this.state;
	}

	capture(info: IAttempt, body: string, bytes: number, apiKey: string): FinishCapture | undefined {
		const mode = this.mode;
		const data = this.dataDirectory;
		if (mode === 'off' || !data) return;
		// 连同还在等待回复的正文一起限流，防止并发大图和慢盘无限占用内存。
		if (this.pending >= 16 || bytes > 32 * 1024 * 1024 || this.pendingBytes + bytes > 64 * 1024 * 1024) {
			this.skipped(info, '请求过大或记录队列已满');
			return;
		}
		this.pending++;
		this.pendingBytes += bytes;
		const secrets = [apiKey, this.accessToken];
		return result => {
			this.queue = this.queue.then(async () => {
				const files = requestFiles(body, mode === 'full', secrets);
				const { memberId, runId, requestId, attempt, kind, provider, model, startedAt } = info;
				const metadata = {
					format: REQUEST_ARCHIVE_FORMAT, mode, memberId, runId, requestId, attempt, kind,
					provider: redactText(provider, secrets), model: redactText(model, secrets), startedAt, bodyBytes: bytes,
					comparisonRequestId: info.comparisonRequestId, ...result,
				};
				files['metadata.json'] = JSON.stringify(metadata, null, '  ') + '\n';
				await archiveAttempt(data, info, files, this.limit);
				this.lastSaved = { requestId, attempt, kind };
				this.lastError = undefined;
				this.events.emit({ type: 'modelRequestDebug.changed' });
			}).catch(() => this.skipped(info, '无法写入调试目录，请检查空间、权限和目录结构')).finally(() => {
				this.pending--;
				this.pendingBytes -= bytes;
			});
		};
	}

	private skipped({ requestId, attempt }: IAttempt, reason: string): void {
		this.log?.write('model.request_debug.skipped', { requestId, attempt });
		this.lastError = `请求 ${requestId}（第 ${attempt} 次）未保存：${reason}`;
		this.events.emit({ type: 'modelRequestDebug.changed' });
	}

	flush(): Promise<void> { return this.queue; }
}
