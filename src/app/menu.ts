export interface MenuItem { label?: string; sub?: string; note?: string; danger?: boolean; run?: () => unknown; node?: HTMLElement; sep?: boolean }
