import { HostRealtimeCall } from './call.js';
import { Config } from './config.js';
import { registerDesktopRoute } from './desktop.js';

export const name = 'dsh-moss-live';
export { Config };
export const inject = ['credentials', 'webServer'];

export function apply(ctx, config) {
  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber));
  });
  ctx.inject(['webServer'], webCtx => registerDesktopRoute(webCtx, config));
  ctx.inject(['dshGo'], injected => {
    injected.dshGo.realtime(scope => new HostRealtimeCall(ctx, config, scope.sessionId));
  });
}
