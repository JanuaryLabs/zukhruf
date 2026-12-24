/** The wake of a transaction: "read the queue" (ADR 0002). */
export const WAKE = '\0';

/** The wake of a sender that found the queue full: "read the queue, then write your position" (ADR 0019). */
export const POSITION_REQUEST = '\x01';
