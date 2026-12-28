let disposeActiveTheme: (() => void) | undefined;

export function applyTheme(): () => void {
  disposeActiveTheme?.();
  const root = document.documentElement;
  root.dataset.kynthosBrand = 'dela';
  const scheme = matchMedia('(prefers-color-scheme: dark)');
  const update = () => {
    root.dataset.kynthosTheme = scheme.matches ? 'dark' : 'light';
  };
  update();
  scheme.addEventListener('change', update);
  const dispose = () => {
    scheme.removeEventListener('change', update);
    if (disposeActiveTheme === dispose) disposeActiveTheme = undefined;
  };
  disposeActiveTheme = dispose;
  return dispose;
}
