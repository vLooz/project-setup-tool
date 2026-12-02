import type { AuditEntry, AuditLog } from '../audit.js';
import type { PostgrestClient } from './postgrest.js';

export class SupabaseAuditLog implements AuditLog {
  constructor(private readonly db: PostgrestClient) {}

  async record(e: AuditEntry): Promise<void> {
    await this.db.call('POST', '/rest/v1/audit_log', {
      prefer: 'return=minimal',
      body: {
        at: e.at,
        actor: e.actor,
        action: e.action,
        outcome: e.outcome,
        project_id: e.projectId ?? null,
        project_name: e.projectName ?? null,
        detail: e.detail ?? null,
      },
    });
  }
}
