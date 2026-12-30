/** 仅供本机排查。切换不写入成员、模型配置或上下文。 */
export type RequestDebugMode = 'off' | 'summary' | 'full';

export interface IRequestDebugState {
	readonly mode: RequestDebugMode;
	readonly version: string;
	readonly directory: string | null;
	readonly limitBytes: number;
	readonly lastSaved?: { readonly requestId: number; readonly attempt: number; readonly kind: 'response' | 'optimization' };
	readonly lastError?: string;
}
