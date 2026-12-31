# Mobile notifications

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input.

## Prerequisites

- Sign in to **T3 Connect** on both your phone and host machine (direct/Tailscale connections alone do not deliver background push notifications).
- Enable **Publish agent activity** in **Settings → Sharing & access** on the host.
- Enable **Device Notifications** in **Settings → Notifications** on mobile (Android requires Android 7.0+ and Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open T3; marks unfinished work stale after 10 minutes).

## Without a push service

The app also checks your environments itself, over whatever connection you use. Turn on **Settings → Notifications → Check for questions and finished work**.

- Android checks about every 15 minutes. iOS chooses the time and may check only a few times a day.
- When a question or approval has up to three choices, answer it with the notification's buttons. On a locked phone you unlock it first. On iOS a button also opens the app.

## Deciding while offline

Approvals, answers and **Stop** are saved on your phone and sent when it has a connection, also while the app is closed. The thread shows what is waiting, and **Undo** takes it back. If a request closed before your decision arrived, the app tells you it was not used. A saved **Stop** never stops a later run.

## Notes

- Ordinary alerts are muted while the mobile app is in the foreground, though viewing a thread on another device does not silence your phone.
- Force-stopping T3 Code in Android system Settings pauses push delivery until you reopen the app.
