import { registerPortableTools } from './index.js';
import { PortableConnection, registerConnectionRoute } from './connection-service.js';

export { Config } from './index.js';
export const name = 'ha-portable-bundle';
export const inject = ['tools','credentials','approval','configEditor','webServer'];

export function apply(ctx, config) {
  const connection = new PortableConnection(ctx, config);
  ctx.effect(() => registerPortableTools(ctx, async () => connection.config()));
  ctx.effect(() => registerConnectionRoute(ctx, connection));
}
