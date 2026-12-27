export type Kind = 'DELIVERY' | 'PICKUP' | 'PARTY';

/** Each kind of order moves through its own steps, one at a time. */
export const STAGES: Record<Kind, readonly string[]> = {
  DELIVERY: ['Order confirmed', 'Shop is packing', 'Delivery partner picked up', 'Delivered'],
  PICKUP: ['Order confirmed', 'Shop is preparing', 'Ready to collect', 'Collected'],
  PARTY: ['Booking confirmed', 'Planning your setup', 'Team on the way', 'Setting up', 'Completed'],
};

export const lastStage = (kind: Kind) => STAGES[kind].length - 1;
export const withStages = <T extends { kind: Kind }>(order: T) => ({ ...order, stages: STAGES[order.kind] });
