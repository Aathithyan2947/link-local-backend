-- BUG-077 / BUG-107: a service provider offers one service.
-- Each provider keeps the first service they picked (their lowest profile_service_types row);
-- any others move to profile_service_types_archive, so they can be restored. Answers stay where
-- they are. A shared answer (Basic Details, Travel, Delivery) given only on a service being
-- archived fills the same question on the kept service when that one is blank: same step, name
-- (ignoring case, spacing, ":" and "*"), type and options, as the app's merge treats them.

-- CreateTable
CREATE TABLE "profile_service_types_archive" (
    "id" INTEGER NOT NULL,
    "profile_id" INTEGER NOT NULL,
    "subcategory_id" INTEGER NOT NULL,
    "service_nature" TEXT NOT NULL,
    "frequency" TEXT,
    "archived_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "profile_service_types_archive_pkey" PRIMARY KEY ("id")
);

-- 1. Every service after a provider's first.
INSERT INTO "profile_service_types_archive" ("id", "profile_id", "subcategory_id", "service_nature", "frequency")
SELECT pst."id", pst."profile_id", pst."subcategory_id", pst."service_nature", pst."frequency"
FROM "profile_service_types" pst
WHERE EXISTS (
    SELECT 1 FROM "profile_service_types" earlier
    WHERE earlier."profile_id" = pst."profile_id" AND earlier."id" < pst."id"
);

-- 2. Shared answers found only on an archived service, for the kept service's blank questions.
--    When several archived services answer it, the earliest picked wins.
CREATE TEMP TABLE "_carried_answers" AS
WITH kept AS (
    SELECT pst."profile_id", pst."subcategory_id"
    FROM "profile_service_types" pst
    WHERE NOT EXISTS (SELECT 1 FROM "profile_service_types_archive" a WHERE a."id" = pst."id")
),
question AS (
    SELECT f."id", f."subcategory_id", f."category", f."field_type",
           btrim(regexp_replace(lower(f."field_name"), '[[:space:]:*]+', ' ', 'g')) AS "name",
           btrim(coalesce(f."field_options", '')) AS "options"
    FROM "service_subcategory_fields" f
    WHERE f."category" IN ('basic_details', 'travel', 'delivery')
),
given AS (
    SELECT a."profile_id", q."category", q."field_type", q."name", q."options", v."field_value", a."id" AS "rank"
    FROM "profile_service_types_archive" a
    JOIN question q ON q."subcategory_id" = a."subcategory_id"
    JOIN "sp_profile_custom_fields" v ON v."field_id" = q."id" AND v."profile_id" = a."profile_id"
    WHERE btrim(v."field_value") <> ''
)
SELECT DISTINCT ON (k."profile_id", q."id") k."profile_id", q."id" AS "field_id", g."field_value"
FROM kept k
JOIN question q ON q."subcategory_id" = k."subcategory_id"
JOIN given g ON g."profile_id" = k."profile_id" AND g."category" = q."category"
    AND g."field_type" = q."field_type" AND g."name" = q."name" AND g."options" = q."options"
WHERE NOT EXISTS (
    SELECT 1 FROM "sp_profile_custom_fields" v
    WHERE v."profile_id" = k."profile_id" AND v."field_id" = q."id" AND btrim(v."field_value") <> ''
)
ORDER BY k."profile_id", q."id", g."rank";

-- Blank answers being replaced, then the carried ones.
DELETE FROM "sp_profile_custom_fields" v
USING "_carried_answers" c
WHERE v."profile_id" = c."profile_id" AND v."field_id" = c."field_id";

INSERT INTO "sp_profile_custom_fields" ("profile_id", "field_id", "field_value")
SELECT "profile_id", "field_id", "field_value" FROM "_carried_answers";

DROP TABLE "_carried_answers";

-- 3. Take the archived services off the providers.
DELETE FROM "profile_service_types" pst
USING "profile_service_types_archive" a
WHERE pst."id" = a."id";

-- CreateIndex
CREATE UNIQUE INDEX "profile_service_types_profile_id_key" ON "profile_service_types"("profile_id");
