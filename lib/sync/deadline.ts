/**
 * Two fetches, each under its own deadline, settled independently.
 *
 * Written for the scheduled commerce sync, where Shopify answers a 14-day
 * window in about two seconds and Shiprocket walks pages for as long as the
 * range is busy. One shared signal would make Shiprocket's deadline Shopify's
 * too; a single rejection would make one failure the other's. Neither is
 * wanted: Shopify's result must stand on its own, and a Shiprocket overrun
 * must be a Shiprocket failure and nothing more. `Promise.allSettled` gives the
 * second property, a signal per fetch gives the first, and a test holds both.
 *
 * With no budget there are no signals, and this is plain allSettled.
 */
export async function settleWithDeadlines<A, B>(
  budgetMs: number | undefined,
  first: (signal?: AbortSignal) => Promise<A>,
  second: (signal?: AbortSignal) => Promise<B>,
): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
  const deadline = () => (budgetMs && budgetMs > 0 ? AbortSignal.timeout(budgetMs) : undefined);
  return Promise.allSettled([first(deadline()), second(deadline())]);
}
