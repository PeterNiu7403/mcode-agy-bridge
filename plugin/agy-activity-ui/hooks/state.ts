import { defineState } from '@minimax/mcode-plugin-extension';

export const state = defineState({
  expandedCalls: { default: {} as Record<string, boolean> },
  expandedGroups: { default: {} as Record<string, boolean> },
});

declare module '@minimax/mcode-plugin-extension' {
  interface ExtensionStateRegistry {
    readonly spec: typeof state.spec;
  }
}
