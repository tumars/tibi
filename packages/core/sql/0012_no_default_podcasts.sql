-- 0012：移除初次安装的默认电台订阅，改由用户在「发现电台」里按需选择。
-- 仅在本地裁剪未定制且未保存/未导入过单集的默认内置电台（BBC 6 Minute English、BBC The English We Speak）；
-- 若老用户已导入/保存过单集或改过名称/分组，则保留不动；记录于本地 sync_state，exportAll 时不发墓碑，避免隐藏他端已使用的电台。
INSERT OR REPLACE INTO sync_state(key, value) SELECT '_0012_cap', value FROM sync_state WHERE key = 'capture';
UPDATE sync_state SET value = '0' WHERE key = 'capture';

INSERT OR REPLACE INTO sync_state(key, value)
SELECT 'pruned_0012.' || id, '1' FROM feeds
WHERE deleted_at IS NULL
  AND (
    (id = 'builtin-pod-6min' AND title = 'BBC 6 Minute English' AND folder IS '精听')
    OR (id = 'builtin-pod-tews' AND title = 'BBC The English We Speak' AND folder IS '口语')
  )
  AND NOT EXISTS (
    SELECT 1 FROM feed_items i
    WHERE i.feed_id = feeds.id AND (i.state = 'saved' OR i.document_id IS NOT NULL)
  );

DELETE FROM feed_items
WHERE feed_id IN (
  SELECT id FROM feeds
  WHERE deleted_at IS NULL
    AND (
      (id = 'builtin-pod-6min' AND title = 'BBC 6 Minute English' AND folder IS '精听')
      OR (id = 'builtin-pod-tews' AND title = 'BBC The English We Speak' AND folder IS '口语')
    )
    AND NOT EXISTS (
      SELECT 1 FROM feed_items i
      WHERE i.feed_id = feeds.id AND (i.state = 'saved' OR i.document_id IS NOT NULL)
    )
)
  AND state != 'saved' AND document_id IS NULL;

UPDATE feeds SET deleted_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000, updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE deleted_at IS NULL
  AND (
    (id = 'builtin-pod-6min' AND title = 'BBC 6 Minute English' AND folder IS '精听')
    OR (id = 'builtin-pod-tews' AND title = 'BBC The English We Speak' AND folder IS '口语')
  )
  AND NOT EXISTS (
    SELECT 1 FROM feed_items i
    WHERE i.feed_id = feeds.id AND (i.state = 'saved' OR i.document_id IS NOT NULL)
  );

-- 把实际写入 feeds.deleted_at 的时间戳记在标记值里，仅跳过这次系统裁剪墓碑；若日后恢复再手动删，仍正常导出用户删除
UPDATE sync_state
SET value = COALESCE(
  (SELECT CAST(deleted_at AS TEXT) FROM feeds WHERE feeds.id = substr(sync_state.key, 13) AND feeds.deleted_at IS NOT NULL),
  '1'
)
WHERE key LIKE 'pruned_0012.%' AND value = '1';

UPDATE sync_state SET value = COALESCE((SELECT value FROM sync_state WHERE key = '_0012_cap'), '0') WHERE key = 'capture';
DELETE FROM sync_state WHERE key = '_0012_cap';
