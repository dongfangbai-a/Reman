import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IDraftAttachment } from './attachments.ts';
import { useDraftAttachments } from './draftAttachments.ts';

function attachment(localId: string): IDraftAttachment {
	return { localId, name: `${localId}.png`, size: 10, image: true, previewUrl: undefined, status: 'uploading', progress: 0, attachmentId: undefined, resourceId: undefined, error: undefined };
}

test('时间线和对话的附件按 draftKey 保存，切回来还在，更新只改对应的一项', () => {
	try {
		const store = useDraftAttachments.getState();
		store.set('timeline|a', [attachment('a1')]);
		store.set('timeline|b', [attachment('b1')]);
		assert.deepEqual(useDraftAttachments.getState().attachments['timeline|a']?.map(item => item.localId), ['a1']);
		assert.deepEqual(useDraftAttachments.getState().attachments['timeline|b']?.map(item => item.localId), ['b1']);
		useDraftAttachments.getState().update('timeline|a', 'a1', { status: 'done', progress: 1, attachmentId: 'server-a1' });
		assert.equal(useDraftAttachments.getState().attachments['timeline|a']?.[0]?.status, 'done');
		assert.equal(useDraftAttachments.getState().attachments['timeline|a']?.[0]?.attachmentId, 'server-a1');
		assert.equal(useDraftAttachments.getState().attachments['timeline|b']?.[0]?.status, 'uploading');
		store.set('timeline|a', []);
		assert.equal(useDraftAttachments.getState().attachments['timeline|a'], undefined);
	} finally {
		useDraftAttachments.setState({ attachments: {} });
	}
});
