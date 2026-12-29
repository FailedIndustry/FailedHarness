# Phone calls and texts

Talk to your [coordinators](./thread-sidebar.md#hand-work-to-the-project-coordinator) by phone: call or text a number to ask where things stand across every project or to hand over work, and hear from them when they need you. Calls work anywhere a phone call does, including CarPlay and Android Auto.

The voice always knows what is running, so it answers that itself. Other questions go to a small model behind it, which looks through your threads, pull requests, issues, code and the web and answers in a few seconds. What needs more digging goes to the **deep thread**, a thread that sees every project and takes its time; its answer comes back on the same call or as a text. Work for a project goes to that project's coordinator, so name one ("tell GlutWorks to …"). A request that names no project goes to the deep thread, which works out which project it belongs to and hands it over.

The call is answered by [OpenAI GPT-Live](https://developers.openai.com/api/docs/guides/live), a voice model that listens while it speaks and only passes things along. A small OpenAI model behind it, not the voice, looks things up and acts on what you say. [Telnyx](https://telnyx.com) carries the calls and texts. OpenAI's models hear the call and see what you ask; OpenAI's web search sees what is searched for; the deep thread's model sees the questions sent to it; the coordinator's model sees what is handed to it.

## Set up

1. On the host, sign in to **T3 Connect** so Telnyx can reach it (or use **Public address** for Tailscale Funnel or your own domain).
2. In the Telnyx portal, buy a number and create a **Call Control application** with an **Outbound Voice Profile**. Assign the number to the application.
3. To text, also create a **Messaging Profile** and assign the same number to it. US numbers can't deliver texts until you register a brand and campaign (10DLC) for the number in Telnyx, which can take a few days.
4. In **Settings → Voice → Phone calls**, turn on **Phone calls** and fill in your number, a PIN, your OpenAI API key, and the Telnyx API key, public key, application ID and number.
5. Copy the **Webhook URL** shown there into the Call Control application's webhook URL, and into the Messaging Profile's inbound webhook URL. It is the same URL for both.
6. Press **Call me now**. When your phone rings and the voice says it is a test call, calls work.

## Call in

Call your Telnyx number and say your PIN (or key it in, then **#**). You first hear where things stand: what waits for you, what failed, what finished and what is still working. Then just talk:

- Ask anything: what is running, how one thread is doing, what a file, pull request or issue says, or something from the web. You hear the answer in a few seconds, or that it doesn't know. A question that needs more digging goes to the deep thread: the call carries on, and you hear the answer when it is ready.
- Hand over new work. Name a project and it goes to that project's coordinator; without one, the deep thread works out which project it belongs to and hands it over. You hear the answer on the same call when it is ready, along with what it answers. If it fails, you hear why.
- Say "flag that" when the call did something you did not want, and what you wanted instead. The moment is marked in the call's record for you to review later, and the call carries on.
- Talk to one thread by name. What you say joins the turn it is running, or starts one if it is idle. Say so if it should wait until the current work is finished. You can also stop it, or answer a question it is waiting on. If a name fits threads or projects in more than one place, the voice asks which one you mean.
- Whatever you send goes in your own words, as they were transcribed, with a note where they need context from the call. If you correct yourself, the correction goes to the same place.
- Ask it to text you something that is hard to hear, like a link or a pull request.

Nothing talks over you, and the voice stays quiet about what you did not ask for. You can talk over it and it stops and listens. While you are speaking, and until what you just said has been answered, nothing else is said. After that:

- A reply to work you handed over on this call, or the answer to a deeper question, is said in one short line. Ask for more and you get it.
- A reply is said as it was written when it is short, up to 300 characters. A longer one is summed up first by the small OpenAI model, which adds a second or two; the whole reply is still there when you ask.
- Urgent news is said in one line.
- Everything else waits. Ask "anything new?", or bring up the subject, and you hear it. A later update on the same work replaces the earlier one, so you hear where it stands, not its history.
- Notices that are only for the app stay in the app.

If you say goodbye while a reply or urgent news is still unsaid, you hear it before the call ends. Anything of that kind you still have not heard when the call ends arrives as a text; the rest is in the app.

Say you're done, or just hang up.

## Text in

Text your Telnyx number. Your text goes to the deep thread as if you had said it, joining what it is working on, and its reply comes back as a text. Name a project and the work goes to that project's coordinator. Texts from any other number are ignored.

## What is kept

Every call is kept word for word on the machine that runs T3 Code, in a `voice-calls` folder inside its data folder: one file per call, with what you and the voice said, everything the two models were told and did, and each "flag that". Your PIN is left out: nothing said before it is accepted is kept, the keys you press are not, and the PIN is blanked wherever it turns up later. The audio is not kept. Nothing is removed and nothing leaves the machine; delete the files yourself when you no longer want them.

## Hear from the coordinators

When a thread a coordinator started finishes, fails or needs you, its coordinator looks first. It answers what it can and keeps threads on track. Questions that span projects go to the deep thread, which answers them, and decisions it thinks are yours come to you. Anything urgent reaches you straight away, from whichever coordinator sees it:

- **Urgent** news is a call. If you don't answer, it arrives as a text instead. If the voicemail check hears a machine, the text is sent too and the call stays up, because that check sometimes takes a person for a machine.
- **Normal** news is a text. That includes a thread finishing work you asked for, or failing at it.
- Anything else stays in the app.

If you are already on a call, it waits its turn there. Each notice starts with a short code, like `[K7Q2]`. Reply to the text and your answer goes to the coordinator that sent the notice, along with the notice it answers. When several are waiting, start your reply with the code to say which one you mean; otherwise it answers the latest.

If your carrier refuses a text, for example because the number has no 10DLC registration yet, the coordinator that sent it is told why, and you find the news in the app instead.

**Reach me by** caps how loud this gets: choose never to be called, or only to see things in the app. During **Quiet hours**, a call becomes a text. Any coordinator failing always reaches you, so none can go quiet without you knowing.

## Good to know

- Only your number is answered, and incoming calls need the PIN before anything else, because caller ID can be faked. Calls the host places to you skip the PIN.
- Texts are accepted from your number without a PIN. A text can ask the coordinator for work, but it can never approve a permission request; approvals always need the app.
- The OpenAI key is the same one **Transcribe with → OpenAI** uses, so you enter it once.
- OpenAI bills GPT-Live by the minute of the call, plus the tokens and web searches of the small model behind it, on top of Telnyx's per-minute and per-text rates. Telnyx also charges for the voicemail check on urgent calls.
- GPT-Live needs a paid OpenAI API account; the Free tier can't use it.
- Notice codes are kept while the host runs. After a restart, a reply to an older notice reaches the deep thread as a plain text.
- The deep thread runs on **Settings → Voice → Deep thread model**, Gemini 4 Neon on Antigravity at medium thinking by default, in one thread under **No project** that is reused from question to question. It reads threads, pull requests, checks, issues and files without asking. It can hand work to a project's coordinator and notify you, and can't change anything else: what it would need approval for is declined at once, so an answer never waits on you. Where the agent has an Auto mode, as Antigravity does, it also runs commands that mode judges safe, such as `git log`. If that model can't run, the default model for new threads answers instead.
