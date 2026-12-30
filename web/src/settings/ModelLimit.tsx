import clsx from 'clsx';
import { INPUT_CLASS } from '../ui/Dialog.tsx';
import { limitError, limitLabels, type LimitKey } from './modelCatalog.ts';

/** 上下文长度的快捷值，按十进制，和供应商标的一致。 */
const CONTEXT_PRESETS: readonly [string, number][] = [['128k', 128_000], ['256k', 256_000], ['512k', 512_000], ['1M', 1_000_000]];
const OUTPUT_PRESETS: readonly [string, number][] = [['32k', 32_768], ['64k', 65_536]];

/** 数字字段旁边的快捷填入按钮。 */
function Presets({ value, presets, onPick }: { value: string; presets: readonly [string, number][]; onPick: (size: number) => void }) {
	return (
		<>
			{presets.map(([label, size]) => (
				<button
					key={label}
					type="button"
					title={`填入 ${size}`}
					onClick={() => onPick(size)}
					className={clsx(
						'h-6 rounded-full border px-2 text-xs',
						value.trim() === String(size) ? 'border-accent bg-accent-soft text-accent' : 'border-line text-fg-2 hover:border-line-strong hover:text-fg',
					)}
				>
					{label}
				</button>
			))}
		</>
	);
}

export function ModelLimit({ field, value, onChange }: {
	field: LimitKey; value: string; onChange: (text: string) => void;
}) {
	const error = limitError(field, value);
	return (
		<div className="min-w-0 space-y-1.5">
			<div className="text-xs font-medium text-fg-2">{limitLabels[field]}</div>
			<input aria-label={limitLabels[field]} aria-invalid={!!error} inputMode="numeric" className={`${INPUT_CLASS} tabular-nums aria-invalid:border-danger`}
				value={value} onChange={event => onChange(event.target.value)} placeholder={field === 'contextWindow' ? '留空按 128k 计算' : '留空使用模型默认值'} />
			<div className="flex flex-wrap gap-1">
				<Presets value={value} presets={field === 'contextWindow' ? CONTEXT_PRESETS : OUTPUT_PRESETS} onPick={size => onChange(String(size))} />
			</div>
			{error && <div className="text-xs text-danger">{error}</div>}
		</div>
	);
}
