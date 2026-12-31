import {
  environmentLinkHealthAtom,
  LINK_QUALITIES,
  linkQuality,
  type LinkQuality,
} from "@t3tools/client-runtime/environment-link";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { threadOutboxManager } from "./thread-outbox";
import { threadEnvironment } from "./threads";
import { workspaceConnections } from "./workspace";

export const environmentLinkQualityAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): LinkQuality => {
    const environment = get(workspaceConnections.environmentsAtom).find(
      (candidate) => candidate.environmentId === environmentId,
    );
    return environment === undefined || !environment.isEnabled
      ? "offline"
      : linkQuality(environment.connectionState, get(environmentLinkHealthAtom(environmentId)));
  }).pipe(Atom.withLabel(`mobile:link-quality:${environmentId}`)),
);

/**
 * The best link of all environments: a computer that is off says nothing about this phone's
 * connection. Null without an enabled environment.
 */
export const workspaceLinkQualityAtom = Atom.make((get): LinkQuality | null => {
  const qualities = new Set(
    get(workspaceConnections.environmentsAtom)
      .filter((environment) => environment.isEnabled)
      .map((environment) => get(environmentLinkQualityAtom(environment.environmentId))),
  );
  return LINK_QUALITIES.find((quality) => qualities.has(quality)) ?? null;
}).pipe(Atom.withLabel("mobile:workspace-link-quality"));

/** How many messages and decisions this phone still holds for an environment. */
export const waitingToSendAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(threadEnvironment.decisions.pendingAtom(environmentId)).length +
      Object.values(get(threadOutboxManager.queuedMessagesByThreadKeyAtom))
        .flat()
        .filter((message) => message.environmentId === environmentId).length,
  ).pipe(Atom.withLabel(`mobile:waiting-to-send:${environmentId}`)),
);
