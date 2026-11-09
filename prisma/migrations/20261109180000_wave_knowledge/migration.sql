-- Wave: база знаний ассистента вместо памяти — статьи (и их прежние версии) и словарь. Запомненное ассистентом
-- переезжает в конец закреплённой статьи «О вашей панели».
-- CreateTable
CREATE TABLE "wave_kb_articles" (
    "uuid" UUID NOT NULL DEFAULT gen_random_uuid(),
    "kind" TEXT NOT NULL DEFAULT 'article',
    "title" TEXT NOT NULL,
    "content" TEXT NOT NULL DEFAULT '',
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "source" TEXT NOT NULL DEFAULT 'owner',
    "edited_by" TEXT NOT NULL DEFAULT 'owner',
    "archived" BOOLEAN NOT NULL DEFAULT false,
    "conversation_uuid" UUID,
    "conversation_title" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_kb_articles_pkey" PRIMARY KEY ("uuid")
);

-- CreateTable
CREATE TABLE "wave_kb_article_versions" (
    "uuid" UUID NOT NULL DEFAULT gen_random_uuid(),
    "article_uuid" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "edited_by" TEXT NOT NULL,
    "saved_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_kb_article_versions_pkey" PRIMARY KEY ("uuid")
);

-- CreateTable
CREATE TABLE "wave_kb_terms" (
    "uuid" UUID NOT NULL DEFAULT gen_random_uuid(),
    "title" TEXT NOT NULL,
    "aliases" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "text" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'owner',
    "conversation_uuid" UUID,
    "conversation_title" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wave_kb_terms_pkey" PRIMARY KEY ("uuid")
);

-- CreateIndex
CREATE INDEX "wave_kb_articles_kind_archived_updated_at_idx" ON "wave_kb_articles"("kind", "archived", "updated_at");

-- CreateIndex
CREATE INDEX "wave_kb_article_versions_article_uuid_created_at_idx" ON "wave_kb_article_versions"("article_uuid", "created_at");

-- CreateIndex
CREATE INDEX "wave_kb_terms_title_idx" ON "wave_kb_terms"("title");

-- AddForeignKey
ALTER TABLE "wave_kb_article_versions" ADD CONSTRAINT "wave_kb_article_versions_article_uuid_fkey" FOREIGN KEY ("article_uuid") REFERENCES "wave_kb_articles"("uuid") ON DELETE CASCADE ON UPDATE CASCADE;

-- Запомненное раньше — строками в конец «О вашей панели» (остальное — образец разделов — панель допишет сама при запуске).
INSERT INTO "wave_kb_articles" ("kind", "title", "content", "source", "edited_by")
SELECT 'about', 'О вашей панели',
       E'## Запомнил ассистент с ваших слов\n\n' || string_agg('- ' || "text", E'\n' ORDER BY "created_at"),
       'owner', 'assistant'
FROM "wave_assistant_memory"
HAVING count(*) > 0;

-- DropTable
DROP TABLE "wave_assistant_memory";
