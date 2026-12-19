CREATE TABLE `enrollments` (
	`id` text PRIMARY KEY NOT NULL,
	`flow_id` text NOT NULL,
	`prospect_id` text NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`step_index` integer DEFAULT 0 NOT NULL,
	`step_started_at` integer,
	`next_due_at` integer NOT NULL,
	`stop_reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `enrollments_flow_prospect_idx` ON `enrollments` (`flow_id`,`prospect_id`);--> statement-breakpoint
CREATE INDEX `enrollments_due_idx` ON `enrollments` (`state`,`next_due_at`);--> statement-breakpoint
CREATE TABLE `flows` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`li_account_id` text,
	`approval_mode` text DEFAULT 'every' NOT NULL,
	`steps` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `li_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`provider` text DEFAULT 'dry_run' NOT NULL,
	`profile_slug` text,
	`status` text DEFAULT 'active' NOT NULL,
	`daily_invites` integer DEFAULT 20 NOT NULL,
	`weekly_invites` integer DEFAULT 100 NOT NULL,
	`daily_messages` integer DEFAULT 30 NOT NULL,
	`config` text DEFAULT '{}' NOT NULL,
	`secret` text,
	`last_sync_at` integer,
	`last_error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `prospects` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`first_name` text DEFAULT '' NOT NULL,
	`company` text DEFAULT '' NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`location` text DEFAULT '' NOT NULL,
	`linkedin_url` text,
	`linkedin_slug` text,
	`email` text,
	`tier` text DEFAULT '' NOT NULL,
	`score` integer,
	`source` text DEFAULT 'manual' NOT NULL,
	`tags` text DEFAULT '[]' NOT NULL,
	`custom` text DEFAULT '{}' NOT NULL,
	`li_status` text DEFAULT 'none' NOT NULL,
	`invited_at` integer,
	`connected_at` integer,
	`last_messaged_at` integer,
	`replied_at` integer,
	`replied_on` text,
	`do_not_contact` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `prospects_slug_idx` ON `prospects` (`linkedin_slug`);--> statement-breakpoint
CREATE INDEX `prospects_email_idx` ON `prospects` (`email`);--> statement-breakpoint
CREATE INDEX `prospects_status_idx` ON `prospects` (`li_status`);--> statement-breakpoint
CREATE TABLE `router_actions` (
	`id` text PRIMARY KEY NOT NULL,
	`enrollment_id` text NOT NULL,
	`step_index` integer NOT NULL,
	`flow_id` text NOT NULL,
	`prospect_id` text NOT NULL,
	`account_id` text,
	`channel` text NOT NULL,
	`type` text NOT NULL,
	`body` text,
	`target` text,
	`state` text NOT NULL,
	`claimed_at` integer,
	`done_at` integer,
	`executed_by` text,
	`result` text,
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `router_actions_step_idx` ON `router_actions` (`enrollment_id`,`step_index`);--> statement-breakpoint
CREATE INDEX `router_actions_state_idx` ON `router_actions` (`state`,`account_id`);--> statement-breakpoint
CREATE TABLE `router_events` (
	`id` text PRIMARY KEY NOT NULL,
	`prospect_id` text,
	`channel` text NOT NULL,
	`kind` text NOT NULL,
	`detail` text,
	`at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `router_events_prospect_idx` ON `router_events` (`prospect_id`,`at`);--> statement-breakpoint
CREATE INDEX `router_events_at_idx` ON `router_events` (`at`);