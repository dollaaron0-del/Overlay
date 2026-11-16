export type AuditEventType =
  | "project_added"
  | "project_removed"
  | "project_start"
  | "project_stop"
  | "project_restart"
  | "project_deployed"
  | "scan_triggered"
  | "backup_triggered"
  | "idea_plan_saved"
  | "idea_attachment_added"
  | "overlay_update_triggered"
  | "server_standby_triggered"
  | "server_standby_plan_changed"
  | "recurring_task_triggered"
  | "research_due_check_triggered"
  | "research_watchdog_ran"
  | "claude_limit_resumed"
  | "interrupted_dispatch_resumed"
  | "vault_entry_saved";

export interface AuditEntry {
  timestamp: string; // ISO
  type: AuditEventType;
  actor?: string; // e.g. username, IP
  detail?: string; // e.g. project id
}
