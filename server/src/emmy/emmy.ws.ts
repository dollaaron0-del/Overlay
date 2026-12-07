import type { WebSocket } from "ws";
import type { EmmyServerMessage } from "@overlay/shared";
import { listChats } from "./emmy-store.js";
import {
  subscribeToEmmyMessages,
  subscribeToEmmyChats,
  subscribeToEmmyActivity,
  subscribeToEmmyTopicWindows,
  subscribeToEmmyChatCleared,
  subscribeToEmmyStream,
} from "./emmy-bus.js";
import { getCurrentKioskFocus, subscribeToKioskFocus } from "./kiosk-focus.js";
import { getCurrentKioskZettelSplit, subscribeToKioskZettelSplit } from "./kiosk-zettel.js";
import { registerKioskConnection, unregisterKioskConnection } from "./kiosk-presence.js";
import { listActivities } from "./emmy-activity.js";
import { listTopicWindows } from "./topic-window-store.js";

/**
 * On connect, pushes the current chat list and what Emmy is busy with (the
 * client fetches per-chat messages over REST when a chat is opened). Then
 * streams new messages, chat-list changes and activity changes live — same
 * "backlog then live" shape as deploy.ws.ts.
 *
 * `isKiosk` (see ws.server.ts/auth.middleware.ts's isLocalKioskUpgradeRequest)
 * additionally subscribes this one connection to kiosk-focus pushes — never
 * sent to a non-kiosk connection, so the iPad/phone never see them even if
 * they happened to run the same client code.
 */
export function handleEmmyConnection(ws: WebSocket, isKiosk: boolean): void {
  const send = (msg: EmmyServerMessage) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };

  void listChats().then((chats) => send({ type: "chats", chats }));
  send({ type: "activity", activities: listActivities() });
  void listTopicWindows().then((topicWindows) => send({ type: "topic-windows", topicWindows }));

  const unsubMessages = subscribeToEmmyMessages((message) => send({ type: "message", message }));
  const unsubChats = subscribeToEmmyChats((chats) => send({ type: "chats", chats }));
  const unsubActivity = subscribeToEmmyActivity((activities) => send({ type: "activity", activities }));
  const unsubTopicWindows = subscribeToEmmyTopicWindows((topicWindows) =>
    send({ type: "topic-windows", topicWindows }),
  );
  const unsubChatCleared = subscribeToEmmyChatCleared((chatId) => send({ type: "chat-cleared", chatId }));
  const unsubStream = subscribeToEmmyStream((event) => send(event));

  let unsubKioskFocus = () => {};
  let unsubKioskZettel = () => {};
  if (isKiosk) {
    registerKioskConnection();
    send({ type: "kiosk-focus", path: getCurrentKioskFocus() });
    unsubKioskFocus = subscribeToKioskFocus((path) => send({ type: "kiosk-focus", path }));
    send({ type: "kiosk-zettel", path: getCurrentKioskZettelSplit() });
    unsubKioskZettel = subscribeToKioskZettelSplit((path) => send({ type: "kiosk-zettel", path }));
  }

  ws.on("close", () => {
    unsubMessages();
    unsubChats();
    unsubActivity();
    unsubTopicWindows();
    unsubChatCleared();
    unsubStream();
    unsubKioskFocus();
    unsubKioskZettel();
    if (isKiosk) unregisterKioskConnection();
  });
}
