import type { DriveApi, DriveFile, DriveUser } from '../../src/google/drive';

interface Stored {
  file: DriveFile;
  content: string;
}

/** In-memory stand-in for the Drive appDataFolder, with strictly increasing modifiedTime. */
export class FakeDrive implements DriveApi {
  files = new Map<string, Stored>();
  private clock = Date.UTC(2026, 0, 1);
  private seq = 0;
  /** Test hooks */
  beforeUpdate?: (id: string) => Promise<void> | void;
  failDownloadFor = new Set<string>();

  private tick(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  async about(): Promise<DriveUser> {
    return { permissionId: 'user123', emailAddress: 'me@example.com', displayName: 'Me' };
  }

  async list(): Promise<DriveFile[]> {
    return [...this.files.values()].map((s) => ({ ...s.file }));
  }

  async getMeta(id: string): Promise<DriveFile | null> {
    const s = this.files.get(id);
    return s ? { ...s.file } : null;
  }

  async download(id: string): Promise<unknown> {
    const s = this.files.get(id);
    if (!s) throw new Error('404');
    if (this.failDownloadFor.has(id)) return { garbage: true };
    return JSON.parse(s.content);
  }

  async create(name: string, json: unknown): Promise<DriveFile> {
    const t = this.tick();
    const file = { id: `f${++this.seq}`, name, createdTime: t, modifiedTime: t };
    this.files.set(file.id, { file, content: JSON.stringify(json) });
    return { ...file };
  }

  async update(id: string, json: unknown): Promise<DriveFile> {
    await this.beforeUpdate?.(id);
    const s = this.files.get(id);
    if (!s) throw new Error('404');
    s.file = { ...s.file, modifiedTime: this.tick() };
    s.content = JSON.stringify(json);
    return { ...s.file };
  }

  async remove(id: string): Promise<void> {
    this.files.delete(id);
  }

  /** Simulate another client touching a file. */
  touch(id: string, json?: unknown) {
    const s = this.files.get(id)!;
    s.file = { ...s.file, modifiedTime: this.tick() };
    if (json !== undefined) s.content = JSON.stringify(json);
  }

  contents(): string {
    return [...this.files.values()].map((s) => s.content).join('\n');
  }
}
