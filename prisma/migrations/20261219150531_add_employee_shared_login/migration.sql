-- AlterTable
ALTER TABLE "employees" ADD COLUMN     "loginUserId" TEXT;

-- AddForeignKey
ALTER TABLE "employees" ADD CONSTRAINT "employees_loginUserId_fkey" FOREIGN KEY ("loginUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
