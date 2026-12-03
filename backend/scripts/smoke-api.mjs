// The smoke scripts only ever talk to a local or CI stack, so SMOKE_API_URL
// selects one of these addresses instead of being used as an arbitrary one.
/** The API as seen from another container of the same stack. */
export const STACK_API = 'http://backend:4000/api';
const TARGETS = [
  'http://localhost:4000/api',
  'http://127.0.0.1:4000/api',
  'http://localhost/api',
  STACK_API,
];

export function smokeApiUrl(fallback) {
  const requested = process.env.SMOKE_API_URL ?? fallback;
  const target = TARGETS.find((candidate) => candidate === requested);
  if (!target) throw new Error(`SMOKE_API_URL must be one of: ${TARGETS.join(', ')}`);
  return target;
}
