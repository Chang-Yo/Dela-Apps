import type { SourceItem } from '../contract';

export interface CourseFileEntry {
  sourceId: string;
  name: string;
  folders: string[];
}

/** 收集一门课程「文件」根目录（courseId:files）下的全部文件；模块、作业提交等
 *  重复引用不在根目录链上，天然被排除。 */
export function collectCourseFileEntries(courseId: number, items: SourceItem[]): CourseFileEntry[] {
  const rootId = `${courseId}:files`;
  const byId = new Map(items.map((item) => [item.id, item]));
  const entries = new Map<string, CourseFileEntry>();
  for (const item of items) {
    if (item.kind !== 'file' || !item.sourceId) continue;
    const folders: string[] = [];
    let inFiles = false;
    const seen = new Set<string>();
    for (let id = item.parentId; id && !seen.has(id); id = byId.get(id)?.parentId ?? null) {
      seen.add(id);
      if (id === rootId) {
        inFiles = true;
        break;
      }
      const parent = byId.get(id);
      if (!parent || !parent.id.startsWith('folder:')) break;
      folders.unshift(parent.name);
    }
    if (inFiles) entries.set(item.sourceId, { sourceId: item.sourceId, name: item.name, folders });
  }
  return [...entries.values()];
}
