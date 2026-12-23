import { AppError } from '../../middleware/error.middleware';
const base = 'https://apiv2.shiprocket.in/v1/external';

export class ProviderError extends AppError {
  constructor(
    message: string,
    public uncertain = false
  ) {
    super(message.slice(0, 300), 502);
    Object.setPrototypeOf(this, ProviderError.prototype);
  }
}

function messages(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (value && typeof value === 'object') return Object.values(value).flatMap(messages);
  return [];
}
export function reason(data: any, env = process.env, token?: string) {
  let text = messages([
    data.errors,
    data.error,
    data.error_msg,
    data.message,
    data.response?.data?.awb_assign_error,
    data.response?.data?.message,
    data.response?.message
  ])
    .join(' ')
    .trim();
  for (const secret of [env.SHIPROCKET_PASSWORD, env.SHIPROCKET_EMAIL, env.SHIPROCKET_WEBHOOK_TOKEN, token]
    .filter(Boolean)
    .sort((a, b) => b!.length - a!.length))
    text = text.split(secret!).join('[redacted]');
  return text
    .replace(/[^\s@]+@[^\s@]+/g, '[redacted]')
    .replace(/(password|token)["']?\s*[:=]\s*["']?[^\s"',}]+/gi, '$1=[redacted]')
    .slice(0, 300);
}
export const assigned = (text: string) => /already.{0,45}assign|assign.{0,45}already/i.test(text);
export const queued = (text: string) => /already in pickup queue/i.test(text);

export class ShiprocketClient {
  private session?: Promise<string>;
  constructor(
    private env: NodeJS.ProcessEnv = process.env,
    private http?: typeof fetch
  ) {}
  private async send(path: string, body?: unknown, token?: string) {
    if (!this.http && (process.env.NODE_ENV === 'test' || this.env.NODE_ENV === 'test'))
      throw new ProviderError('Live shipping disabled in tests');
    const signal = AbortSignal.timeout(
      Math.min(60000, Math.max(1, Math.floor(Number(this.env.SHIPROCKET_TIMEOUT_MS) || 20000)))
    );
    try {
      const res = await (this.http || fetch)(base + path, {
        method: body ? 'POST' : 'GET',
        signal,
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: body ? JSON.stringify(body) : undefined
      });
      const cancel = path.startsWith('/orders/cancel');
      if (res.status === 204 && cancel) return { accepted: true };
      const text = await res.text();
      let data: any;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      const message = reason(
        data && typeof data === 'object' ? data : { message: res.status >= 500 ? '' : text },
        this.env,
        token
      );
      // An assignment may have succeeded even when the provider returns a client error.
      if (
        path === '/courier/assign/awb' &&
        (assigned(text) || (data?.awb_assign_status === 0 && data.response?.data?.awb_code))
      )
        throw new ProviderError(message || 'Check the assigned AWB.', true);
      if (res.status === 401 && token) return null;
      if (path === '/auth/login' && !data?.token && message) throw new ProviderError(message, res.status >= 500);
      if (res.status < 500 && path === '/courier/generate/pickup' && queued(text))
        return { pickup_status: 1, queued: true, response: data?.response };
      if (!res.ok)
        throw new ProviderError(
          message || 'Courier request failed (' + res.status + ').',
          res.status >= 500 || res.status === 408 || res.status === 409
        );
      if (!data || typeof data !== 'object') throw new Error();
      if (path.startsWith('/courier/serviceability/?') && data.status === 404)
        return { data: { available_courier_companies: [] } };
      const serverError = data.status_code >= 500 || data.status >= 500;
      const refusal =
        data.awb_assign_status === 0 ||
        data.pickup_status === 0 ||
        data.label_created === 0 ||
        data.status_code >= 400 ||
        data.status >= 400 ||
        data.status === 0 ||
        data.success === false ||
        data.error ||
        messages(data.errors).length ||
        data.status === 'Failed';
      if (serverError || refusal || data.status_code === 350)
        throw new ProviderError(
          message ||
            (data.status_code === 350 ? 'Check your courier wallet balance.' : 'Courier declined the request.'),
          serverError
        );
      if (cancel) return { status: data.status, message };
      if (path === '/courier/assign/awb' && data.awb_assign_status !== 1)
        throw new ProviderError(message || 'Check the assigned AWB.', true);
      return data;
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      throw new ProviderError('No clear reply from courier. Check before trying again.', true);
    }
  }
  private async login() {
    const { SHIPROCKET_EMAIL: email, SHIPROCKET_PASSWORD: password } = this.env;
    if (!email || !password) throw new ProviderError('Configure the courier account first.');
    const r = await this.send('/auth/login', { email, password });
    if (!r?.token) throw new ProviderError('Check the courier account credentials.');
    return r.token as string;
  }
  async request(path: string, body?: any) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = (this.session ??= this.login());
      let token: string;
      try {
        token = await current;
      } catch (e) {
        if (current === this.session) this.session = undefined;
        throw e;
      }
      const data = await this.send(path, body, token);
      if (data) return data;
      if (current === this.session) this.session = undefined;
    }
    throw new ProviderError('Courier login expired.');
  }
}
