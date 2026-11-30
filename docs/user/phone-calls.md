# Phone calls

Talk to a project's [coordinator](./thread-sidebar.md#hand-work-to-the-project-coordinator) by phone: call a number to hand it work or ask where things stand, and get a call when it needs you. It works anywhere a phone call does, including CarPlay and Android Auto.

Speech is transcribed and spoken on your host. [Telnyx](https://telnyx.com) only carries the call audio, and its transcription and recording stay off. Your words reach only the coordinator's model provider.

## Set up

1. On the host, download a speech model in **Settings → Voice → Transcription**, and sign in to **T3 Connect** so Telnyx can reach the host (or use **Public address** for Tailscale Funnel or your own domain).
2. In the Telnyx portal, buy a number and create a **Call Control application** with an **Outbound Voice Profile**. Assign the number to the application.
3. In **Settings → Voice → Phone calls**, turn on **Phone calls** and fill in the project, your number, a PIN, and the Telnyx API key, public key, application ID and number.
4. Copy the **Webhook URL** shown there into the Call Control application's webhook URL.
5. Press **Call me now**. When your phone rings and says calls are working, you're set.

## Make and take calls

- **Call in**: Call your Telnyx number, say or key in your PIN (then **#**), and talk after _"Coordinator here. Go ahead."_ Pause when you're done; it says _"On it."_ and reads back the coordinator's reply. Talk over it to cut it off, and say **goodbye** to hang up.
- **Get called**: By default the host calls you when the coordinator passes on a question, an approval, or a failure. Choose **Whenever a thread reports back** to hear every finished thread too, or **Never**. If you are already on a call, it tells you there instead.

## Good to know

- Only your number is answered, and incoming calls need the PIN, because caller ID can be faked. Calls the host places to you skip the PIN.
- The coordinator can answer a thread's question for you, but permission approvals still need you in the app.
- The first spoken reply waits for a one-time voice download of about 80 MB.
- If you miss a call, your voicemail may record the report.
