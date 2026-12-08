ALTER TABLE `source_evidence_tickets` ADD `ref_version` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `source_evidence_tickets` ADD `source_fingerprint` text;--> statement-breakpoint
ALTER TABLE `source_evidence_tickets` ADD `release_tier` text;--> statement-breakpoint
ALTER TABLE `source_evidence_tickets` ADD `declared_quality` text;--> statement-breakpoint
ALTER TABLE `source_reliability` ADD `ref_version` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `source_reliability` ADD `source_fingerprint` text;--> statement-breakpoint
ALTER TABLE `source_reliability` ADD `release_tier` text DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE `source_reliability` ADD `observed_height` integer;--> statement-breakpoint
ALTER TABLE `source_reliability` ADD `observed_duration_sec` integer;--> statement-breakpoint
ALTER TABLE `source_reliability` ADD `observed_codec` text;--> statement-breakpoint
ALTER TABLE `source_reliability` ADD `consecutive_failures` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `source_reliability` ADD `last_failure_category` text;--> statement-breakpoint
ALTER TABLE `source_reliability` ADD `quality_verified` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `source_reliability_v2_lookup_idx` ON `source_reliability` (`canonical_id`,`media_type`,`season`,`episode`,`ref_version`,`expires_at`);