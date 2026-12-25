// listen adds one listener for each event name (a space between two names) and returns the way to
// take all of them off again.
export function listen<E extends Event>(
  target: EventTarget,
  types: string,
  listener: (ev: E) => void,
  options?: boolean | AddEventListenerOptions,
): () => void {
  const names = types.split(" ");
  for (const type of names) target.addEventListener(type, listener as EventListener, options);
  return () => {
    for (const type of names) target.removeEventListener(type, listener as EventListener, options);
  };
}
