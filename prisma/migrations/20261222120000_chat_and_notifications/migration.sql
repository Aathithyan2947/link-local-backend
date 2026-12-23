-- Chat: a message sent again after a lost reply is recognised by the id the phone gave it.
ALTER TABLE "messages" ADD COLUMN "client_id" TEXT;
CREATE UNIQUE INDEX "messages_sender_id_client_id_key" ON "messages"("sender_id", "client_id");
CREATE INDEX "messages_conversation_id_id_idx" ON "messages"("conversation_id", "id");
CREATE INDEX "messages_receiver_id_is_read_idx" ON "messages"("receiver_id", "is_read");

-- Notifications: the inbox and bell look up by member; a reminder is sent once.
ALTER TABLE "notifications" ADD COLUMN "dedupe_key" TEXT;
CREATE UNIQUE INDEX "notifications_user_id_dedupe_key_key" ON "notifications"("user_id", "dedupe_key");
CREATE INDEX "notifications_user_id_created_at_idx" ON "notifications"("user_id", "created_at");
CREATE INDEX "notifications_user_id_is_read_idx" ON "notifications"("user_id", "is_read");

-- Comments, events and groups get their own switches. Comments used to follow "Messages", so
-- whoever turned that off keeps comments off.
ALTER TABLE "profile_privacy_settings" ADD COLUMN "alert_comments" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "alert_events" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "alert_groups" BOOLEAN NOT NULL DEFAULT true;
UPDATE "profile_privacy_settings" SET "alert_comments" = false WHERE "alert_messages" = false;
