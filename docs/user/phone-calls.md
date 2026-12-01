# Phone calls

Talk to a project's [coordinator](./thread-sidebar.md#hand-work-to-the-project-coordinator) by phone: call a number to ask where things stand or to hand it work, and get a call when it needs you. It works anywhere a phone call does, including CarPlay and Android Auto.

The call is answered by [OpenAI Realtime](https://platform.openai.com/docs/guides/realtime), a fast voice model that only passes things along: it checks status and reads threads itself, and hands anything that needs thinking to the coordinator without making you wait. [Telnyx](https://telnyx.com) carries the call audio. OpenAI hears the call; the coordinator's model sees what is handed to it.

## Set up

1. On the host, sign in to **T3 Connect** so Telnyx can reach it (or use **Public address** for Tailscale Funnel or your own domain).
2. In the Telnyx portal, buy a number and create a **Call Control application** with an **Outbound Voice Profile**. Assign the number to the application.
3. In **Settings → Voice → Phone calls**, turn on **Phone calls** and fill in the project, your number, a PIN, your OpenAI API key, and the Telnyx API key, public key, application ID and number.
4. Copy the **Webhook URL** shown there into the Call Control application's webhook URL.
5. Press **Call me now**. When your phone rings and the voice says it is a test call, you're set.

## Make and take calls

- **Call in**: Call your Telnyx number and say your PIN (or key it in, then **#**). Then just talk: ask what is running, what a thread said, or for new work. New work goes to the coordinator, and you hear its answer on the same call when it is ready.
- **Get called**: By default the host calls you when the coordinator passes on a question, an approval, or a failure. Choose **Whenever a thread reports back** to hear every finished thread too, or **Never**. If you are already on a call, it tells you there instead.
- **Hang up**: Say you're done, or just hang up.

## Good to know

- Only your number is answered, and incoming calls need the PIN before anything else, because caller ID can be faked. Calls the host places to you skip the PIN.
- The OpenAI key is the same one **Transcribe with → OpenAI** uses, so you enter it once.
- The coordinator can answer a thread's question for you, but permission approvals still need you in the app.
- OpenAI bills Realtime by the minute of audio, on top of Telnyx's per-minute rate.
- If you miss a call, your voicemail may record the report.
