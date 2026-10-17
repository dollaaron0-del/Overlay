import { EventEmitter } from "node:events";
import type { EmmyActivity, EmmyChat, EmmyMessage, EmmyServerMessage, EmmyTopicWindow } from "@overlay/shared";

// In-process pub/sub so every open /ws/emmy connection (e.g. two tabs, or the
// kiosk plus the iPad) sees new messages and chat-list changes live — same
// pattern as deploy-log-bus.ts / backup-progress-bus.ts.
const emitter = new EventEmitter();
emitter.setMaxListeners(0);
const MESSAGE_CHANNEL = "message";
const CHATS_CHANNEL = "chats";
const ACTIVITY_CHANNEL = "activity";
const TOPIC_WINDOWS_CHANNEL = "topic-windows";
const CHAT_CLEARED_CHANNEL = "chat-cleared";
const STREAM_CHANNEL = "stream";

/** The three /v1/chat/completions streaming frames — see emmy-types.ts's EmmyServerMessage doc comment. */
export type EmmyStreamEvent = Extract<EmmyServerMessage, { type: "stream-reset" | "stream-chunk" | "stream-end" }>;

export function publishEmmyMessage(message: EmmyMessage): void {
  emitter.emit(MESSAGE_CHANNEL, message);
}

export function subscribeToEmmyMessages(onMessage: (message: EmmyMessage) => void): () => void {
  emitter.on(MESSAGE_CHANNEL, onMessage);
  return () => emitter.off(MESSAGE_CHANNEL, onMessage);
}

export function publishEmmyChats(chats: EmmyChat[]): void {
  emitter.emit(CHATS_CHANNEL, chats);
}

export function subscribeToEmmyChats(onChats: (chats: EmmyChat[]) => void): () => void {
  emitter.on(CHATS_CHANNEL, onChats);
  return () => emitter.off(CHATS_CHANNEL, onChats);
}

/** Whole list, not a delta — "who is Emmy busy with right now" is small and always sent complete. */
export function publishEmmyActivity(activities: EmmyActivity[]): void {
  emitter.emit(ACTIVITY_CHANNEL, activities);
}

export function subscribeToEmmyActivity(onActivity: (activities: EmmyActivity[]) => void): () => void {
  emitter.on(ACTIVITY_CHANNEL, onActivity);
  return () => emitter.off(ACTIVITY_CHANNEL, onActivity);
}

/** The general chat's history was archived + blanked; clients drop their local copy. */
export function publishEmmyChatCleared(chatId: string): void {
  emitter.emit(CHAT_CLEARED_CHANNEL, chatId);
}

export function subscribeToEmmyChatCleared(onCleared: (chatId: string) => void): () => void {
  emitter.on(CHAT_CLEARED_CHANNEL, onCleared);
  return () => emitter.off(CHAT_CLEARED_CHANNEL, onCleared);
}

/** Whole list — topic windows are few and always broadcast complete. */
export function publishEmmyTopicWindows(topicWindows: EmmyTopicWindow[]): void {
  emitter.emit(TOPIC_WINDOWS_CHANNEL, topicWindows);
}

export function subscribeToEmmyTopicWindows(
  onTopicWindows: (topicWindows: EmmyTopicWindow[]) => void,
): () => void {
  emitter.on(TOPIC_WINDOWS_CHANNEL, onTopicWindows);
  return () => emitter.off(TOPIC_WINDOWS_CHANNEL, onTopicWindows);
}

export function publishEmmyStream(event: EmmyStreamEvent): void {
  emitter.emit(STREAM_CHANNEL, event);
}

export function subscribeToEmmyStream(onEvent: (event: EmmyStreamEvent) => void): () => void {
  emitter.on(STREAM_CHANNEL, onEvent);
  return () => emitter.off(STREAM_CHANNEL, onEvent);
}
