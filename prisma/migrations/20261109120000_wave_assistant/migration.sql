-- Wave: ассистент — беседы, сообщения и память (пояснения и заметки о панели).
-- CreateTable
CREATE TABLE "wave_assistant_conversations" (
    "uuid" UUID NOT NULL DEFAULT gen_random_uuid(),
    "title" TEXT NOT NULL,
    "model" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_assistant_conversations_pkey" PRIMARY KEY ("uuid")
);

-- CreateTable
CREATE TABLE "wave_assistant_messages" (
    "uuid" UUID NOT NULL DEFAULT gen_random_uuid(),
    "conversation_uuid" UUID NOT NULL,
    "role" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "extra" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_assistant_messages_pkey" PRIMARY KEY ("uuid")
);

-- CreateTable
CREATE TABLE "wave_assistant_memory" (
    "uuid" UUID NOT NULL DEFAULT gen_random_uuid(),
    "text" TEXT NOT NULL,
    "author" TEXT NOT NULL,
    "conversation_uuid" UUID,
    "conversation_title" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_assistant_memory_pkey" PRIMARY KEY ("uuid")
);

-- CreateIndex
CREATE INDEX "wave_assistant_conversations_updated_at_idx" ON "wave_assistant_conversations"("updated_at");

-- CreateIndex
CREATE INDEX "wave_assistant_messages_conversation_uuid_created_at_idx" ON "wave_assistant_messages"("conversation_uuid", "created_at");

-- CreateIndex
CREATE INDEX "wave_assistant_memory_created_at_idx" ON "wave_assistant_memory"("created_at");

-- AddForeignKey
ALTER TABLE "wave_assistant_messages" ADD CONSTRAINT "wave_assistant_messages_conversation_uuid_fkey" FOREIGN KEY ("conversation_uuid") REFERENCES "wave_assistant_conversations"("uuid") ON DELETE CASCADE ON UPDATE CASCADE;

