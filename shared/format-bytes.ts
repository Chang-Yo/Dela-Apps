const units = ['B', 'KB', 'MB', 'GB', 'TB'];

/** 格式化字节数；未知或非正数返回 null，供界面区分“未知大小”（例如下载 total=0）。 */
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
