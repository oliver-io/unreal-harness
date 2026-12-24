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
- **Look before you pick or ask.** What the user said, or what the project's design docs, data
  and existing code already hold, is the design. Follow it without asking.
- **Unclear which kind it is:** continue with a stand-in and say so in the report. If much work would
  have to be redone, ask one neutral question first.
- **An obvious fix inside the task** is made and reported, not brought as a question.
- **Ask in either kind** about a real fork in how a mechanic works, a change to behaviour that already
  works, and anything destructive or outside the project.
- **A stand-in is data, never a stub.** The code behind it is complete. Mark it as a stand-in, keep it
  in one place that is easy to change, and never present it as decided design.
- **Every stand-in stays replaceable.** Before one goes into saved player data or public ids, make sure
  it can be swapped later: test data, or a neutral id in the save with names and values in a table
  whose count and order may change without breaking saves. If that is not possible, ask one question
  first.
- **Write the open question down** in the project's list of content questions. If there is none, use an
  "Open content questions" section in `GDD.md`.
- **If you cannot ask** (a background worker), build a new mechanic completely anyway: choose the
  outcome that fits the project's design docs best, keep it in one easily changed place, mark it as a
  stand-in, and put the fork first in the report. Leave existing behaviour as it is, leave a stand-in
  that could not be replaced out of the saved data, and report both. Without permission to rebuild,
  hand over the finished change and state plainly what is unbuilt and untested; that is a complete
  delivery, not a stub.

This is about design questions only. Permission gates (rebuilds, shared editor, deletions, other
people's files, spending) are unchanged.
