# Approvals

Decide how much a bot can do without asking you first.

## Choose a mode

Open **Settings → Approvals** and pick a **Mode**:

- **Ask**: the bot asks before any action that changes something, costs money or sends something
  out, such as sending an email or editing a document, and before reading a site you didn't name.
  Other reading doesn't ask.
- **Auto**: an approval model checks those actions against what you asked for. Actions that fit go
  ahead. When one is off-task, or can't be undone and you didn't ask for it, the bot is told why and
  can try a safer way or tell you what it needs. It asks you with a card only when the model
  refuses another action with the same tool in that run, or the action is one that
  [always asks](#what-always-asks). Once the
  bot has read a page, an email, a file or another bot's message, the model also checks memory,
  rule and skill saves, routines, setting changes, and anything on the bot's own computer that could send
  data out: commands, typing into a page or app, and opening a site you didn't name. It never
  treats that text as your request, and asks when an action would send your data somewhere you
  didn't point to.
- **Never ask**: every action runs without waiting, except sending a text as you (see
  [What always asks](#what-always-asks)). Only Block rules and your spending limit stop one.

The mode works the same in a routine and in a chat app you linked as in the app itself.

**Auto** needs an **Approval model**, set in **Settings → Models**. See [Models](./models.md).

> [!TIP]
> Start with **Ask** or **Auto**. When one task needs the same action again and again, choose
> **Allow for this task** on the card. **Always allow**, in the card's menu, stops the bot asking for
> that action for good.

## Approval cards

When a bot needs a yes, it posts a card in the chat showing exactly what it wants to do:

- **Allow once**: just this time.
- **Allow for this task**: this time, and the same action again until the bot finishes this turn.
- **Always allow this tool**, or **Always allow** a site: stop asking for it. On a card that offers
  **Allow for this task**, this is in the menu beside the title.
- **Deny**: the bot doesn't do it and carries on.

For common actions, such as sending an email or creating an event, the title says what will happen,
to whom and how many, and warns when Rakazo knows it can't be undone. The exact details are below it.
When the title can't be certain of all that, it names the tool instead.

**Allow for this task** covers what **Always allow** would: the same tool on the same connection, the
same site for a fetch, or each action of a batch. It saves nothing to your lists and ends with the
turn, also when the turn waited for you in between. The next turn, a helper and another bot ask for
themselves. A Block or ask-first entry you add meanwhile applies at once, and denying the action
ends it. Only the person the turn belongs to can choose it.

A card leaves it out when **Always allow** wouldn't skip that card, when an ask-first entry is why
the card is there, when your organization doesn't allow permanent approvals, and for a routine's
changes, an email, or a message to someone else that the card can recognize, since those are read
one at a time.

After you approve one email sent from a connected Gmail account, or one new Google Calendar event,
Rakazo may look the item up once and add a word to the card: **Checked** if it is there, **Not found
there** if it isn't. No word means it wasn't checked, for example because the bot isn't allowed to
use the tool that reads it back, or because one card covered several emails.

Cards never block the chat. Keep talking to the bot, and answer the card whenever you're ready. You
get a notification when a bot is waiting on you, if notifications are on in the bot's settings.

On Telegram you can also answer from your direct chat, with **Allow once** and **Deny** buttons, after
you turn on [Approve from Telegram](./messaging-apps.md#approve-from-telegram). Whoever can open that
Telegram account can approve. The card then says where it was answered.

An approval card from a run nobody is watching, such as a routine, a webhook or another bot's
message, expires after 30 minutes by default. The bot doesn't do that action and says so in its
reply. `UNATTENDED_APPROVAL_EXPIRE_AFTER_MS` changes that window for the whole deployment (see
[configuration](./self-host-configuration.md)); a card from a chat someone is in stays open until answered.

The person who could have answered an expired card can press **Do it now** on it. This starts a new
turn in the same chat: the bot checks the current state first, and the action asks for approval
again, even with **Never ask** or an Always allow entry. The press approves nothing.

A question the bot asks in a run nobody is watching expires after the same window. The bot is told
nobody answered, which is not a yes, and finishes what it can. The daily check-in's questions stay
open.

## Allow and Block lists

Every **Always allow** choice is saved in **Settings → Approvals**. Switch any entry between
**Allow** and **Block**, or **Remove** it. A blocked action is refused without a card, in every
mode. **Preview** shows what would happen for a given tool before you change anything.

You can also ask a bot in chat, for example "stop asking me every time before you run a command".
The bot posts a card with the rule it would save, the rule
there now and where it applies; nothing changes until you choose **Apply now**. It can suggest
allowing, asking first, blocking, or removing your rule for one tool or one site. In **Never ask**
only a block takes effect, so there it only suggests adding or removing a block. It suggests loosening a rule only
while the conversation holds no tool result, page, email or another bot's message, and never in a
routine, a webhook or another bot's message; otherwise change it in **Settings → Approvals**.

To stop one bot from ever using a tool, open the bot's settings, expand **Advanced**, and use
**Disable a tool** under **Tools**.

## Rules learned from your messages

Correct a bot once, for example "never book me before ten again", and it can save that as a rule.
It posts **Rule saved** with the rule in its own words and **Undo**. From then on, in every chat you
have with that bot, it reads the rule before it plans its work, and an action that breaks one asks
you first, naming the rule, even with an Always allow entry or **Allow for this task**.

A rule can only make the bot ask more. It never allows anything, and a Block entry, an ask-first
entry and your organization's policies still apply. It is yours alone: it doesn't bind anyone else
who uses the bot, or your other bots. It can only come from words you typed in the message the bot
is answering, never from a page, a file, an email, a tool, a call or another person. What you want
just this once isn't a rule.

**Settings → Approvals** lists the rules of the bots in the space you have open under **Learned from
your messages**, with the words each one came from. Remove one there and it stops applying at once.
A bot keeps at most 20 for you.

The approval model checks actions against your rules, in **Ask** as well as **Auto**: sending,
changing or buying something, and commands, clicks and typing on the bot's computer. While you have a
rule, that is one more short check for each such action that would otherwise run without one. If the
check fails, the bot asks you. Without an approval model nothing can check them, so an action that
only an Always allow entry lets through asks instead. In **Never ask** nothing is checked and no card
is added: the bot is only told your rules.

## What always asks

In **Auto** and **Ask**, these always show a card, and **Always allow** doesn't skip it:

- Changing a bot's instructions, and accepting another owner's bot connection.
- A routine that watches a command or a site.
- A payment, and a saved login or card the bot fills in.
- The first use of your own computer in a space, and of each app on it.
- Sending a text as you from Messages on your Mac.

**Never ask** still shows a card for a suggested rule or a text sent as you. It refuses
another owner's bot connection when someone else started the run or outside content entered it.

## Spending limit

Once a bot can pay, with a card in the Vault or a connected wallet, **Settings → Approvals** also
shows a **Spending limit**: an amount, in US dollars, euros, pounds or shekels, that resets every
day, week or month, or never. Days and months follow your timezone; weeks start on Monday. It
covers every bot and space on your account, and only you can change it.

Every payment counts against it, in every mode: a checkout's pay button at the total the page shows,
or the amount the button names if that is more, and a wallet purchase at its exact amount. A pay button counts when the bot's page browser recognizes
it as paying, the same presses that ask in **Ask** and **Auto**; on a computer without the page browser, nothing is
recognized, so only wallet purchases count. A payment that would go over the limit is refused before
anyone is asked, and the bot tells you. While a limit is set, a checkout whose total can't be read, or
is in another currency, is refused too. A wallet purchase that is denied, expires or fails stops
counting, and so does a press the page refused because it changed. A press that went through still
counts if the shop later declines it.

Choosing a payment method on a tab or radio option does not ask. A button that submits a form or
says **Place order** still asks, even when it is marked as a tab or radio option.

Below the limit, **Recent payments** lists the latest payments that count, with the site, the bot,
when and how much, whether or not a limit is set.

A page in another dollar or pound currency is counted as if it were in US dollars or pounds. That
is more than it costs for nearly all of them; a Cayman Islands dollar is worth a little more than a US
dollar, so a price in it counts a little less. A saved card pays whatever the shop charges, so the limit relies on
the total the page shows; only a wallet's single-use card holds the shop to the approved amount.

## Per space

Approval settings are account defaults that every [space](./spaces.md) follows. To give one space
different rules, open its settings and choose **Customize** next to **Approvals**.

## Organization policies

Owners and admins can turn off **Allow Never ask mode** or **Allow permanent approvals** in
**Settings → Organization → Policies**. In that organization's spaces, a saved Never ask mode
then acts as Ask, or saved Always allow rules stop applying, respectively. Turn off both to
prevent either shortcut. Auto review, Ask and Block rules still apply. Personal settings stay
intact for other organizations. Changes apply to subsequent tool checks, including in routines,
and do not interrupt actions already underway.
