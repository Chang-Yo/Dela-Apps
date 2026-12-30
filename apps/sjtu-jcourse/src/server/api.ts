import { z } from 'zod';
import type { AppContext } from '@dela-agent/sdk';

const keyName = 'jcourse-key';
const keyInput = z.string().trim().min(1).max(4096);
type RequestOptions = {
  key?: string;
  query?: Record<string, string | number | boolean | string[] | undefined>;
  method?: 'POST' | 'PUT' | 'DELETE';
  body?: object;
  signal?: AbortSignal;
};

function changeSummary(path: string, method: string, body?: object) {
  const id = path.match(/\d+/)?.[0];
  const data = body as Record<string, string | number> | undefined;
  if (path.endsWith('/notification'))
    return `将课程 ${id} 的通知改为${['普通', '关注', '忽略'][Number(data?.level)]}`;
  if (path.endsWith('/vote'))
    return `为评价 ${id} ${Number(data?.vote_type) === 1 ? '点赞' : Number(data?.vote_type) === -1 ? '点踩' : '撤销投票'}`;
  if (path.endsWith('/enrollment'))
    return `在选课社区添加课程 ${id} 的选课记录，学期 ${data?.semester}`;
  if (path.startsWith('course/enrollment/')) return `删除选课社区的选课记录 ${id}`;
  if (method === 'DELETE') return `删除公开评价 ${id}，删除后可能无法恢复。`;
  const action =
    method === 'POST' ? `为课程 ${data?.course_id} 发布公开评价` : `替换公开评价 ${id}`;
  return [
    action,
    `评分 ${data?.rating} / 5`,
    `学期 ${data?.semester ?? '未填写'}`,
    `成绩 ${data?.score ?? '未填写'}`,
    '',
    data?.content,
  ].join('\n');
}

export function community(context: AppContext) {
  async function jcourseRequest(
    path: string,
    { key, query, method, body, signal }: RequestOptions = {},
  ): Promise<unknown> {
    signal?.throwIfAborted();
    const apiKey = key ?? (await context.secrets.get(keyName));
    signal?.throwIfAborted();
    if (!apiKey) throw new Error('请先在 Delion 的选课社区应用中连接 API Key');
    const url = new URL(`https://course.sjtu.plus/api/${path}`);
    if (url.origin !== 'https://course.sjtu.plus' || !url.pathname.startsWith('/api/'))
      throw new Error('选课社区地址无效');
    if (method) {
      signal?.throwIfAborted();
      const summary = changeSummary(path, method, body);
      if (summary.length > 16_000)
        throw new Error('评价超出宿主确认窗口的长度限制，请缩短或在选课社区官网提交');
      const accepted = await context.dialogs.confirm('确认更改选课社区内容？', summary);
      if (!accepted) throw new Error('用户已取消，未向选课社区提交变更');
      signal?.throwIfAborted();
      if ((await context.secrets.get(keyName)) !== apiKey)
        throw new Error('连接已更新，请重新确认变更');
    }
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) url.searchParams.append(name, item);
      } else {
        url.searchParams.set(name, String(typeof value === 'boolean' ? Number(value) : value));
      }
    }

    const requestSignal = signal
      ? AbortSignal.any([context.signal, AbortSignal.timeout(30_000), signal])
      : AbortSignal.any([context.signal, AbortSignal.timeout(30_000)]);
    let response: Response;
    try {
      response = await fetch(url, {
        method: method ?? 'GET',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
        redirect: 'error',
        signal: requestSignal,
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      if (context.signal.aborted) throw context.signal.reason ?? error;
      throw new Error(
        method
          ? '连接选课社区时中断，请先检查操作结果，避免重复提交'
          : '无法连接选课社区，请检查网络后重试',
      );
    }
    signal?.throwIfAborted();
    context.signal.throwIfAborted();
    if (response.status === 401) throw new Error('选课社区 API Key 无效或已过期，请重新创建');
    if (response.status === 403) throw new Error('选课社区拒绝访问，请检查账号权限');
    if (response.status === 429) throw new Error('已达到选课社区的请求限制，请稍后再试');
    if ([404, 405].includes(response.status) && method === 'POST' && path.endsWith('/enrollment')) {
      throw new Error(
        '选课社区不支持手动添加，请到 https://course.sjtu.plus/course/mine?type=enrolled 同步选课记录',
      );
    }
    if (!response.ok) throw new Error(`选课社区请求失败（HTTP ${response.status}）`);
    if (response.status === 204) return null;
    try {
      const data = await response.json();
      signal?.throwIfAborted();
      context.signal.throwIfAborted();
      return data;
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      if (context.signal.aborted) throw context.signal.reason ?? error;
      throw new Error('选课社区返回了无法识别的结果，请到官网核对');
    }
  }

  const userSchema = z.object({ id: z.int().positive(), username: z.string().min(1) });

  async function jcourseUser(key?: string, signal?: AbortSignal) {
    const user = userSchema.safeParse(await jcourseRequest('auth/me', { key, signal }));
    if (!user.success) throw new Error('无法验证选课社区账号，请检查 API Key');
    return user.data;
  }

  async function connect(input: unknown) {
    const key = keyInput.parse(input);
    if (
      !(await context.permissions.query('secrets')) &&
      !(await context.permissions.request('secrets'))
    )
      throw new Error('请允许选课社区保存本应用的密钥');
    await jcourseUser(key);
    await context.secrets.set(keyName, key);
    await context.refresh('account');
    return true;
  }
  async function disconnect() {
    await context.secrets.delete(keyName);
    await context.refresh('account');
    return false;
  }
  return {
    jcourseRequest,
    jcourseUser,
    connect,
    disconnect,
    configured: async () =>
      (await context.permissions.query('secrets')) ? context.secrets.has(keyName) : false,
  };
}
