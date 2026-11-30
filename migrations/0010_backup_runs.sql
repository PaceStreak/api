CREATE TABLE `backup_runs` (
	`name` text PRIMARY KEY NOT NULL,
	`finished_at` integer NOT NULL,
	`table_count` integer NOT NULL,
	`row_count` integer NOT NULL
);
