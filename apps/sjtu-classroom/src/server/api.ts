import { z } from 'zod';
import type { AppContext } from '@dela-agent/sdk';
import type { ClassroomVideo, VideoCourse, VideoStream } from '../contract';
import { parseTranscript } from './transcript';

const BASE = 'https://v.sjtu.edu.cn/jy-application-resourcemanage/v1';
const object = z.record(z.string(), z.unknown());
const id = z.coerce.number().int().positive();
const loginError = () => new Error('校园会话已失效，请登录交大视频');

function raceAbort<T>(work: Promise<T>, callSignal?: AbortSignal): Promise<T> {
  if (!callSignal) return work;
  callSignal.throwIfAborted();
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      work.catch(() => {});
      rejectPromise(callSignal.reason);
    };
    callSignal.addEventListener('abort', onAbort, { once: true });
    work.then(resolvePromise, rejectPromise).finally(() => {
      callSignal.removeEventListener('abort', onAbort);
    });
  });
}

export function classroom(context: AppContext) {
  const pending = new Map<string, Promise<unknown>>();
  async function requestJson(url: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    let work = pending.get(url);
    if (!work) {
      work = context.connections
        .call('sjtu.campus/classroom.read', url)
        .finally(() => pending.delete(url));
      pending.set(url, work);
    }
    const result = await raceAbort(work, signal);
    signal?.throwIfAborted();
    return result;
  }
  async function connect() {
    return context.connections.call<{ ok: true }>('sjtu.campus/classroom.read', 'login');
  }
  function unwrap(payload: unknown): unknown {
    const parsed = object.safeParse(payload);
    if (!parsed.success) throw new Error('交大视频响应数据格式已变化');
    const result = parsed.data;
    if (result.status === 401 || result.status === 403 || result.code === '-1') throw loginError();
    if (
      result.ok === false ||
      result.dataOk === false ||
      (typeof result.status === 'number' && result.status !== 200)
    )
      throw new Error('交大视频接口请求失败');
    return result.result ?? result.data;
  }

  async function allPages(
    path: string,
    params: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<unknown[]> {
    const records: unknown[] = [];
    for (let page = 1; ; page++) {
      signal?.throwIfAborted();
      const query = new URLSearchParams({
        ...params,
        'page.pageIndex': String(page),
        'page.pageSize': '1000',
      });
      const response = await requestJson(`${BASE}/${path}?${query}`, signal);
      const data = unwrap(response);
      // 官方接口的成功空分页使用 null（2026-10 实测）；只在第一页且明确零记录时接受。
      if (
        page === 1 &&
        z.object({ ok: z.literal(true), dataOk: z.literal(true) }).safeParse(response).success &&
        z
          .object({ records: z.null(), rowCount: z.literal(0), pageCount: z.literal(0) })
          .safeParse(data).success
      )
        return [];
      const parsed = z
        .object({
          records: z.array(z.unknown()),
          pageCount: z.number().int().nonnegative().optional(),
        })
        .safeParse(data);
      if (!parsed.success) throw new Error('交大视频列表数据格式已变化');
      records.push(...parsed.data.records);
      if (
        parsed.data.pageCount !== undefined
          ? page >= parsed.data.pageCount
          : parsed.data.records.length < 1000
      )
        return records;
    }
  }

  async function listCourses(signal?: AbortSignal): Promise<VideoCourse[]> {
    const termResponse = await requestJson(`${BASE}/list/termYear`, signal);
    const terms = z
      .array(z.object({ id, currentTerm: z.boolean().optional() }))
      .safeParse(Array.isArray(termResponse) ? termResponse : unwrap(termResponse));
    if (!terms.success) throw new Error('交大视频学期数据格式已变化');
    const term = terms.data.find((value) => value.currentTerm) ?? terms.data.at(-1);
    if (!term) return [];
    signal?.throwIfAborted();
    const records = await allPages(
      'myself/curriculum',
      {
        acteId: String(term.id),
        courBeginTime: '',
        courEndTime: '',
      },
      signal,
    );
    signal?.throwIfAborted();
    // 点播列表跨学期，只补充本学期的课程。
    records.push(
      ...(
        await allPages(
          'group_subject_vod_list/t-1',
          {
            'page.orders[0].asc': 'false',
            'page.orders[0].field': 'courBeginTime',
          },
          signal,
        )
      ).filter((raw) => {
        const course = z.object({ acteId: id }).safeParse(raw);
        if (!course.success) throw new Error('交大视频课程学期数据格式已变化');
        return course.data.acteId === term.id;
      }),
    );
    const courses = new Map<number, VideoCourse>();
    for (const raw of records) {
      const course = z
        .object({ teclId: id.nullable(), subjCode: z.string().nullish(), subjName: z.string() })
        .safeParse(raw);
      if (!course.success) throw new Error('交大视频课程数据格式已变化');
      if (course.data.teclId)
        courses.set(course.data.teclId, {
          id: course.data.teclId,
          code: course.data.subjCode ?? '',
          name: course.data.subjName,
        });
    }
    return [...courses.values()];
  }

  async function listVideos(courseId: number, signal?: AbortSignal): Promise<ClassroomVideo[]> {
    const records = await allPages(
      'subject_vod_list_new',
      {
        teclIds: String(id.parse(courseId)),
        'page.orders[0].asc': 'false',
        'page.orders[0].field': 'courBeginTime',
      },
      signal,
    );
    return records.map((raw) => {
      const video = z
        .object({
          id,
          courBeginTime: z.string(),
          courEndTime: z.string(),
          clroName: z.string().nullish(),
          letiNumber: z.union([z.string(), z.number()]).nullish(),
        })
        .safeParse(raw);
      if (!video.success) throw new Error('交大视频录像数据格式已变化');
      return {
        id: video.data.id,
        start: video.data.courBeginTime,
        end: video.data.courEndTime,
        room: video.data.clroName ?? '',
        period: String(video.data.letiNumber ?? ''),
      };
    });
  }

  async function transcript(videoId: number, signal?: AbortSignal) {
    const response = await requestJson(
      `${BASE}/course/ai/translate/${id.parse(videoId)}?useOriginal=true`,
      signal,
    );
    const empty = z
      .object({ code: z.null(), status: z.literal(200), ok: z.literal(true), data: z.null() })
      .safeParse(response);
    return parseTranscript(empty.success ? null : unwrap(response), videoId);
  }
  async function streams(videoId: number) {
    return context.connections.call<VideoStream[]>(
      'sjtu.campus/classroom.media',
      id.parse(videoId),
    );
  }
  return { connect, listCourses, listVideos, transcript, streams };
}
