# Goals

A goal is a condition a bot keeps working toward, turn after turn, until a check finds it met.

## Set one

In the bot's chat, type `/goal` and the condition:

```text
/goal Every page linked from the home page loads without an error.
```

Before it starts, the bot asks you once to confirm what it understood: the end state, what must be
true when it is done, and what it assumes. Choose to start, or say what to change and it starts with
your change. If you no longer want the goal, say so and the bot clears it. Without a check command,
the bot then sets the goal to the version you agreed, so the check judges that version.

After each of its turns a separate check reads the chat since the goal was set, with the results of
the bot's tools. The first check cuts the goal into its criteria, the parts that can each hold or
fail, in your own words. Every check then says for each one whether it is met and what shows it: a
tool result or something you wrote in the chat. The bot saying so is not enough, except where you
asked for text in the chat, such as a summary: there its reply is the result. The goal ends once every
criterion is met. Until then the bot is told which are open and takes another turn.

What met a criterion is kept for the checks after it, however long the chat grows, and a later result
can open the criterion again. New wording for the goal is cut anew.

If only you can know whether something holds, such as whether you like the result, the goal pauses and
waits for your word.

You can also ask in your own words, such as "keep going until all the tests pass", and the bot sets
the goal itself.

A good condition names one end state that can be checked, and how: "all tests in `tests/auth` pass
and lint is clean", not "improve the tests".

### A check command

A last line starting with `verify:` adds a shell command that must exit with status 0 on the bot's
computer before the goal counts as met:

```text
/goal The checkout tests pass.
verify: pnpm test checkout
```

The command runs after every turn, in the bot's folder, for up to 10 minutes. When it passes, it
shows only what it tests: the goal's other criteria still need something that shows them. A goal
with a check command needs a bot that has a [computer](./computer.md) and its shell turned on; with
the shell turned off the goal pauses instead of running the command. Only people who can edit the bot
can set one ([who can use a bot](./spaces.md)).

### A spending limit

A last line starting with `limit:` sets the most the whole goal may spend, in US dollars. It can
stand before or after a `verify:` line:

```text
/goal The checkout tests pass.
verify: pnpm test checkout
limit: 5
```

Every turn since the goal was set counts, with its helpers and the checks after it, and so do your
own messages in the chat while the goal is active. Each turn also keeps the bot's
[limit for one run](./bots-and-chats.md#spending-limit); reaching that one ends the turn, not the
goal. The bot can change a goal's wording but not its limit.

When the limit is reached, the turn ends with a short reply and the goal pauses. It resumes only
with a higher limit. **Resume goal** asks for one, or type it. What is already spent still counts:

```text
/goal resume
limit: 10
```

You can add a limit to any paused goal this way; it counts from then on. A turn already running when
a limit is set counts toward it but is not stopped by it.

## See, stop, resume and clear it

A bar above the message box shows the goal and the turn it is on.

- **Stop** pauses the goal along with any work under way. Typing `stop` does the same.
- **Resume goal** continues a paused goal. So does `/goal resume`.
- **Clear goal** removes it. So does `/goal clear`.
- `/goal` alone asks the bot for the goal's state.

In a turn the goal starts by itself, the bot asks before it signs in to a website with any saved
login, even one set to **Allow**, unless the Space is set to **Never ask**.

You can keep chatting while a goal is set. Your message is answered first, and the goal is checked
again when that turn ends. Setting a new goal replaces the one already set.

The bot's panel, its profile on mobile, lists its goal and the goals of the bots it created: the
plan step each is on or how many of its criteria are met, and whether it is working, waiting for its
check, stuck or paused. Stuck means nothing has moved the goal for ten minutes and nothing will. Stop
and resume it, or clear it.

Select a goal to see its criteria, when it has more than one, and its log: each turn since it was
set, with the commands and tools it used as the chat showed them while it worked, but never what they
returned. Select a criterion to see what met it. **Open chat** goes to the goal's chat.

## When it pauses

A goal pauses, and the chat says why, when:

- it reaches 50 turns. Resuming gives it 50 more.
- it reaches its [spending limit](#a-spending-limit).
- three turns in a row use no tools besides updating the bot's plan, or a turn stops because the
  bot was stuck.
- the check command fails the same way three turns in a row.
- the check calls everything done three turns in a row but finds nothing that shows it. If it is done,
  say so in the chat and resume the goal.
- the bot needs an answer, a decision or access only you can give.
- a turn fails, for example because the model's account has no credit left.
- the check cannot run: the bot's computer will not start, its shell is turned off, or the check
  itself keeps failing.
- the check finds the goal cannot be reached as stated. Resume it if you disagree, or clear it.
- the person who set it can no longer use the bot.
- its work is cancelled another way, for example the bot is archived, the person who set it
  leaves the Space, or an operator pauses the Space while a turn is running.

## Limits

- A goal belongs to a bot's own chat. Groups and chat apps have none: there `/goal` is an ordinary
  message. A side chat (`/btw`) has none either: the bot says so, and nothing in the side chat
  touches the main chat's goal.
- In a shared Space anyone in the chat can stop a goal. Only the person who set it can resume, clear
  or replace it, because its turns act with their connected accounts.
- When a model reaches its usage limit and says when it resets, the goal's turn waits for the reset
  or for you to choose another model, instead of pausing the goal.
- Each turn and each check is a model call billed like any other. The turn limit, a
  [spending limit](#a-spending-limit), the pause on no progress and Stop are what bound a goal.
- Turns follow your [approval](./approvals.md) mode: a turn that needs your approval waits for it.
