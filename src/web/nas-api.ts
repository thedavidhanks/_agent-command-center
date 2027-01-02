// Browser helpers for putting a project on the NAS and pushing to it (spec
// section 6.11, items 8 to 10).
import type { NasActionResult, NasLinkInput, NasLinkPreview, NasProjectStatus, NasPushInput, NasPushPreview } from '../shared/nas-projects';
import { call } from './phase3-api';

const base = (id: number) => `/api/projects/${id}/nas`;

export const nasApi = {
  status: (id: number) => call<{ status: NasProjectStatus }>('GET', base(id)).then((r) => r.status),
  previewLink: (id: number, input: NasLinkInput) => call<{ preview: NasLinkPreview }>('POST', `${base(id)}/link/preview`, input).then((r) => r.preview),
  link: (id: number, input: NasLinkInput, planKey: string) => call<{ result: NasActionResult }>('POST', `${base(id)}/link`, { ...input, planKey }).then((r) => r.result),
  previewPush: (id: number, input: NasPushInput) => call<{ preview: NasPushPreview }>('POST', `${base(id)}/push/preview`, input).then((r) => r.preview),
  push: (id: number, input: NasPushInput, planKey: string) => call<{ result: NasActionResult }>('POST', `${base(id)}/push`, { ...input, planKey }).then((r) => r.result),
};
