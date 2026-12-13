/** Overflowing a Node timer fires it almost immediately. Keep one absolute cutoff. */
export function watchDeadline(at: number, fire: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const arm = () => {
    timer = setTimeout(() => {
      if (Date.now() < at) arm();
      else fire();
    }, Math.min(2_147_483_647, Math.max(1, at - Date.now())));
  };
  arm();
  return () => clearTimeout(timer);
}
