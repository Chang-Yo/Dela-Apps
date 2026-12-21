import type { AppBackend, AppContext } from '@dela-agent/sdk';
import { z } from 'zod';
import { panExclusions, panSecretWarning, type PanResult, type PanState } from '../contract';
import { connectPan } from './api';
import { synchronize } from './sync';

const projectId = z.string().min(1).max(512);

export function backend(context: AppContext): AppBackend {
  const autoPull = async () => (await context.storage.get('auto-pull')) === true;
  let started = false;
  let controller: AbortController | null = null;
  let message = '';
  let completed: PanResult | null = null;
  const state = (): PanState => ({ busy: controller !== null, message, result: completed });
  const publish = () => context.publish('state', state());
  const progress = (value: string) => {
    message = value;
    publish();
  };

  async function run(direction: 'upload' | 'pull', id?: string, automatic = false) {
    const abort = new AbortController();
    controller = abort;
    const signal = AbortSignal.any([abort.signal, context.signal]);
    const result: PanResult = {
      uploaded: 0,
      downloaded: 0,
      imported: 0,
      skipped: 0,
      issues: [],
      cancelled: false,
    };
    completed = null;
    try {
      progress('准备云盘同步');
      const project = id
        ? (await context.projects.list()).find((item) => item.id === id)
        : undefined;
      if (id && !project) throw new Error('请选择已登记的本地项目');
      if (direction === 'upload') {
        if (!project) throw new Error('请选择要上传的项目');
        progress('等待确认上传');
        signal.throwIfAborted();
        const accepted = await context.dialog.confirm(
          '将本地项目上传到交大云盘？',
          [
            `本机：${project.path}`,
            `云盘：Dela/projects/${project.name}`,
            '按修改时间比较，同名且云端时间较早或相同的文件可能被覆盖。不会自动删除文件。',
            panExclusions,
            panSecretWarning,
          ].join('\n'),
        );
        if (!accepted) {
          result.cancelled = true;
          return;
        }
      }
      signal.throwIfAborted();
      progress('连接交大云盘');
      const client = await connectPan(context, signal, !automatic);
      signal.throwIfAborted();
      await synchronize(context, client, direction, project, signal, result, progress);
    } catch (error) {
      if (signal.aborted) result.cancelled = true;
      else result.issues.push(error instanceof Error ? error.message : '云盘操作失败');
    } finally {
      if (result.downloaded || result.imported) {
        try {
          await context.projects.changed();
        } catch {
          result.issues.push('文件已更新，请重新打开工作台刷新项目列表');
        }
      }
      controller = null;
      message = '';
      completed =
        (automatic && !result.issues.length) ||
        (result.cancelled &&
          !result.issues.length &&
          !result.uploaded &&
          !result.downloaded &&
          !result.imported)
          ? null
          : result;
      publish();
    }
  }

  return {
    async provide(method) {
      if (method !== 'startup') throw new Error('未知的宿主请求');
      if (started) return;
      started = true;
      if ((await autoPull()) && !controller && !context.signal.aborted)
        void run('pull', undefined, true);
    },
    async call(method, input) {
      switch (method) {
        case 'state':
          return state();
        case 'projects':
          return context.projects.list();
        case 'autoPull':
          return autoPull();
        case 'setAutoPull': {
          const value = z.boolean().parse(input);
          await context.storage.set('auto-pull', value);
          return value;
        }
        case 'cancel':
          controller?.abort();
          return;
        case 'dismissResult':
          completed = null;
          publish();
          return;
        case 'upload':
        case 'pull':
        case 'fetch':
          if (controller) throw new Error('已有云盘任务正在进行');
          // 大项目可能需要数分钟，由事件报告进度，页面关闭也不会重复启动同步。
          void run(
            method === 'upload' ? 'upload' : 'pull',
            method === 'fetch' ? undefined : projectId.parse(input),
          );
          return;
        default:
          throw new Error('未知的页面操作');
      }
    },
    dispose() {
      controller?.abort();
    },
  };
}
