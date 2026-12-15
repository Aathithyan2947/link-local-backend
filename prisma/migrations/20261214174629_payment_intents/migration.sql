-- CreateTable
CREATE TABLE "payment_intents" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "purpose" VARCHAR(20) NOT NULL,
    "entity_id" INTEGER NOT NULL,
    "amount_paise" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'INR',
    "coupon_id" INTEGER,
    "discount_applied" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "gateway" VARCHAR(20) NOT NULL,
    "gateway_order_id" VARCHAR(64) NOT NULL,
    "gateway_payment_id" VARCHAR(64),
    "status" VARCHAR(20) NOT NULL DEFAULT 'created',
    "method" VARCHAR(30),
    "failure_reason" TEXT,
    "record_id" INTEGER,
    "paid_at" TIMESTAMP(3),
    "refunded_paise" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_intents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_refunds" (
    "id" SERIAL NOT NULL,
    "intent_id" INTEGER NOT NULL,
    "gateway_refund_id" VARCHAR(64),
    "amount_paise" INTEGER NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
    "reason" TEXT NOT NULL,
    "initiated_by" VARCHAR(20) NOT NULL,
    "admin_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMP(3),

    CONSTRAINT "payment_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gateway_events" (
    "id" SERIAL NOT NULL,
    "event_id" VARCHAR(80) NOT NULL,
    "type" VARCHAR(60) NOT NULL,
    "payload" JSONB NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMP(3),
    "error" TEXT,

    CONSTRAINT "gateway_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "payment_intents_gateway_order_id_key" ON "payment_intents"("gateway_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_intents_gateway_payment_id_key" ON "payment_intents"("gateway_payment_id");

-- CreateIndex
CREATE INDEX "payment_intents_status_created_at_idx" ON "payment_intents"("status", "created_at");

-- CreateIndex
CREATE INDEX "payment_intents_purpose_entity_id_idx" ON "payment_intents"("purpose", "entity_id");

-- CreateIndex
CREATE INDEX "payment_intents_user_id_idx" ON "payment_intents"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_refunds_gateway_refund_id_key" ON "payment_refunds"("gateway_refund_id");

-- CreateIndex
CREATE INDEX "payment_refunds_intent_id_idx" ON "payment_refunds"("intent_id");

-- CreateIndex
CREATE UNIQUE INDEX "gateway_events_event_id_key" ON "gateway_events"("event_id");

-- CreateIndex
CREATE INDEX "gateway_events_type_received_at_idx" ON "gateway_events"("type", "received_at");

-- AddForeignKey
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_intent_id_fkey" FOREIGN KEY ("intent_id") REFERENCES "payment_intents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
