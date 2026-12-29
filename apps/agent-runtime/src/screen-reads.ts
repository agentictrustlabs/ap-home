/** Whether a supplied plan only reads documents from a Library: every step is one, and none writes. */
export function readsOnlyLibrary(plan: unknown): boolean {
  const steps = (plan as { steps?: unknown } | null | undefined)?.steps;
  return Array.isArray(steps) && steps.length > 0 &&
    steps.every((s) => ['library.file.read', 'library.files.list'].includes(String((s as { toolId?: unknown } | null)?.toolId)));
}
