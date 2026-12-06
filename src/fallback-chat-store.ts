import type { AdminLoginResult, JoinResult, SendMessageInput } from './chat-store-types.js';
import type { ChatStoreApi } from './chat-store-api.js';
import type { ChatSnapshot, CommandResult } from './types.js';

// Shields the shared Redis store from brief outages. A failed read is tried
// once more; a write is never retried because the first try may have landed.
// It never switches to a per-process in-memory room: on serverless hosts each
// instance would serve a different, mostly empty room, and polling clients
// would see the conversation appear and vanish. The API answers 503 instead,
// and clients keep the last conversation they received.
export class FallbackChatStore implements ChatStoreApi {
  constructor(private readonly primaryStore: ChatStoreApi) {}

  async snapshot(): Promise<ChatSnapshot> {
    try {
      return await this.primaryStore.snapshot();
    } catch {
      return this.run((store) => store.snapshot());
    }
  }
  join(nickname: string): Promise<JoinResult> {
    return this.run((store) => store.join(nickname));
  }
  changeNickname(sessionId: string, nickname: string): Promise<CommandResult> {
    return this.run((store) => store.changeNickname(sessionId, nickname));
  }
  sendMessage(input: SendMessageInput): Promise<CommandResult> {
    return this.run((store) => store.sendMessage(input));
  }
  sendAdminMessage(adminToken: string, content: string): Promise<CommandResult> {
    return this.run((store) => store.sendAdminMessage(adminToken, content));
  }
  adminLogin(password: string): Promise<AdminLoginResult> {
    return this.run((store) => store.adminLogin(password));
  }
  clearChat(adminToken: string): Promise<CommandResult> {
    return this.run((store) => store.clearChat(adminToken));
  }
  resetNicknames(adminToken: string): Promise<CommandResult> {
    return this.run((store) => store.resetNicknames(adminToken));
  }
  toggleAnonymous(adminToken: string, enabled: boolean): Promise<CommandResult> {
    return this.run((store) => store.toggleAnonymous(adminToken, enabled));
  }
  pinNotice(adminToken: string, messageId: string): Promise<CommandResult> {
    return this.run((store) => store.pinNotice(adminToken, messageId));
  }
  unpinNotice(adminToken: string): Promise<CommandResult> {
    return this.run((store) => store.unpinNotice(adminToken));
  }
  toggleChatActive(adminToken: string, active: boolean): Promise<CommandResult> {
    return this.run((store) => store.toggleChatActive(adminToken, active));
  }

  private async run<T>(operation: (store: ChatStoreApi) => T | Promise<T>): Promise<T> {
    try {
      return await operation(this.primaryStore);
    } catch (error) {
      console.warn('Redis unavailable; answering with an error instead of a temporary empty room.', error);
      throw error;
    }
  }
}
