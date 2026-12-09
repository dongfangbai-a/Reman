import { invalid } from '../common/errors.ts';

export const DEFAULT_TRIAL_LIMIT = 20;
export const MAX_TRIAL_LIMIT = 100;

export interface ITrialRequest {
	readonly route: string | undefined;
	readonly code: string | undefined;
	readonly source: string | undefined;
	readonly limit: number;
}

/** 本机试运行接口的参数：route 和 code 只提供一个。 */
export function parseTrialRequest(body: Record<string, unknown>): ITrialRequest {
	const route = body['route'];
	const code = body['code'];
	const source = body['source'];
	const limit = body['limit'] ?? DEFAULT_TRIAL_LIMIT;
	if ((route === undefined) === (code === undefined)) throw invalid('route 和 code 须提供其中一个');
	if (route !== undefined && typeof route !== 'string') throw invalid('route 须为路由名');
	if (code !== undefined && (typeof code !== 'string' || !code.trim())) throw invalid('code 须为路由全文');
	if (source !== undefined && typeof source !== 'string') throw invalid('source 须为来源名');
	if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_TRIAL_LIMIT) {
		throw invalid(`limit 须为 1 到 ${MAX_TRIAL_LIMIT} 的整数`);
	}
	return {
		route: route as string | undefined,
		code: code as string | undefined,
		source: source as string | undefined,
		limit,
	};
}
