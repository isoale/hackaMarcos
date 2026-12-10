// The review step before every signature. The modal registers itself here;
// asking for a review with no modal mounted REFUSES (resolves false), so a
// transaction is never signed without the person seeing it first.

export type Resolve = (ok: boolean) => void;

export function createReviewGate<R extends object>() {
  let open: ((req: R & { resolve: Resolve }) => void) | null = null;
  return {
    /** Mount the modal. Returns the unmount function. */
    register(fn: (req: R & { resolve: Resolve }) => void): () => void {
      open = fn;
      return () => {
        if (open === fn) open = null;
      };
    },
    /** Ask the person to review. true = sign; false = cancel. */
    review(req: R): Promise<boolean> {
      return new Promise<boolean>((resolve) => {
        if (!open) {
          console.error("Review modal not mounted: operation cancelled.");
          resolve(false);
          return;
        }
        open({ ...req, resolve });
      });
    },
  };
}
