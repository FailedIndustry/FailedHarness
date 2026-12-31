import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { notificationAnswer, waitingNotification } from "./waitingNotification";

const environmentId = EnvironmentId.make("env-1");
const copy = {
  fallback: "Waiting",
  label: (choice: { readonly label: string }) => choice.label,
};
const approval = {
  threadId: ThreadId.make("thread-1"),
  title: "Fix the build",
  requestId: RuntimeRequestId.make("request-1"),
  kind: "approval" as const,
  text: "Run rm -rf dist?",
  choices: [
    { label: "Allow once", decision: "accept" as const },
    { label: "Decline", decision: "decline" as const },
  ],
};

describe("answering from a notification", () => {
  it("turns a tapped button into the decision it showed", () => {
    const { buttons, data } = waitingNotification(environmentId, approval, copy);
    expect(buttons.map(({ buttonTitle, allows }) => [buttonTitle, allows])).toEqual([
      ["Allow once", true],
      ["Decline", false],
    ]);
    expect(notificationAnswer(buttons[1]!.identifier, { data })).toMatchObject({
      environmentId,
      threadId: "thread-1",
      requestId: "request-1",
      decision: "decline",
    });
  });

  it("reads the encoded data Android hands a closed app, as the same decision", () => {
    const { buttons, data } = waitingNotification(environmentId, approval, copy);
    const { identifier } = buttons[0]!;
    expect(notificationAnswer(identifier, { dataString: JSON.stringify(data) })).toEqual(
      notificationAnswer(identifier, { data }),
    );
  });

  it("answers the question that was asked", () => {
    const { buttons, data } = waitingNotification(
      environmentId,
      {
        ...approval,
        kind: "question",
        questionId: "database",
        choices: [{ label: "Postgres", answer: "postgres" }],
      },
      copy,
    );
    expect(notificationAnswer(buttons[0]!.identifier, { data })).toMatchObject({
      answers: { database: "postgres" },
    });
  });

  it("shows no buttons when some choices would be missing", () => {
    const choices = ["a", "b", "c", "d"].map((label) => ({ label, answer: label }));
    const { buttons } = waitingNotification(environmentId, { ...approval, choices }, copy);
    expect(buttons).toEqual([]);
  });

  it("leaves taps that only open the thread alone", () => {
    const { data } = waitingNotification(environmentId, approval, copy);
    expect(notificationAnswer("expo.modules.notifications.actions.DEFAULT", { data })).toBeNull();
    expect(notificationAnswer("choice_7", { data })).toBeNull();
    expect(notificationAnswer("choice_0", { data: { deepLink: "/threads/a/b" } })).toBeNull();
  });
});
