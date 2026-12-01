-- Referral points set by a super admin (2026-12-01): per city, and a row without a city is the
-- default for every other city.

-- AlterTable
ALTER TABLE "city_referral_points" ALTER COLUMN "city_id" DROP NOT NULL;

-- Nothing ever wrote this table, but switch off any city rows so nothing changes until an
-- admin sets points.
UPDATE "city_referral_points" SET "is_active" = false WHERE "city_id" IS NOT NULL AND "is_active";

-- The default: the 150 points the app has given so far.
INSERT INTO "city_referral_points" ("city_id", "points_per_referral", "is_active")
SELECT NULL, 150, true
WHERE NOT EXISTS (SELECT 1 FROM "city_referral_points" WHERE "city_id" IS NULL AND "is_active");
