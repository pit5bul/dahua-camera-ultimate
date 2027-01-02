import { Logger } from 'homebridge';
import { createHash, randomBytes } from 'crypto';
import { IncomingMessage } from 'http';
import * as http from 'http';
import * as https from 'https';

interface DigestAuth {
  realm: string;
  nonce: string;
  qop: string;
  nc: number;
  opaque?: string;
}

/**
 * Dahua IP Camera HTTP API client with Digest Authentication
 * Connects directly to individual cameras (not via NVR)
 */
const SNAPSHOT_MAX_BYTES = 10 * 1024 * 1024;

/** How long to leave the camera alone after it rejects the login, since every try counts toward its lockout */
export const LOGIN_RETRY_MS = 10 * 60 * 1000;

/**
 * An HTTP error that keeps the status code, so callers can tell a rejected login (401) from other failures.
 */
export class HttpError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

export class DahuaCameraApi {
  private readonly protocol: typeof http | typeof https;
  private digestAuth?: DigestAuth;

  constructor(
    private readonly host: string,
    private readonly port: number,
    secure: boolean,
    private readonly username: string,
    private readonly password: string,
    private readonly log: Logger,
  ) {
    const autoSecure = port === 443 ? true : secure;
    this.protocol = autoSecure ? https : http;
    this.log.debug(`Dahua Camera Ultimate API: ${autoSecure ? 'https' : 'http'}://${host}:${port}`);
  }

  async get<T>(path: string): Promise<T> {
    const response = await this.request('GET', path);
    return this.parseKeyValueResponse<T>(response);
  }

  async getRaw(path: string): Promise<string> {
    return this.request('GET', path);
  }

  /**
   * Get camera device info directly from the camera CGI API
   */
  async getDeviceInfo(): Promise<{
    name?: string;
    model?: string;
    serialNumber?: string;
    firmwareVersion?: string;
    manufacturer?: string;
  }> {
    try {
      const sysInfo = await this.get<Record<string, string>>('/cgi-bin/magicBox.cgi?action=getSystemInfo');
      const deviceType = await this.get<Record<string, string>>('/cgi-bin/magicBox.cgi?action=getDeviceType');
      return {
        name: sysInfo['name'] || sysInfo['deviceName'],
        model: deviceType['type'] || sysInfo['deviceType'],
        serialNumber: sysInfo['serialNumber'],
        firmwareVersion: sysInfo['softwareVersion'],
        manufacturer: 'Dahua',
      };
    } catch (err) {
      this.log.warn(`Failed to get device info: ${err}`);
      return { manufacturer: 'Dahua' };
    }
  }

  /**
   * Fetch a JPEG snapshot straight from the camera, without FFmpeg.
   * Only a 200 response that really is a JPEG is accepted, so an error page is never passed on as an image.
   */
  async getSnapshot(timeoutMs = 8000): Promise<Buffer> {
    let request: http.ClientRequest | undefined;
    let timer: NodeJS.Timeout | undefined;
    const fetchJpeg = (async () => {
      const result = await this.requestRaw('GET', '/cgi-bin/snapshot.cgi?channel=1', false);
      request = result.request;
      const response = result.response;
      if (response.statusCode !== 200) {
        response.resume();
        throw new HttpError(response.statusCode || 0, `HTTP ${response.statusCode}: ${response.statusMessage}`);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response) {
        size += (chunk as Buffer).length;
        if (size > SNAPSHOT_MAX_BYTES) { response.destroy(); throw new Error('snapshot larger than 10 MB'); }
        chunks.push(chunk as Buffer);
      }
      const jpeg = Buffer.concat(chunks);
      // Every JPEG starts with the bytes FF D8
      if (jpeg.length < 2 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error(`camera did not send a JPEG (${jpeg.length} bytes)`);
      return jpeg;
    })();
    // If the timeout wins, fetchJpeg still settles later; this keeps that from being an unhandled rejection
    fetchJpeg.catch(() => undefined);
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { request?.destroy(); reject(new Error(`timed out after ${timeoutMs / 1000}s`)); }, timeoutMs);
    });
    try {
      return await Promise.race([fetchJpeg, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Open a persistent connection for event stream
   * Used for motion detection events
   *
   * The camera sends a heartbeat every few seconds (heartbeat= in the attach URL). If nothing
   * arrives for STALL_MS the connection is treated as dead and reopened. Without this a camera
   * reboot or network drop leaves a half-open socket and motion events stop until restart.
   */
  openEventStream(
    path: string,
    onData: (chunk: string) => void,
    onError: (err: Error) => void,
    onClose: () => void,
  ): { close: () => void } {
    const STALL_MS = 20000;
    const RETRY_MS = 5000;
    let request: http.ClientRequest | null = null;
    let response: IncomingMessage | null = null;
    let closed = false;
    let retry: NodeJS.Timeout | null = null;
    let watchdog: NodeJS.Timeout | null = null;
    // Bumped on every (re)connect so events from an old connection are ignored
    let gen = 0;

    const teardown = () => {
      if (watchdog) { clearTimeout(watchdog); watchdog = null; }
      const req = request;
      const res = response;
      request = null;
      response = null;
      res?.destroy();
      req?.destroy();
    };

    const reconnect = (why: string, delayMs = RETRY_MS) => {
      if (closed || retry) return;
      gen++;
      teardown();
      this.log.debug(`Event stream ${why}, reconnecting in ${delayMs / 1000}s`);
      retry = setTimeout(() => { retry = null; connect(); }, delayMs);
    };

    const arm = (my: number) => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        if (closed || my !== gen) return;
        onError(new Error(`no data for ${STALL_MS / 1000}s`));
        reconnect('stalled');
      }, STALL_MS);
    };

    const connect = async () => {
      if (closed) return;
      const my = ++gen;
      arm(my);
      try {
        const result = await this.requestRaw('GET', path, true);
        if (closed || my !== gen) { result.response.destroy(); result.request.destroy(); return; }
        const status = result.response.statusCode;
        if (status !== 200) {
          result.response.destroy();
          result.request.destroy();
          const rejected = status === 401;
          onError(new HttpError(status || 0, rejected
            ? `the camera rejected the login, trying again in ${LOGIN_RETRY_MS / 60000} minutes`
            : `HTTP ${status}`));
          reconnect('refused', rejected ? LOGIN_RETRY_MS : RETRY_MS);
          return;
        }
        request = result.request;
        response = result.response;
        response.socket?.setKeepAlive(true, 10000);
        response.on('data', (chunk: Buffer) => { if (closed || my !== gen) return; arm(my); onData(chunk.toString()); });
        response.on('end', () => { if (my === gen) reconnect('ended'); });
        response.on('close', () => { if (my === gen) reconnect('closed'); });
        response.on('error', (err) => { if (!closed && my === gen) { onError(err); reconnect('error'); } });
      } catch (err) {
        if (!closed && my === gen) { onError(err as Error); reconnect('failed'); }
      }
    };

    connect();

    return {
      close: () => {
        closed = true;
        gen++;
        if (retry) { clearTimeout(retry); retry = null; }
        teardown();
        onClose();
      },
    };
  }

  private async request(method: string, path: string): Promise<string> {
    const result = await this.requestRaw(method, path, false);
    return new Promise((resolve, reject) => {
      let data = '';
      result.response.on('data', (chunk: Buffer) => { data += chunk.toString(); });
      result.response.on('end', () => resolve(data));
      result.response.on('error', reject);
    });
  }

  private async requestRaw(method: string, path: string, keepAlive: boolean): Promise<{ request: http.ClientRequest; response: IncomingMessage }> {
    const firstResponse = await this.makeRequest(method, path, undefined, keepAlive);
    if (firstResponse.response.statusCode === 401) {
      const wwwAuth = firstResponse.response.headers['www-authenticate'];
      if (!wwwAuth) throw new Error('No WWW-Authenticate header in 401 response');
      firstResponse.response.resume();
      this.digestAuth = this.parseDigestChallenge(wwwAuth);
      const authHeader = this.computeDigestHeader(method, path);
      return this.makeRequest(method, path, authHeader, keepAlive);
    }
    if (firstResponse.response.statusCode !== 200) {
      throw new Error(`HTTP ${firstResponse.response.statusCode}: ${firstResponse.response.statusMessage}`);
    }
    return firstResponse;
  }

  private makeRequest(method: string, path: string, authHeader?: string, keepAlive = false): Promise<{ request: http.ClientRequest; response: IncomingMessage }> {
    return new Promise((resolve, reject) => {
      const options: http.RequestOptions = {
        hostname: this.host,
        port: this.port,
        path,
        method,
        headers: { 'Accept': 'text/plain' },
        timeout: keepAlive ? 0 : 30000,
      };
      (options as any).rejectUnauthorized = false;
      if (authHeader) (options.headers as Record<string, string>)['Authorization'] = authHeader;
      const req = this.protocol.request(options, (res) => resolve({ request: req, response: res }));
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('Request timeout')); });
      req.end();
    });
  }

  private parseKeyValueResponse<T>(text: string): T {
    const result: Record<string, string> = {};
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIndex = trimmed.indexOf('=');
      if (eqIndex > 0) result[trimmed.substring(0, eqIndex).trim()] = trimmed.substring(eqIndex + 1).trim();
    }
    return result as T;
  }

  private parseDigestChallenge(header: string): DigestAuth {
    const auth: DigestAuth = { realm: '', nonce: '', qop: '', nc: 0 };
    for (const part of header.replace(/^Digest\s+/i, '').split(',')) {
      const [key, ...valueParts] = part.trim().split('=');
      const value = valueParts.join('=').replace(/^"|"$/g, '');
      switch (key.toLowerCase().trim()) {
        case 'realm': auth.realm = value; break;
        case 'nonce': auth.nonce = value; break;
        case 'qop': auth.qop = value; break;
        case 'opaque': auth.opaque = value; break;
      }
    }
    return auth;
  }

  private computeDigestHeader(method: string, uri: string): string {
    if (!this.digestAuth) throw new Error('No digest auth available');
    this.digestAuth.nc++;
    const nc = this.digestAuth.nc.toString(16).padStart(8, '0');
    const cnonce = randomBytes(8).toString('hex');
    const ha1 = createHash('md5').update(`${this.username}:${this.digestAuth.realm}:${this.password}`).digest('hex');
    const ha2 = createHash('md5').update(`${method}:${uri}`).digest('hex');
    const response = createHash('md5').update(`${ha1}:${this.digestAuth.nonce}:${nc}:${cnonce}:auth:${ha2}`).digest('hex');
    let header = `Digest username="${this.username}", realm="${this.digestAuth.realm}", nonce="${this.digestAuth.nonce}", uri="${uri}", qop=auth, nc=${nc}, cnonce="${cnonce}", response="${response}"`;
    if (this.digestAuth.opaque) header += `, opaque="${this.digestAuth.opaque}"`;
    return header;
  }
}
