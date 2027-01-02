// What the button "Use the PLaMo API" fills in. It changes only the form: saved settings stay.

/** The address of the PLaMo API of Preferred Networks. */
export const PLAMO_BASE_URL = 'https://api.platform.preferredai.jp/v1';

/** The free trial model ends with January 31, 2027, in Japan (its pages, read on 2027-01-02). */
const TRIAL_ENDS = Date.parse('2027-02-01T00:00:00+09:00');

/** The trial model while it is free, then its successor, which needs the paid Standard plan. */
export function plamoApi(now: number): { baseUrl: string; model: string; extraBody: string } {
  return { baseUrl: PLAMO_BASE_URL, model: now < TRIAL_ENDS ? 'plamo-3.0-translate-trial' : 'plamo-3.0-translate', extraBody: '' };
}
