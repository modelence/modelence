import { Session, UserInfo } from '@/auth/types';
import { getWebsocketConfig } from '@/app/websocketConfig';
import { logError } from '../telemetry';

type canAccessChannel = (props: {
  user: UserInfo | null;
  session: Session | null;
  roles: string[];
  /** The channel being accessed. `id` comes from the client on join, so check it for per-user channels. */
  channel: { category: string; id: string };
}) => Promise<boolean>;

export class ServerChannel<T = unknown> {
  public readonly category: string;
  public readonly canAccessChannel: canAccessChannel | null;

  constructor(category: string, canAccessChannel?: canAccessChannel) {
    this.category = category;
    this.canAccessChannel = canAccessChannel || null;
  }

  broadcast(id: string, data: T) {
    const websocketProvider = getWebsocketConfig().provider;
    if (!websocketProvider) {
      logError('Websockets provider should be added to startApp', {});
      return;
    }

    websocketProvider.broadcast({
      category: this.category,
      id,
      data,
    });
  }
}
