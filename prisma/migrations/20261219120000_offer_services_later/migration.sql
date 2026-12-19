-- When a resident said "maybe later" to offering services (sign-up); kept after they become a provider.
ALTER TABLE "users" ADD COLUMN "offer_services_later_at" TIMESTAMP(3);
