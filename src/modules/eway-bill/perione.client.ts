import { AppError } from '../../middleware/error.middleware';
import { EWB_ERROR_CODES } from './ewaybill-error-codes';
import { FynamicsError as EwbProviderError, providerDate } from './fynamics.client';
import type { EwbGateway, EwbLifecycle, EwbResult, EwbVehicleInput } from './eway-gateway';

// Perione e-Way Bill API v1.03 (https://perione.in/apis/ewaybill.html).
// Every call carries email (query) and ip_address / client_id / client_secret /
// gstin (headers). authenticate opens a session on Perione's side: no token is
// passed back on later calls. Payloads are plain JSON.

const BASE_URLS: Record<string, string> = { sandbox: 'https://staging.perione.in', production: 'https://api.perione.in' };
const REQUIRED = ['PERIONE_EMAIL', 'PERIONE_CLIENT_ID', 'PERIONE_CLIENT_SECRET', 'PERIONE_GSTIN', 'PERIONE_EWAY_USERNAME', 'PERIONE_EWAY_PASSWORD', 'PERIONE_IP_ADDRESS'];
// Published token life is 1 hour (sandbox) and 6 hours (production); renew early.
const SESSION_MS: Record<string, number> = { sandbox: 50 * 60_000, production: 5.5 * 3_600_000 };

const SESSION_CODES = ['105', '106', '238'];
const NOT_FOUND_CODES = ['325', '418'];
// The bill may exist even though this call failed: look it up, never resend.
const MAYBE_ISSUED_CODES = ['240', '431', '604', '813'];

export class PerioneError extends EwbProviderError {
  constructor(message: string, uncertain = false, public kind?: 'SESSION' | 'NOT_FOUND') {
    super(message, uncertain);
    Object.setPrototypeOf(this, PerioneError.prototype);
  }
}

const istDate = (d: Date | null) => d
  ? new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' }).format(d)
  : '';

const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The result object, whether it is returned directly or inside `data`. */
function resultOf(body: any): Record<string, any> {
  let data = body?.data ?? body?.Data;
  if (typeof data === 'string') { try { data = JSON.parse(data); } catch { /* not JSON */ } }
  return isObject(data) ? data : isObject(body) ? body : {};
}
const flagOf = (body: any) => String(body?.status_cd ?? body?.status ?? body?.Status ?? body?.success ?? '').trim().toLowerCase();
const failed = (body: any) => ['0', 'false', 'error', 'failed', 'failure'].includes(flagOf(body))
  || (isObject(body?.error) ? Object.keys(body.error).length > 0 : !!body?.error && body.error !== 'null');
const confirmed = (body: any) => ['1', 'true', 'success', 'sucess'].includes(flagOf(body));

export class PerioneClient implements EwbGateway {
  private sessionUntil = 0;
  private pending?: Promise<void>;
  readonly label = 'Perione';
  constructor(private env: NodeJS.ProcessEnv = process.env, private http: typeof fetch = (url, init) => fetch(url, init)) {}

  private get mode() { return (this.env.PERIONE_ENV || 'sandbox').trim().toLowerCase(); }
  get id() { return this.mode === 'production' ? 'PERIONE_PRODUCTION' : 'PERIONE_SANDBOX'; }
  get testMode() { return this.mode !== 'production'; }
  taxpayerGstin() { return this.env.PERIONE_GSTIN || ''; }
  configured() { return !!BASE_URLS[this.mode] && REQUIRED.every(key => !!this.env[key]?.trim()); }

  configurationMessage() {
    if (!BASE_URLS[this.mode]) return 'PERIONE_ENV must be "sandbox" or "production".';
    const missing = REQUIRED.filter(key => !this.env[key]?.trim());
    if (missing.length) return 'No official E-Way Bill has been generated: the Perione setup is incomplete. Missing backend configuration: ' + missing.join(', ') + '.';
    return this.testMode ? 'Perione SANDBOX is active: bills generated now are tests and are not valid for moving goods.' : 'Perione is connected. Bills are generated on the government portal.';
  }

  assertConfigured(ownGstin?: string) {
    if (!this.configured()) throw new AppError(this.configurationMessage(), 503);
    if (!ownGstin) return;
    const taxpayer = this.taxpayerGstin();
    if (this.testMode) {
      // The sandbox only knows its own test GSTINs. One of the same state can stand
      // in for the real GSTIN; another state's would contradict the state codes.
      if (ownGstin.slice(0, 2) !== taxpayer.slice(0, 2)) throw new AppError(`For testing, set PERIONE_GSTIN to the Perione sandbox GSTIN of state ${ownGstin.slice(0, 2)} (now ${taxpayer.slice(0, 2)}).`, 422);
    } else if (ownGstin !== taxpayer) {
      throw new AppError(`This E-Way Bill is for GSTIN ${ownGstin}, but Perione is set up for another GSTIN.`, 422);
    }
  }

  private safe(value: unknown) {
    let text = String(value ?? '').replace(/[\r\n]+/g, ' ').slice(0, 500);
    for (const key of ['PERIONE_CLIENT_ID', 'PERIONE_CLIENT_SECRET', 'PERIONE_EWAY_PASSWORD', 'PERIONE_EMAIL']) {
      const secret = this.env[key];
      if (secret) text = text.split(secret).join('[REDACTED]');
    }
    return text;
  }

  /** Turns any of the service's error shapes into one readable error. */
  private failure(body: any, httpStatus: number): PerioneError {
    const error = body?.error ?? body?.errors;
    const parts = [isObject(error) ? error.message ?? error.errorMessage ?? error.error_desc : error, body?.status_desc, body?.message, body?.errorMessage]
      .filter(v => typeof v === 'string' && v.trim()) as string[];
    const nested = isObject(error) ? error.errorCodes : body?.errorCodes;
    const codeText = (isObject(nested) ? nested.errorCodes : nested) ?? (isObject(error) ? error.error_cd ?? error.errorCode ?? error.code : body?.error_cd);
    const codes = [...new Set([codeText, parts[0]].flatMap(v => String(v ?? '').match(/\b\d{3}\b/g) || []))].filter(code => EWB_ERROR_CODES[code]);
    const described = codes.map(code => `${EWB_ERROR_CODES[code]} (code ${code})`);
    const plain = parts.filter(text => /[a-z]{3}/i.test(text));
    const message = this.safe([...new Set(described.length ? described : plain)].join('; ') || `E-Way Bill service returned an error (HTTP ${httpStatus})`);
    const session = codes.some(code => SESSION_CODES.includes(code)) || (httpStatus === 401 && /token/i.test(message));
    if (session) return new PerioneError(message, false, 'SESSION');
    const uncertain = httpStatus >= 500 || codes.some(code => MAYBE_ISSUED_CODES.includes(code)) || /already.*(generated|exist)|duplicate/i.test(message);
    const notFound = codes.some(code => NOT_FOUND_CODES.includes(code)) || /no record|not found/i.test(message);
    return new PerioneError(message, uncertain, notFound && !uncertain ? 'NOT_FOUND' : undefined);
  }

  private async request(path: string, query: Record<string, string>, body?: unknown) {
    // The service takes the API password in the query string, so the URL must
    // never reach a log or an error message.
    const url = `${BASE_URLS[this.mode]}/ewaybillapi/v1.03/${path}?${new URLSearchParams({ email: this.env.PERIONE_EMAIL!, ...query })}`;
    let response: Response;
    try {
      response = await this.http(url, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          accept: 'application/json', 'content-type': 'application/json', ip_address: this.env.PERIONE_IP_ADDRESS!,
          client_id: this.env.PERIONE_CLIENT_ID!, client_secret: this.env.PERIONE_CLIENT_SECRET!, gstin: this.taxpayerGstin(),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(45_000),
        redirect: 'error',
      });
    } catch { throw new PerioneError('Could not reach the E-Way Bill service, or it timed out. Use Check Status before trying again.', true); }
    let data: any;
    try { data = await response.json(); } catch { throw new PerioneError(`Unreadable reply from the E-Way Bill service (HTTP ${response.status}). Use Check Status before trying again.`, true); }
    if (!response.ok || failed(data)) throw this.failure(data, response.status);
    return data;
  }

  private async authenticate() {
    try {
      await this.request('authenticate', { username: this.env.PERIONE_EWAY_USERNAME!, password: this.env.PERIONE_EWAY_PASSWORD! });
    } catch (e) {
      // Nothing was submitted yet, so a failed login never leaves a bill in doubt.
      throw new PerioneError(`E-Way Bill login failed: ${(e as Error).message.replace(' Use Check Status before trying again.', '')}`);
    }
    this.sessionUntil = Date.now() + SESSION_MS[this.mode];
  }

  private async session() {
    if (this.sessionUntil > Date.now()) return;
    if (!this.pending) this.pending = this.authenticate().finally(() => { this.pending = undefined; });
    await this.pending;
  }

  async ready(ownGstin: string) { this.assertConfigured(ownGstin); await this.session(); }

  /** A rejected session means the request was never processed, so it is safe to log in again and resend once. */
  private async call(path: string, query: Record<string, string>, body?: unknown) {
    await this.session();
    try { return await this.request(`ewayapi/${path}`, query, body); }
    catch (e) {
      if (!(e instanceof PerioneError) || e.kind !== 'SESSION') throw e;
      this.sessionUntil = 0;
      await this.session();
      return this.request(`ewayapi/${path}`, query, body);
    }
  }

  private unexpected(path: string, body: any): PerioneError {
    // Field names only, to adjust the mapping if the service's format differs.
    console.error(`[E-Way Bill] Unexpected ${path} reply. Fields: ${Object.keys(body || {}).join(', ')} / data: ${Object.keys(resultOf(body)).join(', ')}`);
    return new PerioneError('The E-Way Bill service did not confirm the result. Use Check Status before trying again.', true);
  }

  private issued(path: string, body: any): EwbResult {
    const d = resultOf(body);
    const ewbNumber = String(d.ewayBillNo ?? d.ewbNo ?? '');
    if (!/^\d{12}$/.test(ewbNumber) || !d.ewayBillDate) throw this.unexpected(path, body);
    return { ewbNumber, ewbDate: providerDate(d.ewayBillDate), validUntil: d.validUpto ? providerDate(d.validUpto) : null };
  }

  async generate(payload: any) {
    // Sandbox: the test taxpayer stands in for the real GSTIN (see assertConfigured).
    const own = payload.supplyType === 'I' ? 'toGstin' : 'fromGstin';
    return this.issued('genewaybill', await this.call('genewaybill', {}, this.testMode ? { ...payload, [own]: this.taxpayerGstin() } : payload));
  }

  async reconcile(docType: string, docNo: string) {
    const found = this.issued('getewaybillgeneratedbyconsigner', await this.call('getewaybillgeneratedbyconsigner', { docType, docNo }));
    // This lookup also returns cancelled bills, without saying so.
    if ((await this.lifecycle.details(found.ewbNumber)).cancelled) throw new PerioneError(`E-Way Bill ${found.ewbNumber} for this document is cancelled on the portal.`, false, 'NOT_FOUND');
    return found;
  }

  private async change(path: string, payload: unknown, evidence: string[]) {
    const body = await this.call(path, {}, payload);
    const d = resultOf(body);
    if (!confirmed(body) && !evidence.some(key => d[key])) throw this.unexpected(path, body);
    return d.validUpto ? { validUntil: providerDate(d.validUpto) } : {};
  }

  private movement(i: EwbVehicleInput) {
    return {
      ewbNo: Number(i.ewbNumber), vehicleNo: i.vehicleNo || '', fromPlace: i.fromPlace, fromState: i.fromStateCode,
      transDocNo: i.transDocNo || '', transDocDate: istDate(i.transDocDate), transMode: i.transMode,
    };
  }

  readonly lifecycle: EwbLifecycle = {
    updateVehicle: i => this.change('vehewb', { ...this.movement(i), reasonCode: i.reasonCode, reasonRem: i.remarks }, ['vehUpdDate', 'validUpto']),
    extend: i => this.change('extendvalidity', {
      ...this.movement(i), remainingDistance: i.remainingKm, extnRsnCode: Number(i.reasonCode), extnRemarks: i.remarks, fromPincode: Number(i.fromPincode),
      // "M": the goods are moving. Goods halted in a warehouse ("T") need an address the ERP does not collect.
      consignmentStatus: 'M', transitType: '', addressLine1: '', addressLine2: '', addressLine3: '',
    }, ['validUpto']),
    cancel: async i => { await this.change('canewb', { ewbNo: Number(i.ewbNumber), cancelRsnCode: Number(i.reasonCode), cancelRmrk: i.remarks }, ['cancelDate']); },
    details: async ewbNumber => {
      const body = await this.call('getewaybill', { ewbNo: ewbNumber });
      const d = resultOf(body);
      if (String(d.ewbNo ?? d.ewayBillNo ?? '') !== ewbNumber) throw this.unexpected('getewaybill', body);
      return { cancelled: String(d.status).toUpperCase() === 'CNL', validUntil: d.validUpto ? providerDate(d.validUpto) : null };
    },
  };
}
export const perione = new PerioneClient();
