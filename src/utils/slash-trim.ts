/**
 * Removes all trailing forward slashes (`/`, ASCII 47) in deterministic O(N) linear time
 * without regular-expression backtracking (`js/polynomial-redos` / CWE-1333 safe).
 */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Removes all leading and trailing forward slashes (`/`, ASCII 47) in deterministic O(N) linear time
 * without regular-expression backtracking (`js/polynomial-redos` / CWE-1333 safe).
 */
export function trimSlashes(value: string): string {
  const len = value.length;
  let start = 0;
  while (start < len && value.charCodeAt(start) === 47) {
    start += 1;
  }
  if (start === len) {
    return "";
  }
  let end = len;
  while (end > start && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return start === 0 && end === len ? value : value.slice(start, end);
}
