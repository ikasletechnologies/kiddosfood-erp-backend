import { randomInt } from 'crypto';
import prisma from '../../lib/prisma';
import { AttemptLimiter } from '../../middleware/attempt-limit.middleware';

// The customer reads the OTP to the rider, so staff screens never receive it.
const omit = { otp: true } as const;
const otpAttempts = new AttemptLimiter(5, 15 * 60 * 1000);

export class DeliveryService {
  static async createOrder(data: { orderId: string, riderName?: string, customerPhone: string }) {
    const otp = randomInt(1000, 10000).toString();
    return prisma.delivery.create({
      data: {
        orderId: data.orderId,
        riderName: data.riderName,
        customerPhone: data.customerPhone,
        otp,
        status: 'PENDING'
      }
    });
  }

  static async updateStatus(id: string, status: string) {
    return prisma.delivery.update({
      where: { id },
      data: { status },
      omit
    });
  }

  static async verifyOTP(id: string, otp: string) {
    otpAttempts.check(id);
    const delivery = await prisma.delivery.findUnique({ where: { id } });
    if (delivery?.otp && delivery.otp === otp) {
      otpAttempts.clear(id);
      return prisma.delivery.update({
        where: { id },
        data: { status: 'DELIVERED' },
        omit
      });
    }
    otpAttempts.fail(id);
    throw new Error('Invalid OTP');
  }

  static async getActiveDeliveries(franchiseId?: string) {
    return prisma.delivery.findMany({
      where: {
        ...(franchiseId ? { order: { franchiseId } } : {}),
        status: { in: ['PENDING', 'ASSIGNED', 'IN_TRANSIT'] }
      },
      omit,
      include: {
        order: { include: { orderItems: { include: { product: true } }, customer: true } }
      }
    });
  }
}
