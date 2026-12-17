# ACP invariants

Rules that still bind and that code, types, tests and the guides do not show. One line each, 25 lines at most.
How to work in this repository is in [AGENTS.md](../AGENTS.md).

- ACP carries work to seats and shows the result. wrkq owns tasks, threads and mail, HRC owns placement, runs and asks, c2-core and the kernel's c2 module own card rules, Foundry owns checks and findings, and Jobhunt owns leads. Anything of theirs that ACP stores is a copy it can rebuild, never the truth.
- An owner read that fails or stops early means unknown. Never show it as empty, absent or zero, and never let it clear what a complete read established.
- A timeout, a lost reply or a retryable error never proves that a write did not happen. Report it as uncertain, and reconcile with the same request id instead of sending a new write.
- An HRC event with any evidence origin is history. It never completes, times out, refreshes or answers current work. Test for any origin, not a named one. The one exception is a finished run's own final reply, read by that run's id.
- The mobile timeline keeps the order in which ACP admitted its rows. Source times never reorder it, and mail state that can change never goes into a stored row. When the epoch changes, a client replaces its rows and never merges them.
- On a terminal where an operator is attached to a seat, hrc-viewer may set only the title, status bars and background. It never tags, moves or closes that terminal.
- A phone token paired for one app reaches only that app's own API, feedback routes and registered native routes. Every other phone route that needs a token refuses it, and a native app's token is held to this on loopback too. ACP never passes a phone's token or cookies on to the app's service.
- The network is the lock on ACP's desktop routes: most of them, the plugin event stream included, ask for no login, and some can instruct agents. So ACP listens only on loopback and the tailnet address, never on the LAN or a wildcard address. Taskboard shows the LAN some of what it reads from ACP, but forwards no writes or sockets from there. Phone routes still need their token. (Lance, 2026-12-17)
- Discord delivery is limited on purpose. After the last allowed attempt a room message is dropped so that later ones can go, and a crash can post one twice. (Lance, 2026-08-29)
- The Discord control-plane mirror shows every room message, including ones typed in Discord. It is a view, never a security boundary or proof of who wrote something. (Lance, 2026-08-29)
