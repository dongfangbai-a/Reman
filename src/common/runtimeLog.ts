import { mkdirSync, statSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import winston from 'winston';
import { safeIdentifier, TRANSPORT_FLAGS } from '../models/failures.ts';

const MODEL_IDS = ['memberId', 'runId', 'requestId', 'attempt'] as const;
const TRANSPORT = [...TRANSPORT_FLAGS, 'transportErrorCode', 'firstResponseMs'] as const;
const MODEL_FAILURE = [...MODEL_IDS, ...TRANSPORT, 'category', 'code', 'status', 'upstreamStatus', 'decision', 'waitMs', 'elapsedMs'] as const;
const EVENTS = {
	'runtime.started': ['info', ['port']],
	'runtime.closed': ['info', []],
	'runtime.start_failed': ['error', []],
	'database.migration.started': ['info', ['from', 'to']],
	'database.migration.completed': ['info', ['from', 'to']],
	'database.migration.failed': ['error', ['from', 'to']],
	'database.recovered': ['info', ['runs', 'requests']],
	'database.run_write_failed': ['error', ['memberId', 'runId']],
	'model.request.retry': ['warn', MODEL_FAILURE],
	'model.request.failed': ['warn', MODEL_FAILURE],
	'model.request.stopped': ['info', MODEL_FAILURE],
	'model.diagnostics.write_failed': ['warn', ['requestId']],
	'model.request_debug.skipped': ['warn', ['requestId', 'attempt']],
	'model.response': ['info', [...MODEL_IDS, ...TRANSPORT, 'completed', 'doneItems', 'finalItems', 'messages', 'reasoning', 'calls', 'refusals', 'textLength', 'inputTokens', 'cachedTokens', 'outputTokens']],
	'files.operation.failed': ['warn', ['operationId']],
	'files.staging.cleanup_failed': ['warn', []],
	'terminal.start_failed': ['warn', ['terminalId', 'memberId']],
	'terminal.io_failed': ['warn', ['terminalId', 'memberId']],
	'sandbox.failed': ['warn', []],
} as const;

type LogEvent = keyof typeof EVENTS;
type LogFields<E extends LogEvent> = Partial<Record<(typeof EVENTS)[E][1][number], unknown>>;

/** 将 Winston File 的目标流和轮转错误交给运行时的故障处理。 */
class RuntimeFile extends winston.transports.File {
	private readonly streams = new Set<WriteStream>();
	private disabled = false;

	_createStream(source: object): WriteStream {
		const prototype = winston.transports.File.prototype as unknown as { _createStream(source: object): WriteStream };
		const stream = prototype._createStream.call(this, source);
		this.streams.add(stream);
		stream.once('close', () => this.streams.delete(stream));
		stream.on('error', () => this.emit('error', new Error('runtime log output failed')));
		if (this.disabled) stream.destroy();
		return stream;
	}

	override log(info: object, done: () => void): void {
		const file = this as unknown as { _dest?: WriteStream; _opening: boolean; _fileExist: boolean };
		// 延迟模式下下次写入不能再等已经发生的 close。
		if (file._dest?.closed && !file._opening) file._fileExist = false;
		const prototype = winston.transports.File.prototype as unknown as { log(info: object, done: () => void): void };
		prototype.log.call(this, info, done);
	}

	_incFile(done: () => void): void {
		const prototype = winston.transports.File.prototype as unknown as { _incFile(done: (error?: Error) => void): void };
		prototype._incFile.call(this, error => {
			if (error) this.emit('error', new Error('runtime log rotation failed'));
			else if (!this.disabled) done();
		});
	}

	override _final(done: () => void): void {
		const prototype = winston.transports.File.prototype as unknown as { _final(done: () => void): void };
		const file = this as unknown as { _dest?: WriteStream };
		if (file._dest?.destroyed) { done(); return; }
		prototype._final.call(this, done);
	}

	disable(): void {
		this.disabled = true;
		for (const stream of this.streams) stream.destroy();
	}

	async waitForClose(): Promise<void> {
		await Promise.all([...this.streams].map(stream => new Promise<void>(resolve => stream.once('close', resolve))));
	}
}

export class RuntimeLog {
	private logger: winston.Logger | undefined;
	private file: RuntimeFile | undefined;
	private warned = false;
	private pending = 0;
	private drained: (() => void) | undefined;

	constructor(dataDirectory: string, maxsize = 10 * 1024 * 1024) {
		try {
			const directory = join(dataDirectory, 'logs');
			mkdirSync(directory, { recursive: true });
			const filename = join(directory, 'runtime.log');
			const existing = statSync(filename, { throwIfNoEntry: false });
			if (existing && !existing.isFile()) throw new Error('runtime log is not a file');
			const file = new RuntimeFile({ filename, maxsize, maxFiles: 5, tailable: true,
				options: { flags: 'a', mode: 0o600 }, eol: '\n', lazy: true });
			file.on('error', () => this.disable());
			file.on('logged', () => { if (--this.pending === 0) this.drained?.(); });
			const logger = winston.createLogger({ level: 'info', format: winston.format.combine(winston.format.timestamp(), winston.format.json()), transports: [file] });
			logger.on('error', () => this.disable());
			this.logger = logger;
			this.file = file;
		} catch {
			this.disable();
		}
	}

	write<E extends LogEvent>(event: E, fields: LogFields<E> = {}): void {
		if (!this.logger) return;
		if (this.pending >= 256) { this.disable(); return; }
		try {
			const [level, allowed] = EVENTS[event];
			const safe: Record<string, string | number | boolean | null> = {};
			for (const key of allowed) {
				const value: unknown = (fields as Record<string, unknown>)[key];
				if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) safe[key] = value;
				if (typeof value === 'string') {
					const identifier = safeIdentifier(value);
					if (identifier) safe[key] = identifier;
				}
			}
			this.pending++;
			this.logger.log({ level, message: event, event, ...safe });
		} catch { this.disable(); }
	}

	async close(): Promise<void> {
		const logger = this.logger;
		const file = this.file;
		if (!logger || !file) return;
		this.logger = undefined;
		let timeout: NodeJS.Timeout | undefined;
		try {
			await Promise.race([
				this.flush(logger, file),
				new Promise<void>(resolve => { timeout = setTimeout(() => { this.disable(); resolve(); }, 1500); }),
			]);
		} finally {
			clearTimeout(timeout);
			file.disable();
			logger.close();
		}
	}

	private async flush(logger: winston.Logger, file: RuntimeFile): Promise<void> {
		if (this.pending) await new Promise<void>(resolve => { this.drained = resolve; });
		if (this.warned) return;
		await new Promise<void>(resolve => { logger.once('finish', resolve); file.once('error', resolve); logger.end(); });
		await file.waitForClose();
	}

	private disable(): void {
		const logger = this.logger;
		this.logger = undefined;
		logger?.close();
		this.file?.disable();
		this.drained?.();
		if (!this.warned) {
			this.warned = true;
			try { process.stderr.write('运行时日志不可写，已停用本实例的文件日志。\n'); } catch { /* stderr 关闭。 */ }
		}
	}
}
