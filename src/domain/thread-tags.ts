const threadTagPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

export const threadTagMaxLength = 64;
export const threadTagsMaxCount = 32;

export function normalizeThreadTag(value: string): string {
  return value.trim().toLowerCase();
}

export function isValidThreadTag(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= threadTagMaxLength &&
    threadTagPattern.test(value)
  );
}
