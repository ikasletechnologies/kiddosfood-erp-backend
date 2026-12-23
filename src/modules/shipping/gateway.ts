import { ShiprocketClient } from './shiprocket.client';
import { MockGateway } from './mock.gateway';
import { requireThat } from './validation';
export interface Gateway {
  request(path: string, body?: any): Promise<any>;
}
const live = new ShiprocketClient(),
  mock = new MockGateway();
let injected: Gateway | undefined;

export function setGatewayForTests(g?: Gateway) {
  requireThat(process.env.NODE_ENV === 'test', 'Test only');
  injected = g;
}

export function mode() {
  const m = process.env.SHIPROCKET_MODE;
  return m === 'mock' || m === 'live' ? m : 'off';
}
export const history = () => (mode() === 'mock' ? 'mock' : 'live');

export function gateway(expected: string = mode()): Gateway {
  requireThat(mode() !== 'off' && mode() === expected, 'Shipping is disabled for this shipment.', 409);
  return (process.env.NODE_ENV === 'test' && injected) || (expected === 'mock' ? mock : live);
}
