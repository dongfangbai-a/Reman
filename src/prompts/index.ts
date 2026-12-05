/**
 * 按当前语言取文案。调用点统一写 promptText()，不要在别处直接 import zh 或 en：
 * 语言只在启动时（和测试里）设一次，见 language.ts。
 */
import { en } from './en.ts';
import { promptLanguage, type IPromptText } from './language.ts';
import { zh } from './zh.ts';



export function promptText(): IPromptText {
	return promptLanguage() === 'en' ? en : zh;
}

export { promptLanguage, readPromptLanguage, setPromptLanguage, msg, PROMPT_LANGUAGES, DEFAULT_PROMPT_LANGUAGE } from './language.ts';
export type { IPromptText, PromptLanguage } from './language.ts';
export { zh, en };
