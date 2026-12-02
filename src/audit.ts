export interface AuditEntry {
  at: string;
  /** Who the action ran as: the authenticated Claude session or person. */
  actor: string;
  action: 'create_project' | 'provision' | 'list_projects' | 'get_project_status' | 'add_env_variable';
  outcome: 'ok' | 'error';
  projectId?: string;
  projectName?: string;
  /** Short, non-secret context: a key name, an error message. Never a value. */
  detail?: string;
}

export interface AuditLog {
  record(entry: AuditEntry): Promise<void>;
}

export class InMemoryAuditLog implements AuditLog {
  readonly entries: AuditEntry[] = [];

  async record(entry: AuditEntry): Promise<void> {
    this.entries.push(structuredClone(entry));
  }
}
