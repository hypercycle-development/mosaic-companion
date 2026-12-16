/**
 * Cart pricing — discount calculation.
 *
 * Business rule: orders with a total above 1000 NOK receive a 10% discount.
 * The discount is returned as a rounded NOK amount (0 if the threshold is not met).
 */

export interface CartItem {
  name: string;
  price: number;
  quantity: number;
}

const DISCOUNT_THRESHOLD = 1000;
const DISCOUNT_RATE = 0.10;

export function calculateDiscount(items: CartItem[]): number {
  const total = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
  if (total > DISCOUNT_THRESHOLD) {
    return Math.round(total * DISCOUNT_RATE);
  }
  return 0;
}
