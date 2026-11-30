CREATE TABLE `board_ranks` (
	`board` text NOT NULL,
	`user_id` text NOT NULL,
	`value` real NOT NULL,
	`weekly_days4w` real NOT NULL,
	`rank` integer NOT NULL,
	`pos` integer NOT NULL,
	`season_id` text,
	PRIMARY KEY(`board`, `user_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `ix_board_ranks_pos` ON `board_ranks` (`board`,`pos`);--> statement-breakpoint
CREATE INDEX `ix_board_ranks_band` ON `board_ranks` (`board`,`weekly_days4w`);--> statement-breakpoint
CREATE INDEX `ix_board_ranks_user_id` ON `board_ranks` (`user_id`);--> statement-breakpoint
CREATE TABLE `game_summary` (
	`key` text PRIMARY KEY NOT NULL,
	`n` integer NOT NULL,
	`refreshed_at` integer NOT NULL
);
