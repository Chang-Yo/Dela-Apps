import { saveFile } from '../../../../shared/save-file';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AppContext } from '@dela-agent/sdk';
import type { Teaching } from './teaching';
import { fileTypeFromBuffer } from 'file-type';
import { z } from 'zod';
import { tool } from './tools';
import {
  CAMPUS_ORIGIN,
  readTeachingJson,
  semesterParams,
  teachingPage,
  teachingPost,
  teachingSemester,
} from './teaching';

export function planTools(
  context: AppContext,
  { requestTeachingScript, queryTeachingPage }: Teaching,
) {
  const cohort = z.string().regex(/^\d{4}$/);
  const text = z.string().trim().min(1);
  const programInput = z.strictObject({ cohort, major: text.optional(), page: teachingPage });

  async function resolveMajor(year: string, major: string, menu: string, signal?: AbortSignal) {
    const list = await requestTeachingScript(
      CAMPUS_ORIGIN + '/xtgl/comm_cxZydmList.html?gnmkdm=' + menu + '&njdm_id=' + year,
      undefined,
      'utf8',
      signal,
    );
    const majors = readTeachingJson(
      list,
      z.array(z.object({ zymc: z.string(), zyh_id: z.string().min(1) })),
    );
    const exact = majors.filter((row) => row.zymc === major);
    const matches = exact.length ? exact : majors.filter((row) => row.zymc.includes(major));
    if (matches.length === 1) return matches[0]!.zyh_id;
    return {
      freshness: { kind: 'realtime' as const },
      cohort: year,
      majorChoices: matches.map((row) => row.zymc),
    };
  }

  const planUrl = CAMPUS_ORIGIN + '/jxzxjhgl/pyjhkcxxcx_cxPyjhkcxxIndex.html?gnmkdm=N153521';
  const planRow = z
    .object({
      njdm_id: z.string(),
      zymc: z.string().optional(),
      jgmc: z.string().optional(),
      zyfxmc: z.string().optional(),
      kch: z.string(),
      kcmc: z.string(),
      xf: z.string().optional(),
      zxs: z.number().optional(),
      kcxzmc: z.string().optional(),
      kclbmc: z.string().optional(),
      xfyqjdmc: z.string().optional(),
      jyxdxnm: z.string().optional(),
      jyxdxqm: z.string().optional(),
      yyxdxnxqmc: z.string().optional(),
      kkbmmc: z.string().optional(),
      zyhxkcbj: z.string().optional(),
    })
    .transform((row) => ({
      cohort: row.njdm_id,
      school: row.jgmc,
      major: row.zymc,
      direction: row.zyfxmc,
      courseCode: row.kch,
      courseName: row.kcmc,
      credits: row.xf,
      hours: row.zxs,
      category: row.kclbmc,
      nature: row.kcxzmc,
      module: row.xfyqjdmc,
      core: row.zyhxkcbj,
      recommendedYear: row.jyxdxnm,
      recommendedTerm: row.jyxdxqm,
      allowedTerms: row.yyxdxnxqmc,
      department: row.kkbmmc,
    }));

  const trainingPlan = tool(
    'Search planned courses by entry year and major or course name/code. Semester filters the recommended term.',
    programInput
      .extend({ course: text.optional(), semester: teachingSemester.optional() })
      .refine((input) => input.major || input.course, 'Provide a major or course.'),
    async ({ cohort, major, course, semester, page }, signal) => {
      const params: Record<string, string> = { njdm_id: cohort };
      if (major) {
        const resolved = await resolveMajor(cohort, major, 'N153521', signal);
        if (typeof resolved !== 'string') return resolved;
        params.zyh_id = resolved;
      }
      if (course) params.kch = course;
      if (semester) {
        const { xnm, xqm } = semesterParams(semester);
        params.jyxdxnm = xnm;
        params.jyxdxqm = xqm;
      }
      return queryTeachingPage(planUrl + '&doType=query', params, planRow, page, planUrl, signal);
    },
  );

  const programsUrl =
    CAMPUS_ORIGIN + '/jxzxjhgl/jxzxjhck_cxJxzxjhckIndex.html?doType=query&gnmkdm=N153540';
  const program = z.object({
    jxzxjhxx_id: text,
    njdm: z.string(),
    zymc: z.string(),
    zyh: z.string().optional(),
    xqmc: z.string().optional(),
    xz: z.string().optional(),
    zdxf: z.string().optional(),
    kcs: z.string().optional(),
    fjm: z.string().optional(),
    fjsclj: z.string().optional(),
  });

  async function findPrograms(
    { cohort, major, page }: z.output<typeof programInput>,
    signal?: AbortSignal,
  ) {
    const params: Record<string, string> = { njdm_id: cohort };
    if (major) {
      const resolved = await resolveMajor(cohort, major, 'N153540', signal);
      if (typeof resolved !== 'string') return resolved;
      params.zyh_id = resolved;
    }
    return queryTeachingPage(programsUrl, params, program, page, programsUrl, signal);
  }

  const programPlans = tool(
    'Find official degree programs, minimum credits and available original documents for an entry year.',
    programInput,
    async (input, signal) => {
      const result = await findPrograms(input, signal);
      if ('majorChoices' in result) return result;
      return {
        ...result,
        items: result.items.map((row) => ({
          programId: row.jxzxjhxx_id,
          cohort: row.njdm,
          major: row.zymc,
          majorCode: row.zyh,
          campus: row.xqmc,
          duration: row.xz,
          minimumCredits: row.zdxf,
          courseCount: row.kcs,
          attachment: row.fjsclj ? row.fjm : undefined,
        })),
      };
    },
  );

  const downloadPlan = tool(
    '下载培养方案原件。Use program_plans filters, page and programId to read a PDF or DOCX. Set saveCopy only to let the user choose a local destination.',
    programInput.extend({ programId: text, saveCopy: z.boolean().default(false) }),
    async (input, requestSignal) => {
      const signal = requestSignal
        ? AbortSignal.any([context.signal, requestSignal])
        : context.signal;
      signal.throwIfAborted();
      const result = await findPrograms(input, signal);
      signal.throwIfAborted();
      const row =
        'items' in result
          ? result.items.find(
              (item) => item.jxzxjhxx_id === input.programId && item.njdm === input.cohort,
            )
          : undefined;
      if (!row?.fjm || !row.fjsclj) throw new Error('没有找到该方案附件，请核对专业、年级和页码');
      const encoded = await requestTeachingScript(
        CAMPUS_ORIGIN + '/xtgl/file_cxDownFile.html?gnmkdm=N153540',
        teachingPost({ fjm: row.fjm, fjsclj: row.fjsclj }, programsUrl),
        'base64',
        signal,
      );
      signal.throwIfAborted();
      const bytes = Buffer.from(encoded, 'base64');
      const type = await fileTypeFromBuffer(bytes);
      if (!type || !['pdf', 'docx'].includes(type.ext))
        throw new Error('培养方案未返回有效 PDF 或 DOCX');
      const base =
        row.fjm
          .replace(/\.(pdf|docx)$/i, '')
          .replace(/[<>:"/\\|?*\p{Cc}]/gu, '_')
          .slice(0, 96)
          .trim() || '培养方案';
      const name = `${base}.${type.ext}`;
      if (input.saveCopy) {
        const file = await saveFile(context, name, bytes, signal);
        return { name, saved: Boolean(file), cancelled: !file };
      }
      signal.throwIfAborted();
      const root = await context.storage.directory();
      signal.throwIfAborted();
      const relative = `plans/${randomUUID()}.${type.ext}`;
      const destination = join(root, relative);
      let ref: Awaited<ReturnType<typeof context.resources.file>> | undefined;
      try {
        await mkdir(join(root, 'plans'), { recursive: true });
        await writeFile(destination, bytes, { flag: 'wx', signal });
        signal.throwIfAborted();
        ref = await context.resources.file({ path: relative, name });
        signal.throwIfAborted();
        return { name, ref };
      } catch (error) {
        if (ref) await context.resources.release(ref).catch(() => {});
        await rm(destination, { force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {});
        if (signal.aborted) throw signal.reason ?? error;
        throw error;
      }
    },
  );

  const equivalence = z
    .object({
      thkch: z.string(),
      thkcmc: z.string(),
      thxf: z.string().optional(),
      tkkch: z.string(),
      tkkcmc: z.string(),
      tkxf: z.string().optional(),
      ccgx: z.string().optional(),
      tybj: z.string(),
    })
    .transform((row) => ({
      left: { courseCode: row.thkch, courseName: row.thkcmc, credits: row.thxf },
      relation: row.ccgx,
      right: { courseCode: row.tkkch, courseName: row.tkkcmc, credits: row.tkxf },
      enabled: row.tybj === '0',
    }));

  const courseEquivalences = tool(
    'Look up course comparison rows by course name/code. Preserve the order and relation printed by SJTU.',
    z.strictObject({ course: text, page: teachingPage }),
    ({ course, page }, signal) =>
      queryTeachingPage(
        CAMPUS_ORIGIN + '/kcthgl/kcthxxwh_cxKcthjbxxIndex.html?doType=query&gnmkdm=N151505',
        { kch: course },
        equivalence,
        page,
        undefined,
        signal,
      ),
  );

  return {
    training_plan: trainingPlan,
    program_plans: programPlans,
    download_plan: downloadPlan,
    course_equivalences: courseEquivalences,
  };
}
