// Modified by Neuve AI in 2026: remove the CodeView instance type. See NOTICE.md.

import type { Virtualizer } from './Virtualizer';

// FIXME(amadeus): REMOVE ME AFTER RELEASING VIRTUALIZATION
declare global {
  interface Window {
    __INSTANCE?: Virtualizer;
    __TOGGLE?: () => void;
    __LOG?: boolean;
  }
}
