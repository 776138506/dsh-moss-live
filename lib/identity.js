import { randomUUID } from 'node:crypto';
import { credentialRef } from '@deepseek-ai/dsh-credentials';

const USER_ID_REF = credentialRef('DSH_REALTIME_ASSISTANT_USER_ID');
const requests = new WeakMap();

/** Durable pseudonymous MOSS memory identity; never projected into settings. */
export function resolveTerminalUserId(ctx, legacyId = '') {
  const existing = requests.get(ctx);
  if (existing) return existing;
  const request = (async () => {
    const stored = await ctx.credentials.resolve(USER_ID_REF);
    const current = stored?.value?.trim();
    if (current) return current;
    const id = legacyId.trim() || randomUUID();
    await ctx.credentials.set(USER_ID_REF, id);
    return id;
  })();
  requests.set(ctx, request);
  request.catch(() => {
    if (requests.get(ctx) === request) requests.delete(ctx);
  });
  return request;
}
