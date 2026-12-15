import { BadRequestException } from '@nestjs/common';

// Notification 9/2025 IT (Rate), schedules I and II. Compare the discounted
// per-piece value in paise without rounding each unit's share of a discount.
export function posApparelRate(rate: number, hsn: string | null | undefined, net: number, quantity: number, inclusive: boolean): number {
  if (![5, 18].includes(rate) || !/^(61|62)(?:\d{2}){1,3}$/.test(hsn?.trim() ?? '')) return rate;
  const paise = Math.round(net * 100);
  if (!inclusive) return paise <= 250000 * quantity ? 5 : 18;
  if (paise <= 262500 * quantity) return 5;
  if (paise > 295000 * quantity) return 18;
  // Neither candidate net amount satisfies its own slab. Do not guess.
  throw new BadRequestException('Review the GST-inclusive garment price. Enter a price consistent with the per-piece tax slab.');
}
