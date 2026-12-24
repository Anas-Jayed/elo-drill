/**
 * Maps an export click result to the pools-modal status notice (reviewer
 * 2026-12-24: "a clean export clears an old notice"). The caller clears any
 * existing notice FIRST (setStatusNotice(null)); this pure helper returns a
 * warning notice ONLY when the export returned warning strings, so a clean
 * export leaves nothing on screen. Extracted for unit tests — this repo has
 * no component-test infra.
 */
export interface ExportWarningNotice {
  kind: 'warning';
  title: string;
  details: string[];
}

export function buildExportWarningNotice(
  result: { warnings: string[] } | undefined,
  warnTitle: string
): ExportWarningNotice | null {
  return result && result.warnings.length > 0
    ? { kind: 'warning', title: warnTitle, details: result.warnings }
    : null;
}
