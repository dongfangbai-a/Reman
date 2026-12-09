import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { attachmentResourceUrl, type IDraftAttachment } from './attachments.ts';

/** 测试环境没有 localStorage 时退回一张内存表。 */
const memory = new Map<string, string>();
const memoryStorage = {
	getItem: (name: string) => memory.get(name) ?? null,
	setItem: (name: string, value: string) => void memory.set(name, value),
	removeItem: (name: string) => void memory.delete(name),
};

interface IDraftAttachments {
	/** 按草稿标识保存的附件；切成员、切对话不会丢，完成的附件刷新后仍然保留。 */
	readonly attachments: Readonly<Record<string, readonly IDraftAttachment[]>>;
	set(key: string, attachments: readonly IDraftAttachment[]): void;
	update(key: string, localId: string, change: Partial<IDraftAttachment>): void;
}

export const useDraftAttachments = create<IDraftAttachments>()(persist(
	set => ({
		attachments: {},
		set: (key, attachments) => set(state => {
			const next = { ...state.attachments };
			if (attachments.length > 0) next[key] = attachments;
			else delete next[key];
			return { attachments: next };
		}),
		update: (key, localId, change) => set(state => {
			const current = state.attachments[key];
			if (!current) return state;
			return { attachments: { ...state.attachments, [key]: current.map(item => item.localId === localId ? { ...item, ...change } : item) } };
		}),
	}),
	{
		name: 'reman-draft-attachments',
		storage: createJSONStorage(() => typeof localStorage === 'undefined' ? memoryStorage : localStorage),
		// 只保存已经上传成功的附件；上传中的 File 和 blob: 地址刷新后都无法恢复。
		partialize: state => ({
			attachments: Object.fromEntries(Object.entries(state.attachments).flatMap(([key, attachments]) => {
				const done = attachments
					.filter(item => item.status === 'done' && item.attachmentId)
					.map(item => ({ ...item, previewUrl: item.image && item.resourceId ? attachmentResourceUrl(item.resourceId) : undefined }));
				return done.length > 0 ? [[key, done] as const] : [];
			})),
		}),
	},
));
