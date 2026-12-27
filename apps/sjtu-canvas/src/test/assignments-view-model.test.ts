import { describe, expect, it } from 'vitest';
import type { AssignmentScopeSummary, CanvasAssignmentSummary } from '../contract';
import {
  buildAssignmentsViewModel,
  computeNextTransitionDelayMs,
  formatShanghaiDateTime,
  formatShanghaiExact,
  resolveDueDisplay,
  summarizeCoverage,
} from '../view/assignments-model';

/** 构造匿名作业摘要夹具。 */
function makeItem(overrides: Partial<CanvasAssignmentSummary> = {}): CanvasAssignmentSummary {
  const id = overrides.assignmentId ?? 100;
  const courseId = overrides.courseId ?? 1;
  return {
    externalId: `${courseId}:${id}`,
    assignmentId: id,
    sourceId: `canvas-assignment:${id}`,
    title: `作业 ${id}`,
    time: { kind: 'due', at: '2026-12-27T15:59:59Z' },
    dueAt: '2026-12-27T15:59:59Z',
    dueAtInvalid: false,
    status: 'open',
    statusLabel: '未完成',
    completedAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    courseId,
    course: `合成课程 ${courseId}`,
    syncedAt: '2026-12-27T02:00:00Z',
    ...overrides,
  };
}

/** 构造范围覆盖元数据夹具。 */
function makeScope(overrides: Partial<AssignmentScopeSummary> = {}): AssignmentScopeSummary {
  return {
    status: 'confirmed',
    requestedScope: 'currentTerm',
    selectedTermKey: 'id:202601',
    selectedTermId: 202601,
    selectedTermName: '2026-2027 Fall',
    rosterFetchedAt: '2026-12-27T02:00:00Z',
    rosterError: null,
    rosterStale: false,
    targetCourseIds: [1, 2],
    candidateTerms: [
      {
        key: 'id:202601',
        termId: 202601,
        name: '2026-2027 Fall',
        startAt: '2026-09-01T00:00:00Z',
        endAt: '2027-02-01T00:00:00Z',
        courseIds: [1, 2],
        status: 'active',
      },
    ],
    unverifiedTermCourseIds: [],
    lastFullSyncAt: '2026-12-27T02:00:00Z',
    courses: [
      {
        courseId: 1,
        courseName: '合成课程 1',
        termKey: 'id:202601',
        lastAttemptAt: '2026-12-27T02:00:00Z',
        lastSuccessAt: '2026-12-27T02:00:00Z',
        lastError: null,
        hasCache: true,
        cachedCount: 1,
        emptyConfirmed: false,
      },
      {
        courseId: 2,
        courseName: '合成课程 2',
        termKey: 'id:202601',
        lastAttemptAt: '2026-12-27T02:00:00Z',
        lastSuccessAt: '2026-12-27T02:00:00Z',
        lastError: null,
        hasCache: true,
        cachedCount: 0,
        emptyConfirmed: true,
      },
    ],
    ...overrides,
  };
}

describe('assignments-model 上海时区格式化与本地时钟调度（A13 / A15 / B08）', () => {
  it('按固定 UTC+8 格式化今天、明天、同年与跨年日期，且精确时间保留秒数', () => {
    // 2026-12-27 12:00:00 上海时间 = 2026-12-27T04:00:00Z
    const nowMs = Date.parse('2026-12-27T04:00:00Z');
    expect(formatShanghaiDateTime('2026-12-27T15:59:59Z', nowMs)).toBe('今天 23:59');
    expect(formatShanghaiDateTime('2026-12-28T01:30:00Z', nowMs)).toBe('明天 09:30');
    expect(formatShanghaiDateTime('2026-12-30T10:00:00Z', nowMs)).toBe('12月30日 18:00');
    // 跨年秋季学期作业必须带年份（A15）
    expect(formatShanghaiDateTime('2027-01-05T15:59:59Z', nowMs)).toBe('2027年1月5日 23:59');
    expect(formatShanghaiExact('2026-12-27T15:59:59Z')).toBe('2026-12-27 23:59:59');
    expect(formatShanghaiDateTime('invalid', nowMs)).toBe('');
  });

  it('23:59:58 与 23:59:59 边界不提前过期，并准确计算下一本地重分组触发延迟', () => {
    const dueIso = '2026-12-27T15:59:59Z';
    const item = makeItem({ time: { kind: 'due', at: dueIso }, dueAt: dueIso });
    const scope = makeScope();

    const before = buildAssignmentsViewModel({
      items: [item],
      scope,
      nowMs: Date.parse('2026-12-27T15:59:58Z'),
      filter: { courseId: null, search: '', sevenDaysOnly: false },
    });
    expect(before.groups.upcoming).toHaveLength(1);
    expect(before.groups.overdue).toHaveLength(0);

    // 距离截止只剩 1000ms 时，定时延迟应准确指向 1000ms
    expect(computeNextTransitionDelayMs([item], Date.parse('2026-12-27T15:59:58Z'))).toBe(1000);

    const exact = buildAssignmentsViewModel({
      items: [item],
      scope,
      nowMs: Date.parse('2026-12-27T15:59:59Z'),
      filter: { courseId: null, search: '', sevenDaysOnly: false },
    });
    expect(exact.groups.upcoming).toHaveLength(0);
    expect(exact.groups.overdue).toHaveLength(1);
  });
});

describe('assignments-model 互斥分组与覆盖汇总（A01 / A02 / A04 / A05 / A06 / A07 / B07）', () => {
  it('B07：68 已批改 + 6 已提交 + 5 未提交（近期 1、未开放 1、过期未锁 1、已关闭 2）互斥总和为 79', () => {
    const nowMs = Date.parse('2026-12-27T04:00:00Z');
    const items: CanvasAssignmentSummary[] = [];

    for (let i = 1; i <= 68; i++) {
      items.push(
        makeItem({
          assignmentId: i,
          status: 'done',
          statusLabel: '已完成',
          completedAt: '2026-12-20T05:00:00Z',
        }),
      );
    }
    for (let i = 69; i <= 74; i++) {
      items.push(
        makeItem({
          assignmentId: i,
          status: 'done',
          statusLabel: '已提交',
          completedAt: '2026-12-26T05:00:00Z',
        }),
      );
    }
    // 近期可处理 1 项（今天截止）
    items.push(
      makeItem({
        assignmentId: 75,
        time: { kind: 'due', at: '2026-12-27T15:59:59Z' },
        dueAt: '2026-12-27T15:59:59Z',
      }),
    );
    // 尚未开放 1 项
    items.push(
      makeItem({
        assignmentId: 76,
        unlockAt: '2027-01-02T00:00:00Z',
        lockedForUser: true,
        time: { kind: 'due', at: '2027-01-10T15:59:59Z' },
        dueAt: '2027-01-10T15:59:59Z',
      }),
    );
    // 过期未锁 1 项
    items.push(
      makeItem({
        assignmentId: 77,
        time: { kind: 'due', at: '2026-12-25T15:59:59Z' },
        dueAt: '2026-12-25T15:59:59Z',
        missing: true,
      }),
    );
    // 已关闭 2 项
    items.push(
      makeItem({
        assignmentId: 78,
        lockAt: '2026-12-20T15:59:59Z',
        lockedForUser: true,
        time: { kind: 'due', at: '2026-12-19T15:59:59Z' },
        dueAt: '2026-12-19T15:59:59Z',
      }),
    );
    items.push(
      makeItem({
        assignmentId: 79,
        lockAt: '2026-12-21T15:59:59Z',
        lockedForUser: true,
        time: { kind: 'due', at: '2026-12-20T15:59:59Z' },
        dueAt: '2026-12-20T15:59:59Z',
      }),
    );

    const vm = buildAssignmentsViewModel({
      items,
      scope: makeScope(),
      nowMs,
      filter: { courseId: null, search: '', sevenDaysOnly: false },
    });

    expect(vm.groupCountSum).toBe(79);
    expect(vm.groups.done).toHaveLength(74);
    expect(vm.groups.upcoming).toHaveLength(1);
    expect(vm.upcomingToday).toHaveLength(1);
    expect(vm.groups.not_yet_open).toHaveLength(1);
    expect(vm.groups.overdue).toHaveLength(1);
    expect(vm.groups.closed).toHaveLength(2);
  });

  it('A01 / A06 / A07：按课程 ID 筛选不混同名课，unknown/日期异常/无日期不计入 overdue，且最近过期在前', () => {
    const nowMs = Date.parse('2026-12-27T04:00:00Z');
    const items = [
      makeItem({
        assignmentId: 1,
        courseId: 10,
        course: '大学物理',
        time: { kind: 'due', at: '2026-12-24T15:59:59Z' },
        dueAt: '2026-12-24T15:59:59Z',
      }),
      makeItem({
        assignmentId: 2,
        courseId: 10,
        course: '大学物理',
        time: { kind: 'due', at: '2026-12-26T15:59:59Z' },
        dueAt: '2026-12-26T15:59:59Z',
      }),
      makeItem({
        assignmentId: 3,
        courseId: 20,
        course: '大学物理',
        status: 'unknown',
        statusLabel: '待确认',
        time: { kind: 'due', at: '2026-12-20T15:59:59Z' },
        dueAt: '2026-12-20T15:59:59Z',
      }),
      makeItem({
        assignmentId: 4,
        courseId: 10,
        dueAtInvalid: true,
        time: null,
        dueAt: 'not-a-date',
      }),
      makeItem({
        assignmentId: 5,
        courseId: 10,
        time: null,
        dueAt: null,
      }),
      makeItem({
        assignmentId: 6,
        courseId: 10,
        time: { kind: 'due', at: '2027-01-10T15:59:59Z' },
        dueAt: '2027-01-10T15:59:59Z',
      }),
    ];

    const vmAll = buildAssignmentsViewModel({
      items,
      scope: makeScope(),
      nowMs,
      filter: { courseId: null, search: '', sevenDaysOnly: true },
    });
    // 最近过期（12-26）必须排在更早过期（12-24）前面
    expect(vmAll.groups.overdue.map((e) => e.item.assignmentId)).toEqual([2, 1]);
    expect(vmAll.groups.needs_check.map((e) => e.item.assignmentId)).toEqual([3]);
    expect(vmAll.groups.invalid_date.map((e) => e.item.assignmentId)).toEqual([4]);
    expect(vmAll.groups.no_due.map((e) => e.item.assignmentId)).toEqual([5]);
    // 近 7 天筛选必须显式报告被收起的非窗口条目数
    expect(vmAll.omittedOutsideSevenDaysCount).toBe(4);

    // 按课程 ID=10 筛选不得混入同名的课程 ID=20
    const vmCourse10 = buildAssignmentsViewModel({
      items,
      scope: makeScope(),
      nowMs,
      filter: { courseId: 10, search: '', sevenDaysOnly: false },
    });
    expect(vmCourse10.filteredTotal).toBe(5);
    expect(vmCourse10.groups.needs_check).toHaveLength(0);
  });

  it('A02 / A04 / A19 / B04：正确区分名单失败无缓存、部分失败、全失败、歧义与空作业', () => {
    const nowMs = Date.parse('2026-12-27T04:00:00Z');

    const rosterFail = summarizeCoverage(
      makeScope({
        status: 'unconfirmed',
        rosterFetchedAt: null,
        rosterError: '503 Service Unavailable',
        rosterStale: true,
        targetCourseIds: [],
        courses: [],
      }),
      0,
      nowMs,
    );
    expect(rosterFail.kind).toBe('roster_failed_empty');
    expect(rosterFail.tone).toBe('danger');
    expect(rosterFail.description).toContain('不会将其视为零作业');

    const partial = summarizeCoverage(
      makeScope({
        lastFullSyncAt: null,
        courses: [
          {
            courseId: 1,
            courseName: '课程 A',
            termKey: 'id:202601',
            lastAttemptAt: '2026-12-27T02:00:00Z',
            lastSuccessAt: '2026-12-27T02:00:00Z',
            lastError: null,
            hasCache: true,
            cachedCount: 5,
            emptyConfirmed: false,
          },
          {
            courseId: 2,
            courseName: '课程 B',
            termKey: 'id:202601',
            lastAttemptAt: '2026-12-27T02:00:00Z',
            lastSuccessAt: null,
            lastError: '503',
            hasCache: false,
            cachedCount: 0,
            emptyConfirmed: false,
          },
        ],
      }),
      5,
      nowMs,
    );
    expect(partial.kind).toBe('partial_failed');
    expect(partial.failedCourseIds).toEqual([2]);
    expect(partial.uncachedFailedCourses).toHaveLength(1);
    expect(partial.description).toContain('课程 B');

    const confirmedEmpty = summarizeCoverage(
      makeScope({
        courses: [
          {
            courseId: 1,
            courseName: '课程 A',
            termKey: 'id:202601',
            lastAttemptAt: '2026-12-27T02:00:00Z',
            lastSuccessAt: '2026-12-27T02:00:00Z',
            lastError: null,
            hasCache: true,
            cachedCount: 0,
            emptyConfirmed: true,
          },
          {
            courseId: 2,
            courseName: '课程 B',
            termKey: 'id:202601',
            lastAttemptAt: '2026-12-27T02:00:00Z',
            lastSuccessAt: '2026-12-27T02:00:00Z',
            lastError: null,
            hasCache: true,
            cachedCount: 0,
            emptyConfirmed: true,
          },
        ],
      }),
      0,
      nowMs,
    );
    expect(confirmedEmpty.kind).toBe('confirmed_empty');

    const ambiguous = summarizeCoverage(
      makeScope({ status: 'ambiguous', targetCourseIds: [] }),
      0,
      nowMs,
    );
    expect(ambiguous.kind).toBe('ambiguous');
  });

  it('P1-3：区分已核对与从未请求课程；空名单过期提示和歧义并存失败提示均不被遮蔽', () => {
    const nowMs = Date.parse('2026-12-27T04:00:00Z');

    // 课 1 已核对，课 2 从未请求（无 lastAttemptAt / lastSuccessAt / lastError）
    const uncheckedSummary = summarizeCoverage(
      makeScope({
        lastFullSyncAt: null,
        courses: [
          {
            courseId: 1,
            courseName: '课程 1',
            termKey: 'id:202601',
            lastAttemptAt: '2026-12-27T02:00:00Z',
            lastSuccessAt: '2026-12-27T02:00:00Z',
            lastError: null,
            hasCache: true,
            cachedCount: 1,
            emptyConfirmed: false,
          },
          {
            courseId: 2,
            courseName: '新增课程 2',
            termKey: 'id:202601',
            lastAttemptAt: null,
            lastSuccessAt: null,
            lastError: null,
            hasCache: false,
            cachedCount: 0,
            emptyConfirmed: false,
          },
        ],
      }),
      1,
      nowMs,
    );
    expect(uncheckedSummary.succeededCourses).toBe(1);
    expect(uncheckedSummary.targetCourses).toBe(2);
    expect(uncheckedSummary.title).toContain('1/2');
    expect(uncheckedSummary.description).toContain('新增课程 2');

    // 上次名单为空，这次名单 503 时必须提示失败且沿用旧空名单
    const staleEmpty = summarizeCoverage(
      makeScope({
        status: 'empty_roster',
        rosterFetchedAt: '2026-12-26T02:00:00Z',
        rosterError: '503 Service Unavailable',
        rosterStale: true,
        targetCourseIds: [],
        courses: [],
      }),
      0,
      nowMs,
    );
    expect(staleEmpty.kind).toBe('roster_stale');
    expect(staleEmpty.description).toContain('503');

    // 学期歧义与部分课程失败并存时，failedCourseIds 必须完整透出不被遮蔽
    const ambiguousWithFailure = summarizeCoverage(
      makeScope({
        status: 'ambiguous',
        targetCourseIds: [],
        rosterError: 'roster timeout',
        rosterStale: true,
        courses: [
          {
            courseId: 1,
            courseName: '失败课 A',
            termKey: 'name:A',
            lastAttemptAt: '2026-12-27T02:00:00Z',
            lastSuccessAt: null,
            lastError: '503',
            hasCache: false,
            cachedCount: 0,
            emptyConfirmed: false,
          },
        ],
      }),
      0,
      nowMs,
    );
    expect(ambiguousWithFailure.kind).toBe('ambiguous');
    expect(ambiguousWithFailure.failedCourseIds).toEqual([1]);
    expect(ambiguousWithFailure.rosterStaleWarning).toContain('roster timeout');
  });

  it('P2-4：resolveDueDisplay 区分损坏字符串、归一化异常标记、明确 null、缺失与有效时间', () => {
    expect(
      resolveDueDisplay({ pageDueAt: 'bad-date', assignmentDueAt: '2026-12-28T15:59:59Z' }),
    ).toEqual({
      kind: 'invalid',
      iso: null,
    });
    expect(
      resolveDueDisplay({
        pageDueAt: undefined,
        assignmentDueAt: null,
        assignmentDueAtInvalid: true,
      }),
    ).toEqual({ kind: 'invalid', iso: null });
    expect(
      resolveDueDisplay({
        pageDueAt: null,
        assignmentDueAt: '2026-12-28T15:59:59Z',
        preferPage: true,
      }),
    ).toEqual({ kind: 'cleared', iso: null });
    expect(resolveDueDisplay({})).toEqual({ kind: 'missing', iso: null });
    expect(
      resolveDueDisplay({
        pageDueAt: '2026-12-28T15:59:59Z',
        assignmentDueAt: null,
        preferPage: false,
      }),
    ).toEqual({ kind: 'cleared', iso: null });
    expect(resolveDueDisplay({ pageDueAt: '2026-12-28T15:59:59Z' })).toEqual({
      kind: 'valid',
      iso: '2026-12-28T15:59:59Z',
    });
  });

  it('P2-4 R3 反例：同版本摘要 dueAt=null,dueAtInvalid=true 且 page.dueAt=null 时必须保留 invalid', () => {
    // 复现真实后端非字符串异常（due_at=12345）归一化后的返回组合
    expect(
      resolveDueDisplay({
        pageDueAt: null,
        assignmentDueAt: null,
        assignmentDueAtInvalid: true,
        preferPage: true,
      }),
    ).toEqual({ kind: 'invalid', iso: null });

    // page 明确带 dueAtInvalid: false 时说明教师已主动取消截止，不得被旧异常标记覆盖
    expect(
      resolveDueDisplay({
        pageDueAt: null,
        pageDueAtInvalid: false,
        assignmentDueAt: null,
        assignmentDueAtInvalid: true,
        preferPage: true,
        sameVersion: false,
      }),
    ).toEqual({ kind: 'cleared', iso: null });
  });
});
