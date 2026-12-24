# Ask or continue

When an agent working on a game should stop for a decision, and when it should go on. The skills in
this plugin point here. If the project's own `CLAUDE.md` has a rule for this, that rule wins.

First judge what the request is after: that the game *can* do something, or *what* it should do.

| | Infrastructure (the default) | Content |
|---|---|---|
| The question it answers | *Can* the game do this? "Items can change a stat" | *What should* it do? "Which stat, and by how much?" |
| Signals | "make it work", "support X", "a system for", "pipeline", "for now" | the user calls it a content or balance pass, gives or asks for a roster or a table of values, or wants looks, feel or values judged for their own sake |
| Counts, prices, rosters, names, looks | use stand-in data that proves the system; do not ask | ask what outcome is wanted, all questions together; invent nothing |
| Done when | the mechanism is complete, driven by data, and proven with the stand-in | the user has settled the values |

- **A request can hold both.** Build the mechanism, ask only about the content part.
- **Look before you pick or ask.** What the user said, or what the project's design docs and data
  already hold, is the design. Use it as it is.
- **Unclear which kind it is:** if it is cheap to change later, continue with a stand-in and say so in
  the report. If it is expensive to undo (saved player data, public ids, work spread over many files),
  ask one neutral question first.
- **An obvious fix inside the task** is made and reported, not brought as a question.
- **Ask in either kind** about a real fork in how a mechanic works, a change to behaviour that already
  works, and anything destructive or outside the project.
- **A stand-in is data, never a stub.** The code behind it is complete. Mark it as a stand-in, keep it
  in one place that is easy to change, and never present it as decided design.
- **Write the open question down** in the project's list of content questions. If there is none, use an
  "Open content questions" section in `GDD.md`.
- **If you cannot ask** (a background worker), put the question in the report and carry on with
  everything it does not block.

This is about design questions only. Permission gates (rebuilds, shared editor, deletions, other
people's files, spending) are unchanged.
