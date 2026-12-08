-- Support opt-in adaptive polling backoff on idle connectors and indexed
-- retention pruning for historical item_observations rows.

ALTER TABLE source_connector_state
	ADD COLUMN idle_count INTEGER NOT NULL DEFAULT 0 CHECK (idle_count >= 0);

CREATE INDEX idx_item_observations_last_observed
	ON item_observations (last_observed_at);
