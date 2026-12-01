# Bailey Android app: next integration steps (logged, not built)

The server side for these is on branch bot-ideas-next. No APK has been built or installed. App is 0.2.12 (main b4a478a).

1. "From your bots" card on Home: `GET /ideas/intake/recent?limit=10` with the device token. Show title, which bot,
   expanded yes/no (`ready`), score, child-idea count; tap opens the summary. Parse with the existing
   `CommandCenterParser.json` (ignoreUnknownKeys = true), so later server fields are safe.
2. "Keep me on track" card / spoken briefing: `GET /briefing/on-track` and speak `text`. The existing
   `AutoBriefingSession` (which reads `/tasks/briefing`) is the natural place; keep `/tasks/briefing` as the fallback.
3. "Needs you": add `waitingOn` items from `/briefing/on-track` under pending approvals and tasks (HomeLogic.needsYou).
4. Voice questions (two choices, decision needed):
   a. Server-side, no APK: add intents to `POST /voice/turn` ("what came in from my bots", "where was I on <project>",
      "brief me") that call the same functions; the phone speaks the reply unchanged.
   b. App-side: route these phrases in the app to the GET endpoints. Option (a) is smaller and needs no app update.
5. Later (with Company Man): "promote <idea> to a project" by voice -> Bailey bot flow in COMPANY-MAN-PROMOTE.md; the app
   only needs the existing approvals tap in Needs you.

Install rule when built: `adb install -r` or sideload and tap Update; never uninstall (keeps pairing).
