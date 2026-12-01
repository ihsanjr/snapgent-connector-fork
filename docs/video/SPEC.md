# Sub-In Connect intro — spec

GOAL:    a GitHub visitor understands in 44 s that Sub-In Connect turns a web AI chat into a
         local agent, and that when the AI hits a limit the next AI takes the task over.
OUTPUT:  HyperFrames, 1920 x 1080, 30 fps, silent (README autoplays a muted GIF of it).
TIME:    44 s x 30 = 1320 frames.
LOOK:    worlds, not one void: product black #000 (real ChatGPT UI), coral #FB7185, mint #34D399,
         light #EEF2F8 (proof), ink #0B1020 (payoff, end card; the brand's own ground).
         Ink text #0B1020 on coral/mint/light, #E8EEF9 on ink/black. Accent rationed: one word per
         title. Display Inter 900, 96-180 px, tracking -0.03em; body Inter 700 48-64 px;
         mono JetBrains Mono 40 px for the URL. UI shadow 0 30px 60px rgba(11,16,32,.35).
OBJECTS: the brand's two arrows (coral down = the AI that taps out, mint up = the one that subs in)
         are the carrier across scenes; real captures from a real session (chat answer, bar
         ready/active, live view, popup cards).
MOTION:  enter power3.out 0.5 s; camera push power2.inOut 0.6 s; exit power2.in 0.35 s;
         staggers 4-6 frames; title reveal by mask (clip-path), never fade+slide-up.
SHOTS:
  0.0-5.0   hook: real chat answer wipes in at 2x, title "Your AI chat, working on your files";
            push to the vscode/read_files result.
  5.0-10.0  coral: ink down-arrow drops through frame; "Then it hits a limit"; reasons cycle:
            usage cap / rate limit / full context.
  10.0-14.0 mint: up-arrow rises; wordmark wipes "Sub-In Connect"; "The next AI subs in".
  14.0-28.0 light proof, 4 verbs x 3.5 s: Pick a target (bar ready, push to VS Code pill) /
            Let it work (same bar goes Active, push to Stop) / Watch every call (live view rows
            reveal) / You approve what's risky (approval card + Emergency Stop).
  28.0-35.0 ink payoff: provider track claude -> chatgpt (coral out, mint in), facts line, real
            Context Relay card slides in.
  35.0-39.5 mint-tint: "Your phone, too" + three real facts (adb, Sub-In Remote, E2E + own relay).
  39.5-44.0 ink end card: arrows drop/rise into the mark, wordmark wipes, repo URL, fork credit.
BANNED:  dark void with small floating UI; glow, particles, neon; purple/blue gradients; glass
         cards; everything centred; everything fading in at once; fade+slide-up on every title;
         invented UI (no phone mockup: there is no current phone capture); docked corner logo.
QA:      frames 2.0, 4.0, 7.0, 12.0, 16.0, 19.5, 23.0, 26.5, 31.0, 34.0, 37.5, 42.5.
