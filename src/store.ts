import { ConflictError, NotFoundError } from './errors.js';
import type { CreateProjectResult, PartialResources, StepName } from './types.js';

export type ProjectStatus = 'provisioning' | 'ready' | 'failed';

/** One provisioned project. Holds no tokens, keys or passwords, by design. */
export interface ProjectRecord {
  id: string;
  name: string;
  region: string;
  status: ProjectStatus;
  currentStep?: StepName;
  completedSteps: StepName[];
  result?: CreateProjectResult;
  failedStep?: StepName;
  error?: string;
  partial?: PartialResources;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export type ProjectPatch = Partial<Omit<ProjectRecord, 'id' | 'name' | 'createdBy' | 'createdAt'>>;

/**
 * Where project records live. The production version is a table in Supabase
 * with a unique constraint on `name`, so `insert` stays atomic.
 */
export interface ProjectStore {
  /** Throws ConflictError when a project with this name already exists. */
  insert(record: ProjectRecord): Promise<void>;
  update(id: string, patch: ProjectPatch): Promise<ProjectRecord>;
  findById(id: string): Promise<ProjectRecord | undefined>;
  findByName(name: string): Promise<ProjectRecord | undefined>;
  list(): Promise<ProjectRecord[]>;
}

export class InMemoryProjectStore implements ProjectStore {
  private readonly records = new Map<string, ProjectRecord>();

  async insert(record: ProjectRecord): Promise<void> {
    if ([...this.records.values()].some((r) => r.name === record.name)) {
      throw new ConflictError(`A project named "${record.name}" already exists.`);
    }
    this.records.set(record.id, structuredClone(record));
  }

  async update(id: string, patch: ProjectPatch): Promise<ProjectRecord> {
    const current = this.records.get(id);
    if (!current) throw new NotFoundError(`No project with id ${id}.`);
    const next = { ...current, ...structuredClone(patch) };
    this.records.set(id, next);
    return structuredClone(next);
  }

  async findById(id: string) {
    const r = this.records.get(id);
    return r ? structuredClone(r) : undefined;
  }

  async findByName(name: string) {
    const r = [...this.records.values()].find((x) => x.name === name);
    return r ? structuredClone(r) : undefined;
  }

  async list() {
    return [...this.records.values()]
      .map((r) => structuredClone(r))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}
