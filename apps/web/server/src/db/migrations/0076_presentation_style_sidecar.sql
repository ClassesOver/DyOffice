ALTER TABLE workspace_file_state ADD COLUMN presentation_style jsonb
  CHECK (presentation_style IS NULL OR jsonb_typeof(presentation_style) = 'object');
