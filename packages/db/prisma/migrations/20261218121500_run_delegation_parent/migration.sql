ALTER TABLE "runs" ADD COLUMN "delegatedFromRunId" TEXT;

CREATE INDEX "runs_delegatedFromRunId_idx" ON "runs"("delegatedFromRunId");

ALTER TABLE "runs" ADD CONSTRAINT "runs_delegatedFromRunId_fkey"
  FOREIGN KEY ("delegatedFromRunId") REFERENCES "runs"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
