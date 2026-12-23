export class MockGateway {
  async request(path: string, b: Record<string, any> = {}): Promise<any> {
    const [route, q] = path.split('?');
    const params = new URLSearchParams(q);
    switch (route) {
      case '/courier/serviceability/': {
        const zone = params.get('pickup_postcode')?.[0] === params.get('delivery_postcode')?.[0] ? 0 : 25;
        const weight = Number(params.get('weight'));
        return {
          data: {
            recommended_courier_company_id: 1,
            available_courier_companies: [params.get('pickup_postcode'), params.get('delivery_postcode')].includes(
              '999999'
            )
              ? []
              : ['Parcel', 'Road', 'Air', 'Express'].map((name, i) => ({
                  courier_company_id: i + 1,
                  courier_name: name,
                  rate: 35 + zone + 10 * i + Math.ceil(weight * 2) * 8,
                  estimated_delivery_days: 5 - i,
                  charge_weight: weight
                }))
          }
        };
      }
      case '/orders/create/adhoc':
      case '/orders/create/return':
        return { order_id: b.order_id, shipment_id: b.order_id };
      case '/courier/assign/awb':
        return { awb_assign_status: 1, response: { data: { awb_code: 'MOCK' + b.shipment_id } } };
      case '/courier/generate/pickup':
        return {
          pickup_status: 1,
          response: {
            pickup_token_number: 'TEST',
            pickup_scheduled_date: b.pickup_date?.[0] ? b.pickup_date[0] + ' 10:00:00' : undefined
          }
        };
      case '/settings/company/pickup':
        return { data: { shipping_address: [] } };
      case '/settings/company/addpickup':
        return { success: true, pickup_id: 'MOCK' + b.pickup_location };
      case '/account/details/wallet-balance':
        return { data: { balance_amount: 1000 } };
      case '/orders/cancel':
      case '/orders/cancel/shipment/awbs':
        return { status: 'CANCELLED' };
      default:
        if (path.startsWith('/shipments/')) return { data: { awb: 'MOCK' + route.split('/').pop() } };
        return { status: 1, label_created: 1 };
    }
  }
}
