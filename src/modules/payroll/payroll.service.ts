import { operationKind } from '../finance/operation-accounts';
import prisma from '../../lib/prisma';
import { FinanceService } from '../finance/finance.service';

export class PayrollService {
  // ─── Salary Components ───────────────────────────────────────────────────────

  static async getComponents() {
    return prisma.salaryComponent.findMany({ orderBy: [{ type: 'asc' }, { name: 'asc' }] });
  }

  static async createComponent(data: {
    name: string;
    type: 'EARNING' | 'DEDUCTION';
    calculationType?: string;
    value: number;
  }) {
    return prisma.salaryComponent.create({ data: { ...data, calculationType: data.calculationType || 'FIXED' } });
  }

  static async updateComponent(id: string, data: Partial<{
    name: string;
    calculationType: string;
    value: number;
    isActive: boolean;
  }>) {
    return prisma.salaryComponent.update({ where: { id }, data });
  }

  // ─── Salary Structures ───────────────────────────────────────────────────────

  static async getStructures() {
    return prisma.salaryStructure.findMany({
      include: { items: { include: { component: true } }, _count: { select: { employees: true } } },
      orderBy: { name: 'asc' }
    });
  }

  static async getStructureById(id: string) {
    return prisma.salaryStructure.findUnique({
      where: { id },
      include: { items: { include: { component: true } } }
    });
  }

  static async createStructure(data: {
    name: string;
    description?: string;
    items: Array<{ componentId: string; overrideValue?: number }>;
  }) {
    return prisma.salaryStructure.create({
      data: {
        name: data.name,
        description: data.description,
        items: { create: data.items.map((item) => ({ componentId: item.componentId, overrideValue: item.overrideValue })) }
      },
      include: { items: { include: { component: true } } }
    });
  }

  static async updateStructure(id: string, data: { name?: string; description?: string }) {
    return prisma.salaryStructure.update({ where: { id }, data });
  }

  // ─── Payroll Processing ──────────────────────────────────────────────────────

  static async getPayrolls(franchiseId?: string) {
    const payslips = franchiseId ? { where: { employee: { user: { franchiseId } } } } : true;
    return prisma.payroll.findMany({
      include: { _count: { select: { payslips } } },
      orderBy: [{ year: 'desc' }, { month: 'desc' }]
    });
  }

  static async createPayroll(data: { month: number; year: number }) {
    return prisma.payroll.create({ data });
  }

  static async processPayroll(payrollId: string) {
   return prisma.$transaction(async (tx) => {
    const payroll = await tx.payroll.findUnique({ where: { id: payrollId } });
    if (!payroll) throw new Error('Payroll not found');
    // One run at a time per month, so an employee gets one payslip for it.
    await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${`payroll:${payroll.year}-${payroll.month}`}))) l`;

    const monthStart = new Date(payroll.year, payroll.month - 1, 1);
    const monthEnd = new Date(payroll.year, payroll.month, 0);

    const employees = await tx.employee.findMany({
      include: {
        salaryStructure: { include: { items: { include: { component: true } } } },
        leaves: {
          where: {
            status: 'APPROVED',
            startDate: { lte: monthEnd },
            endDate: { gte: monthStart }
          },
          include: { leaveType: true }
        }
      }
    });

    const payslips: object[] = [];

    for (const emp of employees) {
      const baseSalary = emp.salary ? Number(emp.salary) : 0;
      if (baseSalary === 0) continue;

      // In a standard 30-day month calculation
      const workingDays = 30;
      
      let unpaidLeaveDays = 0;
      for (const leave of emp.leaves) {
        // Only deduct if leave is NOT paid
        if (leave.leaveType.isPaid) continue;

        const overlapStart = leave.startDate < monthStart ? monthStart : leave.startDate;
        const overlapEnd = leave.endDate > monthEnd ? monthEnd : leave.endDate;
        
        const diffTime = overlapEnd.getTime() - overlapStart.getTime();
        const diffDays = Math.max(0, Math.ceil(diffTime / (1000 * 60 * 60 * 24)) + 1);
        unpaidLeaveDays += diffDays;
      }

      const payableDays = Math.max(0, workingDays - unpaidLeaveDays);
      const dailySalary = baseSalary / workingDays;
      const deductionAmount = Math.round(dailySalary * unpaidLeaveDays);

      const components: { name: string; type: string; amount: number }[] = [
        { name: 'Basic Salary', type: 'EARNING', amount: baseSalary },
      ];

      if (unpaidLeaveDays > 0) {
        components.push({ name: `Unpaid Leave (${unpaidLeaveDays} days)`, type: 'DEDUCTION', amount: deductionAmount });
      }

      // Previously the "Salary Components & Structures" builder (HRA, PF,
      // custom allowances/deductions, etc.) was pure reference data — an
      // employee's assigned SalaryStructure was fetched above but never
      // actually read here; every payslip only ever paid flat baseSalary.
      let structureEarnings = 0;
      let structureDeductions = 0;
      for (const item of emp.salaryStructure?.items || []) {
        if (!item.component.isActive) continue;
        const rawValue = item.overrideValue ?? item.component.value;
        const amount = item.component.calculationType === 'PERCENTAGE'
          ? Math.round((baseSalary * rawValue) / 100)
          : Math.round(rawValue);
        if (amount === 0) continue;

        components.push({ name: item.component.name, type: item.component.type, amount });
        if (item.component.type === 'EARNING') structureEarnings += amount;
        else structureDeductions += amount;
      }

      const totalEarnings = baseSalary + structureEarnings;
      const totalDeductions = deductionAmount + structureDeductions;
      const netSalary = Math.round(dailySalary * payableDays) + structureEarnings - structureDeductions;

      const existing = await tx.payslip.findFirst({
        where: { employeeId: emp.id, month: payroll.month, year: payroll.year }
      });

      if (!existing) {
        const payslip = await tx.payslip.create({
          data: {
            payrollId,
            employeeId: emp.id,
            month: payroll.month,
            year: payroll.year,
            basicSalary: baseSalary,
            totalEarnings,
            totalDeductions,
            netSalary,
            components
          }
        });
        payslips.push(payslip);
      }
    }

    await tx.payroll.update({ where: { id: payrollId }, data: { status: 'PROCESSED', processedAt: new Date() } });

    return { payrollId, payslipsGenerated: payslips.length };
   }, { timeout: 60000 });
  }

  // ─── Payslips ────────────────────────────────────────────────────────────────

  static async getPayslips(filters: { employeeId?: string; month?: number; year?: number; payrollId?: string; franchiseId?: string }) {
    const where: any = {};
    if (filters.franchiseId) where.employee = { user: { franchiseId: filters.franchiseId } };
    if (filters.employeeId) where.employeeId = filters.employeeId;
    if (filters.month) where.month = filters.month;
    if (filters.year) where.year = filters.year;
    if (filters.payrollId) where.payrollId = filters.payrollId;

    return prisma.payslip.findMany({
      where,
      include: {
        employee: { include: { user: { select: { fullName: true, email: true } } } },
        payroll: true
      },
      orderBy: [{ year: 'desc' }, { month: 'desc' }]
    });
  }

  static async getPayslipById(id: string) {
    return prisma.payslip.findUnique({
      where: { id },
      include: {
        employee: {
          include: {
            user: { select: { fullName: true, email: true, phone: true } },
            salaryStructure: true
          }
        },
        payroll: true
      }
    });
  }

  static async markPayslipPaid(id: string, accountId: string, paidBy?: string, franchiseId?: string | null) {
    if (!accountId) throw new Error('Source Account ID is required for payroll payments.');

    return prisma.$transaction(async (tx) => {
      // One payment per payslip, however many times Pay is clicked.
      await tx.$queryRaw`SELECT id FROM "Payslip" WHERE id = ${id} FOR UPDATE`;
      const payslip = await tx.payslip.findUnique({ 
        where: { id },
        include: { employee: { include: { user: true } } }
      });
      if (!payslip) throw new Error('Payslip not found');
      if (payslip.status === 'PAID') throw new Error('Payslip is already paid');

      // 1. Central Payment & Account Adjustment
      const source = await tx.account.findUnique({ where: { id: accountId }, select: { type: true, accountCode: true } });
      await FinanceService.createPayment({
        tx,
        amount: payslip.netSalary,
        flow: 'OUT',
        status: 'PAID',
        sourceAccount: accountId,
        franchiseId,
        method: source?.type === 'CASH' ? 'CASH' : operationKind(source) || 'BANK_TRANSFER',
        sourceModule: 'PAYROLL',
        linkedDocType: 'PAYSLIP',
        linkedDocId: payslip.id,
        entityType: 'EMPLOYEE',
        entityId: payslip.employeeId,
        createdBy: paidBy || 'PAYROLL_SYSTEM'
      });

      // 2. Update Payslip status
      return tx.payslip.update({
        where: { id },
        data: { status: 'PAID', paidAt: new Date() }
      });
    });
  }

  static async createManualPayslip(data: {
    employeeId: string;
    month: number;
    year: number;
    basicSalary: number;
    totalEarnings: number;
    totalDeductions: number;
    netSalary: number;
    otHours?: number;
    otAmount?: number;
    components: any[];
  }) {
    return prisma.payslip.create({
      data,
      include: { employee: { include: { user: { select: { fullName: true } } } } }
    });
  }
}
