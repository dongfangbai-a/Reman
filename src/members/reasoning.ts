/**
 * 思考强度的取值：成员对话和专用压缩模型共用 5 档。单独放一个文件：网页端也要用这里的取值，
 * 这个文件不能带 Node 的模块（definition.ts 会带出 node:path、node:fs）。
 */
export const REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** 成员对话的思考强度除了 5 档还可以写 none：显式不发 reasoning 参数，不跟随 models.json 的默认思考强度。压缩模型没有这一档。 */
export const REASONING_OFF = 'none';

/** member.json 的 reasoning 可取值：5 档加 none。 */
export const MEMBER_REASONING_VALUES = [...REASONING_LEVELS, REASONING_OFF] as const;
