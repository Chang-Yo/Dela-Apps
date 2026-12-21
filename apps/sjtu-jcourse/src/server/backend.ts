import type { AppContext } from '@dela-agent/sdk';
import { z } from 'zod';
import { sections, type CoursePage, type Detail } from '../contract';
import { community } from './api';
import { catalog } from './catalog';
import { teaching, teachingSemester } from './teaching';

const id = z.int().positive();
const search = z.strictObject({
  section: z.enum(sections),
  query: z.string().trim().min(1).max(200),
  semester: teachingSemester.optional(),
  page: id,
});
const string = z.string().nullish();
const course = z.object({
  id,
  name: z.string(),
  code: z.string(),
  credit: z.union([z.number(), z.string()]).nullish(),
  department: string,
  language: string,
  main_teacher: z.object({ name: z.string() }).nullish(),
  rating: z.object({ count: z.number(), avg: z.number().nullish() }).nullish(),
});
const review = z.object({
  rating: z.number(),
  content: z.string(),
  semester: string,
  like_count: z.number().nullish(),
});
const listing = z.object({ page: id, total: z.int().nonnegative(), page_size: id });
const info = (...fields: (string | null | undefined)[]) => fields.filter(Boolean).join(' · ');
const credits = (n: number | string | null | undefined) =>
  n != null && n !== '' ? `${n} 学分` : '';

export function backend(context: AppContext) {
  const api = community(context);
  const official = catalog(teaching(context, true));
  async function query(input: unknown): Promise<CoursePage> {
    const { section, query, semester, page } = search.parse(input);
    if (section === 'community') {
      const data = await api.jcourseRequest('course/', {
        query: { q: query, page, page_size: 20, order_by: 'rating_score' },
      });
      const result = listing.extend({ items: z.array(course) }).safeParse(data);
      if (!result.success) throw new Error('选课社区返回的课程列表格式有变，请在官网核对');
      const { items, total, page_size: size } = result.data;
      return {
        total,
        page,
        nextPage: page * size < total ? page + 1 : null,
        items: items.map((item) => ({
          id: item.id,
          name: item.name,
          code: item.code,
          metadata: info(
            item.main_teacher?.name,
            item.department,
            credits(item.credit),
            item.language,
          ),
          rating:
            item.rating?.count && item.rating.avg != null
              ? `${item.rating.avg.toFixed(1)} / 5 · ${item.rating.count} 人评价`
              : '暂无评价',
        })),
      };
    }
    if (section === 'offerings') {
      const data = await official.offerings.execute({ semester, course: query, page });
      if (!('items' in data)) throw new Error('请输入更完整的开课课程名');
      return {
        ...data,
        items: data.items.map((item) => ({
          name: item.courseName,
          code: item.courseCode,
          metadata: info(item.teacher, item.className, item.department, credits(item.credits)),
          description: [item.schedule, item.classroom, item.note].filter(Boolean).join('\n'),
        })),
      };
    }
    if (section === 'syllabi') {
      const data = await official.syllabi.execute({ semester, course: query, page });
      return {
        ...data,
        items: data.items.map((item) => ({
          name: item.courseName,
          code: item.courseCode,
          metadata: info(item.coordinator, item.department, credits(item.credits), item.type),
          syllabusId: item.syllabusId,
        })),
      };
    }
    const data = await official.teaching_progress.execute({ semester, courseCode: query, page });
    return {
      ...data,
      items: data.items.map((item) => ({
        name: item.courseName,
        code: item.courseCode,
        metadata: info(item.className, item.campus, item.nature, credits(item.credits)),
        description: info(
          item.status,
          item.hourType,
          item.instruction,
          item.hours != null ? `${item.hours} 学时` : '',
        ),
      })),
    };
  }

  async function detail(input: unknown): Promise<Detail> {
    const args = z
      .union([z.strictObject({ id, page: id }), z.strictObject({ syllabusId: z.string().min(1) })])
      .parse(input);
    if ('id' in args) {
      const data = await api.jcourseRequest(`course/${args.id}/review`, {
        query: { page: args.page, page_size: 10, order_by: 'created_at' },
      });
      const parsed = listing.extend({ items: z.array(review) }).safeParse(data);
      if (!parsed.success) throw new Error('选课社区返回的评价格式有变，请在官网核对');
      const { items, page, total, page_size: size } = parsed.data;
      return {
        page,
        nextPage: page * size < total ? page + 1 : null,
        items: items.map((row) => ({
          title: info(
            row.semester,
            `${row.rating} / 5`,
            row.like_count != null ? `${row.like_count} 人赞同` : '',
          ),
          text: row.content,
        })),
      };
    }
    const syllabus = await official.syllabus.execute(args);
    const items = [
      { title: '考核方式', text: syllabus.assessment },
      { title: '课程介绍', text: syllabus.introduction || syllabus.introductionEn },
      { title: '课程目标', text: syllabus.objectives },
      { title: '先修课程', text: syllabus.prerequisites },
      { title: '后续课程', text: syllabus.followUp },
      {
        title: '教学章节',
        text: syllabus.chapters
          .map((c) => info(c.chapter, c.content, c.method, c.focus))
          .filter(Boolean)
          .join('\n\n'),
      },
      {
        title: '教材',
        text: syllabus.textbooks
          .map((b) => info(b.title, b.authors, b.publisher, b.publicationDate))
          .filter(Boolean)
          .join('\n'),
      },
    ].filter((row) => row.text);
    return { items, page: 1, nextPage: null };
  }

  // 页面只开放显式的查询与账号操作。变更社区内容需要单独的工具确认。
  return async (method: string, input?: unknown) => {
    switch (method) {
      case 'configured':
        return api.configured();
      case 'connect':
        return api.connect(input);
      case 'disconnect':
        return api.disconnect();
      case 'keyPage':
        return context.workbench.openExternal('https://course.sjtu.plus/api-key');
      case 'openCourse':
        return context.workbench.openExternal(`https://course.sjtu.plus/course/${id.parse(input)}`);
      case 'query':
        return query(input);
      case 'detail':
        return detail(input);
      default:
        throw new Error('未知的选课社区页面操作');
    }
  };
}
