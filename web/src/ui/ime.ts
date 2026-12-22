// Input methods (Japanese, Chinese, Korean and others). While text is being converted, Enter
// accepts the conversion and Escape cancels it: both keys belong to the input method, not to the
// app. The browser marks such a keydown with isComposing or with the key code 229. Safari sends the
// accepting Enter after the composition ended, with isComposing false, so both marks are read.

// isImeKey reports whether a keydown belongs to a running conversion.
export function isImeKey(ev: KeyboardEvent): boolean {
  return ev.isComposing || ev.keyCode === 229;
}

// installImeGuard keeps every keydown of a conversion away from the app's own handlers. It is one
// listener on the window in the capture phase, before every other one, so no Enter or Escape
// handler has to think of it. The input method and the field still get the key. It returns the
// function that removes the guard.
export function installImeGuard(target: Window): () => void {
  const onKeyDown = (ev: KeyboardEvent): void => {
    if (isImeKey(ev)) ev.stopImmediatePropagation();
  };
  target.addEventListener("keydown", onKeyDown, true);
  return () => target.removeEventListener("keydown", onKeyDown, true);
}
