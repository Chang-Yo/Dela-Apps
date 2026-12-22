const units = ['B', 'KB', 'MB', 'GB', 'TB'];

export function formatBytes(bytes: number): string | null {
  if (!Number.isFinite(bytes) || bytes <= 0) return null;
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index++;
  }
  const rounded = bytes >= 100 ? Math.round(bytes) : Math.round(bytes * 10) / 10;
  return `${rounded} ${units[index]}`;
}
