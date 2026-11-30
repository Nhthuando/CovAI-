-- Additive & idempotent: GitHub webhook settings on Project
ALTER TABLE "Project" ADD COLUMN IF NOT EXISTS "webhookEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Project" ADD COLUMN IF NOT EXISTS "webhookSecretEnc" TEXT;
ALTER TABLE "Project" ADD COLUMN IF NOT EXISTS "webhookBranch" TEXT;
ALTER TABLE "Project" ADD COLUMN IF NOT EXISTS "lastAnalyzedCommit" TEXT;
