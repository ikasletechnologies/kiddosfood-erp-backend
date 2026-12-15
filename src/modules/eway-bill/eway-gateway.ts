import { AppError } from '../../middleware/error.middleware';
import { fynamics } from './fynamics.client';
import { perione } from './perione.client';

/** What an e-way bill API provider (GSP) must offer the E-Way Bill service. */
export interface EwbGateway {
  /** Stored on the record; tells which provider and environment issued it. */
  readonly id: string;
  readonly label: string;
  /** Bills from a test environment have no legal value. */
  readonly testMode: boolean;
  configured(): boolean;
  configurationMessage(): string;
  /** The taxpayer GSTIN the provider generates under. */
  taxpayerGstin(): string;
  assertConfigured(ownGstin?: string): void;
  ready(ownGstin: string): Promise<void>;
  generate(payload: any): Promise<EwbResult>;
  reconcile(docType: string, docNo: string): Promise<EwbResult>;
  /** Changes to an issued bill; absent when the provider integration can't do them. */
  readonly lifecycle?: EwbLifecycle;
}
export type EwbResult = { ewbNumber: string; ewbDate: Date; validUntil: Date | null };
export interface EwbLifecycle {
  updateVehicle(input: EwbVehicleInput): Promise<{ validUntil?: Date }>;
  extend(input: EwbVehicleInput & { remainingKm: number; fromPincode: string }): Promise<{ validUntil?: Date }>;
  cancel(input: { ewbNumber: string; reasonCode: string; remarks: string }): Promise<void>;
  details(ewbNumber: string): Promise<{ cancelled: boolean; validUntil: Date | null }>;
}
export type EwbVehicleInput = {
  ewbNumber: string; transMode: string; vehicleNo: string | null; transDocNo: string | null; transDocDate: Date | null;
  fromPlace: string; fromStateCode: number; reasonCode: string; remarks: string;
};

/** EWAY_BILL_PROVIDER decides; without it, Perione is used once its Client ID is set. */
export function ewbGateway(env: NodeJS.ProcessEnv = process.env): EwbGateway {
  const choice = (env.EWAY_BILL_PROVIDER || '').trim().toUpperCase() || (env.PERIONE_CLIENT_ID ? 'PERIONE' : 'FYNAMICS');
  if (choice === 'PERIONE') return perione;
  if (choice === 'FYNAMICS') return fynamics;
  throw new AppError('EWAY_BILL_PROVIDER must be PERIONE or FYNAMICS', 503);
}
