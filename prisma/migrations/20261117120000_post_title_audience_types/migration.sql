-- BUG-108 / BUG-115: post title, "notify me of replies", the Figma post types, and who a post,
-- group or event is for. Everything that exists keeps today's behaviour: audience 'city',
-- notifications on, no title.

ALTER TABLE "posts" ADD COLUMN IF NOT EXISTS "title" VARCHAR(100);
ALTER TABLE "posts" ADD COLUMN IF NOT EXISTS "audience" TEXT NOT NULL DEFAULT 'city';
ALTER TABLE "posts" ADD COLUMN IF NOT EXISTS "notify_replies" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "interest_groups" ADD COLUMN IF NOT EXISTS "audience" TEXT NOT NULL DEFAULT 'city';
ALTER TABLE "events" ADD COLUMN IF NOT EXISTS "audience" TEXT NOT NULL DEFAULT 'city';

-- The four older post types map onto the six from the Figma.
UPDATE "posts" SET "post_type" = CASE "post_type"
    WHEN 'buy_sell' THEN 'seller'
    WHEN 'ask_help' THEN 'query'
    WHEN 'offer_help' THEN 'help'
    WHEN 'share_update' THEN 'general'
  END
WHERE "post_type" IN ('buy_sell', 'ask_help', 'offer_help', 'share_update');
