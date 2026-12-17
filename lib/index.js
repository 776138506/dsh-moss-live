import { HostRealtimeCall } from './call.js';
import { Config } from './config.js';
import { registerDesktopRoute } from './desktop.js';
import { VoiceService } from './voices.js';
import { registerVoicePanel } from './voice-panel.js';

export const name = 'dsh-realtime-assistant';
export { Config };
export const inject = ['credentials', 'webServer'];

export function apply(ctx, config) {
  const voices = new VoiceService(ctx, config);
  ctx.inject(['webServer'], webCtx => registerDesktopRoute(webCtx, config, voices));
  ctx.inject(['dshGo'], injected => {
    injected.dshGo.realtime(scope => new HostRealtimeCall(ctx, config, scope.sessionId));
    registerVoicePanel(injected, config, voices);
  });
}
