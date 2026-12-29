export const MAX_ACTIVE_DAY_TEMPLATES = 20;
export const MAX_TOTAL_DAY_TEMPLATES = 100;
export const MAX_DAY_TEMPLATE_ITEMS = 100;
export const MAX_TOTAL_DAY_TEMPLATE_ITEMS = 300;

export const MAX_TEMPLATE_LIST_DOCUMENT_READS =
  MAX_ACTIVE_DAY_TEMPLATES * (MAX_DAY_TEMPLATE_ITEMS + 1) +
  MAX_ACTIVE_DAY_TEMPLATES;

export function canCreateDayTemplate(
  activeTemplateCount: number,
  totalTemplateCount: number,
) {
  return (
    Number.isInteger(activeTemplateCount) &&
    activeTemplateCount >= 0 &&
    activeTemplateCount < MAX_ACTIVE_DAY_TEMPLATES &&
    Number.isInteger(totalTemplateCount) &&
    totalTemplateCount >= activeTemplateCount &&
    totalTemplateCount < MAX_TOTAL_DAY_TEMPLATES
  );
}
