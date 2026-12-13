import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { clone, createSession, newProject } from './engine.js';
import type { Project, Session } from './types.js';

export interface StoreOptions {
  workspace: string;
}

function handleId(): string {
  return `p_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export class DocumentStore {
  private readonly dir: string;
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly options: StoreOptions) {
    this.dir = join(options.workspace, '.anif', 'projects');
  }

  private async ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  private file(handle: string): string {
    if (!/^p_[A-Za-z0-9]+$/.test(handle)) throw Object.assign(new Error('非法工程句柄'), { code: 'INVALID_PARAM' });
    return join(this.dir, `${handle}.json`);
  }

  async create(input: { name: string; width?: number; height?: number; fps?: number; durationFrames?: number }): Promise<Session> {
    await this.ensureDir();
    const project = newProject(
      String(input.name ?? 'Untitled'),
      Number(input.width ?? 1920),
      Number(input.height ?? 1080),
      Number(input.fps ?? 30),
      Number(input.durationFrames ?? 120),
    );
    const handle = handleId();
    const session = createSession(handle, project);
    this.sessions.set(handle, session);
    await this.save(handle);
    return session;
  }

  async open(handle: string): Promise<Session> {
    const existing = this.sessions.get(handle);
    if (existing) return existing;
    await this.ensureDir();
    try {
      const data = JSON.parse(await readFile(this.file(handle), 'utf8')) as { handle: string; project: Project };
      if (!data.project) throw new Error('empty');
      const session = createSession(handle, data.project);
      this.sessions.set(handle, session);
      return session;
    } catch {
      throw Object.assign(new Error(`工程 ${handle} 不存在`), { code: 'NOT_FOUND', hint: '用 anim.project 的 list 查看可用句柄' });
    }
  }

  get(handle: string): Session {
    const session = this.sessions.get(handle);
    if (!session) throw Object.assign(new Error(`工程 ${handle} 未打开`), { code: 'NOT_FOUND', hint: '先调用 anim.project 的 open' });
    return session;
  }

  async save(handle: string): Promise<string> {
    const session = this.get(handle);
    await this.ensureDir();
    const target = this.file(handle);
    await writeFile(target, JSON.stringify({ handle, project: session.project }, null, 2), 'utf8');
    session.dirty = false;
    return target;
  }

  async close(handle: string, save = true): Promise<void> {
    if (save) await this.save(handle);
    this.sessions.delete(handle);
  }

  async list(): Promise<Array<{ handle: string; name: string; version: number; durationFrames: number }>> {
    await this.ensureDir();
    const files = await readdir(this.dir);
    const result: Array<{ handle: string; name: string; version: number; durationFrames: number }> = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      try {
        const data = JSON.parse(await readFile(join(this.dir, file), 'utf8')) as { project: Project };
        result.push({
          handle: file.replace(/\.json$/, ''),
          name: data.project.name,
          version: data.project.version,
          durationFrames: data.project.durationFrames,
        });
      } catch { /* ignore broken files */ }
    }
    return result;
  }

  snapshotProject(handle: string): Project {
    return clone(this.get(handle).project);
  }
}
