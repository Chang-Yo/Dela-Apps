export const sections = ['community', 'offerings', 'syllabi', 'teaching_progress'] as const;
export type Section = (typeof sections)[number];

export interface Course {
  name: string;
  code: string;
  metadata: string;
  description?: string;
  rating?: string;
  id?: number;
  syllabusId?: string;
}

export interface CoursePage {
  total: number;
  page: number;
  nextPage: number | null;
  items: Course[];
  semester?: string;
}

export interface Detail {
  items: { title: string; text: string }[];
  page: number;
  nextPage: number | null;
}
