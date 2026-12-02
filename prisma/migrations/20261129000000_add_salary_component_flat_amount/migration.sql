-- CreateEnum
CREATE TYPE "SalaryComponentMode" AS ENUM ('PERCENT', 'FLAT');

-- AlterTable
ALTER TABLE "salary_components"
  ADD COLUMN "mode" "SalaryComponentMode" NOT NULL DEFAULT 'PERCENT',
  ADD COLUMN "amount" DECIMAL(10,2);
