import { promptText } from '../../prompts/index.ts';
import { invalid } from '../../common/errors.ts';
import type { ExternalEvents, ITrialResult } from '../../external/external.ts';
import type { ITool } from '../tools.ts';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

/** 用事件日志里最近的外部事件试跑一条事件路由，不真的投递。 */
export function createTestEventRouteTool(external: ExternalEvents): ITool<ITrialResult[]> {
	return {
		name: 'test_event_route',
		label: '试运行事件路由',
		progressive: true,
		description: [
			'用事件日志中最近的外部事件试运行一条事件路由，返回每个事件将产生的投递，不实际投递。',
			'只使用该路由 sources 中所列来源的事件，按从新到旧排列。route 和 code 二者提供一个。',
		].join('\n'),
		defaultPolicy: 'allow',
		enabledByDefault: false,
		parameters: {
			type: 'object',
			properties: {
				route: { type: 'string', description: promptText().tools.testEventRoute.route },
				code: { type: 'string', description: promptText().tools.testEventRoute.code },
				source: { type: 'string', description: promptText().tools.testEventRoute.source },
				limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: promptText().tools.testEventRoute.limit(DEFAULT_LIMIT) },
			},
			additionalProperties: false,
		},
		returns: '{ time: string; source: string; content: string; deliveries: string[]; error: string | null; logs: string[] }[]',
		async execute(_context, args) {
			const { route, code, source } = args;
			const limit = args['limit'] ?? DEFAULT_LIMIT;
			if ((route === undefined) === (code === undefined)) throw invalid(promptText().tools.testEventRoute.errorOneOf);
			if (route !== undefined && typeof route !== 'string') throw invalid(promptText().tools.testEventRoute.errorRoute);
			if (code !== undefined && (typeof code !== 'string' || !code.trim())) throw invalid(promptText().tools.testEventRoute.errorCode);
			if (source !== undefined && typeof source !== 'string') throw invalid(promptText().tools.testEventRoute.errorSource);
			if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw invalid(promptText().tools.testEventRoute.errorLimit(MAX_LIMIT));
			return typeof route === 'string'
				? await external.trial(route, external.routes.read(route), source, limit)
				: await external.trial('route', code as string, source, limit);
		},
		format(results) {
			if (results.length === 0) return promptText().tools.testEventRoute.empty;
			return results.map(result => [
				`[${result.time}] ${result.source}：${result.content}`,
				...result.error !== null ? [promptText().tools.testEventRoute.errorLine(result.error)] : result.deliveries.length > 0 ? result.deliveries.map(delivery => `- ${delivery}`) : [promptText().tools.testEventRoute.noDeliveries],
				...result.logs.length > 0 ? [promptText().tools.testEventRoute.logsHead, ...result.logs] : [],
			].join('\n')).join('\n\n');
		},
	};
}
