import { useLayoutEffect } from 'react';

/** The modules with their own soft colour (index.css, `data-module`). */
export type ModuleTint = 'invoice' | 'quotation' | 'purchase' | 'hrm';

/**
 * Gives the whole screen a module's pastel colour while it is open (the shop's request:
 * invoices light blue, quotations light yellow, purchases light purple, HRM light green).
 * Only the page, panels and borders change; the shop's own colour theme stays as it is.
 */
export function useModuleTint(module: ModuleTint | null) {
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (!module) return;
    root.dataset.module = module;
    return () => {
      if (root.dataset.module === module) delete root.dataset.module;
    };
  }, [module]);
}
