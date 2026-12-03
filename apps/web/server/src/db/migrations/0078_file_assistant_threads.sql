-- Existing transcripts and clients that predate threads belong to thread zero.
ALTER TABLE files ADD COLUMN assistant_chat_thread integer NOT NULL DEFAULT 0 CHECK (assistant_chat_thread >= 0);
ALTER TABLE file_assistant_messages ADD COLUMN thread integer NOT NULL DEFAULT 0 CHECK (thread >= 0);
