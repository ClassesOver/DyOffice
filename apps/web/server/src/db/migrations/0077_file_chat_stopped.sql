ALTER TABLE file_assistant_messages
  DROP CONSTRAINT file_assistant_messages_state_check,
  ADD CONSTRAINT file_assistant_messages_state_check
    CHECK (state IN ('streaming','done','failed') OR (role='assistant' AND state='stopped'));
