// Minimal Google Drive v3 client for the hidden appDataFolder. Uses only the drive.appdata scope:
// it cannot see, read or change any other file in your Drive.

export interface DriveFile {
  id: string;
  name: string;
  modifiedTime: string;
  createdTime: string;
}

export interface DriveUser {
  permissionId: string;
  emailAddress: string;
  displayName: string;
}

export interface DriveApi {
  about(): Promise<DriveUser>;
  list(): Promise<DriveFile[]>;
  getMeta(id: string): Promise<DriveFile | null>;
  download(id: string): Promise<unknown>;
  create(name: string, json: unknown): Promise<DriveFile>;
  update(id: string, json: unknown): Promise<DriveFile>;
  remove(id: string): Promise<void>;
}

export class AuthError extends Error {
  constructor(message = 'Google sign-in expired. Reconnect to keep syncing.') {
    super(message);
    this.name = 'AuthError';
  }
}

export class DriveError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'DriveError';
  }
}

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FIELDS = 'id,name,modifiedTime,createdTime';
const MAX_DOWNLOAD = 16 * 1024 * 1024;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isDriveFile(x: unknown): x is DriveFile {
  const o = x as Record<string, unknown>;
  return (
    typeof o === 'object' && o !== null &&
    typeof o.id === 'string' && typeof o.name === 'string' &&
    typeof o.modifiedTime === 'string' && typeof o.createdTime === 'string'
  );
}

export class GoogleDrive implements DriveApi {
  constructor(
    private readonly token: () => string | null,
    private readonly onAuthError: () => void = () => {},
  ) {}

  private async call(url: string, init: RequestInit = {}, attempt = 0): Promise<Response> {
    const t = this.token();
    if (!t) throw new AuthError();
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${t}` },
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        signal: AbortSignal.timeout(30_000), // never spin forever on a dead connection
      });
    } catch (e) {
      if (attempt < 3) {
        await sleep(500 * 2 ** attempt);
        return this.call(url, init, attempt + 1);
      }
      throw new DriveError(`Cannot reach Google Drive (${(e as Error).message}).`, 0);
    }
    if (res.ok) return res;
    if (res.status === 401) {
      this.onAuthError();
      throw new AuthError();
    }
    let reason = '';
    let googleMessage = '';
    try {
      const body = (await res.clone().json()) as {
        error?: { errors?: { reason?: string }[]; message?: string; details?: { reason?: string }[] };
      };
      reason = body.error?.errors?.[0]?.reason ?? body.error?.details?.[0]?.reason ?? '';
      googleMessage = String(body.error?.message ?? '').slice(0, 300);
    } catch {
      /* not JSON */
    }
    if (res.status === 403 && /accessNotConfigured|SERVICE_DISABLED/.test(reason + googleMessage) ) {
      throw new DriveError(
        'The Google Drive API is turned off in your Google Cloud project. Turn it on: Google Cloud → APIs & Services → Library → Google Drive API → Enable. Wait one minute, then try again.',
        403,
      );
    }
    const retryable = res.status === 429 || res.status >= 500 || /rateLimitExceeded|userRateLimitExceeded/.test(reason);
    if (retryable && attempt < 4) {
      const after = Number(res.headers.get('Retry-After'));
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 30) * 1000 : 400 * 2 ** attempt + Math.random() * 200);
      return this.call(url, init, attempt + 1);
    }
    if (res.status === 403 && /insufficient|forbidden|authError/i.test(reason)) {
      this.onAuthError();
      throw new AuthError('Lemma does not have permission to use its Drive folder. Reconnect and allow access.');
    }
    throw new DriveError(`Google Drive error ${res.status}${reason ? ` (${reason})` : ''}${googleMessage ? `: ${googleMessage}` : '.'}`, res.status);
  }

  async about(): Promise<DriveUser> {
    const res = await this.call(`${API}/about?fields=user(permissionId,emailAddress,displayName)`);
    const body = (await res.json()) as { user?: Partial<DriveUser> };
    const u = body.user;
    if (!u || typeof u.permissionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(u.permissionId)) {
      throw new DriveError('Google did not return the account id.', 500);
    }
    return { permissionId: u.permissionId, emailAddress: String(u.emailAddress ?? ''), displayName: String(u.displayName ?? '') };
  }

  async list(): Promise<DriveFile[]> {
    const out: DriveFile[] = [];
    let pageToken = '';
    do {
      const q = new URLSearchParams({
        spaces: 'appDataFolder',
        fields: `nextPageToken,files(${FIELDS})`,
        pageSize: '1000',
        q: 'trashed = false',
      });
      if (pageToken) q.set('pageToken', pageToken);
      const res = await this.call(`${API}/files?${q}`);
      const body = (await res.json()) as { files?: unknown[]; nextPageToken?: string };
      for (const f of body.files ?? []) if (isDriveFile(f)) out.push(f);
      pageToken = body.nextPageToken ?? '';
    } while (pageToken);
    return out;
  }

  async getMeta(id: string): Promise<DriveFile | null> {
    try {
      const res = await this.call(`${API}/files/${encodeURIComponent(id)}?fields=${FIELDS}`);
      const f = await res.json();
      return isDriveFile(f) ? f : null;
    } catch (e) {
      if (e instanceof DriveError && e.status === 404) return null;
      throw e;
    }
  }

  async download(id: string): Promise<unknown> {
    const res = await this.call(`${API}/files/${encodeURIComponent(id)}?alt=media`);
    const text = await res.text();
    if (text.length > MAX_DOWNLOAD) throw new DriveError('File in Drive is too large.', 413);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new DriveError('File in Drive is not valid JSON.', 422);
    }
  }

  private multipart(meta: object, json: unknown): { body: Blob; type: string } {
    const boundary = `lemma-${crypto.randomUUID()}`;
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
      `--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(json)}\r\n`,
      `--${boundary}--`,
    ]);
    return { body, type: `multipart/related; boundary=${boundary}` };
  }

  async create(name: string, json: unknown): Promise<DriveFile> {
    const { body, type } = this.multipart({ name, parents: ['appDataFolder'], mimeType: 'application/json' }, json);
    const res = await this.call(`${UPLOAD}/files?uploadType=multipart&fields=${FIELDS}`, {
      method: 'POST',
      headers: { 'Content-Type': type },
      body,
    });
    const f = await res.json();
    if (!isDriveFile(f)) throw new DriveError('Unexpected reply from Drive.', 500);
    return f;
  }

  async update(id: string, json: unknown): Promise<DriveFile> {
    const { body, type } = this.multipart({ mimeType: 'application/json' }, json);
    const res = await this.call(`${UPLOAD}/files/${encodeURIComponent(id)}?uploadType=multipart&fields=${FIELDS}`, {
      method: 'PATCH',
      headers: { 'Content-Type': type },
      body,
    });
    const f = await res.json();
    if (!isDriveFile(f)) throw new DriveError('Unexpected reply from Drive.', 500);
    return f;
  }

  async remove(id: string): Promise<void> {
    try {
      await this.call(`${API}/files/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } catch (e) {
      if (e instanceof DriveError && e.status === 404) return;
      throw e;
    }
  }
}

export const VAULT_FILE = 'vault.json';
export const noteFileName = (id: string) => `n_${id}.json`;
export function noteIdFromFileName(name: string): string | null {
  const m = /^n_([A-Za-z0-9_-]{8,64})\.json$/.exec(name);
  return m ? m[1]! : null;
}
