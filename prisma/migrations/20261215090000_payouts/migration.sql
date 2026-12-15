-- CreateTable
CREATE TABLE "payout_accounts" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "gateway_account_id" VARCHAR(40),
    "product_config_id" VARCHAR(40),
    "status" VARCHAR(30) NOT NULL DEFAULT 'requested',
    "legal_name" VARCHAR(200) NOT NULL,
    "business_type" VARCHAR(30) NOT NULL,
    "pan_last4" VARCHAR(4) NOT NULL,
    "bank_account_last4" VARCHAR(4) NOT NULL,
    "ifsc" VARCHAR(11) NOT NULL,
    "beneficiary_name" VARCHAR(120) NOT NULL,
    "requirements" JSONB,
    "last_error" TEXT,
    "activated_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payout_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payout_transfers" (
    "id" SERIAL NOT NULL,
    "intent_id" INTEGER NOT NULL,
    "payee_user_id" INTEGER NOT NULL,
    "gross_paise" INTEGER NOT NULL,
    "fee_paise" INTEGER NOT NULL,
    "amount_paise" INTEGER NOT NULL,
    "status" VARCHAR(30) NOT NULL DEFAULT 'awaiting_account',
    "gateway_transfer_id" VARCHAR(40),
    "on_hold" BOOLEAN NOT NULL DEFAULT true,
    "release_at" TIMESTAMP(3) NOT NULL,
    "released_at" TIMESTAMP(3),
    "reversed_paise" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "processed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payout_transfers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "payout_accounts_user_id_key" ON "payout_accounts"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "payout_accounts_gateway_account_id_key" ON "payout_accounts"("gateway_account_id");

-- CreateIndex
CREATE INDEX "payout_accounts_status_idx" ON "payout_accounts"("status");

-- CreateIndex
CREATE UNIQUE INDEX "payout_transfers_intent_id_key" ON "payout_transfers"("intent_id");

-- CreateIndex
CREATE UNIQUE INDEX "payout_transfers_gateway_transfer_id_key" ON "payout_transfers"("gateway_transfer_id");

-- CreateIndex
CREATE INDEX "payout_transfers_payee_user_id_status_idx" ON "payout_transfers"("payee_user_id", "status");

-- CreateIndex
CREATE INDEX "payout_transfers_status_release_at_idx" ON "payout_transfers"("status", "release_at");

-- AddForeignKey
ALTER TABLE "payout_accounts" ADD CONSTRAINT "payout_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payout_transfers" ADD CONSTRAINT "payout_transfers_intent_id_fkey" FOREIGN KEY ("intent_id") REFERENCES "payment_intents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payout_transfers" ADD CONSTRAINT "payout_transfers_payee_user_id_fkey" FOREIGN KEY ("payee_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

