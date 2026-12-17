CREATE TABLE "threads" (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`environment_id` text,
	`provider_id` text NOT NULL,
	`model_override` text,
	`reasoning_level_override` text,
	`title` text,
	`title_fallback` text,
	`section_id` text,
	`status` text DEFAULT 'starting' NOT NULL,
	`status_changed_at` integer DEFAULT 0 NOT NULL,
	`failure_kind` text,
	`startup_context` text,
	`parent_thread_id` text,
	`lifecycle_owner_thread_id` text,
	`source_thread_id` text,
	`origin_kind` text,
	`origin_plugin_id` text,
	`created_by_user_id` text NOT NULL,
	`visibility` text DEFAULT 'visible' NOT NULL,
	`parent_notifications` text DEFAULT 'auto' NOT NULL,
	`archived_at` integer,
	`pinned_at` integer,
	`pin_sort_key` text,
	`deleted_at` integer,
	`storage_deleted_at` integer,
	`last_read_at` integer,
	`latest_attention_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`environment_id`) REFERENCES `environments`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`section_id`) REFERENCES `thread_sections`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`parent_thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`lifecycle_owner_thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`source_thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
CREATE INDEX `threads_project_id_idx` ON `threads` (`project_id`,`id`);
CREATE INDEX `threads_project_updated_idx` ON `threads` (`project_id`,`updated_at`);
CREATE INDEX `threads_project_archived_deleted_idx` ON `threads` (`project_id`,`archived_at`,`deleted_at`,`id`);
CREATE INDEX `threads_pin_sort_idx` ON `threads` (`archived_at`,`deleted_at`,`pin_sort_key`,`id`) WHERE "threads"."pinned_at" IS NOT NULL;
CREATE INDEX `threads_environment_idx` ON `threads` (`environment_id`);
CREATE INDEX `threads_lifecycle_owner_idx` ON `threads` (`lifecycle_owner_thread_id`);
CREATE INDEX `threads_parent_idx` ON `threads` (`parent_thread_id`);
CREATE INDEX `threads_source_origin_idx` ON `threads` (`source_thread_id`,`origin_kind`);
CREATE INDEX `threads_origin_plugin_archived_idx` ON `threads` (`origin_plugin_id`,`archived_at`);
CREATE INDEX `threads_section_archived_deleted_idx` ON `threads` (`section_id`,`archived_at`,`deleted_at`,`id`);
CREATE INDEX `threads_archived_status_idx` ON `threads` (`archived_at`,`status`);
CREATE INDEX `threads_deleted_cleanup_idx` ON `threads` (`deleted_at`) WHERE "threads"."deleted_at" IS NOT NULL;
CREATE INDEX `threads_environment_archived_deleted_idx` ON `threads` (`environment_id`,`archived_at`,`deleted_at`);
CREATE INDEX `threads_active_maintenance_idx` ON `threads` (`status`) WHERE "threads"."deleted_at" IS NULL;
CREATE INDEX `threads_fork_history_copy_idx` ON `threads` (`id`) WHERE (CASE WHEN json_valid("threads"."startup_context") THEN json_extract("threads"."startup_context", '$.historyCopy') END) IS NOT NULL;
CREATE INDEX `threads_search_order_idx` ON `threads` (("archived_at" IS NOT NULL),`updated_at`,`id`) WHERE "threads"."deleted_at" IS NULL AND "threads"."visibility" = 'visible';
CREATE TABLE "events" (
  `id` text PRIMARY KEY NOT NULL,
  `thread_id` text NOT NULL,
  `environment_id` text,
  `scope_kind` text NOT NULL,
  `turn_id` text,
  `provider_thread_id` text,
  `sequence` integer NOT NULL,
  `type` text NOT NULL,
  `item_id` text,
  `item_kind` text,
  `data` text DEFAULT '{}' NOT NULL,
  `created_at` integer NOT NULL, `parent_tool_call_id` text,
  FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`environment_id`) REFERENCES `environments`(`id`) ON UPDATE no action ON DELETE set null,
  CONSTRAINT `events_scope_shape_check` CHECK (
    (
      (`scope_kind` = 'turn' AND `turn_id` IS NOT NULL)
      OR
      (`scope_kind` = 'thread' AND `turn_id` IS NULL)
    )
  )
);
CREATE UNIQUE INDEX `events_thread_sequence_idx` ON `events` (`thread_id`,`sequence`);
CREATE INDEX `events_thread_type_item_kind_sequence_idx` ON `events` (`thread_id`,`type`,`item_kind`,`sequence`);
CREATE INDEX `events_thread_type_sequence_idx` ON `events` (`thread_id`,`type`,`sequence`);
CREATE INDEX `events_thread_turn_type_item_sequence_idx` ON `events` (`thread_id`,`turn_id`,`type`,`item_id`,`sequence`);
CREATE INDEX `events_environment_idx` ON `events` (`environment_id`);
CREATE INDEX `events_completed_item_truncation_idx` ON `events` (`item_kind`,`created_at`,`id`) WHERE `type` = 'item/completed';
CREATE INDEX `events_background_task_thread_type_item_sequence_idx` ON `events` (`thread_id`,`type`,`item_id`,`sequence`) WHERE "events"."item_kind" = 'backgroundTask';
CREATE INDEX `events_item_lifecycle_thread_item_sequence_idx` ON `events` (`thread_id`,`item_id`,`sequence`) WHERE "events"."type" IN ('item/started', 'item/completed', 'item/backgroundTask/completed');
CREATE INDEX `events_parent_tool_call_thread_parent_sequence_idx` ON `events` (`thread_id`,`parent_tool_call_id`,`sequence`) WHERE "events"."parent_tool_call_id" IS NOT NULL;
CREATE INDEX `events_thread_state_thread_sequence_idx` ON `events` (`thread_id`,`sequence`) WHERE "events"."type" IN ('thread/goal/updated', 'thread/goal/cleared', 'thread/extensionState/updated');
CREATE INDEX `events_delegating_item_lookup_idx` ON `events` (`thread_id`,`item_id`,`sequence`,`item_kind`) WHERE "events"."item_kind" IN ('toolCall', 'delegation');
CREATE INDEX `events_plan_steps_thread_sequence_idx` ON `events` (`thread_id`,`sequence`) WHERE ("events"."item_kind" = 'planSteps' AND "events"."type" = 'item/completed') OR "events"."type" = 'turn/plan/updated';
CREATE INDEX `events_provider_identity_idx` ON `events` (`provider_thread_id`,`created_at`) WHERE "events"."type" = 'thread/identity';
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
, `sort_key` text DEFAULT 'V' NOT NULL, `kind` text DEFAULT 'standard' NOT NULL, `deleted_at` integer, `git_remote_url` text);
CREATE INDEX `projects_updated_idx` ON `projects` (`updated_at`);
CREATE INDEX `projects_sort_idx` ON `projects` (`sort_key`,`id`);
CREATE UNIQUE INDEX `projects_personal_singleton_idx` ON `projects` (`kind`) WHERE "projects"."kind" = 'personal';
CREATE INDEX `projects_deleted_idx` ON `projects` (`deleted_at`);
CREATE TABLE `environments` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`host_id` text NOT NULL,
	`path` text,
	`is_git_repo` integer DEFAULT false NOT NULL,
	`is_worktree` integer DEFAULT false NOT NULL,
	`branch_name` text,
	`base_branch` text,
	`default_branch` text,
	`merge_base_branch` text,
	`status` text DEFAULT 'provisioning' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL, `name` text, `environment_provider_id` text, `environment_provider_plugin_id` text, `provider_owns_path` integer DEFAULT false NOT NULL, `environment_provider_selection` text, `environment_provider_instance_key` text, `retire_at` integer, `teardown_attempt` integer DEFAULT 0 NOT NULL, `teardown_status` text, `teardown_message` text, `resource` text, `owner_thread_id` text, `attempt` integer DEFAULT 0 NOT NULL, `status_message` text, `pending_log` text DEFAULT '' NOT NULL, `claim_path` text, `held_by` text, `create_pending` integer DEFAULT false NOT NULL, `additional_paths` text DEFAULT '[]' NOT NULL, `setup_folder_paths` text DEFAULT '[]' NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`host_id`) REFERENCES `hosts`(`id`) ON UPDATE no action ON DELETE cascade
);
CREATE INDEX `environments_project_idx` ON `environments` (`project_id`);
CREATE INDEX `environments_status_idx` ON `environments` (`status`);
CREATE UNIQUE INDEX `environments_project_host_path_idx` ON `environments` (`project_id`,`host_id`,`path`);
CREATE INDEX `environments_host_path_lookup_idx` ON `environments` (`host_id`,`path`);
CREATE INDEX `environments_provider_instance_idx` ON `environments` (`environment_provider_id`,`environment_provider_instance_key`);
CREATE INDEX `environments_claim_idx` ON `environments` (`host_id`,`claim_path`);
CREATE INDEX `environments_provider_lifecycle_idx` ON `environments` (`environment_provider_id`) WHERE "environments"."status" <> 'destroyed' OR "environments"."teardown_status" IS NOT 'removed';
CREATE UNIQUE INDEX `environments_owner_thread_idx` ON `environments` (`owner_thread_id`) WHERE "environments"."owner_thread_id" IS NOT NULL;
CREATE INDEX `environments_path_idx` ON `environments` (`path`);
CREATE TABLE `thread_environment_links` (
	`thread_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`origin` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`thread_id`, `environment_id`),
	FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`environment_id`) REFERENCES `environments`(`id`) ON UPDATE no action ON DELETE cascade
);
CREATE INDEX `thread_environment_links_environment_idx` ON `thread_environment_links` (`environment_id`);
CREATE TABLE `prompt_history_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`scope` text NOT NULL,
	`request_sequence` integer NOT NULL,
	`input` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE cascade
);
CREATE UNIQUE INDEX `prompt_history_entries_thread_request_idx` ON `prompt_history_entries` (`thread_id`,`request_sequence`);
CREATE INDEX `prompt_history_entries_project_scope_created_idx` ON `prompt_history_entries` (`project_id`,`scope`,`created_at`,`request_sequence`,`id`);
CREATE INDEX `prompt_history_entries_thread_scope_created_idx` ON `prompt_history_entries` (`thread_id`,`scope`,`created_at`,`request_sequence`,`id`);
CREATE INDEX `prompt_history_entries_created_idx` ON `prompt_history_entries` (`created_at`,`request_sequence`,`id`);
CREATE TABLE "__drizzle_migrations" (
				id SERIAL PRIMARY KEY,
				hash text NOT NULL,
				created_at numeric
			);
CREATE TABLE `hosts` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`destroyed_at` integer,
	`last_seen_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
, `last_rejected_protocol_version` integer, `connect_machine_id` text, `max_permission_mode` text DEFAULT 'full' NOT NULL, `machine_provider_id` text, `launch_key` text, `machine_inputs` text, `machine_attempt` integer DEFAULT 0 NOT NULL, `pending_log` text DEFAULT '' NOT NULL, `machine_operation_id` text, `server_access_provider_id` text, `server_access_grant_id` text, `resource` text, `phase` text DEFAULT 'active' NOT NULL, `suspended_at` integer, `status_message` text, `remove_retry_at` integer, `teardown_attempt` integer DEFAULT 0 NOT NULL, `teardown_status` text, `teardown_blocked_by_environment_id` text, `owner_thread_id` text, `machine_kind` text, `os` text, `machine_model` text, `machine_kind_override` text, `notify_when_offline` integer);
CREATE INDEX `hosts_last_seen_idx` ON `hosts` (`last_seen_at`);
CREATE UNIQUE INDEX `hosts_live_launch_key_idx` ON `hosts` (`launch_key`) WHERE "hosts"."destroyed_at" is null;
CREATE INDEX `hosts_pending_provider_idx` ON `hosts` (`machine_provider_id`) WHERE "hosts"."destroyed_at" IS NULL AND "hosts"."phase" <> 'destroyed';
CREATE INDEX `hosts_owner_thread_idx` ON `hosts` (`owner_thread_id`) WHERE "hosts"."owner_thread_id" IS NOT NULL;
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`display_name` text NOT NULL
);
