-- Event series (BUG-121): a host can clone an event into child events, and reviews add up
-- across the main event and its children.

-- CreateIndex
CREATE INDEX "events_parent_event_id_idx" ON "events"("parent_event_id");

-- CreateIndex
CREATE INDEX "event_ratings_event_id_idx" ON "event_ratings"("event_id");

-- CreateIndex
CREATE INDEX "event_ratings_parent_event_id_idx" ON "event_ratings"("parent_event_id");

-- Every review records its series' main event. No event has children yet, so each existing
-- review's series is its own event; only empty values are filled.
UPDATE "event_ratings" AS r
SET "parent_event_id" = COALESCE(e."parent_event_id", e."id")
FROM "events" AS e
WHERE e."id" = r."event_id" AND r."parent_event_id" IS NULL;
