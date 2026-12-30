import { z } from 'zod';
import type { AppContext } from '@dela-agent/sdk';
import { tool } from './tools';
import { community } from './api';
import { catalog } from './catalog';
import { teaching } from './teaching';

const id = z.int().positive();
const text = z.string().trim().min(1);
const empty = z.strictObject({});
const page = { page: id.optional(), page_size: id.max(100).optional() };
const course = z.strictObject({ course_id: id });
const rating = z.int().min(1).max(5);
const review = {
  rating,
  content: text,
  score: z.string().optional(),
  semester: text.optional(),
};
const confirmed = z.literal(true).describe('Only after the user confirms this exact change.');

export function commands(context: AppContext) {
  const { jcourseRequest, jcourseUser } = community(context);
  return {
    ...catalog(teaching(context)),
    me: tool('Verify the current account.', empty, (_args, signal) =>
      jcourseUser(undefined, signal),
    ),
    course_filters: tool('List available course filters.', empty, (_args, signal) =>
      jcourseRequest('course/filter', { signal }),
    ),
    courses: tool(
      'Search courses, optionally limited to one teacher or a personal list.',
      z.strictObject({
        ...page,
        q: text.optional(),
        teacher_id: id.optional(),
        list: z.enum(['followed', 'ignored']).optional(),
        department: text.optional(),
        language: text.optional(),
        categories: z.array(text).optional(),
        target_years: z.array(text).optional(),
        credit: z.number().nonnegative().optional(),
        has_review: z.boolean().optional(),
        order_by: z.enum(['rating_score', 'rating_count', 'rating_avg']).optional(),
        ascend: z.boolean().optional(),
      }),
      ({ teacher_id, list, ...query }, signal) => {
        if (teacher_id && list) throw new Error('Choose either teacher_id or list.');
        const path = teacher_id ? `teacher/${teacher_id}/course` : `course/${list ?? ''}`;
        return jcourseRequest(path, { query, signal });
      },
    ),
    hot_courses: tool(
      'List trending courses by activity.',
      z.strictObject({ period: z.enum(['week', 'month']).optional(), limit: id.optional() }),
      (query, signal) => jcourseRequest('course/hot', { query, signal }),
    ),
    course: tool(
      'Get offerings, teachers, ratings and personal status.',
      course,
      ({ course_id }, signal) => jcourseRequest(`course/${course_id}`, { signal }),
    ),
    teacher_filters: tool('List teacher departments and titles.', empty, (_args, signal) =>
      jcourseRequest('teacher/filter', { signal }),
    ),
    teachers: tool(
      'Search teachers.',
      z.strictObject({
        ...page,
        q: text.optional(),
        department: text.optional(),
        title: text.optional(),
      }),
      (query, signal) => jcourseRequest('teacher/', { query, signal }),
    ),
    teacher: tool('Get a teacher.', z.strictObject({ teacher_id: id }), ({ teacher_id }, signal) =>
      jcourseRequest(`teacher/${teacher_id}`, { signal }),
    ),
    review_filters: tool(
      'List semesters and ratings with reviews.',
      course,
      ({ course_id }, signal) => jcourseRequest(`course/${course_id}/review/filter`, { signal }),
    ),
    review_trend: tool('Get rating trends by semester.', course, ({ course_id }, signal) =>
      jcourseRequest(`course/${course_id}/review/trend`, { signal }),
    ),
    reviews: tool(
      'Search reviews globally, for a course, by me or for followed courses.',
      z.strictObject({
        ...page,
        course_id: id.optional(),
        list: z.enum(['mine', 'followed']).optional(),
        q: text.optional(),
        semester: text.optional(),
        rating: rating.optional(),
        order_by: z.enum(['like_count', 'created_at', 'updated_at']).optional(),
        ascend: z.boolean().optional(),
      }),
      async ({ course_id, list, ...query }, signal) => {
        if (course_id && list) throw new Error('Choose either course_id or list.');
        if (course_id) return jcourseRequest(`course/${course_id}/review`, { query, signal });
        if (list === 'mine')
          return jcourseRequest(`user/${(await jcourseUser(undefined, signal)).id}/review`, {
            query,
            signal,
          });
        return jcourseRequest(list ? 'review/followed' : 'review', { query, signal });
      },
    ),
    review: tool(
      'Get a review and vote status.',
      z.strictObject({ review_id: id }),
      ({ review_id }, signal) => jcourseRequest(`review/${review_id}`, { signal }),
    ),
    enrollments: tool('List my jCourse enrollment records.', empty, (_args, signal) =>
      jcourseRequest('course/enrolled', { signal }),
    ),
    points: tool('Get my points and history.', z.strictObject(page), async (query, signal) =>
      jcourseRequest(`user/${(await jcourseUser(undefined, signal)).id}/point`, { query, signal }),
    ),
    announcements: tool('List active announcements.', empty, (_args, signal) =>
      jcourseRequest('announcement/', { signal }),
    ),
    set_notification: tool(
      'Change course notifications. 0 normal, 1 follow, 2 ignore.',
      z.strictObject({ confirmed, course_id: id, level: z.int().min(0).max(2) }),
      ({ course_id, level }, signal) =>
        jcourseRequest(`course/${course_id}/notification`, {
          method: 'POST',
          body: { level },
          signal,
        }),
    ),
    create_review: tool(
      'Publish a new course review.',
      z.strictObject({ confirmed, course_id: id, ...review }),
      ({ course_id, semester, rating, content, score }, signal) =>
        jcourseRequest('review/', {
          method: 'POST',
          body: { course_id, semester, rating, content, score },
          signal,
        }),
    ),
    update_review: tool(
      'Replace an existing review with the approved version.',
      z.strictObject({ confirmed, review_id: id, ...review }),
      ({ review_id, semester, rating, content, score }, signal) =>
        jcourseRequest(`review/${review_id}`, {
          method: 'PUT',
          body: { semester, rating, content, score },
          signal,
        }),
    ),
    delete_review: tool(
      'Delete one review.',
      z.strictObject({ confirmed, review_id: id }),
      ({ review_id }, signal) =>
        jcourseRequest(`review/${review_id}`, { method: 'DELETE', signal }),
    ),
    vote: tool(
      'Vote on a review. 1 upvote, -1 downvote, 0 undo.',
      z.strictObject({ confirmed, review_id: id, vote_type: z.int().min(-1).max(1) }),
      ({ review_id, vote_type }, signal) =>
        jcourseRequest(`review/${review_id}/vote`, {
          method: 'POST',
          body: { vote_type },
          signal,
        }),
    ),
    add_enrollment: tool(
      'Add a jCourse record where manual entry is supported.',
      z.strictObject({ confirmed, course_id: id, semester: text }),
      ({ course_id, semester }, signal) =>
        jcourseRequest(`course/${course_id}/enrollment`, {
          method: 'POST',
          body: { semester },
          signal,
        }),
    ),
    delete_enrollment: tool(
      'Delete one jCourse record using its enrollment ID.',
      z.strictObject({ confirmed, enrollment_id: id }),
      ({ enrollment_id }, signal) =>
        jcourseRequest(`course/enrollment/${enrollment_id}`, { method: 'DELETE', signal }),
    ),
  };
}
