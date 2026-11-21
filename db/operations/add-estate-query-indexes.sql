CREATE INDEX IF NOT EXISTS estate_campaign_files_campaign_lookup
  ON estate_campaign_files(organisation_id,campaign_id,created_at);

CREATE INDEX IF NOT EXISTS estate_property_messages_property_history
  ON estate_property_messages(organisation_id,property_id,created_at DESC);
