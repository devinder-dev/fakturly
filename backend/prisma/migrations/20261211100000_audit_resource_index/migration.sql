-- CreateIndex
CREATE INDEX "AuditLog_resourceId_action_idx" ON "AuditLog"("resourceId", "action");
