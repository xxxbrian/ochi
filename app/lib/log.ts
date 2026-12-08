/** Rejection handler for best-effort work whose failure leaves the user nothing to do. */
export const logFailure = (action: string) => (reason: unknown): void => {
  console.warn(`${action} failed:`, reason instanceof Error ? reason.message : reason);
};
