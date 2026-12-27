import { describe, expect, it } from 'vitest';
import {
  classifyAssignment,
  compareAssignmentSummaries,
  isAssignmentOverdue,
  shanghaiDayStartMs,
  shanghaiSevenDayWindow,
  type CanvasAssignmentSummary,
} from '../contract';
import { canvasTodoStatus, parseCourseAssignmentRows } from '../server/tasks';

/** 构造用于领域规则单测的作业摘要夹具。 */
function makeSummary(overrides: Partial<CanvasAssignmentSummary> = {}): CanvasAssignmentSummary {
  return {
    externalId: '1:101',
    assignmentId: 101,
    sourceId: 'canvas-assignment:101',
    title: '测试作业',
    time: { kind: 'due', at: '2026-12-28T15:59:59Z' },
    dueAt: '2026-12-28T15:59:59Z',
    dueAtInvalid: false,
    status: 'open',
    statusLabel: '未完成',
    completedAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    courseId: 1,
    course: '合成课程 1',
    syncedAt: '2026-12-26T02:00:00Z',
    ...overrides,
  };
}

describe('作业状态判定（canvasTodoStatus 与用户锁定规则）', () => {
  const ts = '2026-12-25T10:00:00Z';

  it('已提交未评分、pending_review、豁免、not_graded 均归入已完成', () => {
    // 实机核查形态：workflow_state=submitted, submitted_at 非空, graded_at/grade/score 为 null
    expect(
      canvasTodoStatus({
        submission: {
          workflow_state: 'submitted',
          submitted_at: ts,
          graded_at: null,
          grade: null,
          score: null,
        },
        allowed_attempts: -1,
      }),
    ).toEqual({ status: 'done', statusLabel: '已提交' });

    expect(
      canvasTodoStatus({ submission: { workflow_state: 'pending_review', submitted_at: null } }),
    ).toEqual({ status: 'done', statusLabel: '已提交' });

    expect(
      canvasTodoStatus({ submission: { excused: true, workflow_state: 'unsubmitted' } }),
    ).toEqual({
      status: 'done',
      statusLabel: '已豁免',
    });

    // 用户锁定规则：not_graded 归为 submitted（done / 已提交），不归为 unknown
    expect(
      canvasTodoStatus({
        submission_types: ['not_graded'],
        submission: { workflow_state: 'unsubmitted' },
      }),
    ).toEqual({ status: 'done', statusLabel: '已提交' });
    expect(
      canvasTodoStatus({
        grading_type: 'not_graded',
        submission_types: ['online_upload'],
        submission: { workflow_state: 'unsubmitted' },
      }),
    ).toEqual({ status: 'done', statusLabel: '已提交' });
  });

  it('重交、线下、缺 submission 与零分规则严格区分', () => {
    expect(canvasTodoStatus({ submission: { redo_request: true, submitted_at: ts } })).toEqual({
      status: 'open',
      statusLabel: '需重新提交',
    });
    expect(canvasTodoStatus({ submission: { score: 0, workflow_state: 'graded' } })).toEqual({
      status: 'open',
      statusLabel: '未完成',
    });
    expect(
      canvasTodoStatus({ submission: { score: 0, submitted_at: ts, workflow_state: 'graded' } }),
    ).toEqual({ status: 'done', statusLabel: '已批改' });
    expect(canvasTodoStatus({ submission: {}, submission_types: ['on_paper'] })).toEqual({
      status: 'unknown',
      statusLabel: '线下 / 无需在线提交',
    });
    expect(
      canvasTodoStatus({
        submission: { workflow_state: 'unsubmitted' },
        submission_types: ['none'],
      }),
    ).toEqual({ status: 'unknown', statusLabel: '线下 / 无需在线提交' });
    expect(canvasTodoStatus({ submission: null })).toEqual({
      status: 'unknown',
      statusLabel: '待同步确认',
    });
    expect(canvasTodoStatus({})).toEqual({ status: 'unknown', statusLabel: '待同步确认' });
  });

  it('redo_request=true 时保留兼容 completedAt 并新增 redoRequest=true 标记', () => {
    const parsed = parseCourseAssignmentRows(
      { id: '1', label: '合成课程 1' },
      [
        {
          id: 501,
          name: '需重交作业',
          published: true,
          due_at: '2026-12-28T15:59:59Z',
          submission: {
            workflow_state: 'submitted',
            submitted_at: ts,
            redo_request: true,
          },
        },
      ],
      '2026-12-26T02:00:00Z',
    );
    expect(parsed[0]!.task.status).toBe('open');
    expect(parsed[0]!.task.completedAt).toBe(ts);
    expect(parsed[0]!.task.redoRequest).toBe(true);
    // 新快照不应重复保存 HTML 正文
    expect('bodyHtml' in parsed[0]!.task).toBe(false);
  });
});

describe('上海自然日、23:59:59 秒级边界与互斥分组（A06、A07、B07、B08）', () => {
  it('按固定 UTC+8 计算自然日零点与近七天半开区间', () => {
    // 北京时间 2026-12-26 00:00:00 === UTC 2026-12-25 16:00:00
    const bjtMidnight = Date.parse('2026-12-25T16:00:00.000Z');
    const oneSecBefore = bjtMidnight - 1000;
    expect(shanghaiDayStartMs(bjtMidnight)).toBe(bjtMidnight);
    expect(shanghaiDayStartMs(oneSecBefore)).toBe(bjtMidnight - 86_400_000);

    const win = shanghaiSevenDayWindow(bjtMidnight);
    expect(win.todayStartMs).toBe(bjtMidnight);
    expect(win.tomorrowStartMs).toBe(bjtMidnight + 86_400_000);
    // 第七个日界线：2027-01-02 00:00:00+08:00 === 2027-01-01T16:00:00Z
    expect(win.sevenDayEndMs).toBe(Date.parse('2027-01-01T16:00:00.000Z'));

    // 刚好落在第七个日界线零点应归入 later，前一毫秒归入 upcoming
    expect(
      classifyAssignment(
        makeSummary({ time: { kind: 'due', at: '2027-01-01T15:59:59.999Z' } }),
        bjtMidnight,
      ).group,
    ).toBe('upcoming');
    expect(
      classifyAssignment(
        makeSummary({ time: { kind: 'due', at: '2027-01-01T16:00:00.000Z' } }),
        bjtMidnight,
      ).group,
    ).toBe('later');
  });

  it('截止为 23:59:59 时不提前 59 秒过期，恰到秒级时刻进入 overdue', () => {
    const dueMs = Date.parse('2026-12-26T15:59:59.000Z'); // 北京时间 23:59:59
    expect(isAssignmentOverdue(dueMs, Date.parse('2026-12-26T15:59:00.000Z'))).toBe(false);
    expect(isAssignmentOverdue(dueMs, Date.parse('2026-12-26T15:59:58.000Z'))).toBe(false);
    expect(isAssignmentOverdue(dueMs, Date.parse('2026-12-26T15:59:59.000Z'))).toBe(true);
    expect(isAssignmentOverdue(dueMs, Date.parse('2026-12-26T16:00:00.000Z'))).toBe(true);
  });

  it('处理开放/关闭、过时锁定、时间矛盾、无日期、损坏日期与已提交过期（A07、B08）', () => {
    const nowMs = Date.parse('2026-12-26T02:00:00.000Z');
    // 已提交且过期：保持 done，不进入逾期
    expect(
      classifyAssignment(
        makeSummary({
          status: 'done',
          late: true,
          time: { kind: 'due', at: '2026-12-20T15:59:59Z' },
        }),
        nowMs,
      ),
    ).toMatchObject({ group: 'done', tags: ['late'] });
    // 待确认且过期：归入 needs_check
    expect(
      classifyAssignment(
        makeSummary({
          status: 'unknown',
          time: { kind: 'due', at: '2026-12-20T15:59:59Z' },
        }),
        nowMs,
      ).group,
    ).toBe('needs_check');
    // 时间矛盾（unlockAt > lockAt）：标 time_conflict 且提示核对
    expect(
      classifyAssignment(
        makeSummary({
          unlockAt: '2026-12-30T00:00:00Z',
          lockAt: '2026-12-20T00:00:00Z',
        }),
        nowMs,
      ),
    ).toMatchObject({
      group: 'needs_check',
      availability: 'time_conflict',
      needsRefreshCheck: true,
    });
    // 跨过 unlockAt 但旧缓存仍 lockedForUser=true：提示刷新核对，不自动判为可提交
    expect(
      classifyAssignment(
        makeSummary({
          unlockAt: '2026-12-25T00:00:00Z',
          lockAt: null,
          lockedForUser: true,
        }),
        nowMs,
      ),
    ).toMatchObject({
      group: 'unavailable',
      availability: 'locked_stale',
      needsRefreshCheck: true,
    });
    // 仅锁定无时间字段：暂不可用
    expect(
      classifyAssignment(makeSummary({ unlockAt: null, lockAt: null, lockedForUser: true }), nowMs),
    ).toMatchObject({ group: 'unavailable', availability: 'locked_unknown' });
    // 无截止与损坏日期
    expect(classifyAssignment(makeSummary({ time: null, dueAt: null }), nowMs).group).toBe(
      'no_due',
    );
    expect(
      classifyAssignment(
        makeSummary({
          time: { kind: 'due', at: 'bad-date' },
          dueAt: 'bad-date',
          dueAtInvalid: true,
        }),
        nowMs,
      ).group,
    ).toBe('invalid_date');
  });

  it('B07：79 条样本（68 批改、6 已提交、5 未提交）主组互斥且总和为 79', () => {
    const nowMs = Date.parse('2026-12-26T02:00:00.000Z');
    const items: CanvasAssignmentSummary[] = [
      ...Array.from({ length: 68 }, (_, i) =>
        makeSummary({
          externalId: `1:${i + 1}`,
          assignmentId: i + 1,
          status: 'done',
          statusLabel: '已批改',
        }),
      ),
      ...Array.from({ length: 6 }, (_, i) =>
        makeSummary({
          externalId: `1:${69 + i}`,
          assignmentId: 69 + i,
          status: 'done',
          statusLabel: '已提交',
        }),
      ),
      makeSummary({
        externalId: '1:75',
        assignmentId: 75,
        status: 'open',
        time: { kind: 'due', at: '2026-12-28T15:59:59Z' },
        lockedForUser: false,
      }),
      makeSummary({
        externalId: '1:76',
        assignmentId: 76,
        status: 'open',
        time: { kind: 'due', at: '2027-01-10T15:59:59Z' },
        unlockAt: '2027-01-02T00:00:00Z',
        lockedForUser: true,
      }),
      makeSummary({
        externalId: '1:77',
        assignmentId: 77,
        status: 'open',
        time: { kind: 'due', at: '2026-12-24T15:59:59Z' },
        lockAt: null,
        lockedForUser: false,
        missing: true,
      }),
      makeSummary({
        externalId: '1:78',
        assignmentId: 78,
        status: 'open',
        time: { kind: 'due', at: '2026-12-20T15:59:59Z' },
        lockAt: '2026-12-21T15:59:59Z',
        lockedForUser: true,
        missing: true,
      }),
      makeSummary({
        externalId: '1:79',
        assignmentId: 79,
        status: 'open',
        time: { kind: 'due', at: '2026-12-20T15:59:59Z' },
        lockAt: '2026-12-21T15:59:59Z',
        lockedForUser: true,
        missing: true,
      }),
    ];
    const counts = new Map<string, number>();
    for (const item of items) {
      const { group } = classifyAssignment(item, nowMs);
      counts.set(group, (counts.get(group) ?? 0) + 1);
    }
    const sum = [...counts.values()].reduce((a, b) => a + b, 0);
    expect(sum).toBe(79);
    expect(counts.get('done')).toBe(74);
    expect(counts.get('upcoming')).toBe(1);
    expect(counts.get('not_yet_open')).toBe(1);
    expect(counts.get('overdue')).toBe(1);
    expect(counts.get('closed')).toBe(2);
  });

  it('确定性排序：有效截止升序，无日期置后且不产生 NaN，同秒按 courseId/assignmentId 破序', () => {
    const a = makeSummary({
      externalId: '2:1',
      courseId: 2,
      assignmentId: 1,
      time: null,
      dueAt: null,
    });
    const b = makeSummary({
      externalId: '1:2',
      courseId: 1,
      assignmentId: 2,
      time: null,
      dueAt: null,
    });
    const c = makeSummary({
      externalId: '1:5',
      courseId: 1,
      assignmentId: 5,
      time: { kind: 'due', at: '2026-12-27T10:00:00Z' },
    });
    const d = makeSummary({
      externalId: '1:3',
      courseId: 1,
      assignmentId: 3,
      time: { kind: 'due', at: '2026-12-27T10:00:00Z' },
    });
    expect(compareAssignmentSummaries(a, b)).toBeGreaterThan(0);
    expect([a, b, c, d].sort(compareAssignmentSummaries).map((x) => x.externalId)).toEqual([
      '1:3',
      '1:5',
      '1:2',
      '2:1',
    ]);
  });
});

describe('审查修复回归：P2-1 免评分优先级 与 P2-2 重复作业附件冲突', () => {
  const ts = '2026-12-25T10:00:00Z';

  it('P2-1：grading_type=not_graded 缺 submission 与 submission_types=[not_graded] 且 submission=null 均为 done/已提交', () => {
    expect(canvasTodoStatus({ grading_type: 'not_graded' })).toEqual({
      status: 'done',
      statusLabel: '已提交',
    });
    expect(canvasTodoStatus({ submission_types: ['not_graded'], submission: null })).toEqual({
      status: 'done',
      statusLabel: '已提交',
    });
    // 显式豁免与重交优先级仍高于 not_graded；普通缺 submission 仍为 unknown
    expect(canvasTodoStatus({ grading_type: 'not_graded', submission: { excused: true } })).toEqual(
      {
        status: 'done',
        statusLabel: '已豁免',
      },
    );
    expect(
      canvasTodoStatus({
        grading_type: 'not_graded',
        submission: { redo_request: true, submitted_at: ts },
      }),
    ).toEqual({
      status: 'open',
      statusLabel: '需重新提交',
    });
    expect(canvasTodoStatus({ submission_types: ['online_upload'] })).toEqual({
      status: 'unknown',
      statusLabel: '待同步确认',
    });
  });

  it('P2-2：重复作业仅附件 ID 变化（即使 updated_at 更新）正序/逆序均判冲突；无关字段差异仍去重', () => {
    const base = {
      id: 7001,
      name: '附件冲突测试',
      published: true,
      due_at: '2026-12-28T15:59:59Z',
      updated_at: '2026-12-25T10:00:00Z',
      submission: {
        workflow_state: 'submitted',
        submitted_at: ts,
        attachments: [{ id: 100, display_name: '报告.pdf', size: 10 }],
      },
    };
    const newerDifferentAttachment = {
      ...base,
      updated_at: '2026-12-26T10:00:00Z',
      submission: {
        ...base.submission,
        attachments: [{ id: 200, display_name: '报告.pdf', size: 10 }],
      },
    };

    expect(() =>
      parseCourseAssignmentRows(
        { id: '1', label: '合成课程 1' },
        [base, newerDifferentAttachment],
        '2026-12-26T02:00:00Z',
      ),
    ).toThrow('冲突');
    expect(() =>
      parseCourseAssignmentRows(
        { id: '1', label: '合成课程 1' },
        [newerDifferentAttachment, base],
        '2026-12-26T02:00:00Z',
      ),
    ).toThrow('冲突');

    // 无关原始 JSON 字段（如 position）不同时应正常去重
    const unrelatedDiff = { ...base, position: 99 };
    expect(
      parseCourseAssignmentRows(
        { id: '1', label: '合成课程 1' },
        [base, unrelatedDiff],
        '2026-12-26T02:00:00Z',
      ),
    ).toHaveLength(1);
  });

  it('P2-2 R3 反例：附件 ID 相同且 display_name 为空或纯空白时，不同 filename 正逆序均报冲突；等价回退名应去重', () => {
    const makeRow = (attachment: Record<string, unknown>) => ({
      id: 7002,
      name: '回退名测试',
      published: true,
      due_at: '2026-12-28T15:59:59Z',
      updated_at: '2026-12-26T01:00:00Z',
      submission: {
        workflow_state: 'submitted',
        submitted_at: ts,
        attachments: [attachment],
      },
    });

    const emptyDisplayA = makeRow({ id: 100, display_name: '', filename: 'a.pdf', size: 10 });
    const emptyDisplayB = makeRow({ id: 100, display_name: '', filename: 'b.pdf', size: 10 });
    expect(() =>
      parseCourseAssignmentRows(
        { id: '1', label: '合成课程 1' },
        [emptyDisplayA, emptyDisplayB],
        '2026-12-26T02:00:00Z',
      ),
    ).toThrow('冲突');
    expect(() =>
      parseCourseAssignmentRows(
        { id: '1', label: '合成课程 1' },
        [emptyDisplayB, emptyDisplayA],
        '2026-12-26T02:00:00Z',
      ),
    ).toThrow('冲突');

    const blankDisplayA = makeRow({ id: 100, display_name: '   ', filename: 'a.pdf', size: 10 });
    const blankDisplayB = makeRow({ id: 100, display_name: '\t ', filename: 'b.pdf', size: 10 });
    expect(() =>
      parseCourseAssignmentRows(
        { id: '1', label: '合成课程 1' },
        [blankDisplayA, blankDisplayB],
        '2026-12-26T02:00:00Z',
      ),
    ).toThrow('冲突');

    // display_name='a.pdf' 与空 display_name 回退 filename='a.pdf' 输出完全一致，应正常去重
    const explicitA = makeRow({ id: 100, display_name: 'a.pdf', filename: 'other.pdf', size: 10 });
    expect(
      parseCourseAssignmentRows(
        { id: '1', label: '合成课程 1' },
        [explicitA, emptyDisplayA],
        '2026-12-26T02:00:00Z',
      ),
    ).toHaveLength(1);

    // 均缺显示名与文件名时回退「文件 100」，等价应去重
    const fallback1 = makeRow({ id: 100, size: 10 });
    const fallback2 = makeRow({ id: 100, display_name: '  ', filename: '', size: 10 });
    expect(
      parseCourseAssignmentRows(
        { id: '1', label: '合成课程 1' },
        [fallback1, fallback2],
        '2026-12-26T02:00:00Z',
      ),
    ).toHaveLength(1);
  });
});
