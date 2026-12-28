import { z } from 'zod';

export const origin = 'https://oc.sjtu.edu.cn';
const apiRoot = `${origin}/api/v1/`;
export const coursesPath = 'courses?include[]=term&per_page=50';
export type Row = Record<string, unknown>;
const rowSchema = z.record(z.string(), z.unknown());
export const str = (value: unknown) => (typeof value === 'string' ? value : '');
export const num = (value: unknown) => (typeof value === 'number' ? value : 0);
export const row = (value: unknown): Row => rowSchema.safeParse(value).data ?? {};

export function canvasNextPage(header: string | null): string | null {
  const next = header
    ?.split(',')
    .find((part) => /rel="next"/.test(part))
    ?.match(/<([^>]+)>/)?.[1];
  if (!next) return null;
  const url = new URL(next, apiRoot);
  if (url.origin !== origin || !url.pathname.startsWith('/api/v1/'))
    throw new Error('Canvas 分页地址无效');
  return url.href;
}

export function canvasClient(token: string, signal: AbortSignal) {
  async function request(path: string, callSignal?: AbortSignal): Promise<Response> {
    const effective = callSignal ? AbortSignal.any([signal, callSignal]) : signal;
    effective.throwIfAborted();
    const url = new URL(path, apiRoot);
    if (
      url.origin !== origin ||
      !(url.pathname.startsWith('/api/v1/') || url.pathname === '/login/session_token')
    )
      throw new Error('Canvas 地址无效');
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.any([effective, AbortSignal.timeout(30_000)]),
      });
    } catch {
      // 会话销毁或外部取消时必须原样重抛中止信号，禁止吞掉后伪装为普通网络失败导致上层继续写库。
      if (effective.aborted) {
        effective.throwIfAborted();
      }
      throw new Error('无法连接 Canvas，请检查网络后重试');
    }
    if (!response.ok)
      throw new Error(
        `Canvas HTTP ${response.status}${response.status === 401 ? '：令牌失效或无权访问此内容' : response.status === 404 ? '：内容不可用' : ''}`,
      );
    return response;
  }

  async function list(path: string, callSignal?: AbortSignal): Promise<Row[]> {
    const effective = callSignal ? AbortSignal.any([signal, callSignal]) : signal;
    let next: string | null = new URL(path, apiRoot).href;
    const visited = new Set<string>();
    const result: Row[] = [];
    while (next) {
      effective.throwIfAborted();
      if (visited.has(next)) throw new Error('Canvas 返回了重复分页');
      visited.add(next);
      const response = await request(next, callSignal);
      effective.throwIfAborted();
      let payload: unknown;
      try {
        payload = await response.json();
      } catch (error) {
        if (effective.aborted) effective.throwIfAborted();
        throw error;
      }
      effective.throwIfAborted();
      result.push(...z.array(rowSchema).parse(payload));
      next = canvasNextPage(response.headers.get('link'));
    }
    return result;
  }
  /** 交大视频不接受 Canvas 令牌：换取直达「课堂视频」LTI 入口的一次性网页登录地址，地址本身即凭据。 */
  async function classroomLoginUrl(): Promise<string> {
    for (const course of await list('courses?enrollment_state=active&per_page=100')) {
      const tab = (await list(`courses/${num(course.id)}/tabs`)).find(
        (tab) => str(tab.label).includes('课堂视频') && !str(tab.label).includes('旧版'),
      );
      if (!tab) continue;
      const tool = new URL(str(tab.html_url), origin);
      if (tool.origin !== origin || !tool.pathname.startsWith(`/courses/${num(course.id)}/`))
        continue;
      const response = await request(
        `/login/session_token?${new URLSearchParams({ return_to: tool.href })}`,
      );
      const login = new URL(
        z.object({ session_url: z.string() }).parse(await response.json()).session_url,
      );
      if (login.origin !== origin) throw new Error('Canvas 登录地址无效');
      return login.href;
    }
    throw new Error('Canvas 课程中没有找到课堂视频入口');
  }

  async function download(fileId: number) {
    const metadata = row(await (await request(`files/${fileId}`)).json());
    const downloadUrl = URL.parse(str(metadata.url), origin);
    if (
      !metadata.url ||
      !downloadUrl ||
      downloadUrl.origin !== origin ||
      downloadUrl.username ||
      downloadUrl.password
    )
      throw new Error('Canvas 下载地址无效');
    const first = await fetch(downloadUrl, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    let response = first;
    if (first.status >= 300 && first.status < 400) {
      const location = first.headers.get('location');
      if (!location) throw new Error('Canvas 下载重定向地址缺失');
      const target = new URL(location, origin);
      const allowedHost =
        target.hostname === new URL(origin).hostname ||
        target.hostname === 's3.jcloud.sjtu.edu.cn' ||
        target.hostname.endsWith('.s3.jcloud.sjtu.edu.cn');
      if (
        target.protocol !== 'https:' ||
        target.username ||
        target.password ||
        target.port ||
        !allowedHost
      )
        throw new Error('Canvas 下载重定向无效');
      // 存储签名链接也是凭据，不向外暴露，也不向存储站转发 Canvas 令牌。
      response = await fetch(target, {
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      });
    }
    if (!response.ok) throw new Error(`文件下载失败（HTTP ${response.status}）`);
    if (!response.body) throw new Error('文件下载没有返回内容');

    return { body: response.body, size: num(metadata.size) };
  }
  return { request, list, classroomLoginUrl, download };
}

export type CanvasClient = ReturnType<typeof canvasClient>;
