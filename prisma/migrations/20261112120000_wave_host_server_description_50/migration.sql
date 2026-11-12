-- Wave: описание сервера у хоста — до 50 знаков вместо 30.
-- AlterTable
ALTER TABLE "hosts" ALTER COLUMN "server_description" SET DATA TYPE VARCHAR(50);
