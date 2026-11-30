ALTER TABLE `client_errors` ADD `source` text DEFAULT 'client' NOT NULL;--> statement-breakpoint
CREATE INDEX `ix_client_errors_source` ON `client_errors` (`source`);--> statement-breakpoint
-- Dead letters recorded before this migration: their path is `queue:<name>`.
UPDATE `client_errors` SET `source` = 'queue' WHERE `path` LIKE 'queue:%';--> statement-breakpoint
-- One heartbeat row per trigger (src/jobs/heartbeat.ts), seeded from the shared row's last tick so a deploy does
-- not read as a stale daily trigger before its next 03:23 UTC run. A database that never ticked gets none.
INSERT INTO `worker_heartbeats` (`id`, `created_at`, `updated_at`, `name`, `last_tick_at`, `duration_ms`, `jobs`, `failing_ticks`)
SELECT `id` || '-' || t.name, `created_at`, `updated_at`, 'trigger:' || t.name, `last_tick_at`, 0, '{}', 0
  FROM `worker_heartbeats`, (SELECT 'frequent' AS name UNION ALL SELECT 'quarter' UNION ALL SELECT 'daily') AS t
 WHERE `worker_heartbeats`.`name` = 'scheduler'
ON CONFLICT (`name`) DO NOTHING;
