# Phone calls and texts

Talk to a project's [coordinator](./thread-sidebar.md#hand-work-to-the-project-coordinator) by phone: call or text a number to ask where things stand or to hand it work, and hear from it when it needs you. Calls work anywhere a phone call does, including CarPlay and Android Auto.

The call is answered by [OpenAI Realtime](https://platform.openai.com/docs/guides/realtime), a fast voice model that only passes things along: it checks status and reads threads itself, and hands anything that needs thinking to the coordinator without making you wait. [Telnyx](https://telnyx.com) carries the calls and texts. OpenAI hears the call; the coordinator's model sees what is handed to it.

## Set up

1. On the host, sign in to **T3 Connect** so Telnyx can reach it (or use **Public address** for Tailscale Funnel or your own domain).
2. In the Telnyx portal, buy a number and create a **Call Control application** with an **Outbound Voice Profile**. Assign the number to the application.
3. To text, also create a **Messaging Profile** and assign the same number to it. US numbers can't deliver texts until you register a brand and campaign (10DLC) for the number in Telnyx, which can take a few days.
4. In **Settings → Voice → Phone calls**, turn on **Phone calls** and fill in the project, your number, a PIN, your OpenAI API key, and the Telnyx API key, public key, application ID and number.
5. Copy the **Webhook URL** shown there into the Call Control application's webhook URL, and into the Messaging Profile's inbound webhook URL. It is the same URL for both.
6. Press **Call me now**. When your phone rings and the voice says it is a test call, calls work.

## Call in

Call your Telnyx number and say your PIN (or key it in, then **#**). Then just talk:

- Ask what is running, or how one thread is doing: whether it is working, done, failed or waiting for you, what it is doing now, and what it last said.
- Hand the coordinator new work. You hear its answer on the same call when it is ready, along with what it answers. If it fails, you hear why.
- Talk to one thread by name: add to its queue, steer its running turn, or interrupt it and start on something else. You can also stop it, or answer a question it is waiting on.
- Ask it to text you something that is hard to hear, like a link or a pull request.

Say you're done, or just hang up.

## Text in

Text your Telnyx number. Your text goes to the coordinator as if you had said it, and its reply comes back as a text. Texts from any other number are ignored.

## Hear from the coordinator

When a thread the coordinator started finishes, fails or needs you, the coordinator looks first. It answers what it can, keeps threads on track, and reaches you only when something is yours to decide or urgent:

- **Urgent** news is a call. If you don't answer, or voicemail does, it arrives as a text instead.
- **Normal** news is a text.
- Anything else stays in the app.

If you are already on a call, you hear it there. Each notice starts with a short code, like `[K7Q2]`. Reply to the text and your answer goes to the coordinator along with the notice it answers. When several are waiting, start your reply with the code to say which one you mean; otherwise it answers the latest.

**Reach me by** caps how loud this gets: choose never to be called, or only to see things in the app. During **Quiet hours**, a call becomes a text. Your coordinator failing always reaches you, so it can't go quiet without you knowing.

## Good to know

- Only your number is answered, and incoming calls need the PIN before anything else, because caller ID can be faked. Calls the host places to you skip the PIN.
- Texts are accepted from your number without a PIN. A text can ask the coordinator for work, but it can never approve a permission request; approvals always need the app.
- The OpenAI key is the same one **Transcribe with → OpenAI** uses, so you enter it once.
- OpenAI bills Realtime by the minute of audio, on top of Telnyx's per-minute and per-text rates. Telnyx also charges for the voicemail check on urgent calls.
- Notice codes are kept while the host runs. After a restart, a reply to an older notice reaches the coordinator as a plain text.
